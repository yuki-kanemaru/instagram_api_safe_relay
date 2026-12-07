import type { InstagramSessionStatus } from "instagram-api-safe-request";
import { createUnsupportedFeedPostClient, type FeedPostClient } from "./feed-posts/client.js";
import { createUnsupportedFollowerClient, type FollowerClient } from "./followers/client.js";
import { createHighlightBrowser, type HighlightBrowser } from "./highlights/browser.js";
import { createUnsupportedNoteClient, type NoteClient } from "./notes/client.js";
import { createBrowserStoryPublisher, type StoryPublisher } from "./stories/browser.js";
import { StoryError } from "./stories/errors.js";
import type { RelayProfile } from "./types.js";

export type MediaSession = {
	getSessionStatus: () => Promise<Pick<InstagramSessionStatus, "state">>;
	createPublisher: (signal: AbortSignal) => Promise<StoryPublisher>;
	createHighlights: (signal: AbortSignal) => Promise<HighlightBrowser>;
	createNotes: (signal: AbortSignal) => Promise<NoteClient>;
	createFollowers: (signal: AbortSignal) => Promise<FollowerClient>;
	createFeedPosts?: (signal: AbortSignal) => Promise<FeedPostClient>;
};
export const mediaReady = (profile: RelayProfile): boolean =>
	profile.state === "ready" && Boolean(profile.runMediaExclusive || (profile.client && profile.runExclusive));

export const withMediaSession = <T>(
	profile: RelayProfile,
	task: (session: MediaSession) => Promise<T>,
	overrides: {
		publisher?: typeof createBrowserStoryPublisher | undefined;
		highlights?: typeof createHighlightBrowser | undefined;
		notes?: (() => Promise<NoteClient>) | undefined;
		followers?: (() => Promise<FollowerClient>) | undefined;
	} = {},
): Promise<T> => {
	if (profile.runMediaExclusive) return profile.runMediaExclusive(task);
	if (!profile.runExclusive) throw new StoryError("SESSION_NOT_READY", "プロファイルの実行キューがありません");
	return profile.runExclusive((client) =>
		task({
			getSessionStatus: client.getSessionStatus,
			createPublisher: (signal) => (overrides.publisher ?? createBrowserStoryPublisher)(client.page, signal),
			createHighlights: (signal) => (overrides.highlights ?? createHighlightBrowser)(client.page, signal),
			createNotes: () => (overrides.notes ?? createUnsupportedNoteClient)(),
			createFollowers: () => (overrides.followers ?? createUnsupportedFollowerClient)(),
			createFeedPosts: () => createUnsupportedFeedPostClient(),
		}),
	);
};
