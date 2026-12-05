import type {
	CreateNoteInput,
	CurrentNoteResponse,
	NoteMusicSearchResult,
	StoryAccount,
} from "instagram-api-safe-contracts";
import { NoteError } from "./errors.js";

export type NoteClient = {
	getAccount: () => Promise<StoryAccount>;
	current: () => Promise<CurrentNoteResponse>;
	searchMusic: (query?: string) => Promise<NoteMusicSearchResult>;
	publish: (
		account: StoryAccount,
		input: CreateNoteInput,
		beforePublish: () => Promise<void>,
	) => Promise<{ noteId: string }>;
	close: () => Promise<void>;
};

export const createUnsupportedNoteClient = async (): Promise<NoteClient> => {
	const unavailable = () => {
		throw new NoteError("NOTES_UNAVAILABLE", "ノート機能はHTTPモード専用です");
	};
	return {
		getAccount: unavailable,
		current: unavailable,
		searchMusic: unavailable,
		publish: unavailable,
		close: async () => undefined,
	};
};
