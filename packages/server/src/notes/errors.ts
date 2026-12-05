import type { NoteErrorCode } from "instagram-api-safe-contracts";

export class NoteError extends Error {
	constructor(
		readonly code: NoteErrorCode,
		message: string,
	) {
		super(message);
		this.name = "NoteError";
	}
}

export const noteStatus = (code: NoteErrorCode): 400 | 403 | 404 | 409 | 503 => {
	switch (code) {
		case "NOTES_DISABLED":
			return 403;
		case "NOT_FOUND":
			return 404;
		case "IDEMPOTENCY_CONFLICT":
			return 409;
		case "INVALID_INPUT":
		case "UNKNOWN_PROFILE":
			return 400;
		default:
			return 503;
	}
};
