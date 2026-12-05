import { createHash, randomUUID } from "node:crypto";
import {
	type CreateNoteInput,
	type CurrentNoteResponse,
	createNoteInputSchema,
	type NoteJob,
	type NoteMusicSearchResult,
} from "instagram-api-safe-contracts";
import { mediaReady, withMediaSession } from "../media-session.js";
import { StoryError } from "../stories/errors.js";
import type { RelayProfile } from "../types.js";
import { SerialQueue } from "../utils/queue.js";
import type { Settings } from "../utils/settings.js";
import type { NoteClient } from "./client.js";
import { NoteError } from "./errors.js";
import type { NoteRecord, NoteStore } from "./store.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

type Options = {
	settings: Settings["notes"];
	profiles: RelayProfile[];
	store: NoteStore;
	client?: (signal: AbortSignal) => Promise<NoteClient>;
};

const toNoteError = (error: unknown): NoteError => {
	if (error instanceof NoteError) return error;
	if (error instanceof StoryError) {
		switch (error.code) {
			case "INVALID_INPUT":
			case "UNKNOWN_PROFILE":
			case "SESSION_NOT_READY":
			case "ACCOUNT_CHANGED":
			case "CATALOG_STALE":
			case "IDEMPOTENCY_CONFLICT":
			case "PUBLICATION_UNKNOWN":
			case "INTERRUPTED":
			case "STORAGE_UNAVAILABLE":
			case "NOT_FOUND":
				return new NoteError(error.code, error.message);
			default:
				return new NoteError("CATALOG_STALE", error.message);
		}
	}
	return new NoteError("CATALOG_STALE", "ノート操作の結果を確認できません");
};

export class NoteService {
	readonly #options: Options;
	readonly #intake = new SerialQueue();
	readonly #tasks = new Set<Promise<void>>();
	readonly #controllers = new Set<AbortController>();
	#closing = false;

	constructor(options: Options) {
		this.#options = options;
	}

	#profile(name: string) {
		if (!this.#options.settings.enabled) throw new NoteError("NOTES_DISABLED", "ノート機能は無効です");
		if (this.#closing) throw new NoteError("INTERRUPTED", "Relayを終了しています");
		this.#options.store.assertHealthy();
		const profile = this.#options.profiles.find((item) => item.name === name);
		if (!profile) throw new NoteError("UNKNOWN_PROFILE", "プロファイルが見つかりません");
		if (!mediaReady(profile)) throw new NoteError("SESSION_NOT_READY", "セッションの準備ができていません");
		return profile;
	}

	async #withClient<T>(profile: RelayProfile, action: (client: NoteClient) => Promise<T>): Promise<T> {
		try {
			return await withMediaSession(profile, async (session) => {
				const controller = new AbortController();
				this.#controllers.add(controller);
				const timer = setTimeout(() => controller.abort(), this.#options.settings.operationTimeoutMs);
				let client: NoteClient | undefined;
				try {
					if (this.#closing || (await session.getSessionStatus()).state !== "ready")
						throw new NoteError("SESSION_NOT_READY", "Instagramへのログインが必要です");
					client = this.#options.client
						? await this.#options.client(controller.signal)
						: await session.createNotes(controller.signal);
					return await action(client);
				} finally {
					clearTimeout(timer);
					controller.abort();
					await client?.close();
					this.#controllers.delete(controller);
				}
			});
		} catch (error) {
			throw toNoteError(error);
		}
	}

	current(name: string): Promise<CurrentNoteResponse> {
		return this.#withClient(this.#profile(name), (client) => client.current());
	}

	searchMusic(name: string, rawQuery?: string): Promise<NoteMusicSearchResult> {
		const query = rawQuery?.trim();
		if (query && query.length > 120)
			return Promise.reject(new NoteError("INVALID_INPUT", "曲の検索クエリは120文字以内で指定してください"));
		return this.#withClient(this.#profile(name), (client) => client.searchMusic(query || undefined));
	}

	create(name: string, key: string | undefined, input: unknown): Promise<NoteJob> {
		return this.#intake.run(async () => {
			const profile = this.#profile(name);
			const parsed = createNoteInputSchema.safeParse(input);
			if (!parsed.success || !key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
				throw new NoteError("INVALID_INPUT", "有効なノート内容とIdempotency-Keyが必要です");
			const data = parsed.data;
			const keyHash = hash(`${name}\0${key}`);
			const musicAttachment = data.music
				? {
						audioAssetId: data.music.audioAssetId,
						audioClusterId: data.music.audioClusterId,
						startTimeMs: data.music.startTimeMs,
						durationMs: data.music.durationMs,
					}
				: null;
			const requestHash = hash(
				JSON.stringify({
					name,
					text: data.text,
					audience: data.audience,
					music: musicAttachment,
				}),
			);
			const previous = this.#options.store.find(keyHash);
			if (previous) {
				if (previous.requestHash !== requestHash)
					throw new NoteError("IDEMPOTENCY_CONFLICT", "同じキーを別のノート要求に使用できません");
				return previous.job;
			}
			const now = new Date().toISOString();
			const record: NoteRecord = {
				version: 1,
				keyHash,
				requestHash,
				job: {
					id: randomUUID(),
					profile: name,
					audience: data.audience,
					hasText: data.text.length > 0,
					music: musicAttachment,
					state: "queued",
					account: null,
					noteId: null,
					errorCode: null,
					createdAt: now,
					updatedAt: now,
				},
			};
			await this.#options.store.save(record);
			const task = this.#execute(profile, record, data);
			this.#tasks.add(task);
			void task.finally(() => this.#tasks.delete(task));
			return record.job;
		});
	}

	get(name: string, id: string): NoteJob {
		if (!this.#options.settings.enabled) throw new NoteError("NOTES_DISABLED", "ノート機能は無効です");
		this.#options.store.assertHealthy();
		const record = this.#options.store.get(id);
		if (!record || record.job.profile !== name) throw new NoteError("NOT_FOUND", "ノートジョブが見つかりません");
		return record.job;
	}

	async #execute(profile: RelayProfile, initial: NoteRecord, input: CreateNoteInput) {
		let record = initial;
		const update = async (patch: Partial<NoteJob>) => {
			const next = { ...record, job: { ...record.job, ...patch, updatedAt: new Date().toISOString() } };
			await this.#options.store.save(next);
			record = next;
		};
		try {
			const { noteId } = await this.#withClient(profile, async (client) => {
				const account = await client.getAccount();
				return client.publish(account, input, async () => {
					await update({ state: "publishing", account });
				});
			});
			await update({ state: "published", noteId, errorCode: null });
		} catch (error) {
			const safe = toNoteError(error);
			// 本文や認証値は出力せず、ジョブIDとエラーコードだけを残す。
			console.error(JSON.stringify({ noteJob: record.job.id, errorCode: safe.code }));
			const uncertain = record.job.state === "publishing";
			await update({
				state: uncertain ? "unknown" : "failed",
				errorCode: uncertain ? "PUBLICATION_UNKNOWN" : safe.code,
			}).catch(() => undefined);
		}
	}

	async close() {
		this.#closing = true;
		for (const controller of this.#controllers) controller.abort();
		await this.#intake.run(async () => undefined);
		await Promise.all(this.#tasks);
		await this.#options.store.close();
	}
}
