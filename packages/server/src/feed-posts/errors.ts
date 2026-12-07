import type { FeedPostErrorCode } from "instagram-api-safe-contracts";

export class FeedPostError extends Error {
	constructor(
		readonly code: FeedPostErrorCode,
		message: string,
		readonly mediaId?: string,
	) {
		super(message);
		this.name = "FeedPostError";
	}
}

export const feedPostStatus = (code: FeedPostErrorCode): 400 | 403 | 404 | 409 | 413 | 503 => {
	switch (code) {
		case "FEED_POSTS_DISABLED":
		case "MEDIA_NOT_ALLOWED":
		case "MUSIC_UNVERIFIED":
			return 403;
		case "NOT_FOUND":
			return 404;
		case "IDEMPOTENCY_CONFLICT":
			return 409;
		case "MEDIA_TOO_LARGE":
			return 413;
		case "INVALID_INPUT":
		case "MEDIA_INVALID":
		case "UNKNOWN_PROFILE":
			return 400;
		default:
			return 503;
	}
};
