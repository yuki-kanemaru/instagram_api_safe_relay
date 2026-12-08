import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CreateNoteInput } from "instagram-api-safe-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createHttpNotes } from "../src/http/adapters.js";
import { InstagramHttpClient } from "../src/http/client.js";
import { NoteService } from "../src/notes/service.js";
import { NoteStore } from "../src/notes/store.js";
import type { RelayProfile } from "../src/types.js";

const token = "a".repeat(32);
const headers = {
	authorization: `Bearer ${token}`,
	host: "127.0.0.1:3000",
	"content-type": "application/json",
};

const tempDirs: string[] = [];
const makeTempDir = async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ig-notes-test-"));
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

const waitForJob = async (
	app: ReturnType<typeof createApp>,
	jobId: string,
	terminal = new Set(["published", "failed", "unknown"]),
) => {
	for (let index = 0; index < 40; index++) {
		const res = await app.request(`/v1/notes/${jobId}`, { headers });
		const body = (await res.json()) as { data: Record<string, unknown> };
		if (terminal.has(String(body.data.state))) return body.data;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error("ジョブが完了しませんでした");
};

describe("InstagramHttpClient ノート通信", () => {
	it("現在の自分のノート照会・音楽候補取得・音楽検索を正規化する", async () => {
		const dir = await makeTempDir();
		const sessionFile = await createSessionFile(dir);
		const calls: Array<{ url: string; body: string }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			const body = init?.body ? String(init.body) : "";
			calls.push({ url, body });
			if (url.includes("/api/v1/accounts/current_user/")) {
				return jsonResponse({ status: "ok", user: { pk: "1001", username: "tester" } });
			}
			if (url.includes("/graphql/query") && body.includes("InboxTrayRequest")) {
				return jsonResponse({
					data: {
						xdt_get_inbox_tray_items: {
							inbox_tray_items: [
								{
									inbox_tray_item_id: "9999",
									note_dict: {
										note_id: "9999",
										author_id: "2002",
										text: "other user",
										audience: 0,
										note_style: 0,
									},
								},
								{
									inbox_tray_item_id: "5555",
									note_dict: {
										note_id: "5555",
										author_id: "1001",
										text: "聴いてる",
										audience: 1,
										note_style: 1,
										created_at: 1700000000,
										note_response_info: {
											music_note_response_info: {
												music_info: {
													music_asset_info: {
														audio_asset_id: "777",
														audio_cluster_id: "888",
														title: "Night Song",
														display_artist: "Band A",
													},
													music_consumption_info: {
														audio_asset_start_time_in_ms: 15000,
														overlap_duration_in_ms: 30000,
													},
												},
											},
										},
									},
								},
							],
						},
					},
				});
			}
			if (url.includes("/api/v1/music/notes_audio_browser/")) {
				return jsonResponse({
					status: "ok",
					alacorn_session_id: "alacorn-1",
					items: [
						{
							playlist: {
								preview_items: [
									{
										track: {
											id: "111",
											audio_cluster_id: "222",
											title: "Track One",
											display_artist: "Artist One",
											duration_in_ms: 180000,
											highlight_start_times_in_ms: [12000],
											progressive_download_url: "https://secret.cdninstagram.com/signed.m4a",
										},
									},
								],
							},
						},
					],
				});
			}
			if (url.includes("/api/v1/music/audio_global_search/")) {
				return jsonResponse({
					status: "ok",
					alacorn_session_id: "alacorn-search",
					items: [
						{
							track: {
								audio_asset_id: "333",
								audio_cluster_id: "444",
								title: "Search Hit",
								display_artist: "Singer B",
								duration_in_ms: 210000,
								highlight_start_times_in_ms: [5000, 35000],
							},
						},
					],
				});
			}
			throw new Error(`Unexpected fetch: ${url}`);
		};

		const client = await InstagramHttpClient.open(sessionFile, {
			fetch: mockFetch,
			http: { minRequestGapMs: 0, jitterMs: 0 },
		});
		const controller = new AbortController();

		const own = await client.getOwnNote(controller.signal);
		expect(own.account).toEqual({ id: "1001", username: "tester" });
		expect(own.note?.id).toBe("5555");
		expect(own.note?.audience).toBe("close_friends");
		expect(own.note?.music).toEqual({
			audioAssetId: "777",
			audioClusterId: "888",
			title: "Night Song",
			artist: "Band A",
			startTimeMs: 15000,
			durationMs: 30000,
		});

		const browser = await client.searchNoteMusic(undefined, controller.signal);
		expect(browser.query).toBeNull();
		expect(browser.alacornSessionId).toBe("alacorn-1");
		expect(browser.tracks).toHaveLength(1);
		expect(browser.tracks[0]).toMatchObject({
			audioAssetId: "111",
			audioClusterId: "222",
			title: "Track One",
			artist: "Artist One",
			highlightStartTimesMs: [12000],
		});
		expect(JSON.stringify(browser)).not.toContain("secret.cdninstagram.com");

		const search = await client.searchNoteMusic("Search Hit", controller.signal);
		expect(search.query).toBe("Search Hit");
		expect(search.tracks[0]).toMatchObject({
			audioAssetId: "333",
			audioClusterId: "444",
			title: "Search Hit",
			artist: "Singer B",
		});
		expect(
			calls.some(
				(call) => call.url.includes("/api/v1/music/audio_global_search/") && call.url.includes("query=Search+Hit"),
			),
		).toBe(true);
		expect(calls.filter((call) => call.url.includes("/api/v1/accounts/current_user/"))).toHaveLength(1);
	});

	it("曲付きノート投稿でalacorn_session_idを補完し、応答不一致時はPUBLICATION_UNKNOWNを返す", async () => {
		const dir = await makeTempDir();
		const sessionFile = await createSessionFile(dir);
		let capturedVariables: Record<string, unknown> | undefined;
		let mismatch = false;
		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			const body = init?.body ? String(init.body) : "";
			if (url.includes("/api/v1/accounts/current_user/")) {
				return jsonResponse({ status: "ok", user: { pk: "1001", username: "tester" } });
			}
			if (url.includes("/api/v1/music/notes_audio_browser/")) {
				return jsonResponse({ status: "ok", alacorn_session_id: "auto-alacorn", items: [] });
			}
			if (url.includes("/graphql/query") && body.includes("CreateInboxTrayItemRequest")) {
				const params = new URLSearchParams(body);
				capturedVariables = JSON.parse(params.get("variables") ?? "{}") as Record<string, unknown>;
				return jsonResponse({
					data: {
						xdt_create_inbox_tray_item: {
							success: true,
							inbox_tray_item: {
								inbox_tray_item_id: "9001",
								note_dict: {
									note_id: "9001",
									author_id: mismatch ? "9999" : "1001",
									audience: 1,
									note_style: 1,
								},
							},
						},
					},
				});
			}
			throw new Error(`Unexpected fetch: ${url}`);
		};

		const client = await InstagramHttpClient.open(sessionFile, {
			fetch: mockFetch,
			http: { minRequestGapMs: 0, jitterMs: 0 },
		});
		const controller = new AbortController();
		let beforeCalled = 0;
		const input: CreateNoteInput = {
			text: "おすすめ",
			audience: "close_friends",
			music: {
				audioAssetId: "777",
				audioClusterId: "888",
				startTimeMs: 10000,
				durationMs: 30000,
			},
		};
		const created = await client.createNote(
			{ id: "1001", username: "tester" },
			input,
			async () => {
				beforeCalled++;
			},
			controller.signal,
		);
		expect(beforeCalled).toBe(1);
		expect(created.noteId).toBe("9001");
		const request = (capturedVariables?.request ?? {}) as Record<string, unknown>;
		const params = ((request.additional_params as Record<string, unknown>)?.note_create_params ?? {}) as Record<
			string,
			unknown
		>;
		const musicInfo = ((params.note_create_info as Record<string, unknown>)?.music_note_create_info ?? {}) as Record<
			string,
			unknown
		>;
		expect(request.audience).toBe(1);
		expect(params.note_style).toBe(1);
		expect(params.text).toBe("おすすめ");
		expect(musicInfo.audio_asset_id).toBe("777");
		expect(musicInfo.audio_cluster_id).toBe("888");
		expect(musicInfo.start_time).toBe(10000);
		expect(musicInfo.duration).toBe(30000);
		expect(musicInfo.alacorn_session_id).toBe("auto-alacorn");

		mismatch = true;
		await expect(
			client.createNote({ id: "1001", username: "tester" }, input, async () => undefined, controller.signal),
		).rejects.toMatchObject({ code: "PUBLICATION_UNKNOWN" });
	});
});

describe("NoteService / API ルート / 台帳永続化", () => {
	it("投稿・冪等性・本文非保存・送信後障害時のunknown・再起動後の重複防止を検証する", async () => {
		const dir = await makeTempDir();
		const sessionFile = await createSessionFile(dir);
		const storeDir = path.join(dir, "note_data");
		let publishCount = 0;
		let failAfterPublish = false;

		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			const body = init?.body ? String(init.body) : "";
			if (url.includes("/api/v1/accounts/current_user/")) {
				return jsonResponse({ status: "ok", user: { pk: "1001", username: "tester" } });
			}
			if (url.includes("/api/v1/music/notes_audio_browser/")) {
				return jsonResponse({ status: "ok", alacorn_session_id: "sess-1", items: [] });
			}
			if (url.includes("/graphql/query") && body.includes("CreateInboxTrayItemRequest")) {
				publishCount++;
				if (failAfterPublish) throw new Error("network dropped");
				const params = new URLSearchParams(body);
				const vars = JSON.parse(params.get("variables") ?? "{}") as {
					request: { audience: number; additional_params: { note_create_params: { note_style: number } } };
				};
				return jsonResponse({
					data: {
						xdt_create_inbox_tray_item: {
							success: true,
							inbox_tray_item: {
								inbox_tray_item_id: String(7000 + publishCount),
								note_dict: {
									note_id: String(7000 + publishCount),
									author_id: "1001",
									audience: vars.request.audience,
									note_style: vars.request.additional_params.note_create_params.note_style,
								},
							},
						},
					},
				});
			}
			throw new Error(`Unexpected fetch: ${url}`);
		};

		const httpClient = await InstagramHttpClient.open(sessionFile, {
			fetch: mockFetch,
			http: { minRequestGapMs: 0, jitterMs: 0 },
		});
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
					createNotes: (signal) => createHttpNotes(httpClient, signal),
				}),
		};

		const store = new NoteStore(storeDir);
		await store.open();
		const service = new NoteService({
			settings: { enabled: true, stateDir: storeDir, operationTimeoutMs: 30000 },
			profiles: [profile],
			store,
		});
		const app = createApp({ profiles: [profile], token, notes: service });

		// 認証拒否
		const unauth = await app.request("/v1/notes/current", { headers: { host: "127.0.0.1:3000" } });
		expect(unauth.status).toBe(401);

		// 不正入力拒否
		const bad = await app.request("/v1/notes", {
			method: "POST",
			headers: { ...headers, "idempotency-key": "key-bad" },
			body: JSON.stringify({ text: "" }),
		});
		expect(bad.status).toBe(400);

		// 曲付きノート投稿
		const secretText = "秘密のノート本文123";
		const postRes = await app.request("/v1/notes", {
			method: "POST",
			headers: { ...headers, "idempotency-key": "key-1" },
			body: JSON.stringify({
				text: secretText,
				audience: "close_friends",
				music: { audioAssetId: "123", audioClusterId: "456", startTimeMs: 5000, durationMs: 30000 },
			}),
		});
		expect(postRes.status).toBe(202);
		const created = ((await postRes.json()) as { data: { id: string } }).data;
		const finished = await waitForJob(app, created.id);
		expect(finished.state).toBe("published");
		expect(finished.noteId).toBe("7001");
		expect(finished.hasText).toBe(true);
		expect(finished.music).toEqual({
			audioAssetId: "123",
			audioClusterId: "456",
			startTimeMs: 5000,
			durationMs: 30000,
		});
		expect(JSON.stringify(finished)).not.toContain(secretText);

		// 台帳ファイルに本文が生保存されていないことを確認
		const ledgerFile = await fs.readFile(path.join(storeDir, "jobs", `${created.id}.json`), "utf8");
		expect(ledgerFile).not.toContain(secretText);

		// 同じキー＋同じ内容なら重複送信しない
		const dupRes = await app.request("/v1/notes", {
			method: "POST",
			headers: { ...headers, "idempotency-key": "key-1" },
			body: JSON.stringify({
				text: secretText,
				audience: "close_friends",
				music: { audioAssetId: "123", audioClusterId: "456", startTimeMs: 5000, durationMs: 30000 },
			}),
		});
		expect(dupRes.status).toBe(202);
		expect(publishCount).toBe(1);

		// 同じキー＋別内容は409
		const conflictRes = await app.request("/v1/notes", {
			method: "POST",
			headers: { ...headers, "idempotency-key": "key-1" },
			body: JSON.stringify({ text: "別の本文" }),
		});
		expect(conflictRes.status).toBe(409);

		// 送信直後に通信断が起きた場合はunknownになり再送されない
		failAfterPublish = true;
		const unknownRes = await app.request("/v1/notes", {
			method: "POST",
			headers: { ...headers, "idempotency-key": "key-2" },
			body: JSON.stringify({ text: "結果不明テスト" }),
		});
		const unknownId = ((await unknownRes.json()) as { data: { id: string } }).data.id;
		const unknownJob = await waitForJob(app, unknownId);
		expect(unknownJob.state).toBe("unknown");
		expect(unknownJob.errorCode).toBe("PUBLICATION_UNKNOWN");
		expect(publishCount).toBe(2);

		await service.close();

		// 再起動後の台帳読み込みと重複防止
		const reopened = new NoteStore(storeDir);
		await reopened.open();
		expect(reopened.get(created.id)?.job.state).toBe("published");
		expect(reopened.get(unknownId)?.job.state).toBe("unknown");
		await reopened.close();
	});

	it("無効化時は403を返し、ブラウザープロファイルではNOTES_UNAVAILABLEを返す", async () => {
		const dir = await makeTempDir();
		const profile: RelayProfile = { name: "account1", state: "ready" };
		const disabledApp = createApp({ profiles: [profile], token });
		const disabledRes = await disabledApp.request("/v1/notes/current", { headers });
		expect(disabledRes.status).toBe(403);

		const store = new NoteStore(path.join(dir, "note_data"));
		await store.open();
		const browserProfile: RelayProfile = {
			name: "account1",
			state: "ready",
			client: {} as RelayProfile["client"],
			runExclusive: async (task) =>
				task({
					getSessionStatus: async () => ({ state: "ready" }),
					page: {} as never,
				} as never),
		};
		const service = new NoteService({
			settings: { enabled: true, stateDir: path.join(dir, "note_data"), operationTimeoutMs: 30000 },
			profiles: [browserProfile],
			store,
		});
		const app = createApp({ profiles: [browserProfile], token, notes: service });
		const res = await app.request("/v1/notes/current", { headers });
		expect(res.status).toBe(503);
		const body = (await res.json()) as { error: { code: string } };
		expect(body.error.code).toBe("NOTES_UNAVAILABLE");
		await service.close();
	});
});
