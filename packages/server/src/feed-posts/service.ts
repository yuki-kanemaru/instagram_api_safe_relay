import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
	type CreateFeedPostInput,
	createFeedPostInputSchema,
	type FeedPostJob,
	type StoryAccount,
} from "instagram-api-safe-contracts";
import { mediaReady, withMediaSession } from "../media-session.js";
import { prepareMedia, type StoryMedia } from "../stories/media.js";
import type { RelayProfile } from "../types.js";
import { SerialQueue } from "../utils/queue.js";
import type { Settings } from "../utils/settings.js";
import type { FeedPostClient } from "./client.js";
import { FeedPostError } from "./errors.js";
import type { FeedPostRecord, FeedPostStore } from "./store.js";

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

type Options = {
	settings: Settings["feedPosts"];
	allowedMediaDirectories: string[];
	ffprobePath: string;
	profiles: RelayProfile[];
	store: FeedPostStore;
	prepare?: typeof prepareMedia;
	client?: (signal: AbortSignal) => Promise<FeedPostClient>;
	onStorageError?: (id: string) => void;
};

/**
 * 写真1枚のフィード投稿。公開直前のpublishingを永続化し、以後の失敗は再送せずunknownにする。
 * キャプション本文は実行中のメモリにだけ置き、台帳・ログ・応答へ出さない。
 */
export class FeedPostService {
	readonly #options: Options;
	readonly #intake = new SerialQueue();
	readonly #tasks = new Set<Promise<void>>();
	readonly #controllers = new Set<AbortController>();
	#closing = false;
	constructor(options: Options) {
		this.#options = options;
	}

	create(profileName: string, key: string | undefined, input: unknown): Promise<FeedPostJob> {
		return this.#intake.run(async () => {
			if (!this.#options.settings.enabled) throw new FeedPostError("FEED_POSTS_DISABLED", "フィード投稿は無効です");
			if (this.#closing) throw new FeedPostError("STORAGE_UNAVAILABLE", "Relayを終了しています");
			this.#options.store.assertHealthy();
			if (!key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
				throw new FeedPostError("INVALID_INPUT", "Idempotency-Keyは1〜128文字の英数字・._:-で指定してください");
			const parsed = createFeedPostInputSchema.safeParse(input);
			if (!parsed.success || !path.isAbsolute(parsed.data.filePath))
				throw new FeedPostError("INVALID_INPUT", "絶対パスのfilePathと任意のcaption・musicを含むJSONが必要です");
			const data: CreateFeedPostInput = parsed.data;
			// 曲付きの通信仕様は実機未検証。確認済みの設定がない限り、通信前に拒否する。
			if (data.music && !this.#options.settings.musicVerified)
				throw new FeedPostError("MUSIC_UNVERIFIED", "曲付きフィード投稿は実機未検証のため無効です");
			const profile = this.#options.profiles.find((entry) => entry.name === profileName);
			if (!profile) throw new FeedPostError("UNKNOWN_PROFILE", "有効なx-profile-nameを指定してください");
			const keyHash = hash(`${profile.name}\0${key}`);
			const id = randomUUID();
			if (!mediaReady(profile)) {
				// 冪等な再要求は準備状態に関係なく既存ジョブを返す。
				const existing = this.#options.store.find(keyHash);
				if (existing) return existing.job;
				throw new FeedPostError("SESSION_NOT_READY", "セッションの準備ができていません");
			}
			const music = data.music
				? {
						audioAssetId: data.music.audioAssetId,
						audioClusterId: data.music.audioClusterId,
						startTimeMs: data.music.startTimeMs,
						durationMs: data.music.durationMs,
					}
				: undefined;
			const media = await (this.#options.prepare ?? prepareMedia)(
				data.filePath,
				this.#options.allowedMediaDirectories,
				this.#options.store.assetDirectory,
				id,
				this.#options.ffprobePath,
			);
			let keep = false;
			try {
				if (media.mimeType === "video/mp4") throw new FeedPostError("MEDIA_INVALID", "フィード投稿は画像のみ対応です");
				const requestHash = hash(
					JSON.stringify({
						profile: profile.name,
						filePath: path.normalize(data.filePath),
						media: media.sha256,
						...(data.caption !== "" ? { caption: hash(data.caption) } : {}),
						...(music ? { music } : {}),
					}),
				);
				const previous = this.#options.store.find(keyHash);
				if (previous) {
					if (previous.requestHash !== requestHash)
						throw new FeedPostError("IDEMPOTENCY_CONFLICT", "同じキーを異なる要求に再利用できません");
					return previous.job;
				}
				const now = new Date().toISOString();
				const record: FeedPostRecord = {
					version: 1,
					keyHash,
					requestHash,
					job: {
						id,
						profile: profile.name,
						status: "queued",
						captionLength: data.caption.length,
						...(music ? { music } : {}),
						createdAt: now,
						updatedAt: now,
					},
				};
				await this.#options.store.save(record);
				keep = true;
				this.#track(this.#execute(profile, record, media, data.caption, music));
				return record.job;
			} finally {
				if (!keep) await fs.unlink(media.assetPath).catch(() => undefined);
			}
		});
	}

	get(profileName: string, id: string): FeedPostJob {
		if (!this.#options.settings.enabled) throw new FeedPostError("FEED_POSTS_DISABLED", "フィード投稿は無効です");
		this.#options.store.assertHealthy();
		const record = this.#options.store.get(id);
		if (!record || record.job.profile !== profileName) throw new FeedPostError("NOT_FOUND", "ジョブが見つかりません");
		return record.job;
	}

	#track(task: Promise<void>): void {
		this.#tasks.add(task);
		void task.then(
			() => this.#tasks.delete(task),
			() => this.#tasks.delete(task),
		);
	}

	async #execute(
		profile: RelayProfile,
		initial: FeedPostRecord,
		media: StoryMedia,
		caption: string,
		music: FeedPostJob["music"],
	): Promise<void> {
		let record = initial;
		const update = async (patch: Partial<FeedPostJob>) => {
			const next = { ...record, job: { ...record.job, ...patch, updatedAt: new Date().toISOString() } };
			await this.#options.store.save(next);
			record = next;
		};
		try {
			await withMediaSession(profile, async (session) => {
				if (this.#closing) throw new FeedPostError("INTERRUPTED", "Relayを終了しています");
				const controller = new AbortController();
				this.#controllers.add(controller);
				const timer = setTimeout(() => controller.abort(), this.#options.settings.operationTimeoutMs);
				const check = () => {
					if (controller.signal.aborted) throw new FeedPostError("INTERRUPTED", "投稿処理が中断されました");
				};
				let client: FeedPostClient | undefined;
				try {
					check();
					if ((await session.getSessionStatus()).state !== "ready")
						throw new FeedPostError("SESSION_NOT_READY", "Instagramへのログインが必要です");
					client = this.#options.client
						? await this.#options.client(controller.signal)
						: await session.createFeedPosts?.(controller.signal);
					if (!client) throw new FeedPostError("SESSION_NOT_READY", "フィード投稿はHTTPモード専用です");
					const account: StoryAccount = await client.getAccount();
					await update({ status: "uploading" });
					check();
					await client.upload(media);
					check();
					const current = await client.getAccount();
					if (current.id !== account.id || current.username !== account.username)
						throw new FeedPostError("ACCOUNT_CHANGED", "投稿先アカウントが変更されています");
					// 公開要求の前に必ず永続化する。ここから先の不明な結果は再送しない。
					await update({ status: "publishing" });
					check();
					const { mediaId } = await client.publish(account, caption, music ? { ...music } : undefined);
					if (!/^\d+$/.test(mediaId)) throw new FeedPostError("PUBLICATION_UNKNOWN", "公開結果を確認できません");
					await update({ status: "published", mediaId });
				} finally {
					clearTimeout(timer);
					controller.abort();
					await client?.close().catch(() => undefined);
					this.#controllers.delete(controller);
				}
			});
		} catch (error) {
			const uncertain = record.job.status === "publishing";
			const safe = error instanceof FeedPostError ? error : undefined;
			const mediaId = safe?.mediaId && /^\d+$/.test(safe.mediaId) ? safe.mediaId : undefined;
			try {
				await update({
					status: uncertain ? "unknown" : "failed",
					error: uncertain ? "PUBLICATION_UNKNOWN" : (safe?.code ?? "UPLOAD_FAILED"),
					// 詳細は固定の短い識別子だけ。本文や認証値は含めない。
					...(uncertain && safe?.message === "music_not_confirmed" ? { detail: "music_not_confirmed" } : {}),
					...(uncertain && mediaId ? { mediaId } : {}),
				});
			} catch {
				this.#options.onStorageError?.(record.job.id);
			}
		} finally {
			await fs.unlink(media.assetPath).catch(() => undefined);
		}
	}

	async close(): Promise<void> {
		this.#closing = true;
		for (const controller of this.#controllers) controller.abort();
		await this.#intake.run(async () => undefined);
		await Promise.all(this.#tasks);
		await this.#options.store.close();
	}
}
