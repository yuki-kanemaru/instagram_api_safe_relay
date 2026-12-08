import { createHash, randomUUID } from "node:crypto";
import {
	type FollowerChangesResponse,
	type FollowerCounts,
	type FollowerDiff,
	type FollowerDiffSummary,
	type FollowerErrorCode,
	type FollowerRelationshipKind,
	type FollowerRelationshipsResponse,
	type FollowerRenamedUser,
	type FollowerSnapshotSummary,
	type FollowerSummaryResponse,
	type FollowerSyncJob,
	type FollowerUnfollowEvent,
	type FollowerUnfollowersResponse,
	type FollowerUser,
	followerRelationshipKindSchema,
	type StoryAccount,
	syncFollowersInputSchema,
} from "instagram-api-safe-contracts";
import { z } from "zod";
import { mediaReady, withMediaSession } from "../media-session.js";
import { StoryError } from "../stories/errors.js";
import type { RelayProfile } from "../types.js";
import type { FollowerClient } from "./client.js";
import { FollowerError } from "./errors.js";
import type { FollowerStore, StoredFollowerSnapshot } from "./store.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export type FollowerSettings = {
	enabled: boolean;
	stateDir: string;
	operationTimeoutMs: number;
	pageDelayMs: number;
	maxPagesPerList: number;
	minSyncIntervalSeconds: number;
};

export type FollowerServiceOptions = {
	settings: FollowerSettings;
	profiles: RelayProfile[] | Map<string, RelayProfile>;
	store: FollowerStore;
	client?: (profile: RelayProfile, signal: AbortSignal) => Promise<FollowerClient>;
	wait?: (ms: number, signal: AbortSignal) => Promise<void>;
	random?: () => number;
	now?: () => Date;
};

const defaultWait = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(new FollowerError("INTERRUPTED", "同期が中断されました"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(new FollowerError("INTERRUPTED", "同期が中断されました"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});

const toFollowerErrorCode = (error: unknown, aborted: boolean): FollowerErrorCode => {
	if (error instanceof FollowerError) return error.code;
	if (aborted) return "INTERRUPTED";
	if (error instanceof StoryError) {
		switch (error.code) {
			case "INVALID_INPUT":
			case "UNKNOWN_PROFILE":
			case "SESSION_NOT_READY":
			case "ACCOUNT_CHANGED":
			case "CATALOG_STALE":
			case "IDEMPOTENCY_CONFLICT":
			case "INTERRUPTED":
			case "STORAGE_UNAVAILABLE":
			case "NOT_FOUND":
				return error.code;
			default:
				return "CATALOG_STALE";
		}
	}
	return "CATALOG_STALE";
};

const summarizeDiff = (diff: FollowerDiff): FollowerDiffSummary => ({
	unfollowedByCount: diff.unfollowedBy.length,
	newFollowersCount: diff.newFollowers.length,
	unfollowedAccountsCount: diff.unfollowedAccounts.length,
	newFollowingCount: diff.newFollowing.length,
	renamedUsersCount: diff.renamedUsers.length,
});

// 前回と今回の全件を数値IDで突き合わせる。username変更だけの同一idは削除扱いにしない。
export const computeFollowerDiff = (
	previous: StoredFollowerSnapshot,
	current: StoredFollowerSnapshot,
): FollowerDiff => {
	const previousFollowers = new Map(previous.followers.map((user) => [user.id, user]));
	const previousFollowing = new Map(previous.following.map((user) => [user.id, user]));
	const currentFollowers = new Map(current.followers.map((user) => [user.id, user]));
	const currentFollowing = new Map(current.following.map((user) => [user.id, user]));
	const previousUsers = new Map<string, FollowerUser>();
	for (const user of [...previous.followers, ...previous.following]) {
		if (!previousUsers.has(user.id)) previousUsers.set(user.id, user);
	}
	const currentUsers = new Map<string, FollowerUser>();
	for (const user of [...current.followers, ...current.following]) {
		if (!currentUsers.has(user.id)) currentUsers.set(user.id, user);
	}
	const renamedUsers: FollowerRenamedUser[] = [];
	for (const [id, before] of previousUsers) {
		const after = currentUsers.get(id);
		if (!after || before.username === after.username) continue;
		renamedUsers.push({
			id,
			previousUsername: before.username,
			currentUsername: after.username,
			fullName: after.fullName,
		});
	}
	return {
		previousSnapshotId: previous.snapshot.id,
		previousSyncedAt: previous.snapshot.syncedAt,
		currentSnapshotId: current.snapshot.id,
		currentSyncedAt: current.snapshot.syncedAt,
		followerCountDelta: current.snapshot.counts.fetchedFollowerCount - previous.snapshot.counts.fetchedFollowerCount,
		followingCountDelta: current.snapshot.counts.fetchedFollowingCount - previous.snapshot.counts.fetchedFollowingCount,
		unfollowedBy: previous.followers
			.filter((user) => !currentFollowers.has(user.id))
			.map((user) => ({ user, stillFollowing: currentFollowing.has(user.id) })),
		newFollowers: current.followers.filter((user) => !previousFollowers.has(user.id)),
		unfollowedAccounts: previous.following.filter((user) => !currentFollowing.has(user.id)),
		newFollowing: current.following.filter((user) => !previousFollowing.has(user.id)),
		renamedUsers,
	};
};

type RelationshipSets = {
	followers: FollowerUser[];
	following: FollowerUser[];
	mutual: FollowerUser[];
	notFollowingBack: FollowerUser[];
	fans: FollowerUser[];
};

const buildRelationshipSets = (stored: StoredFollowerSnapshot): RelationshipSets => {
	const followerIds = new Set(stored.followers.map((user) => user.id));
	const followingIds = new Set(stored.following.map((user) => user.id));
	return {
		followers: stored.followers,
		following: stored.following,
		mutual: stored.followers.filter((user) => followingIds.has(user.id)),
		notFollowingBack: stored.following.filter((user) => !followerIds.has(user.id)),
		fans: stored.followers.filter((user) => !followingIds.has(user.id)),
	};
};

const selectRelationship = (sets: RelationshipSets, kind: FollowerRelationshipKind): FollowerUser[] => {
	switch (kind) {
		case "followers":
			return sets.followers;
		case "following":
			return sets.following;
		case "mutual":
			return sets.mutual;
		case "not_following_back":
			return sets.notFollowingBack;
		case "fans":
			return sets.fans;
	}
};

const assertRangeInt = (value: number, min: number, max: number, label: string): number => {
	if (!Number.isInteger(value) || value < min || value > max)
		throw new FollowerError("INVALID_INPUT", `${label}は${min}以上${max}以下の整数で指定してください`);
	return value;
};

type CommittedSync = {
	account: StoryAccount;
	snapshotId: string;
	counts: FollowerCounts;
	diff: FollowerDiff | null;
};

export class FollowerService {
	readonly #settings: FollowerSettings;
	readonly #profiles: Map<string, RelayProfile>;
	readonly #store: FollowerStore;
	readonly #client: ((profile: RelayProfile, signal: AbortSignal) => Promise<FollowerClient>) | undefined;
	readonly #waitFor: (ms: number, signal: AbortSignal) => Promise<void>;
	readonly #random: () => number;
	readonly #now: () => Date;
	readonly #runningProfiles = new Set<string>();
	readonly #pending = new Set<Promise<void>>();
	readonly #controllers = new Set<AbortController>();

	constructor(options: FollowerServiceOptions) {
		this.#settings = options.settings;
		this.#profiles =
			options.profiles instanceof Map
				? options.profiles
				: new Map(options.profiles.map((profile) => [profile.name, profile]));
		this.#store = options.store;
		this.#client = options.client;
		this.#waitFor = options.wait ?? defaultWait;
		this.#random = options.random ?? (() => Math.random());
		this.#now = options.now ?? (() => new Date());
	}

	async startSync(
		profileName: string,
		idempotencyKey: string | undefined,
		rawInput: unknown,
	): Promise<FollowerSyncJob> {
		const key = z.string().uuid().safeParse(idempotencyKey);
		if (!key.success) throw new FollowerError("INVALID_INPUT", "idempotency-keyはUUID形式で指定してください");
		const parsed = syncFollowersInputSchema.safeParse(rawInput ?? {});
		if (!parsed.success) throw new FollowerError("INVALID_INPUT", "同期要求の内容が不正です");
		const requestHash = hash(JSON.stringify({ force: parsed.data.force }));
		const previous = this.#store.findByIdempotency(profileName, key.data);
		if (previous) {
			if (previous.requestHash !== requestHash)
				throw new FollowerError("IDEMPOTENCY_CONFLICT", "同じキーを別の同期要求に使用できません");
			return previous.job;
		}
		const profile = this.#profile(profileName);
		if (!mediaReady(profile)) throw new FollowerError("SESSION_NOT_READY", "セッションの準備ができていません");
		if (this.#runningProfiles.has(profileName) || this.#store.hasActiveJob(profileName))
			throw new FollowerError("SYNC_IN_PROGRESS", "同じプロファイルの同期が実行中です");
		const account = profile.account ?? this.#store.findLatestAccountByProfile(profileName);
		if (!parsed.data.force && this.#settings.minSyncIntervalSeconds > 0 && account) {
			const latest = this.#store.getLatestSnapshot(account.id);
			if (latest) {
				const elapsedSeconds = (this.#now().getTime() - Date.parse(latest.snapshot.syncedAt)) / 1000;
				if (elapsedSeconds < this.#settings.minSyncIntervalSeconds)
					throw new FollowerError("SYNC_TOO_SOON", "前回の同期から時間が経過していません");
			}
		}
		const at = this.#timestamp();
		const job: FollowerSyncJob = {
			id: randomUUID(),
			profile: profileName,
			state: "queued",
			account: profile.account ?? null,
			snapshotId: null,
			counts: null,
			diff: null,
			errorCode: null,
			createdAt: at,
			updatedAt: at,
		};
		await this.#store.saveJob({ job, idempotencyKey: key.data, requestHash });
		this.#runningProfiles.add(profileName);
		const task: Promise<void> = (async () => {
			try {
				await this.#run(profile, job, key.data, requestHash);
			} catch {
				// 失敗は #run がジョブへ記録する。ここでは実行中フラグの解除だけを行う。
			} finally {
				this.#runningProfiles.delete(profileName);
			}
		})();
		this.#pending.add(task);
		void task.finally(() => this.#pending.delete(task));
		return job;
	}

	getJob(profileName: string, id: string): FollowerSyncJob {
		if (!z.string().uuid().safeParse(id).success)
			throw new FollowerError("INVALID_INPUT", "ジョブIDはUUID形式で指定してください");
		const job = this.#store.getJob(profileName, id);
		if (!job) throw new FollowerError("NOT_FOUND", "同期ジョブが見つかりません");
		return job;
	}

	getSummary(profileName: string): FollowerSummaryResponse {
		const account = this.#resolveAccount(profileName);
		const latest = this.#store.getLatestSnapshot(account.id);
		const history = this.#store.getHistory(account.id);
		const sets = latest ? buildRelationshipSets(latest) : undefined;
		return {
			profile: profileName,
			account,
			latestSnapshot: latest?.snapshot ?? null,
			totalSnapshots: history?.snapshots.length ?? 0,
			latestDiff: history?.diffs[0] ?? null,
			mutualCount: sets ? sets.mutual.length : null,
			notFollowingBackCount: sets ? sets.notFollowingBack.length : null,
			fansCount: sets ? sets.fans.length : null,
		};
	}

	getChanges(profileName: string, limit = 20): FollowerChangesResponse {
		const bounded = assertRangeInt(limit, 1, 200, "limit");
		const account = this.#resolveAccount(profileName);
		const history = this.#store.getHistory(account.id);
		const diffs = history?.diffs ?? [];
		return {
			profile: profileName,
			account,
			totalEvents: diffs.length,
			changes: diffs.slice(0, bounded),
		};
	}

	getUnfollowers(profileName: string, limit = 50): FollowerUnfollowersResponse {
		const bounded = assertRangeInt(limit, 1, 500, "limit");
		const account = this.#resolveAccount(profileName);
		const history = this.#store.getHistory(account.id);
		const events: FollowerUnfollowEvent[] = [];
		for (const diff of history?.diffs ?? []) {
			for (const entry of diff.unfollowedBy) {
				events.push({
					snapshotId: diff.currentSnapshotId,
					syncedAt: diff.currentSyncedAt,
					previousSyncedAt: diff.previousSyncedAt,
					user: entry.user,
					stillFollowing: entry.stillFollowing,
				});
			}
		}
		return {
			profile: profileName,
			account,
			totalEvents: events.length,
			events: events.slice(0, bounded),
		};
	}

	getRelationships(
		profileName: string,
		kind: FollowerRelationshipKind,
		limit = 200,
		offset = 0,
	): FollowerRelationshipsResponse {
		const parsedKind = followerRelationshipKindSchema.safeParse(kind);
		if (!parsedKind.success) throw new FollowerError("INVALID_INPUT", "kindの指定が不正です");
		const boundedLimit = assertRangeInt(limit, 1, 500, "limit");
		const boundedOffset = assertRangeInt(offset, 0, Number.MAX_SAFE_INTEGER, "offset");
		const account = this.#resolveAccount(profileName);
		const latest = this.#store.getLatestSnapshot(account.id);
		if (!latest)
			return {
				profile: profileName,
				account,
				snapshotId: null,
				syncedAt: null,
				kind: parsedKind.data,
				total: 0,
				users: [],
			};
		const users = selectRelationship(buildRelationshipSets(latest), parsedKind.data);
		return {
			profile: profileName,
			account,
			snapshotId: latest.snapshot.id,
			syncedAt: latest.snapshot.syncedAt,
			kind: parsedKind.data,
			total: users.length,
			users: users.slice(boundedOffset, boundedOffset + boundedLimit),
		};
	}

	async close(): Promise<void> {
		for (const controller of this.#controllers) controller.abort();
		await Promise.allSettled([...this.#pending]);
		await this.#store.close();
	}

	#timestamp(): string {
		return this.#now().toISOString();
	}

	#profile(profileName: string): RelayProfile {
		this.#store.assertHealthy();
		const profile = this.#profiles.get(profileName);
		if (!profile) throw new FollowerError("UNKNOWN_PROFILE", "プロファイルが見つかりません");
		return profile;
	}

	#resolveAccount(profileName: string): StoryAccount {
		const profile = this.#profile(profileName);
		const account = profile.account ?? this.#store.findLatestAccountByProfile(profileName);
		if (!account) throw new FollowerError("SESSION_NOT_READY", "アカウント情報を確認できません");
		return account;
	}

	async #run(
		profile: RelayProfile,
		initial: FollowerSyncJob,
		idempotencyKey: string,
		requestHash: string,
	): Promise<void> {
		let job = initial;
		const update = async (patch: Partial<FollowerSyncJob>): Promise<void> => {
			job = Object.assign({}, job, patch, { updatedAt: this.#timestamp() });
			await this.#store.saveJob({ job, idempotencyKey, requestHash });
		};
		const controller = new AbortController();
		this.#controllers.add(controller);
		const timer = setTimeout(() => controller.abort(), this.#settings.operationTimeoutMs);
		try {
			await update({ state: "syncing" });
			const committed = await withMediaSession(profile, async (session) => {
				let client: FollowerClient | undefined;
				try {
					client = this.#client
						? await this.#client(profile, controller.signal)
						: await session.createFollowers(controller.signal);
					return await this.#collect(profile, client, controller.signal);
				} finally {
					await client?.close().catch(() => undefined);
				}
			});
			await update({
				state: "completed",
				account: committed.account,
				snapshotId: committed.snapshotId,
				counts: committed.counts,
				diff: committed.diff,
				errorCode: null,
			});
		} catch (error) {
			const errorCode = toFollowerErrorCode(error, controller.signal.aborted);
			await update({ state: "failed", errorCode }).catch(() => undefined);
		} finally {
			clearTimeout(timer);
			controller.abort();
			this.#controllers.delete(controller);
		}
	}

	async #collect(profile: RelayProfile, client: FollowerClient, signal: AbortSignal): Promise<CommittedSync> {
		const profileCounts = await client.getOwnProfileCounts();
		const followers = await this.#fetchFullList(client, "followers", signal);
		const following = await this.#fetchFullList(client, "following", signal);
		this.#assertPlausibleCount(profileCounts.followerCount, followers.length, "フォロワー");
		this.#assertPlausibleCount(profileCounts.followingCount, following.length, "フォロー");
		const counts: FollowerCounts = {
			reportedFollowerCount: profileCounts.followerCount,
			reportedFollowingCount: profileCounts.followingCount,
			fetchedFollowerCount: followers.length,
			fetchedFollowingCount: following.length,
			countMismatch:
				(profileCounts.followerCount !== null && profileCounts.followerCount !== followers.length) ||
				(profileCounts.followingCount !== null && profileCounts.followingCount !== following.length),
		};
		const summary: FollowerSnapshotSummary = {
			id: randomUUID(),
			profile: profile.name,
			account: profileCounts.account,
			syncedAt: this.#timestamp(),
			counts,
			complete: true,
			diffSummary: null,
		};
		const candidate: StoredFollowerSnapshot = { version: 1, snapshot: summary, followers, following };
		const previous = this.#store.getLatestSnapshot(profileCounts.account.id);
		const diff = previous ? computeFollowerDiff(previous, candidate) : null;
		const current: StoredFollowerSnapshot = {
			...candidate,
			snapshot: { ...summary, diffSummary: diff ? summarizeDiff(diff) : null },
		};
		// 全件の取得と検証が終わるまでベースラインへ触れず、最後に一括コミットする。
		await this.#store.commitSnapshot(current, diff);
		profile.account = profileCounts.account;
		return {
			account: profileCounts.account,
			snapshotId: current.snapshot.id,
			counts: current.snapshot.counts,
			diff,
		};
	}

	async #fetchFullList(
		client: FollowerClient,
		kind: "followers" | "following",
		signal: AbortSignal,
	): Promise<FollowerUser[]> {
		const seenCursors = new Set<string>();
		const users = new Map<string, FollowerUser>();
		let maxId: string | null = null;
		let pages = 0;
		let hasMore = true;
		while (hasMore) {
			if (pages > 0 && this.#settings.pageDelayMs > 0) {
				const jitter = Math.max(0, Math.min(0.999999, this.#random()));
				const batchPause =
					pages % 5 === 0 ? 3_000 + Math.floor(Math.max(0, Math.min(0.999999, this.#random())) * 3_000) : 0;
				const delayMs = Math.round(this.#settings.pageDelayMs * (1 + jitter * 0.8)) + batchPause;
				await this.#waitFor(delayMs, signal);
			}
			const page = await client.listOwnFriendshipsPage(kind, maxId);
			for (const user of page.users) users.set(user.id, user);
			pages += 1;
			if (!page.hasMore) return [...users.values()];
			if (page.nextMaxId === null)
				throw new FollowerError("INCOMPLETE_SYNC", "次ページカーソルが欠落したためベースラインを更新しません");
			if (seenCursors.has(page.nextMaxId))
				throw new FollowerError("INCOMPLETE_SYNC", "ページカーソルが重複したためベースラインを更新しません");
			if (pages >= this.#settings.maxPagesPerList)
				throw new FollowerError("INCOMPLETE_SYNC", "ページ上限に達したためベースラインを更新しません");
			seenCursors.add(page.nextMaxId);
			maxId = page.nextMaxId;
			hasMore = page.hasMore;
		}
		return [...users.values()];
	}

	#assertPlausibleCount(reported: number | null, fetched: number, label: string): void {
		if (reported !== null && reported >= 10 && fetched === 0)
			throw new FollowerError("INCOMPLETE_SYNC", `${label}一覧が空だったためベースラインを更新しません`);
		if (reported !== null && reported >= 50 && fetched < Math.floor(reported * 0.5))
			throw new FollowerError(
				"INCOMPLETE_SYNC",
				`${label}の取得件数が報告値より著しく少ないためベースラインを更新しません`,
			);
	}
}
