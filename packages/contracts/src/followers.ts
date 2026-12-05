import { z } from "zod";
import { storyAccountSchema } from "./stories.js";

const numericId = z.string().regex(/^\d{1,80}$/);

// 公開情報の読み取りカタログとは分離した、自分のフォロワー/フォロー追跡契約。
export const followerRelationshipKindSchema = z.enum([
	"followers",
	"following",
	"mutual",
	"not_following_back",
	"fans",
]);

export const followerUserSchema = z.strictObject({
	id: numericId,
	username: z.string().min(1).max(64),
	fullName: z.string().max(300),
	isPrivate: z.boolean(),
	isVerified: z.boolean(),
});

export const followerCountsSchema = z.strictObject({
	reportedFollowerCount: z.number().int().nonnegative().nullable(),
	reportedFollowingCount: z.number().int().nonnegative().nullable(),
	fetchedFollowerCount: z.number().int().nonnegative(),
	fetchedFollowingCount: z.number().int().nonnegative(),
	countMismatch: z.boolean(),
});

export const followerRenamedUserSchema = z.strictObject({
	id: numericId,
	previousUsername: z.string().min(1).max(64),
	currentUsername: z.string().min(1).max(64),
	fullName: z.string().max(300),
});

export const followerUnfollowEntrySchema = z.strictObject({
	user: followerUserSchema,
	stillFollowing: z.boolean(),
});

export const followerDiffSummarySchema = z.strictObject({
	unfollowedByCount: z.number().int().nonnegative(),
	newFollowersCount: z.number().int().nonnegative(),
	unfollowedAccountsCount: z.number().int().nonnegative(),
	newFollowingCount: z.number().int().nonnegative(),
	renamedUsersCount: z.number().int().nonnegative(),
});

export const followerDiffSchema = z.strictObject({
	previousSnapshotId: z.string().uuid(),
	previousSyncedAt: z.string().datetime(),
	currentSnapshotId: z.string().uuid(),
	currentSyncedAt: z.string().datetime(),
	followerCountDelta: z.number().int(),
	followingCountDelta: z.number().int(),
	unfollowedBy: z.array(followerUnfollowEntrySchema),
	newFollowers: z.array(followerUserSchema),
	unfollowedAccounts: z.array(followerUserSchema),
	newFollowing: z.array(followerUserSchema),
	renamedUsers: z.array(followerRenamedUserSchema),
});

export const followerSnapshotSummarySchema = z.strictObject({
	id: z.string().uuid(),
	profile: z.string().min(1),
	account: storyAccountSchema,
	syncedAt: z.string().datetime(),
	counts: followerCountsSchema,
	complete: z.boolean(),
	diffSummary: followerDiffSummarySchema.nullable(),
});

export const followerSummaryResponseSchema = z.strictObject({
	profile: z.string().min(1),
	account: storyAccountSchema,
	latestSnapshot: followerSnapshotSummarySchema.nullable(),
	totalSnapshots: z.number().int().nonnegative(),
	latestDiff: followerDiffSchema.nullable(),
	mutualCount: z.number().int().nonnegative().nullable(),
	notFollowingBackCount: z.number().int().nonnegative().nullable(),
	fansCount: z.number().int().nonnegative().nullable(),
});

export const followerChangesResponseSchema = z.strictObject({
	profile: z.string().min(1),
	account: storyAccountSchema,
	totalEvents: z.number().int().nonnegative(),
	changes: z.array(followerDiffSchema),
});

export const followerUnfollowEventSchema = z.strictObject({
	snapshotId: z.string().uuid(),
	syncedAt: z.string().datetime(),
	previousSyncedAt: z.string().datetime(),
	user: followerUserSchema,
	stillFollowing: z.boolean(),
});

export const followerUnfollowersResponseSchema = z.strictObject({
	profile: z.string().min(1),
	account: storyAccountSchema,
	totalEvents: z.number().int().nonnegative(),
	events: z.array(followerUnfollowEventSchema),
});

export const followerRelationshipsResponseSchema = z.strictObject({
	profile: z.string().min(1),
	account: storyAccountSchema,
	snapshotId: z.string().uuid().nullable(),
	syncedAt: z.string().datetime().nullable(),
	kind: followerRelationshipKindSchema,
	total: z.number().int().nonnegative(),
	users: z.array(followerUserSchema),
});

export const syncFollowersInputSchema = z.strictObject({
	force: z.boolean().default(false),
});

export const followerErrorCodes = [
	"FOLLOWERS_DISABLED",
	"FOLLOWERS_UNAVAILABLE",
	"INVALID_INPUT",
	"UNKNOWN_PROFILE",
	"SESSION_NOT_READY",
	"ACCOUNT_CHANGED",
	"CATALOG_STALE",
	"INCOMPLETE_SYNC",
	"SYNC_TOO_SOON",
	"SYNC_IN_PROGRESS",
	"IDEMPOTENCY_CONFLICT",
	"INTERRUPTED",
	"STORAGE_UNAVAILABLE",
	"NOT_FOUND",
] as const;

export const followerSyncJobSchema = z.strictObject({
	id: z.string().uuid(),
	profile: z.string().min(1),
	state: z.enum(["queued", "syncing", "completed", "failed"]),
	account: storyAccountSchema.nullable(),
	snapshotId: z.string().uuid().nullable(),
	counts: followerCountsSchema.nullable(),
	diff: followerDiffSchema.nullable(),
	errorCode: z.enum(followerErrorCodes).nullable(),
	createdAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
});

export type FollowerRelationshipKind = z.infer<typeof followerRelationshipKindSchema>;
export type FollowerUser = z.infer<typeof followerUserSchema>;
export type FollowerCounts = z.infer<typeof followerCountsSchema>;
export type FollowerRenamedUser = z.infer<typeof followerRenamedUserSchema>;
export type FollowerUnfollowEntry = z.infer<typeof followerUnfollowEntrySchema>;
export type FollowerDiffSummary = z.infer<typeof followerDiffSummarySchema>;
export type FollowerDiff = z.infer<typeof followerDiffSchema>;
export type FollowerSnapshotSummary = z.infer<typeof followerSnapshotSummarySchema>;
export type FollowerSummaryResponse = z.infer<typeof followerSummaryResponseSchema>;
export type FollowerChangesResponse = z.infer<typeof followerChangesResponseSchema>;
export type FollowerUnfollowEvent = z.infer<typeof followerUnfollowEventSchema>;
export type FollowerUnfollowersResponse = z.infer<typeof followerUnfollowersResponseSchema>;
export type FollowerRelationshipsResponse = z.infer<typeof followerRelationshipsResponseSchema>;
export type SyncFollowersInput = z.infer<typeof syncFollowersInputSchema>;
export type FollowerErrorCode = (typeof followerErrorCodes)[number];
export type FollowerSyncJob = z.infer<typeof followerSyncJobSchema>;
