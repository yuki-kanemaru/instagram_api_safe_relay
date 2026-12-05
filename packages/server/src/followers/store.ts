import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
	type FollowerDiff,
	type FollowerSyncJob,
	followerDiffSchema,
	followerSnapshotSummarySchema,
	followerSyncJobSchema,
	followerUserSchema,
	type StoryAccount,
	storyAccountSchema,
} from "instagram-api-safe-contracts";
import { z } from "zod";
import { SerialQueue } from "../utils/queue.js";
import { FollowerError } from "./errors.js";

const accountIdPattern = /^\d{1,80}$/;

const jobRecordSchema = z.strictObject({
	job: followerSyncJobSchema,
	idempotencyKey: z.string().min(1).max(256),
	requestHash: z.string().min(1).max(256),
});

const snapshotFileSchema = z.strictObject({
	version: z.literal(1),
	snapshot: followerSnapshotSummarySchema,
	followers: z.array(followerUserSchema),
	following: z.array(followerUserSchema),
});

const historyFileSchema = z.strictObject({
	version: z.literal(1),
	profile: z.string().min(1),
	account: storyAccountSchema,
	snapshots: z.array(followerSnapshotSummarySchema),
	diffs: z.array(followerDiffSchema),
});

export type FollowerJobRecord = z.infer<typeof jobRecordSchema>;
export type StoredFollowerSnapshot = z.infer<typeof snapshotFileSchema>;
export type StoredFollowerHistory = z.infer<typeof historyFileSchema>;

const maxSnapshots = 500;
const maxDiffs = 200;

export class FollowerStore {
	readonly #jobs = new Map<string, FollowerJobRecord>();
	readonly #latest = new Map<string, StoredFollowerSnapshot>();
	readonly #histories = new Map<string, StoredFollowerHistory>();
	readonly #writes = new SerialQueue();
	readonly directory: string;
	#lock: fs.FileHandle | undefined;
	#healthy = true;

	constructor(directory: string) {
		this.directory = path.resolve(directory);
	}

	static async open(dir: string): Promise<FollowerStore> {
		const store = new FollowerStore(dir);
		try {
			await fs.mkdir(store.directory, { recursive: true });
			store.#lock = await store.#acquireLock(path.join(store.directory, ".lock"));
			const jobsDir = path.join(store.directory, "jobs");
			await fs.mkdir(jobsDir, { recursive: true });
			for (const name of await fs.readdir(jobsDir)) {
				if (!name.endsWith(".json")) continue;
				const record = jobRecordSchema.parse(JSON.parse(await fs.readFile(path.join(jobsDir, name), "utf8")));
				if (name !== `${record.job.id}.json`) throw new Error("INVALID_STORE");
				store.#jobs.set(record.job.id, record);
				if (record.job.state === "queued" || record.job.state === "syncing") {
					await store.saveJob({
						...record,
						job: {
							...record.job,
							state: "failed",
							errorCode: "INTERRUPTED",
							updatedAt: new Date().toISOString(),
						},
					});
				}
			}
			const accountsDir = path.join(store.directory, "accounts");
			for (const entry of await fs.readdir(accountsDir, { withFileTypes: true }).catch(() => [])) {
				if (!entry.isDirectory() || !accountIdPattern.test(entry.name)) continue;
				const accountDir = path.join(accountsDir, entry.name);
				const latestPath = path.join(accountDir, "latest.json");
				const historyPath = path.join(accountDir, "history.json");
				const history = historyFileSchema.parse(JSON.parse(await fs.readFile(historyPath, "utf8")));
				const latest = snapshotFileSchema.parse(JSON.parse(await fs.readFile(latestPath, "utf8")));
				if (history.account.id !== entry.name || latest.snapshot.account.id !== entry.name) {
					throw new Error("INVALID_STORE");
				}
				store.#histories.set(entry.name, history);
				store.#latest.set(entry.name, latest);
			}
			return store;
		} catch {
			await store.close();
			throw new FollowerError("STORAGE_UNAVAILABLE", "フォロワー台帳を開けません。同時起動や破損を確認してください");
		}
	}

	async #acquireLock(lockPath: string): Promise<fs.FileHandle> {
		try {
			const lock = await fs.open(lockPath, "wx");
			if (process.platform !== "win32") {
				await fs.chmod(lockPath, 0o600);
			}
			await lock.writeFile(String(process.pid));
			await lock.sync();
			return lock;
		} catch (error) {
			if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) throw error;
			const pid = Number(await fs.readFile(lockPath, "utf8"));
			if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("INVALID_LOCK");
			try {
				process.kill(pid, 0);
				throw new Error("STORE_IN_USE");
			} catch (probeError) {
				if (
					!(
						typeof probeError === "object" &&
						probeError !== null &&
						"code" in probeError &&
						probeError.code === "ESRCH"
					)
				)
					throw probeError;
			}
			await fs.unlink(lockPath);
			return this.#acquireLock(lockPath);
		}
	}

	findByIdempotency(profile: string, key: string): FollowerJobRecord | undefined {
		this.assertHealthy();
		const record = [...this.#jobs.values()].find(
			(entry) => entry.job.profile === profile && entry.idempotencyKey === key,
		);
		return record ? structuredClone(record) : undefined;
	}

	getJob(profile: string, id: string): FollowerSyncJob | undefined {
		this.assertHealthy();
		const record = [...this.#jobs.values()].find((entry) => entry.job.profile === profile && entry.job.id === id);
		return record ? structuredClone(record.job) : undefined;
	}

	hasActiveJob(profile: string): boolean {
		this.assertHealthy();
		return [...this.#jobs.values()].some(
			(entry) => entry.job.profile === profile && ["queued", "syncing"].includes(entry.job.state),
		);
	}

	async saveJob(record: FollowerJobRecord): Promise<void> {
		return this.#writes.run(async () => {
			this.assertHealthy();
			const validated = jobRecordSchema.parse(record);
			const jobsDir = path.join(this.directory, "jobs");
			const temporary = path.join(jobsDir, `${validated.job.id}.${randomUUID()}.tmp`);
			try {
				const handle = await fs.open(temporary, "wx");
				try {
					await handle.writeFile(JSON.stringify(validated));
					await handle.sync();
				} finally {
					await handle.close();
				}
				await fs.rename(temporary, path.join(jobsDir, `${validated.job.id}.json`));
				if (process.platform !== "win32") {
					const directory = await fs.open(jobsDir, "r");
					try {
						await directory.sync();
					} finally {
						await directory.close();
					}
				}
				this.#jobs.set(validated.job.id, structuredClone(validated));
			} catch {
				this.#healthy = false;
				await fs.unlink(temporary).catch(() => undefined);
				throw new FollowerError("STORAGE_UNAVAILABLE", "フォロワー台帳を保存できません");
			}
		});
	}

	getLatestSnapshot(accountId: string): StoredFollowerSnapshot | undefined {
		this.assertHealthy();
		const snapshot = this.#latest.get(accountId);
		return snapshot ? structuredClone(snapshot) : undefined;
	}

	getHistory(accountId: string): StoredFollowerHistory | undefined {
		this.assertHealthy();
		const history = this.#histories.get(accountId);
		return history ? structuredClone(history) : undefined;
	}

	findLatestAccountByProfile(profile: string): StoryAccount | undefined {
		this.assertHealthy();
		let latest: { account: StoryAccount; syncedAt: string } | undefined;
		for (const history of this.#histories.values()) {
			if (history.profile !== profile) continue;
			const syncedAt = history.snapshots[0]?.syncedAt;
			if (!syncedAt) continue;
			if (!latest || syncedAt > latest.syncedAt) latest = { account: history.account, syncedAt };
		}
		return latest?.account;
	}

	async commitSnapshot(snapshot: StoredFollowerSnapshot, diff: FollowerDiff | null): Promise<void> {
		return this.#writes.run(async () => {
			this.assertHealthy();
			const validated = snapshotFileSchema.parse(snapshot);
			const accountId = validated.snapshot.account.id;
			if (!accountIdPattern.test(accountId)) throw new FollowerError("INVALID_INPUT", "accountId が不正です");
			const accountDir = path.join(this.directory, "accounts", accountId);
			await fs.mkdir(accountDir, { recursive: true });
			const previous = this.#histories.get(accountId);
			const history: StoredFollowerHistory = {
				version: 1,
				profile: validated.snapshot.profile,
				account: validated.snapshot.account,
				snapshots: [validated.snapshot, ...(previous?.snapshots ?? [])].slice(0, maxSnapshots),
				diffs: [...(diff ? [diff] : []), ...(previous?.diffs ?? [])].slice(0, maxDiffs),
			};
			try {
				await this.#writeAtomic(path.join(accountDir, "latest.json"), snapshotFileSchema.parse(validated));
				await this.#writeAtomic(path.join(accountDir, "history.json"), historyFileSchema.parse(history));
				if (process.platform !== "win32") {
					const directory = await fs.open(accountDir, "r");
					try {
						await directory.sync();
					} finally {
						await directory.close();
					}
				}
				this.#latest.set(accountId, structuredClone(validated));
				this.#histories.set(accountId, structuredClone(history));
			} catch {
				this.#healthy = false;
				throw new FollowerError("STORAGE_UNAVAILABLE", "フォロワースナップショットを保存できません");
			}
		});
	}

	async #writeAtomic(filePath: string, value: unknown): Promise<void> {
		const temporary = path.join(path.dirname(filePath), `${path.basename(filePath)}.${randomUUID()}.tmp`);
		try {
			const handle = await fs.open(temporary, "wx");
			try {
				if (process.platform !== "win32") {
					await fs.chmod(temporary, 0o600);
				}
				await handle.writeFile(JSON.stringify(value));
				await handle.sync();
			} finally {
				await handle.close();
			}
			await fs.rename(temporary, filePath);
		} catch (error) {
			await fs.unlink(temporary).catch(() => undefined);
			throw error;
		}
	}

	assertHealthy(): void {
		if (!this.#healthy || !this.#lock) throw new FollowerError("STORAGE_UNAVAILABLE", "フォロワー台帳が利用できません");
	}

	async close(): Promise<void> {
		const lock = this.#lock;
		this.#lock = undefined;
		this.#healthy = false;
		if (!lock) return;
		await lock.close().catch(() => undefined);
		await fs.unlink(path.join(this.directory, ".lock")).catch(() => undefined);
	}
}
