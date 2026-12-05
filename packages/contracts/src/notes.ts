import { z } from "zod";
import { storyAccountSchema } from "./stories.js";

const numericId = z.string().regex(/^\d{1,80}$/);

// 公開情報の読み取りカタログとは分離した、自分のノート投稿・曲追加契約。
export const noteAudienceSchema = z.enum(["all", "close_friends"]);

export const noteMusicInputSchema = z.strictObject({
	audioAssetId: numericId,
	audioClusterId: numericId,
	startTimeMs: z.number().int().min(0).max(3_600_000).default(0),
	durationMs: z.number().int().min(1_000).max(60_000).default(30_000),
	browseSessionId: z.string().uuid().optional(),
	alacornSessionId: z.string().min(1).max(256).optional(),
});

export const createNoteInputSchema = z
	.strictObject({
		text: z.string().max(60).default(""),
		audience: noteAudienceSchema.default("all"),
		music: noteMusicInputSchema.optional(),
	})
	.superRefine((input, context) => {
		if (!input.music && input.text.trim().length === 0) {
			context.addIssue({
				code: "custom",
				path: ["text"],
				message: "曲を指定しない場合はノート本文が必要です",
			});
		}
	});

export const noteMusicTrackSchema = z.strictObject({
	audioAssetId: numericId,
	audioClusterId: numericId,
	title: z.string().max(300),
	artist: z.string().max(300),
	durationMs: z.number().int().nonnegative().nullable(),
	highlightStartTimesMs: z.array(z.number().int().nonnegative()).max(20),
	alacornSessionId: z.string().min(1).max(256).nullable(),
	browseSessionId: z.string().uuid().nullable(),
});

export const noteMusicSearchResultSchema = z.strictObject({
	account: storyAccountSchema,
	query: z.string().max(120).nullable(),
	alacornSessionId: z.string().min(1).max(256).nullable(),
	browseSessionId: z.string().uuid().nullable(),
	tracks: z.array(noteMusicTrackSchema).max(100),
});

export const noteMusicAttachmentSchema = z.strictObject({
	audioAssetId: numericId,
	audioClusterId: numericId,
	startTimeMs: z.number().int().min(0).max(3_600_000),
	durationMs: z.number().int().min(1_000).max(60_000),
});

export const currentNoteMusicSchema = z.strictObject({
	audioAssetId: numericId,
	audioClusterId: numericId,
	title: z.string().max(300).nullable(),
	artist: z.string().max(300).nullable(),
	startTimeMs: z.number().int().nonnegative().nullable(),
	durationMs: z.number().int().nonnegative().nullable(),
});

export const currentNoteSchema = z.strictObject({
	id: numericId,
	audience: noteAudienceSchema,
	noteStyle: z.number().int().nonnegative(),
	hasText: z.boolean(),
	text: z.string().max(200),
	createdAt: z.string().datetime().nullable(),
	expiresAt: z.string().datetime().nullable(),
	music: currentNoteMusicSchema.nullable(),
});

export const currentNoteResponseSchema = z.strictObject({
	account: storyAccountSchema,
	note: currentNoteSchema.nullable(),
});

export const noteErrorCodes = [
	"NOTES_DISABLED",
	"NOTES_UNAVAILABLE",
	"INVALID_INPUT",
	"UNKNOWN_PROFILE",
	"SESSION_NOT_READY",
	"ACCOUNT_CHANGED",
	"CATALOG_STALE",
	"IDEMPOTENCY_CONFLICT",
	"PUBLICATION_UNKNOWN",
	"INTERRUPTED",
	"STORAGE_UNAVAILABLE",
	"NOT_FOUND",
] as const;

export const noteJobSchema = z.strictObject({
	id: z.string().uuid(),
	profile: z.string().min(1),
	audience: noteAudienceSchema,
	hasText: z.boolean(),
	music: noteMusicAttachmentSchema.nullable(),
	state: z.enum(["queued", "publishing", "published", "failed", "unknown"]),
	account: storyAccountSchema.nullable(),
	noteId: numericId.nullable(),
	errorCode: z.enum(noteErrorCodes).nullable(),
	createdAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
});

export type NoteAudience = z.infer<typeof noteAudienceSchema>;
export type NoteMusicInput = z.infer<typeof noteMusicInputSchema>;
export type CreateNoteInput = z.infer<typeof createNoteInputSchema>;
export type NoteMusicTrack = z.infer<typeof noteMusicTrackSchema>;
export type NoteMusicSearchResult = z.infer<typeof noteMusicSearchResultSchema>;
export type NoteMusicAttachment = z.infer<typeof noteMusicAttachmentSchema>;
export type CurrentNoteMusic = z.infer<typeof currentNoteMusicSchema>;
export type CurrentNote = z.infer<typeof currentNoteSchema>;
export type CurrentNoteResponse = z.infer<typeof currentNoteResponseSchema>;
export type NoteErrorCode = (typeof noteErrorCodes)[number];
export type NoteJob = z.infer<typeof noteJobSchema>;
