import type { FollowerUser, StoryAccount } from "instagram-api-safe-contracts";
import { FollowerError } from "./errors.js";

export type FollowerProfileCounts = {
	account: StoryAccount;
	followerCount: number | null;
	followingCount: number | null;
};

export type FollowerListPage = {
	users: FollowerUser[];
	nextMaxId: string | null;
	hasMore: boolean;
};

export type FollowerClient = {
	getOwnProfileCounts: () => Promise<FollowerProfileCounts>;
	listOwnFriendshipsPage: (kind: "followers" | "following", maxId: string | null) => Promise<FollowerListPage>;
	close: () => Promise<void>;
};

export const createUnsupportedFollowerClient = async (): Promise<FollowerClient> => ({
	getOwnProfileCounts: async () => {
		throw new FollowerError("FOLLOWERS_UNAVAILABLE", "フォロワー追跡はHTTPモードでのみ利用できます");
	},
	listOwnFriendshipsPage: async () => {
		throw new FollowerError("FOLLOWERS_UNAVAILABLE", "フォロワー追跡はHTTPモードでのみ利用できます");
	},
	close: async () => undefined,
});
