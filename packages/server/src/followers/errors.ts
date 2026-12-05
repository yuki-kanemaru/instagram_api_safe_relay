import type { FollowerErrorCode } from "instagram-api-safe-contracts";

export class FollowerError extends Error {
	readonly code: FollowerErrorCode;

	constructor(code: FollowerErrorCode, message: string) {
		super(message);
		this.name = "FollowerError";
		this.code = code;
	}
}

export type FollowerHttpStatus = 400 | 404 | 409 | 429 | 500 | 501 | 502 | 503;

const statusByCode: Record<FollowerErrorCode, FollowerHttpStatus> = {
	FOLLOWERS_DISABLED: 404,
	FOLLOWERS_UNAVAILABLE: 501,
	INVALID_INPUT: 400,
	UNKNOWN_PROFILE: 404,
	SESSION_NOT_READY: 503,
	ACCOUNT_CHANGED: 409,
	CATALOG_STALE: 502,
	INCOMPLETE_SYNC: 502,
	SYNC_TOO_SOON: 429,
	SYNC_IN_PROGRESS: 409,
	IDEMPOTENCY_CONFLICT: 409,
	INTERRUPTED: 500,
	STORAGE_UNAVAILABLE: 503,
	NOT_FOUND: 404,
};

export const followerStatus = (code: FollowerErrorCode): FollowerHttpStatus => statusByCode[code];
