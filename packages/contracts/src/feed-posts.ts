import { z } from "zod";

const numericId = z.string().regex(/^\d{1,80}$/);

/** フィード投稿に付ける曲。title・artistは表示専用で、照合には使わない。 */
export const feedMusicSchema = z.strictObject({
	audioAssetId: numericId,
	audioClusterId: numericId,
	startTimeMs: z.number().int().min(0).max(3_600_000).default(0),
	durationMs: z.number().int().min(5_000).max(90_000).default(30_000),
	browseSessionId: z.string().uuid().optional(),
	alacornSessionId: z.string().min(1).max(256).optional(),
	title: z.string().max(300).optional(),
	artist: z.string().max(300).optional(),
});

/** 写真1枚のフィード投稿。書き込み契約は公開情報の読み取りカタログとは分離する。 */
export const createFeedPostInputSchema = z.strictObject({
	filePath: z.string().min(1).max(4096),
	caption: z.string().max(2200).default(""),
	music: feedMusicSchema.optional(),
});

export const feedPostJobStates = ["queued", "uploading", "publishing", "published", "failed", "unknown"] as const;

export const feedPostErrorCodes = [
	"FEED_POSTS_DISABLED",
	"INVALID_INPUT",
	"UNKNOWN_PROFILE",
	"SESSION_NOT_READY",
	"MEDIA_NOT_ALLOWED",
	"MEDIA_INVALID",
	"MEDIA_TOO_LARGE",
	"MEDIA_PROBE_UNAVAILABLE",
	"IDEMPOTENCY_CONFLICT",
	"ACCOUNT_CHANGED",
	"UPLOAD_FAILED",
	"PUBLICATION_UNKNOWN",
	"MUSIC_UNAVAILABLE",
	"MUSIC_UNVERIFIED",
	"INTERRUPTED",
	"STORAGE_UNAVAILABLE",
	"NOT_FOUND",
] as const;

/** 台帳・応答に残す曲情報。ID・開始・長さのみで、表示名や検索セッションは含めない。 */
export const feedPostMusicRecordSchema = z.strictObject({
	audioAssetId: numericId,
	audioClusterId: numericId,
	startTimeMs: z.number().int().min(0).max(3_600_000),
	durationMs: z.number().int().min(5_000).max(90_000),
});

/** キャプション本文は含めない（文字数のみ）。 */
export const feedPostJobSchema = z.strictObject({
	id: z.string().uuid(),
	profile: z.string().min(1),
	status: z.enum(feedPostJobStates),
	mediaId: z.string().regex(/^\d+$/).optional(),
	code: z
		.string()
		.regex(/^[A-Za-z0-9]{1,32}$/)
		.optional(),
	music: feedPostMusicRecordSchema.optional(),
	captionLength: z.number().int().min(0).max(2200),
	error: z.enum(feedPostErrorCodes).optional(),
	detail: z.string().max(200).optional(),
	createdAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
});

export type FeedMusic = z.infer<typeof feedMusicSchema>;
export type CreateFeedPostInput = z.infer<typeof createFeedPostInputSchema>;
export type FeedPostErrorCode = (typeof feedPostErrorCodes)[number];
export type FeedPostJob = z.infer<typeof feedPostJobSchema>;
export type FeedPostMusicRecord = z.infer<typeof feedPostMusicRecordSchema>;
