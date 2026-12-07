import type { FeedMusic, StoryAccount } from "instagram-api-safe-contracts";
import type { StoryMedia } from "../stories/media.js";
import { FeedPostError } from "./errors.js";

/** フィード写真投稿の送信口。公開要求は1インスタンスにつき1回だけ許す。 */
export type FeedPostClient = {
	getAccount: () => Promise<StoryAccount>;
	upload: (media: StoryMedia) => Promise<void>;
	/** 公開要求と読み戻しを行い、確認できたメディアIDを返す。確認不能は mediaId 付きの PUBLICATION_UNKNOWN。 */
	publish: (account: StoryAccount, caption: string, music: FeedMusic | undefined) => Promise<{ mediaId: string }>;
	close: () => Promise<void>;
};

export const createUnsupportedFeedPostClient = async (): Promise<FeedPostClient> => {
	const unavailable = () => {
		throw new FeedPostError("SESSION_NOT_READY", "フィード投稿はHTTPモード専用です");
	};
	return {
		getAccount: unavailable,
		upload: unavailable,
		publish: unavailable,
		close: async () => undefined,
	};
};
