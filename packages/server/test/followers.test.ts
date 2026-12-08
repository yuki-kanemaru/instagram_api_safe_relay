import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FollowerUser } from "instagram-api-safe-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createUnsupportedFollowerClient, type FollowerClient } from "../src/followers/client.js";
import { computeFollowerDiff, FollowerService } from "../src/followers/service.js";
import { FollowerStore } from "../src/followers/store.js";
import { createHttpFollowers } from "../src/http/adapters.js";
import { InstagramHttpClient } from "../src/http/client.js";
import type { RelayProfile } from "../src/types.js";
import { loadSettings } from "../src/utils/settings.js";

const token = "a".repeat(32);
const baseHeaders = {
	authorization: `Bearer ${token}`,
	host: "127.0.0.1:3000",
	"content-type": "application/json",
};

const tempDirs: string[] = [];
const makeTempDir = async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ig-followers-test-"));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

const createSessionFile = async (dir: string) => {
	const file = path.join(dir, "session.json");
	await fs.writeFile(
		file,
		JSON.stringify({
			version: 1,
			account: { id: "1001", username: "tester" },
			userAgent: "Mozilla/5.0",
			mobile: {
				uuid: "11111111-1111-4111-8111-111111111111",
				androidId: "android-0123456789abcdef",
			},
			cookies: [
				{ name: "sessionid", value: "sess", domain: ".instagram.com", path: "/", secure: true, expires: null },
				{ name: "csrftoken", value: "csrf", domain: ".instagram.com", path: "/", secure: true, expires: null },
				{ name: "ds_user_id", value: "1001", domain: ".instagram.com", path: "/", secure: true, expires: null },
				{ name: "mid", value: "midval", domain: ".instagram.com", path: "/", secure: true, expires: null },
			],
		}),
		{ mode: 0o600 },
	);
	return file;
};

const jsonResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const user = (id: string, username: string, fullName = username): FollowerUser => ({
	id,
	username,
	fullName,
	isPrivate: false,
	isVerified: false,
});

const waitForSyncJob = async (
	app: ReturnType<typeof createApp>,
	jobId: string,
	terminal = new Set(["completed", "failed"]),
) => {
	for (let index = 0; index < 60; index++) {
		const res = await app.request(`/v1/followers/sync-jobs/${jobId}`, { headers: baseHeaders });
		const body = (await res.json()) as { data: Record<string, unknown> };
		if (terminal.has(String(body.data.state))) return body.data;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("同期ジョブが完了しませんでした");
};

const makeHttpProfile = (name = "account1"): RelayProfile => {
	const profile: RelayProfile = {
		name,
		state: "ready",
		account: { id: "1001", username: "tester" },
	};
	profile.runMediaExclusive = async (task) =>
		task({
			getSessionStatus: async () => ({ state: "ready" }),
			createPublisher: async () => {
				throw new Error("unused");
			},
			createHighlights: async () => {
				throw new Error("unused");
			},
			createNotes: async () => {
				throw new Error("unused");
			},
			createFollowers: async () => createUnsupportedFollowerClient(),
		});
	return profile;
};

describe("InstagramHttpClient フォロワー通信", () => {
	it("モバイルusers/infoとfriendships一覧を正規化し、ページング情報を返す", async () => {
		const dir = await makeTempDir();
		const sessionFile = await createSessionFile(dir);
		const calls: string[] = [];
		const mockFetch: typeof fetch = async (input) => {
			const url = String(input);
			calls.push(url);
			if (url.includes("/api/v1/accounts/current_user/")) {
				return jsonResponse({ status: "ok", user: { pk: "1001", username: "tester" } });
			}
			if (url.includes("/api/v1/users/1001/info/")) {
				return jsonResponse({
					status: "ok",
					user: { pk: "1001", username: "tester", follower_count: 120, following_count: 85 },
				});
			}
			if (url.includes("/api/v1/friendships/1001/followers/")) {
				return jsonResponse({
					status: "ok",
					users: [
						{ pk: 2001, username: "alice", full_name: "Alice", is_private: true, is_verified: false },
						{ pk_id: "2002", username: "bob", full_name: "Bob", is_private: false, is_verified: true },
					],
					next_max_id: "cursor_2",
					has_more: true,
				});
			}
			if (url.includes("/api/v1/friendships/1001/following/")) {
				return jsonResponse({
					status: "ok",
					users: [{ id: "2001", username: "alice", full_name: "Alice" }],
					next_max_id: null,
					has_more: false,
				});
			}
			throw new Error(`unexpected url: ${url}`);
		};

		const client = await InstagramHttpClient.open(sessionFile, {
			fetch: mockFetch,
			http: { minRequestGapMs: 0, jitterMs: 0 },
		});
		const adapter = await createHttpFollowers(client, new AbortController().signal);
		try {
			const counts = await adapter.getOwnProfileCounts();
			expect(counts).toEqual({
				account: { id: "1001", username: "tester" },
				followerCount: 120,
				followingCount: 85,
			});

			const followersPage = await adapter.listOwnFriendshipsPage("followers", null);
			expect(followersPage).toEqual({
				users: [
					{ id: "2001", username: "alice", fullName: "Alice", isPrivate: true, isVerified: false },
					{ id: "2002", username: "bob", fullName: "Bob", isPrivate: false, isVerified: true },
				],
				nextMaxId: "cursor_2",
				hasMore: true,
			});
			expect(
				calls.some((url) =>
					url.includes("/api/v1/friendships/1001/followers/?count=50&search_surface=follow_list_page"),
				),
			).toBe(true);

			const followingPage = await adapter.listOwnFriendshipsPage("following", "cursor_prev");
			expect(followingPage.users).toHaveLength(1);
			expect(followingPage.hasMore).toBe(false);
			expect(calls.some((url) => url.includes("/api/v1/friendships/1001/following/?count=50&max_id=cursor_prev"))).toBe(
				true,
			);
		} finally {
			await adapter.close();
			client.close();
		}
	});

	it("users/infoでカウント欠落時はweb_profile_infoへフォールバックし、ID不一致はACCOUNT_CHANGEDで拒否する", async () => {
		const dir = await makeTempDir();
		const sessionFile = await createSessionFile(dir);
		const mockFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("/api/v1/accounts/current_user/")) {
				return jsonResponse({ status: "ok", user: { pk: "1001", username: "tester" } });
			}
			if (url.includes("/api/v1/users/1001/info/")) {
				return jsonResponse({ status: "ok", user: { pk: "1001", username: "tester" } });
			}
			if (url.includes("/api/v1/users/web_profile_info/?username=tester")) {
				return jsonResponse({
					status: "ok",
					data: {
						user: {
							id: "1001",
							edge_followed_by: { count: 42 },
							edge_follow: { count: 30 },
						},
					},
				});
			}
			throw new Error(`unexpected url: ${url}`);
		};

		const client = await InstagramHttpClient.open(sessionFile, {
			fetch: mockFetch,
			http: { minRequestGapMs: 0, jitterMs: 0 },
		});
		try {
			const counts = await client.getOwnProfileCounts(new AbortController().signal);
			expect(counts.followerCount).toBe(42);
			expect(counts.followingCount).toBe(30);
		} finally {
			client.close();
		}

		const mismatchClient = await InstagramHttpClient.open(sessionFile, {
			http: { minRequestGapMs: 0, jitterMs: 0 },
			fetch: async (input) => {
				const url = String(input);
				if (url.includes("/api/v1/accounts/current_user/")) {
					return jsonResponse({ status: "ok", user: { pk: "1001", username: "tester" } });
				}
				if (url.includes("/api/v1/users/1001/info/")) {
					return jsonResponse({ status: "ok", user: { pk: "9999", username: "other" } });
				}
				throw new Error(`unexpected url: ${url}`);
			},
		});
		try {
			await expect(mismatchClient.getOwnProfileCounts(new AbortController().signal)).rejects.toMatchObject({
				code: "ACCOUNT_CHANGED",
			});
		} finally {
			mismatchClient.close();
		}
	});

	it("不正なmaxIdと壊れたユーザー一覧要素を拒否する", async () => {
		const dir = await makeTempDir();
		const sessionFile = await createSessionFile(dir);
		const client = await InstagramHttpClient.open(sessionFile, {
			fetch: async () =>
				jsonResponse({
					status: "ok",
					users: [{ pk: "not-numeric", username: "" }],
					has_more: false,
				}),
		});
		try {
			await expect(
				client.listOwnFriendshipsPage("followers", "bad\ncursor", new AbortController().signal),
			).rejects.toMatchObject({ code: "INVALID_INPUT" });
			await expect(
				client.listOwnFriendshipsPage("followers", null, new AbortController().signal),
			).rejects.toMatchObject({ code: "CATALOG_STALE" });
		} finally {
			client.close();
		}
	});
});

describe("FollowerService / HTTP API", () => {
	it("無効時は404 FOLLOWERS_DISABLED、認証なしは401を返す", async () => {
		const profile = makeHttpProfile();
		const app = createApp({ profiles: [profile], token });

		const unauth = await app.request("/v1/followers/summary", { headers: { host: "127.0.0.1:3000" } });
		expect(unauth.status).toBe(401);

		const disabled = await app.request("/v1/followers/summary", { headers: baseHeaders });
		expect(disabled.status).toBe(404);
		expect(((await disabled.json()) as { error: { code: string } }).error.code).toBe("FOLLOWERS_DISABLED");
	});

	it("2回の同期でリムーブ・新規フォロワー・ユーザー名変更・片思い関係を正確に検出し再起動後も保持する", async () => {
		const dir = await makeTempDir();
		const store = await FollowerStore.open(dir);
		const profile = makeHttpProfile();
		let currentTime = new Date("2026-12-06T09:00:00.000Z");

		let syncRound = 0;
		const clientFactory = async (): Promise<FollowerClient> => {
			const round = ++syncRound;
			return {
				getOwnProfileCounts: async () => ({
					account: { id: "1001", username: "tester" },
					followerCount: round === 1 ? 3 : 2,
					followingCount: round === 1 ? 3 : 3,
				}),
				listOwnFriendshipsPage: async (kind, maxId) => {
					if (round === 1) {
						if (kind === "followers") {
							if (maxId === null) {
								return {
									users: [user("2001", "alice_old", "Alice"), user("2002", "bob", "Bob")],
									nextMaxId: "p2",
									hasMore: true,
								};
							}
							// ページ跨ぎ重複(bob)の排除も検証
							return {
								users: [user("2002", "bob", "Bob"), user("2003", "carol", "Carol")],
								nextMaxId: null,
								hasMore: false,
							};
						}
						return {
							users: [user("2001", "alice_old", "Alice"), user("2002", "bob", "Bob"), user("2004", "frank", "Frank")],
							nextMaxId: null,
							hasMore: false,
						};
					}
					// round 2:
					// - alice(2001): username を alice_new へ変更（リムーブ誤検知しない）
					// - bob(2002): フォロー解除、こちらはまだフォロー中 (stillFollowing: true)
					// - carol(2003): フォロー解除、こちらはフォローしていない (stillFollowing: false)
					// - dave(2005): 新規フォロワー
					// - frank(2004): 自分がフォロー解除、eve(2006) を新規フォロー
					if (kind === "followers") {
						return {
							users: [user("2001", "alice_new", "Alice"), user("2005", "dave", "Dave")],
							nextMaxId: null,
							hasMore: false,
						};
					}
					return {
						users: [user("2001", "alice_new", "Alice"), user("2002", "bob", "Bob"), user("2006", "eve", "Eve")],
						nextMaxId: null,
						hasMore: false,
					};
				},
				close: async () => undefined,
			};
		};

		const service = new FollowerService({
			settings: {
				enabled: true,
				stateDir: dir,
				operationTimeoutMs: 30_000,
				pageDelayMs: 0,
				maxPagesPerList: 10,
				minSyncIntervalSeconds: 300,
			},
			profiles: [profile],
			store,
			client: clientFactory,
			now: () => currentTime,
		});
		const app = createApp({ profiles: [profile], token, followers: service });

		// 1回目同期
		const key1 = randomUUID();
		const res1 = await app.request("/v1/followers/sync", {
			method: "POST",
			headers: { ...baseHeaders, "idempotency-key": key1 },
			body: "{}",
		});
		expect(res1.status).toBe(202);
		const job1Init = ((await res1.json()) as { data: { id: string } }).data;
		const job1 = await waitForSyncJob(app, job1Init.id);
		expect(job1.state).toBe("completed");
		expect(job1.diff).toBeNull();
		expect(job1.counts).toMatchObject({
			reportedFollowerCount: 3,
			reportedFollowingCount: 3,
			fetchedFollowerCount: 3,
			fetchedFollowingCount: 3,
			countMismatch: false,
		});

		// 同一 idempotency-key は同じジョブを返し、条件違いは 409
		const dup = await app.request("/v1/followers/sync", {
			method: "POST",
			headers: { ...baseHeaders, "idempotency-key": key1 },
			body: "{}",
		});
		expect(dup.status).toBe(202);
		expect(((await dup.json()) as { data: { id: string } }).data.id).toBe(job1Init.id);

		const conflict = await app.request("/v1/followers/sync", {
			method: "POST",
			headers: { ...baseHeaders, "idempotency-key": key1 },
			body: JSON.stringify({ force: true }),
		});
		expect(conflict.status).toBe(409);
		expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_CONFLICT");

		// クールダウン内の再同期は 429 SYNC_TOO_SOON
		currentTime = new Date("2026-12-06T09:02:00.000Z");
		const tooSoon = await app.request("/v1/followers/sync", {
			method: "POST",
			headers: { ...baseHeaders, "idempotency-key": randomUUID() },
			body: "{}",
		});
		expect(tooSoon.status).toBe(429);
		expect(((await tooSoon.json()) as { error: { code: string } }).error.code).toBe("SYNC_TOO_SOON");

		// force: true で 2回目同期
		const res2 = await app.request("/v1/followers/sync", {
			method: "POST",
			headers: { ...baseHeaders, "idempotency-key": randomUUID() },
			body: JSON.stringify({ force: true }),
		});
		expect(res2.status).toBe(202);
		const job2Init = ((await res2.json()) as { data: { id: string } }).data;
		const job2 = await waitForSyncJob(app, job2Init.id);
		expect(job2.state).toBe("completed");
		expect(job2.diff).toMatchObject({
			followerCountDelta: -1,
			followingCountDelta: 0,
			unfollowedBy: [
				{ user: { id: "2002", username: "bob" }, stillFollowing: true },
				{ user: { id: "2003", username: "carol" }, stillFollowing: false },
			],
			newFollowers: [{ id: "2005", username: "dave" }],
			unfollowedAccounts: [{ id: "2004", username: "frank" }],
			newFollowing: [{ id: "2006", username: "eve" }],
			renamedUsers: [{ id: "2001", previousUsername: "alice_old", currentUsername: "alice_new", fullName: "Alice" }],
		});

		// summary / unfollowers / changes / relationships の照会確認
		const summaryRes = await app.request("/v1/followers/summary", { headers: baseHeaders });
		expect(summaryRes.status).toBe(200);
		const summaryData = ((await summaryRes.json()) as { data: Record<string, unknown> }).data;
		expect(summaryData.totalSnapshots).toBe(2);
		expect(summaryData.mutualCount).toBe(1); // alice
		expect(summaryData.notFollowingBackCount).toBe(2); // bob, eve
		expect(summaryData.fansCount).toBe(1); // dave

		const unfollowersRes = await app.request("/v1/followers/unfollowers?limit=10", { headers: baseHeaders });
		expect(unfollowersRes.status).toBe(200);
		const unfollowersData = (
			(await unfollowersRes.json()) as {
				data: { totalEvents: number; events: Array<{ user: FollowerUser; stillFollowing: boolean }> };
			}
		).data;
		expect(unfollowersData.totalEvents).toBe(2);
		expect(unfollowersData.events.map((e) => [e.user.username, e.stillFollowing])).toEqual([
			["bob", true],
			["carol", false],
		]);

		const changesRes = await app.request("/v1/followers/changes?limit=5", { headers: baseHeaders });
		expect(changesRes.status).toBe(200);
		expect(((await changesRes.json()) as { data: { totalEvents: number } }).data.totalEvents).toBe(1);

		const notFollowingBackRes = await app.request(
			"/v1/followers/relationships?kind=not_following_back&limit=10&offset=0",
			{ headers: baseHeaders },
		);
		expect(notFollowingBackRes.status).toBe(200);
		const nfbData = ((await notFollowingBackRes.json()) as { data: { users: FollowerUser[] } }).data;
		expect(nfbData.users.map((u) => u.username)).toEqual(["bob", "eve"]);

		await service.close();

		// 再起動後（profile.account 未解決状態でも保存済み履歴を照会できること）
		const reopenedStore = await FollowerStore.open(dir);
		const offlineProfile: RelayProfile = { name: "account1", state: "session_not_ready" };
		const reopenedService = new FollowerService({
			settings: {
				enabled: true,
				stateDir: dir,
				operationTimeoutMs: 30_000,
				pageDelayMs: 0,
				maxPagesPerList: 10,
				minSyncIntervalSeconds: 300,
			},
			profiles: [offlineProfile],
			store: reopenedStore,
		});
		const reopenedApp = createApp({ profiles: [offlineProfile], token, followers: reopenedService });
		const persistedUnfollowers = await reopenedApp.request("/v1/followers/unfollowers", { headers: baseHeaders });
		expect(persistedUnfollowers.status).toBe(200);
		expect(((await persistedUnfollowers.json()) as { data: { totalEvents: number } }).data.totalEvents).toBe(2);
		await reopenedService.close();
	});

	it("不完全同期（件数大幅欠落・ページ上限超過・カーソル重複）ではベースラインを破壊しない", async () => {
		const dir = await makeTempDir();
		const store = await FollowerStore.open(dir);
		const profile = makeHttpProfile();
		let mode: "baseline" | "truncated_count" | "page_limit" | "duplicate_cursor" = "baseline";

		const baselineFollowers = Array.from({ length: 60 }, (_, idx) => user(String(3000 + idx), `u${idx}`));
		const service = new FollowerService({
			settings: {
				enabled: true,
				stateDir: dir,
				operationTimeoutMs: 30_000,
				pageDelayMs: 0,
				maxPagesPerList: 2,
				minSyncIntervalSeconds: 0,
			},
			profiles: [profile],
			store,
			client: async () => ({
				getOwnProfileCounts: async () => ({
					account: { id: "1001", username: "tester" },
					followerCount: 60,
					followingCount: 1,
				}),
				listOwnFriendshipsPage: async (kind, maxId) => {
					if (kind === "following") return { users: [user("4000", "f0")], nextMaxId: null, hasMore: false };
					if (mode === "baseline") {
						return { users: baselineFollowers, nextMaxId: null, hasMore: false };
					}
					if (mode === "truncated_count") {
						// 報告60人なのに10人しか返らない → 部分返却とみなしベースライン保護
						return { users: baselineFollowers.slice(0, 10), nextMaxId: null, hasMore: false };
					}
					if (mode === "page_limit") {
						return { users: [user("3000", "u0")], nextMaxId: `next_${maxId ?? "0"}`, hasMore: true };
					}
					// duplicate_cursor
					return { users: [user("3000", "u0")], nextMaxId: "same_cursor", hasMore: true };
				},
				close: async () => undefined,
			}),
		});
		const app = createApp({ profiles: [profile], token, followers: service });

		const runSync = async () => {
			const res = await app.request("/v1/followers/sync", {
				method: "POST",
				headers: { ...baseHeaders, "idempotency-key": randomUUID() },
				body: "{}",
			});
			const init = ((await res.json()) as { data: { id: string } }).data;
			return waitForSyncJob(app, init.id);
		};

		const first = await runSync();
		expect(first.state).toBe("completed");

		for (const nextMode of ["truncated_count", "page_limit", "duplicate_cursor"] as const) {
			mode = nextMode;
			const failed = await runSync();
			expect(failed.state).toBe("failed");
			expect(failed.errorCode).toBe("INCOMPLETE_SYNC");
		}

		// ベースラインは1回目（60人・差分0件）のまま守られていること
		const summary = service.getSummary("account1");
		expect(summary.totalSnapshots).toBe(1);
		expect(summary.latestSnapshot?.counts.fetchedFollowerCount).toBe(60);
		expect(service.getUnfollowers("account1").totalEvents).toBe(0);

		await service.close();
	});

	it("再起動時にqueued/syncingの中断ジョブをfailed(INTERRUPTED)へ自動補正し、ブラウザモードはFOLLOWERS_UNAVAILABLEになる", async () => {
		const dir = await makeTempDir();
		const store = await FollowerStore.open(dir);
		const stuckJobId = randomUUID();
		await store.saveJob({
			job: {
				id: stuckJobId,
				profile: "account1",
				state: "syncing",
				account: { id: "1001", username: "tester" },
				snapshotId: null,
				counts: null,
				diff: null,
				errorCode: null,
				createdAt: "2026-12-06T08:00:00.000Z",
				updatedAt: "2026-12-06T08:00:00.000Z",
			},
			idempotencyKey: randomUUID(),
			requestHash: "a".repeat(64),
		});
		await store.close();

		const reopened = await FollowerStore.open(dir);
		expect(reopened.getJob("account1", stuckJobId)).toMatchObject({
			state: "failed",
			errorCode: "INTERRUPTED",
		});

		const profile = makeHttpProfile();
		const service = new FollowerService({
			settings: {
				enabled: true,
				stateDir: dir,
				operationTimeoutMs: 30_000,
				pageDelayMs: 0,
				maxPagesPerList: 10,
				minSyncIntervalSeconds: 0,
			},
			profiles: [profile],
			store: reopened,
		});
		const app = createApp({ profiles: [profile], token, followers: service });
		const res = await app.request("/v1/followers/sync", {
			method: "POST",
			headers: { ...baseHeaders, "idempotency-key": randomUUID() },
			body: "{}",
		});
		const jobId = ((await res.json()) as { data: { id: string } }).data.id;
		const finished = await waitForSyncJob(app, jobId);
		expect(finished.state).toBe("failed");
		expect(finished.errorCode).toBe("FOLLOWERS_UNAVAILABLE");

		await service.close();
	});

	it("computeFollowerDiffがID基準で差分計算でき、settingsスキーマがfollowersを検証する", () => {
		const prev = {
			version: 1 as const,
			snapshot: {
				id: randomUUID(),
				profile: "account1",
				account: { id: "1001", username: "tester" },
				syncedAt: "2026-12-06T08:00:00.000Z",
				counts: {
					reportedFollowerCount: 1,
					reportedFollowingCount: 1,
					fetchedFollowerCount: 1,
					fetchedFollowingCount: 1,
					countMismatch: false,
				},
				complete: true,
				diffSummary: null,
			},
			followers: [user("10", "old_name")],
			following: [user("10", "old_name")],
		};
		const curr = {
			...prev,
			snapshot: { ...prev.snapshot, id: randomUUID(), syncedAt: "2026-12-06T09:00:00.000Z" },
			followers: [user("10", "new_name")],
			following: [user("10", "new_name")],
		};
		const diff = computeFollowerDiff(prev, curr);
		expect(diff.unfollowedBy).toEqual([]);
		expect(diff.newFollowers).toEqual([]);
		expect(diff.renamedUsers).toEqual([
			{ id: "10", previousUsername: "old_name", currentUsername: "new_name", fullName: "new_name" },
		]);

		const parsed = loadSettings({
			profiles: [{ name: "account1", browser: { type: "http", sessionFile: "./private_sessions/a.json" } }],
		});
		expect(parsed.followers).toEqual({
			enabled: false,
			stateDir: "./follower_data",
			operationTimeoutMs: 180_000,
			pageDelayMs: 2_500,
			maxPagesPerList: 60,
			minSyncIntervalSeconds: 1_800,
		});
		expect(parsed.http).toMatchObject({
			accountCheckMode: "mobile",
			startupVerifyMode: "selected_only",
			accountVerifyCacheMs: 300_000,
			minRequestGapMs: 1_000,
			jitterMs: 1_200,
			maxRequestsPerMinute: 20,
			cooldownMinutes: 30,
			locale: "ja_JP",
			country: "JP",
			timezoneOffsetSeconds: 32_400,
		});
		expect(() =>
			loadSettings({
				followers: { enabled: true, maxPagesPerList: 0 },
				profiles: [{ name: "account1", browser: { type: "http", sessionFile: "./private_sessions/a.json" } }],
			}),
		).toThrow();
	});

	it("ページング待機にジッターと5ページごとの小休止を加える", async () => {
		const dir = await makeTempDir();
		const store = await FollowerStore.open(dir);
		const profile: RelayProfile = {
			name: "account1",
			state: "ready",
			account: { id: "1001", username: "tester" },
			runMediaExclusive: async (task) =>
				task({
					getSessionStatus: async () => ({ state: "ready" }),
					createPublisher: async () => {
						throw new Error("unused");
					},
					createHighlights: async () => {
						throw new Error("unused");
					},
					createNotes: async () => {
						throw new Error("unused");
					},
					createFollowers: async () => {
						throw new Error("unused");
					},
				}),
		};
		const delays: number[] = [];
		let followerPage = 0;
		const service = new FollowerService({
			settings: {
				enabled: true,
				stateDir: dir,
				operationTimeoutMs: 60_000,
				pageDelayMs: 1_000,
				maxPagesPerList: 10,
				minSyncIntervalSeconds: 0,
			},
			profiles: [profile],
			store,
			random: () => 0.5,
			wait: async (ms) => {
				delays.push(ms);
			},
			client: async () => ({
				getOwnProfileCounts: async () => ({
					account: { id: "1001", username: "tester" },
					followerCount: 6,
					followingCount: 1,
				}),
				listOwnFriendshipsPage: async (kind) => {
					if (kind === "following") {
						return {
							users: [{ id: "3001", username: "f1", fullName: "f1", isPrivate: false, isVerified: false }],
							nextMaxId: null,
							hasMore: false,
						};
					}
					followerPage += 1;
					const hasMore = followerPage < 6;
					return {
						users: [
							{
								id: String(2000 + followerPage),
								username: `u${followerPage}`,
								fullName: `u${followerPage}`,
								isPrivate: false,
								isVerified: false,
							},
						],
						nextMaxId: hasMore ? `c${followerPage}` : null,
						hasMore,
					};
				},
				close: async () => undefined,
			}),
		});
		try {
			const job = await service.startSync("account1", randomUUID(), {});
			for (let i = 0; i < 40; i++) {
				const current = service.getJob("account1", job.id);
				if (current.state === "completed") break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(service.getJob("account1", job.id).state).toBe("completed");
			// 6ページ取得なので5回の待機。1〜4回目は 1000*(1+0.5*0.8)=1400ms、5回目(pages=5)は +4500ms = 5900ms
			expect(delays).toEqual([1400, 1400, 1400, 1400, 5900]);
		} finally {
			await service.close();
		}
	});
});
