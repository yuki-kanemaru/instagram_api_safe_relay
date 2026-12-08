import { execFile } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { FeedPostClient } from "../feed-posts/client.js";
import { FeedPostError } from "../feed-posts/errors.js";
import type { FollowerClient } from "../followers/client.js";
import { FollowerError } from "../followers/errors.js";
import type { HighlightBrowser } from "../highlights/browser.js";
import type { NoteClient } from "../notes/client.js";
import { NoteError } from "../notes/errors.js";
import type { StoryPublisher } from "../stories/browser.js";
import { StoryError } from "../stories/errors.js";
import type { StoryMedia } from "../stories/media.js";
import type { InstagramHttpClient } from "./client.js";

const execute = promisify(execFile);

export const createHttpStoryPublisher = async (
	client: InstagramHttpClient,
	signal: AbortSignal,
	ffmpegPath = "ffmpeg",
	feedPostSharingEnabled = false,
): Promise<StoryPublisher> => {
	const uploadId = `${Date.now()}${randomInt(1000, 10000)}`;
	let uploaded = false;
	let uploadAttempted = false;
	let publishAttempted = false;
	let closed = false;
	let useMobilePhotoUpload = false;
	let uploadedMedia: StoryMedia | undefined;
	let captionComment: { text: string; commentId: string | null } | null = null;
	const check = () => {
		if (closed || signal.aborted) throw new StoryError("INTERRUPTED", "HTTP投稿を中断しました");
	};
	return {
		supportsFeedPost: feedPostSharingEnabled,
		supportsStoryCaption: true,
		checkStoryCaptionSession: async () => {
			check();
			useMobilePhotoUpload = true;
			await client.getMobileAccount(signal);
		},
		resolveOwnStory: (account, audience, mediaId, after, before) =>
			client.resolveOwnStory(account, audience, mediaId, after, before, signal),
		findOwnStoryComment: (mediaId, text) => client.findOwnStoryComment(mediaId, text, signal),
		commentOwnStory: (mediaId, text, creationKey, beforeSend) =>
			client.commentOwnStory(mediaId, text, creationKey, beforeSend, signal),
		checkFeedPostSession: async () => {
			check();
			useMobilePhotoUpload = true;
			await client.getMobileAccount(signal);
		},
		getFeedPost: (shortcode) => client.getFeedPost(shortcode, signal),
		getFeedImage: (shortcode) => client.getFeedImage(shortcode, signal),
		getAccount: async () => {
			check();
			return client.getAccount(signal);
		},
		upload: async (media) => {
			check();
			if (uploadAttempted) throw new StoryError("UPLOAD_FAILED", "素材のアップロードは再送しません");
			uploadAttempted = true;
			const bytes = await fs.readFile(media.assetPath);
			if (bytes.length !== media.size || createHash("sha256").update(bytes).digest("hex") !== media.sha256)
				throw new StoryError("MEDIA_INVALID", "検証済み素材が変更されました");
			if (media.mimeType === "video/mp4") {
				// 文面なしの動画もモバイル形式で公開するため、アップロード前に照合する。
				await client.getMobileAccount(signal);
				// 動画本体は変換せず、必要なサムネイル1枚だけを生成する。
				let thumbnail: Buffer;
				try {
					const result = await execute(
						ffmpegPath,
						["-v", "error", "-i", media.assetPath, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"],
						{ encoding: "buffer", signal, timeout: 20000, maxBuffer: 8 * 1024 * 1024 },
					);
					thumbnail = result.stdout;
				} catch {
					throw new StoryError("UPLOAD_FAILED", "動画のサムネイルを生成できません");
				}
				check();
				await client.uploadVideo(uploadId, bytes, media.width, media.height, media.durationSeconds ?? 0, signal);
				await client.uploadPhoto(uploadId, thumbnail, media.width, media.height, "image/jpeg", signal, true);
				if ((media.durationSeconds ?? 0) >= 30) await delay(30000, undefined, { signal });
			} else
				await client.uploadPhoto(
					uploadId,
					bytes,
					media.width,
					media.height,
					media.mimeType,
					signal,
					useMobilePhotoUpload,
				);
			check();
			uploaded = true;
			uploadedMedia = media;
		},
		publish: async (account, audience = "all", caption = "", feedPost) => {
			check();
			if (!uploaded || publishAttempted)
				throw new StoryError("PUBLICATION_UNKNOWN", "未アップロードの公開・公開要求の再送を拒否しました");
			const current = await client.getAccount(signal);
			if (current.id !== account.id || current.username !== account.username)
				throw new StoryError("ACCOUNT_CHANGED", "投稿先アカウントが変わりました");
			publishAttempted = true;
			const { mediaId, commentId } = await client.publish(
				uploadId,
				account,
				audience,
				caption,
				signal,
				feedPost,
				uploadedMedia,
			);
			// 投稿時コメントの保存確認結果を台帳へ渡せるよう保持する。
			if (caption !== "") captionComment = { text: caption, commentId };
			return mediaId;
		},
		captionComment: () => captionComment,
		close: async () => {
			closed = true;
		},
	};
};

export const createHttpFollowers = async (
	client: InstagramHttpClient,
	signal: AbortSignal,
): Promise<FollowerClient> => {
	let closed = false;
	const check = () => {
		if (closed || signal.aborted) throw new FollowerError("INTERRUPTED", "フォロワー操作を中断しました");
	};
	return {
		getOwnProfileCounts: async () => {
			check();
			try {
				return await client.getOwnProfileCounts(signal);
			} catch (error) {
				throw mapFollowerError(error);
			}
		},
		listOwnFriendshipsPage: async (kind, maxId) => {
			check();
			try {
				return await client.listOwnFriendshipsPage(kind, maxId, signal);
			} catch (error) {
				throw mapFollowerError(error);
			}
		},
		close: async () => {
			closed = true;
		},
	};
};

const mapFollowerError = (error: unknown): never => {
	if (error instanceof FollowerError) throw error;
	if (error instanceof StoryError) {
		if (error.code === "FEED_SHARE_UNAVAILABLE")
			throw new FollowerError("SESSION_NOT_READY", "モバイルAPIで保存済みセッションを利用できません");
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
				throw new FollowerError(error.code, error.message);
			default:
				throw new FollowerError("CATALOG_STALE", error.message);
		}
	}
	throw new FollowerError("CATALOG_STALE", "フォロワー操作の結果を確認できません");
};

export const createHttpHighlights = async (
	client: InstagramHttpClient,
	signal: AbortSignal,
	waitForVisibility: (delayMs?: number) => Promise<void> = (delayMs = 2000) => delay(delayMs, undefined, { signal }),
): Promise<HighlightBrowser> => {
	let closed = false;
	let saveAttempted = false;
	const check = () => {
		if (closed || signal.aborted) throw new StoryError("INTERRUPTED", "ハイライト操作を中断しました");
	};
	return {
		list: async () => {
			check();
			return client.listHighlights(signal);
		},
		contents: async (highlight) => {
			check();
			return client.highlightItems(highlight.id, signal);
		},
		add: async (highlight, mediaId, account, beforeSave) => {
			check();
			const own = await client.listHighlights(signal);
			if (own.account.id !== account.id || own.account.username !== account.username)
				throw new StoryError("ACCOUNT_CHANGED", "投稿時のアカウントと一致しません");
			if (!own.highlights.some((item) => item.id === highlight.id && item.title === highlight.title))
				throw new StoryError("NOT_FOUND", "指定した既存ハイライトが見つかりません");
			const before = await client.highlightItems(highlight.id, signal);
			if (before.includes(mediaId)) return true;
			const current = await client.getAccount(signal);
			if (current.id !== account.id || current.username !== account.username)
				throw new StoryError("ACCOUNT_CHANGED", "登録前にアカウントが変わりました");
			if (saveAttempted) throw new StoryError("PUBLICATION_UNKNOWN", "ハイライト登録は再送しません");
			check();
			await beforeSave();
			check();
			saveAttempted = true;
			await client.addHighlightStory(highlight.id, mediaId, signal, highlight.title);
			// 保存要求は再送せず、反映遅延に備えて読み取りだけを段階的に最大4回行う。
			const delays = [2000, 4000, 8000];
			let details = "";
			for (let attempt = 0; attempt <= delays.length; attempt++) {
				if (attempt > 0) await waitForVisibility(delays[attempt - 1]);
				check();
				const after = await client.highlightItems(highlight.id, signal);
				const targetPresent = after.includes(mediaId);
				const missingCount = before.filter((id) => !after.includes(id)).length;
				const expectedCount = new Set([...before, mediaId]).size;
				if (targetPresent && missingCount === 0 && after.length === expectedCount) return false;
				details = `targetPresent=${targetPresent}, missingCount=${missingCount}, expectedCount=${expectedCount}, actualCount=${after.length}`;
			}
			throw new StoryError("PUBLICATION_UNKNOWN", `登録後の選択を確認できません。再登録しません (${details})`);
		},
		close: async () => {
			closed = true;
		},
	};
};

const mapNoteError = (error: unknown): never => {
	if (error instanceof NoteError) throw error;
	if (error instanceof StoryError) {
		if (error.code === "FEED_SHARE_UNAVAILABLE")
			throw new NoteError("SESSION_NOT_READY", "モバイルAPIで保存済みセッションを利用できません");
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
				throw new NoteError(error.code, error.message);
			default:
				throw new NoteError("CATALOG_STALE", error.message);
		}
	}
	throw new NoteError("CATALOG_STALE", "ノート操作の結果を確認できません");
};

export const createHttpNotes = async (client: InstagramHttpClient, signal: AbortSignal): Promise<NoteClient> => {
	let closed = false;
	let publishAttempted = false;
	const check = () => {
		if (closed || signal.aborted) throw new NoteError("INTERRUPTED", "ノート操作を中断しました");
	};
	return {
		getAccount: async () => {
			check();
			try {
				return await client.getMobileAccount(signal);
			} catch (error) {
				return mapNoteError(error);
			}
		},
		current: async () => {
			check();
			try {
				return await client.getOwnNote(signal);
			} catch (error) {
				return mapNoteError(error);
			}
		},
		searchMusic: async (query) => {
			check();
			try {
				return await client.searchNoteMusic(query, signal);
			} catch (error) {
				return mapNoteError(error);
			}
		},
		publish: async (account, input, beforePublish) => {
			check();
			if (publishAttempted) throw new NoteError("PUBLICATION_UNKNOWN", "ノート投稿は再送しません");
			publishAttempted = true;
			try {
				return await client.createNote(account, input, beforePublish, signal);
			} catch (error) {
				return mapNoteError(error);
			}
		},
		close: async () => {
			closed = true;
		},
	};
};

const feedCodes = new Set<string>([
	"INVALID_INPUT",
	"UNKNOWN_PROFILE",
	"SESSION_NOT_READY",
	"ACCOUNT_CHANGED",
	"MEDIA_NOT_ALLOWED",
	"MEDIA_INVALID",
	"UPLOAD_FAILED",
	"PUBLICATION_UNKNOWN",
	"INTERRUPTED",
	"STORAGE_UNAVAILABLE",
	"NOT_FOUND",
]);
const mapFeedError = (error: unknown, fallback: "UPLOAD_FAILED" | "PUBLICATION_UNKNOWN"): never => {
	if (error instanceof FeedPostError) throw error;
	if (error instanceof StoryError) {
		const code = error.code === "FEED_SHARE_UNAVAILABLE" ? "SESSION_NOT_READY" : error.code;
		throw new FeedPostError(
			feedCodes.has(code) ? (code as FeedPostError["code"]) : fallback,
			error.message,
			error.mediaId,
		);
	}
	throw new FeedPostError(fallback, "フィード投稿の結果を確認できません");
};

/** 写真1枚のフィード投稿。アップロードと公開要求はどちらも1回だけで、再送しない。 */
export const createHttpFeedPosts = async (
	client: InstagramHttpClient,
	signal: AbortSignal,
	observe?: (stage: "configure" | "info", raw: Record<string, unknown>) => void,
): Promise<FeedPostClient> => {
	const uploadId = `${Date.now()}${randomInt(1000, 10000)}`;
	let uploaded = false;
	let uploadAttempted = false;
	let publishAttempted = false;
	let closed = false;
	let uploadedMedia: StoryMedia | undefined;
	const check = () => {
		if (closed || signal.aborted) throw new FeedPostError("INTERRUPTED", "フィード投稿を中断しました");
	};
	return {
		getAccount: async () => {
			check();
			try {
				return await client.getMobileAccount(signal);
			} catch (error) {
				return mapFeedError(error, "UPLOAD_FAILED");
			}
		},
		upload: async (media) => {
			check();
			if (uploadAttempted) throw new FeedPostError("UPLOAD_FAILED", "素材のアップロードは再送しません");
			uploadAttempted = true;
			if (media.mimeType === "video/mp4") throw new FeedPostError("MEDIA_INVALID", "フィード投稿は画像のみ対応です");
			const bytes = await fs.readFile(media.assetPath);
			if (bytes.length !== media.size || createHash("sha256").update(bytes).digest("hex") !== media.sha256)
				throw new FeedPostError("MEDIA_INVALID", "検証済み素材が変更されました");
			try {
				await client.uploadFeedPhoto(uploadId, bytes, media.width, media.height, media.mimeType, signal);
			} catch (error) {
				return mapFeedError(error, "UPLOAD_FAILED");
			}
			check();
			uploaded = true;
			uploadedMedia = media;
		},
		publish: async (account, caption, music) => {
			check();
			if (!uploaded || publishAttempted || !uploadedMedia)
				throw new FeedPostError("PUBLICATION_UNKNOWN", "未アップロードの公開・公開要求の再送を拒否しました");
			try {
				const current = await client.getMobileAccount(signal);
				if (current.id !== account.id || current.username !== account.username)
					throw new FeedPostError("ACCOUNT_CHANGED", "投稿先アカウントが変わりました");
				publishAttempted = true;
				const { mediaId } = await client.configureFeedPhoto(
					uploadId,
					account,
					caption,
					uploadedMedia,
					music,
					signal,
					observe && ((stage, raw) => observe(stage, raw)),
				);
				await client.verifyFeedPost(
					mediaId,
					account,
					caption,
					music,
					signal,
					observe && ((stage, raw) => observe(stage, raw)),
				);
				return { mediaId };
			} catch (error) {
				// 公開要求を送る前の失敗はそのまま、送信後は常に結果不明として扱う。
				if (!publishAttempted) return mapFeedError(error, "PUBLICATION_UNKNOWN");
				return mapFeedError(error, "PUBLICATION_UNKNOWN");
			}
		},
		close: async () => {
			closed = true;
		},
	};
};
