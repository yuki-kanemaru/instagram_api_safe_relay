import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstagramHttpClient } from "../src/http/client.js";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});
const account = { id: "123", username: "owner" };
const fixture = async (responses: Response[], options: { invalidPermissions?: boolean } = {}) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ig-http-"));
	directories.push(directory);
	const file = path.join(directory, "session.json");
	await fs.writeFile(
		file,
		JSON.stringify({
			version: 1,
			account,
			userAgent: "test",
			cookies: [
				{ name: "sessionid", value: "SECRET", domain: ".instagram.com", path: "/", secure: true, expires: null },
				{ name: "csrftoken", value: "CSRF_SECRET", domain: ".instagram.com", path: "/", secure: true, expires: null },
				{ name: "ds_user_id", value: "123", domain: ".instagram.com", path: "/", secure: true, expires: null },
			],
		}),
		{ mode: options.invalidPermissions ? 0o644 : 0o600 },
	);
	const fetcher = vi.fn<typeof fetch>(async () => {
		const response = responses.shift();
		if (!response) throw new Error("予期しない通信");
		return response;
	});
	const onSessionError = vi.fn();
	return {
		file,
		fetcher,
		onSessionError,
		open: (
			override: {
				http?: Parameters<typeof InstagramHttpClient.open>[1] extends { http?: infer H } ? H : never;
				now?: () => number;
				random?: () => number;
				sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
			} = {},
		) =>
			InstagramHttpClient.open(file, {
				fetch: fetcher,
				onSessionError,
				...override,
				http: { minRequestGapMs: 0, jitterMs: 0, ...override.http },
			}),
	};
};
const ok = (body: object) =>
	new Response(JSON.stringify({ status: "ok", ...body }), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
const signal = () => new AbortController().signal;

describe("ブラウザーを使わない固定HTTP通信", () => {
	it("実ログインアカウントを読み取り、認証を固定ホストだけに送る", async () => {
		const f = await fixture([ok({ user: { pk: "123", username: "owner" } })]);
		const client = await f.open();
		expect(await client.getAccount(signal())).toEqual(account);
		expect(f.fetcher).toHaveBeenCalledExactlyOnceWith(
			"https://i.instagram.com/api/v1/accounts/current_user/?edit=true",
			expect.objectContaining({ method: "GET", redirect: "manual" }),
		);
		const web = await fixture([ok({ form_data: { username: "owner", email: "PRIVATE" } })]);
		const webClient = await web.open({ http: { accountCheckMode: "web" } });
		expect(await webClient.getAccount(signal())).toEqual(account);
		expect(web.fetcher).toHaveBeenCalledExactlyOnceWith(
			"https://www.instagram.com/api/v1/accounts/edit/web_form_data/",
			expect.objectContaining({ method: "GET", redirect: "manual" }),
		);
	});
	it("権限が広いセッションファイル・リンクを拒否する", async () => {
		if (process.platform === "win32") return;
		const f = await fixture([], { invalidPermissions: true });
		await expect(f.open()).rejects.toMatchObject({ code: "SESSION_NOT_READY" });
		await fs.chmod(f.file, 0o600);
		const link = path.join(path.dirname(f.file), "link.json");
		await fs.symlink(f.file, link);
		await expect(InstagramHttpClient.open(link)).rejects.toMatchObject({ code: "SESSION_NOT_READY" });
	});
	it("別アカウント・失効・challenge・制限では停止し、認証値や本文を例外に含めない", async () => {
		for (const response of [
			ok({ user: { pk: "123", username: "other" } }),
			new Response("SECRET", { status: 302, headers: { Location: "https://example.com/" } }),
			ok({ challenge: { token: "SECRET" } }),
			new Response("SECRET", { status: 429 }),
		]) {
			const f = await fixture([response]);
			const client = await f.open();
			await expect(client.getAccount(signal())).rejects.toThrow(/一致しません|リダイレクト|追加認証|利用制限/);
			expect(f.fetcher).toHaveBeenCalledTimes(1);
		}
	});
	it("Cookie更新を権限600で保存し、次の読み取りで利用する", async () => {
		const updated = ok({ form_data: { username: "owner" } });
		updated.headers.append("Set-Cookie", "csrftoken=ROTATED; Path=/; Secure; HttpOnly");
		const f = await fixture([updated, ok({ form_data: { username: "owner" } })]);
		const client = await f.open({ http: { accountCheckMode: "web", accountVerifyCacheMs: 0 } });
		await client.getAccount(signal());
		await client.getAccount(signal());
		expect(
			JSON.parse(await fs.readFile(f.file, "utf8")).cookies.find((c: { name: string }) => c.name === "csrftoken").value,
		).toBe("ROTATED");
		if (process.platform !== "win32") expect((await fs.stat(f.file)).mode & 0o777).toBe(0o600);
		expect(f.fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({ "X-CSRFToken": "ROTATED" });
	});
	it("親しい友達・文面・アカウントが一致した公開応答だけを成功にする", async () => {
		const f = await fixture([
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ media: { pk: "999", user: { pk: "123" }, audience: "besties", caption: { text: "文面" } } }),
			ok({
				comments: [{ pk: "777", media_id: "999", user: { pk: "123" }, text: "文面", is_created_by_media_owner: true }],
				has_more_comments: false,
			}),
		]);
		const client = await f.open();
		const metadata = { mimeType: "video/mp4" as const, width: 720, height: 1280, durationSeconds: 60 };
		expect(
			await client.publish("1234567890123", account, "close_friends", "文面", signal(), undefined, metadata),
		).toEqual({
			mediaId: "999",
			commentId: "777",
		});
		const body = f.fetcher.mock.calls[1]?.[1]?.body as URLSearchParams;
		const payload = JSON.parse((body.get("signed_body") ?? "").replace(/^SIGNATURE\./, ""));
		expect(payload.audience).toBe("besties");
		expect(payload.caption).toBe("");
		expect(payload.comment_as_caption).toBe("文面");
		expect(payload.use_comment_as_caption_type).toBe("true");
		expect(payload.story_captions).toBeUndefined();
		expect(payload.extra).toEqual({ source_width: 720, source_height: 1280 });
		expect(payload.clips[0].length).toBe(60);
		expect(f.fetcher.mock.calls[1]?.[0]).toBe("https://i.instagram.com/api/v1/media/configure_to_story/?video=1");
		expect(payload.share_to_facebook).toBe("");
	});
	it("公開応答で省略された投稿時コメントを同じメディアの読み戻しで確認する", async () => {
		for (const owner of ["123", "456"]) {
			const media = { pk: "999", user: { pk: "123" }, audience: "besties" };
			const f = await fixture([
				ok({ user: { pk: "123", username: "owner" } }),
				ok({ media }),
				ok({
					comments: [
						{ pk: "777", media_id: "999", user: { pk: owner }, text: "文面", is_created_by_media_owner: true },
					],
					has_more_comments: false,
				}),
			]);
			const result = (await f.open()).publish("1234567890123", account, "close_friends", "文面", signal(), undefined, {
				mimeType: "image/jpeg",
				width: 1080,
				height: 1920,
				durationSeconds: null,
			});
			if (owner === "123") await expect(result).resolves.toEqual({ mediaId: "999", commentId: "777" });
			else await expect(result).rejects.toMatchObject({ code: "PUBLICATION_UNKNOWN", mediaId: "999" });
			expect(f.fetcher.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
			expect(f.fetcher.mock.calls[2]?.[0]).toBe(
				"https://i.instagram.com/api/v1/media/story_comment/fetch/?media_id=999_123",
			);
		}
	});
	it("文面なしの動画もモバイル形式で実寸・尺・親しい友達を送り、コメントを追加しない", async () => {
		const f = await fixture([
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ media: { pk: "999", user: { pk: "123" }, audience: "besties" } }),
		]);
		const metadata = { mimeType: "video/mp4" as const, width: 720, height: 1280, durationSeconds: 15.066667 };
		expect(
			await (await f.open()).publish("1234567890123", account, "close_friends", "", signal(), undefined, metadata),
		).toEqual({ mediaId: "999", commentId: null });
		const call = f.fetcher.mock.calls[1];
		expect(call?.[0]).toBe("https://i.instagram.com/api/v1/media/configure_to_story/?video=1");
		const body = call?.[1]?.body as URLSearchParams;
		const payload = JSON.parse((body.get("signed_body") ?? "").replace(/^SIGNATURE\./, ""));
		expect(payload).toMatchObject({
			audience: "besties",
			caption: "",
			original_media_type: "video",
			length: 15.066667,
			extra: { source_width: 720, source_height: 1280 },
		});
		expect(payload.comment_as_caption).toBeUndefined();
		expect(payload.use_comment_as_caption_type).toBeUndefined();
		expect(f.fetcher.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
	});
	it("限定公開の根拠・文面が欠けた結果やタイムアウトを再送しない", async () => {
		for (const media of [
			{ pk: "999", user: { pk: "123" } },
			{ pk: "999", user: { pk: "123" }, audience: "besties", caption: { text: "別" } },
			{ pk: "999", user: { pk: "456" }, audience: "besties", caption: { text: "文面" } },
		]) {
			const f = await fixture([ok({ user: { pk: "123", username: "owner" } }), ok({ media }), ok({ items: [media] })]);
			const client = await f.open();
			await expect(
				client.publish("1234567890123", account, "close_friends", "文面", signal(), undefined, {
					mimeType: "image/jpeg",
					width: 1080,
					height: 1920,
					durationSeconds: null,
				}),
			).rejects.toMatchObject({
				code: "PUBLICATION_UNKNOWN",
				mediaId: "999",
			});
			expect(f.fetcher.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
		}
		const f = await fixture([]);
		const client = await f.open();
		await expect(client.publish("1234567890123", account, "all", "", signal())).rejects.toMatchObject({
			code: "CATALOG_STALE",
		});
		expect(f.fetcher).toHaveBeenCalledTimes(1);
	});
	it("大きな数値IDを丸めず、モバイルAPIでハイライトを照合する", async () => {
		const f = await fixture([
			ok({ user: { pk: "123", username: "owner" } }),
			new Response(
				'{"status":"ok","tray":[{"id":"highlight:17999999999999999","title":"保存先","user":{"pk":"123"}}]}',
			),
			new Response(
				'{"status":"ok","reels":{"highlight:17999999999999999":{"id":"highlight:17999999999999999","user":{"pk":123},"items":[{"pk":39999999999999999}]}}}',
			),
			new Response(
				'{"status":"ok","reels_media":[{"id":"highlight:17999999999999999","user":{"pk":"123"},"items":[{"pk":"39999999999999998","user":{"pk":"123"}}]}]}',
			),
		]);
		const client = await f.open({ http: { postPublishHighlightDelayMs: 0 } });
		expect((await client.listHighlights(signal())).highlights).toEqual([{ id: "17999999999999999", title: "保存先" }]);
		expect(await client.highlightItems("17999999999999999", signal())).toEqual(["39999999999999999"]);
		expect(await client.highlightItems("17999999999999999", signal())).toEqual(["39999999999999998"]);
		await expect(client.highlightItems("../../other", signal())).rejects.toMatchObject({ code: "INVALID_INPUT" });
		expect(f.fetcher.mock.calls.map((call) => String(call[0]))).toEqual([
			"https://i.instagram.com/api/v1/accounts/current_user/?edit=true",
			"https://i.instagram.com/api/v1/highlights/123/highlights_tray/",
			"https://i.instagram.com/api/v1/feed/reels_media/?reel_ids=highlight%3A17999999999999999",
			"https://i.instagram.com/api/v1/feed/reels_media/?reel_ids=highlight%3A17999999999999999",
		]);
	});
	it("ハイライトの所有者・IDが一致しなければCATALOG_STALEにする", async () => {
		const bad = [
			{ tray: [{ id: "highlight:1", title: "a", user: { pk: "999" } }] },
			{ tray: [{ id: "bad", title: "a", user: { pk: "123" } }] },
			{ tray: [{ id: "highlight:1", title: 5, user: { pk: "123" } }] },
		];
		for (const body of bad) {
			const f = await fixture([ok({ user: { pk: "123", username: "owner" } }), ok(body)]);
			const client = await f.open({ http: { postPublishHighlightDelayMs: 0 } });
			await expect(client.listHighlights(signal())).rejects.toMatchObject({ code: "CATALOG_STALE" });
		}
		const items = [
			{ reels: { "highlight:1": { id: "highlight:1", user: { pk: "999" }, items: [] } } },
			{ reels: { "highlight:2": { id: "highlight:2", user: { pk: "123" }, items: [] } } },
			{ reels: { "highlight:1": { id: "highlight:1", user: { pk: "123" } } } },
			{ reels: { "highlight:1": { id: "highlight:1", user: { pk: "123" }, items: [{ pk: "5", user: { pk: "9" } }] } } },
		];
		for (const body of items) {
			const f = await fixture([ok(body)]);
			const client = await f.open({ http: { postPublishHighlightDelayMs: 0 } });
			await expect(client.highlightItems("1", signal())).rejects.toMatchObject({ code: "CATALOG_STALE" });
		}
	});
	it("ハイライト一覧を短時間キャッシュし、addHighlightStory後に無効化する", async () => {
		const tray = () => ok({ tray: [{ id: "highlight:1", title: "保存先", user: { pk: "123" } }] });
		const f = await fixture([ok({ user: { pk: "123", username: "owner" } }), tray(), ok({}), tray()]);
		let now = 1_000_000;
		const client = await f.open({
			now: () => now,
			http: { postPublishHighlightDelayMs: 0, highlightListCacheMs: 30_000 },
		});
		await client.listHighlights(signal());
		await client.listHighlights(signal());
		expect(f.fetcher).toHaveBeenCalledTimes(2);
		await client.addHighlightStory("1", "5", signal(), "保存先");
		await client.listHighlights(signal());
		expect(f.fetcher).toHaveBeenCalledTimes(4);
		now += 31_000;
		expect(f.fetcher.mock.calls.every((call) => String(call[0]).startsWith("https://i.instagram.com/"))).toBe(true);
	});
	it("応答ヘッダーをセッションファイルへ永続化し、再openで次のリクエストへ反映する", async () => {
		const first = ok({ user: { pk: "123", username: "owner" } });
		first.headers.set("x-ig-set-www-claim", "hmac.CLAIM");
		first.headers.set("ig-set-ig-u-rur", "RUR,123,999:sig");
		first.headers.set("ig-set-ig-u-shbid", "SHBID");
		first.headers.set("ig-set-ig-u-shbts", "SHBTS");
		const f = await fixture([first, ok({ user: { pk: "123", username: "owner" } })]);
		const client = await f.open();
		await client.getMobileAccount(signal());
		const saved = JSON.parse(await fs.readFile(f.file, "utf8"));
		expect(saved.mobile).toMatchObject({
			wwwClaim: "hmac.CLAIM",
			igURur: "RUR,123,999:sig",
			igUShbid: "SHBID",
			igUShbts: "SHBTS",
		});
		if (process.platform !== "win32") expect((await fs.stat(f.file)).mode & 0o777).toBe(0o600);
		const reopened = await f.open();
		await reopened.getMobileAccount(signal());
		expect(f.fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({
			"X-IG-WWW-Claim": "hmac.CLAIM",
			"IG-U-RUR": "RUR,123,999:sig",
			"IG-U-SHBID": "SHBID",
			"IG-U-SHBTS": "SHBTS",
		});
	});
	it("publish直後のハイライト操作はpostPublishHighlightDelayMsだけ待機する", async () => {
		const f = await fixture([
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ media: { pk: "999", user: { pk: "123" } } }),
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ tray: [{ id: "highlight:1", title: "a", user: { pk: "123" } }] }),
		]);
		let now = 5_000_000;
		const sleeps: number[] = [];
		const client = await f.open({
			now: () => now,
			sleep: async (ms) => {
				sleeps.push(ms);
				now += ms;
			},
			http: { postPublishHighlightDelayMs: 15_000, accountVerifyCacheMs: 0 },
		});
		await client.publish("1234567890123", account, "all", "", signal());
		now += 4_000;
		await client.listHighlights(signal());
		expect(sleeps).toContain(11_000);
	});
	it("既定設定の主要操作でwww.instagram.comへ通信しない", async () => {
		const f = await fixture([
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ media: { pk: "999", user: { pk: "123" } } }),
			ok({ tray: [{ id: "highlight:1", title: "a", user: { pk: "123" } }] }),
			ok({ reels: { "highlight:1": { id: "highlight:1", user: { pk: "123" }, items: [{ pk: "999" }] } } }),
			ok({}),
			ok({ user: { pk: "123", username: "owner" } }),
		]);
		const client = await f.open({ sleep: async () => undefined });
		await client.publish("1234567890123", account, "all", "", signal());
		await client.listHighlights(signal());
		await client.highlightItems("1", signal());
		await client.addHighlightStory("1", "999", signal());
		await client.getOwnProfileCounts(signal());
		const urls = f.fetcher.mock.calls.map((call) => String(call[0]));
		expect(urls.length).toBeGreaterThan(4);
		expect(urls.filter((url) => url.includes("www.instagram.com"))).toEqual([]);
	});
	it("モバイルAPIは保存済みセッションを専用ヘッダーで送り、同じ端末IDを再利用する", async () => {
		const f = await fixture([
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ form_data: { username: "owner" } }),
		]);
		expect(await (await f.open()).getMobileAccount(signal())).toEqual(account);
		const first = f.fetcher.mock.calls[0]?.[1]?.headers as Record<string, string>;
		expect(
			JSON.parse(Buffer.from((first.Authorization ?? "").replace("Bearer IGT:2:", ""), "base64").toString()),
		).toEqual({
			ds_user_id: "123",
			sessionid: "SECRET",
			should_use_header_over_cookies: true,
		});
		expect(first.Cookie).toBeUndefined();
		expect(first["X-IG-App-ID"]).toBe("567067343352427");
		expect(first["X-IG-Family-Device-ID"]).toMatch(/^[0-9a-f-]{36}$/);
		const reopened = await f.open();
		await reopened.getMobileAccount(signal());
		expect(f.fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({
			"X-IG-Device-ID": first["X-IG-Device-ID"],
			"X-IG-Family-Device-ID": first["X-IG-Family-Device-ID"],
		});
		const webClient = await f.open({ http: { accountCheckMode: "web" } });
		await webClient.getAccount(signal());
		const webHeaders = f.fetcher.mock.calls[2]?.[1]?.headers as Record<string, string> | undefined;
		expect(webHeaders?.Authorization).toBeUndefined();
		if (process.platform !== "win32") expect((await fs.stat(f.file)).mode & 0o777).toBe(0o600);
	});
	it("モバイルAPIが別アカウントや403なら公開要求を送らない", async () => {
		for (const response of [ok({ user: { pk: "456", username: "other" } }), new Response("PRIVATE", { status: 403 })]) {
			const f = await fixture([response]);
			await expect(
				(await f.open()).publish("1234567890123", account, "all", "", signal(), {
					shortcode: "BA",
					mediaId: "64",
					ownerId: "456",
				}),
			).rejects.toBeDefined();
			expect(f.fetcher).toHaveBeenCalledTimes(1);
			expect(f.fetcher.mock.calls[0]?.[1]?.method).toBe("GET");
		}
	});
	it("公開・共有許可・投稿コードを照合し、画像CDNへ認証を送らない", async () => {
		const source = {
			pk: "64",
			code: "BA",
			media_type: 8,
			user: { pk: "456", username: "source", is_private: false },
			can_viewer_reshare: true,
			ig_media_sharing_disabled: false,
			image_versions2: {
				candidates: [{ url: "https://x.cdninstagram.com/photo.jpg?sig=PRIVATE", width: 160, height: 90 }],
			},
			carousel_media: [{}, {}],
		};
		const f = await fixture([
			ok({ items: [source] }),
			ok({ items: [source] }),
			new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "image/jpeg" } }),
		]);
		const client = await f.open();
		expect(await client.getFeedPost("BA", signal())).toEqual({
			shortcode: "BA",
			mediaId: "64",
			ownerId: "456",
			username: "source",
			width: 160,
			height: 90,
			carouselCount: 2,
		});
		expect((await client.getFeedImage("BA", signal())).bytes.length).toBe(2);
		expect(f.fetcher.mock.calls[2]?.[1]?.headers).toBeUndefined();
		for (const bad of [
			{ ...source, user: { ...source.user, is_private: true } },
			{ ...source, can_viewer_reshare: false },
			{ ...source, ig_media_sharing_disabled: true },
		]) {
			const other = await fixture([ok({ items: [bad] })]);
			await expect((await other.open()).getFeedPost("BA", signal())).rejects.toMatchObject({
				code: "MEDIA_NOT_ALLOWED",
			});
		}
		const other = await fixture([
			ok({
				items: [
					{
						...source,
						image_versions2: { candidates: [{ url: "https://example.com/private", width: 160, height: 90 }] },
					},
				],
			}),
		]);
		await expect((await other.open()).getFeedImage("BA", signal())).rejects.toMatchObject({
			code: "MEDIA_NOT_ALLOWED",
		});
		expect(other.fetcher).toHaveBeenCalledTimes(1);
	});
	it("元投稿の参照を送信し、公開応答または読み戻しで同じリンクだけを成功にする", async () => {
		const ref = { shortcode: "BA", mediaId: "64", ownerId: "456" };
		const source = {
			pk: "64",
			code: "BA",
			media_type: 1,
			user: { pk: "456", username: "source", is_private: false },
			can_viewer_reshare: true,
			ig_media_sharing_disabled: false,
			image_versions2: { candidates: [{ url: "https://x.cdninstagram.com/a.jpg", width: 160, height: 90 }] },
		};
		const media = { pk: "999", user: { pk: "123" }, story_feed_media: [{ media_id: "64", media_owner_id: "456" }] };
		const f = await fixture([ok({ user: { pk: "123", username: "owner" } }), ok({ items: [source] }), ok({ media })]);
		const client = await f.open();
		expect(await client.publish("1234567890123", account, "all", "", signal(), ref)).toEqual({
			mediaId: "999",
			commentId: null,
		});
		const body = f.fetcher.mock.calls[2]?.[1]?.body as URLSearchParams;
		const signed = JSON.parse((body.get("signed_body") ?? "").replace(/^SIGNATURE\./, ""));
		expect(signed.reshared_media_id).toBe("64");
		expect(f.fetcher.mock.calls[2]?.[0]).toBe("https://i.instagram.com/api/v1/media/configure_to_story/");
		expect(JSON.parse(signed.tap_models)[0]).toMatchObject({
			type: "feed_media",
			media_id: "64",
			media_owner_id: "456",
		});
		const unreadable = await fixture([
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ items: [source] }),
			ok({ media: { pk: "999", user: { pk: "123" } } }),
			new Response("PRIVATE", { status: 403 }),
		]);
		await expect(
			(await unreadable.open()).publish("1234567890123", account, "all", "", signal(), ref),
		).rejects.toMatchObject({ code: "PUBLICATION_UNKNOWN", mediaId: "999" });
		for (const links of [[], [{ media_id: "65" }], [{ media_id: "64", media_owner_id: "987" }]]) {
			const bad = await fixture([
				ok({ user: { pk: "123", username: "owner" } }),
				ok({ items: [source] }),
				ok({ media: { pk: "999", user: { pk: "123" } } }),
				ok({ items: [{ ...media, story_feed_media: links }] }),
			]);
			await expect(
				(await bad.open()).publish("1234567890123", account, "all", "", signal(), ref),
			).rejects.toMatchObject({ code: "PUBLICATION_UNKNOWN", mediaId: "999" });
			expect(bad.fetcher.mock.calls.filter(([, opt]) => opt?.method === "POST")).toHaveLength(1);
		}
	});
	it("アップロード開始専用の形式を通常APIに流用せず、不明な開始応答を拒否する", async () => {
		const f = await fixture([new Response('{"offset":0}')]);
		const client = await f.open();
		await expect(client.getAccount(signal())).rejects.toMatchObject({ code: "CATALOG_STALE" });
		for (const data of [{}, { offset: -1 }, { offset: 0, status: "fail" }]) {
			const other = await fixture([new Response(JSON.stringify(data))]);
			const instance = await other.open();
			await expect(
				instance.uploadVideo("1234567890123", new Uint8Array([1]), 720, 1280, 2, signal()),
			).rejects.toMatchObject({ code: "CATALOG_STALE" });
			expect(other.fetcher).toHaveBeenCalledTimes(1);
		}
	});
	it("素材を固定アップロード先へ送り、既存offsetがあれば停止する", async () => {
		const f = await fixture([
			new Response(JSON.stringify({ dc: "test", offset: 0 })),
			ok({}),
			ok({ upload_id: "1234567890123" }),
		]);
		const client = await f.open();
		await client.uploadVideo("1234567890123", new Uint8Array([1, 2]), 720, 1280, 2, signal());
		await client.uploadPhoto("1234567890123", new Uint8Array([3]), 720, 1280, "image/jpeg", signal());
		expect(f.fetcher.mock.calls.map(([url]) => url)).toEqual([
			"https://i.instagram.com/rupload_igvideo/story_1234567890123",
			"https://i.instagram.com/rupload_igvideo/story_1234567890123",
			"https://i.instagram.com/rupload_igphoto/story_1234567890123",
		]);
		const other = await fixture([ok({ offset: 1 })]);
		const otherClient = await other.open();
		await expect(
			otherClient.uploadVideo("1234567890123", new Uint8Array([1]), 720, 1280, 2, signal()),
		).rejects.toMatchObject({ code: "UPLOAD_FAILED" });
		expect(other.fetcher).toHaveBeenCalledTimes(1);
	});
});

describe("自分のストーリーのコメント欄", () => {
	const story = { pk: "999", user: { pk: "123" }, taken_at: 123, audience: "besties", comments_disabled: false };
	const own = { user: { pk: "123", username: "owner" } };
	const comment = { pk: "777", user: { pk: "123" }, text: "文面", media_id: "999", is_created_by_media_owner: true };
	const creationKey = "d751f3c8-27ea-4353-8bf5-eb7747ac3ac5";
	it("別メディアや本人コメントの根拠がない文面を成功とみなさない", async () => {
		for (const mismatch of [
			{ ...comment, media_id: "888" },
			{ ...comment, is_created_by_media_owner: false },
			{ ...comment, is_created_by_media_owner: undefined },
		]) {
			const f = await fixture([
				ok(own),
				ok({ reel: { user: { pk: "123" }, items: [story] } }),
				ok({ comments: [mismatch], has_more_comments: false }),
			]);
			const client = await f.open();
			await client.resolveOwnStory(account, "close_friends", "999", 0, 0, signal());
			expect(await client.findOwnStoryComment("999", "文面", signal())).toBeNull();
			expect(f.fetcher.mock.calls.every(([, options]) => options?.method === "GET")).toBe(true);
		}
	});
	it("所有者と公開範囲を照合し、台帳保存後に1回送って読み戻す", async () => {
		const f = await fixture([
			ok(own),
			ok({ reel: { user: { pk: "123" }, items: [story] } }),
			ok({ comments: [], has_more_comments: false }),
			ok({ comment_dict: comment }),
			ok({ comments: [comment], has_more_comments: false }),
		]);
		const client = await f.open();
		expect(await client.resolveOwnStory(account, "close_friends", null, 100, 200, signal())).toBe("999");
		const before = vi.fn(async () => {
			expect(f.fetcher.mock.calls.filter(([, o]) => o?.method === "POST")).toHaveLength(0);
		});
		expect(await client.commentOwnStory("999", "文面", creationKey, before, signal())).toBe("777");
		expect(before).toHaveBeenCalledTimes(1);
		const posts = f.fetcher.mock.calls.filter(([, o]) => o?.method === "POST");
		expect(posts).toHaveLength(1);
		expect(posts[0]?.[0]).toBe("https://i.instagram.com/api/v1/media/story_comment/post/");
		const reads = f.fetcher.mock.calls.filter(([url]) => String(url).includes("/story_comment/fetch/"));
		expect(reads).toHaveLength(2);
		expect(new URL(String(reads[0]?.[0])).searchParams.get("media_id")).toBe("999_123");
		const body = posts[0]?.[1]?.body as URLSearchParams;
		expect([...body.keys()]).toEqual(["signed_body"]);
		const payload = JSON.parse((body.get("signed_body") ?? "").replace(/^SIGNATURE\./, ""));
		const session = JSON.parse(await fs.readFile(f.file, "utf8"));
		expect(payload).toEqual({
			comment_text: "文面",
			media_id: "999_123",
			container_module: "stories_viewer",
			_uuid: session.mobile.uuid,
			_uid: "123",
		});
		expect(posts[0]?.[1]?.headers).toMatchObject({ "X-IG-Device-ID": payload._uuid });
	});
	it("通常コメントの応答をストーリーの成功と誤認せず、同じ要求も再送しない", async () => {
		const f = await fixture([
			ok(own),
			ok({ reel: { user: { pk: "123" }, items: [story] } }),
			ok({ comments: [], has_more_comments: false }),
			ok({ comment }),
			ok({ comments: [], has_more_comments: false }),
			ok({ comments: [], has_more_comments: false }),
		]);
		const client = await f.open();
		await client.resolveOwnStory(account, "close_friends", "999", 100, 200, signal());
		const beforeSend = vi.fn(async () => {});
		for (let attempt = 0; attempt < 2; attempt++)
			await expect(client.commentOwnStory("999", "文面", creationKey, beforeSend, signal())).rejects.toMatchObject({
				code: "COMMENT_UNKNOWN",
			});
		expect(beforeSend).toHaveBeenCalledTimes(1);
		expect(f.fetcher.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
	});
	it("受付応答だけの場合も、専用欄で自分の同文コメントを確認してから成功にする", async () => {
		const f = await fixture([
			ok(own),
			ok({ reel: { user: { pk: "123" }, items: [story] } }),
			ok({ comments: [], has_more_comments: false }),
			ok({}),
			ok({ comments: [comment], has_more_comments: false }),
		]);
		const client = await f.open();
		await client.resolveOwnStory(account, "close_friends", "999", 100, 200, signal());
		expect(await client.commentOwnStory("999", "文面", creationKey, async () => {}, signal())).toBe("777");
	});
	it("同じ本文があれば再送せず、照合していない他のメディアへ送らない", async () => {
		const f = await fixture([
			ok(own),
			ok({ reel: { user: { pk: "123" }, items: [story] } }),
			ok({ comments: [comment], has_more_comments: false }),
		]);
		const client = await f.open();
		await expect(client.commentOwnStory("888", "文面", creationKey, async () => {}, signal())).rejects.toMatchObject({
			code: "MEDIA_NOT_ALLOWED",
		});
		await client.resolveOwnStory(account, "close_friends", "999", 0, 200, signal());
		const before = vi.fn();
		expect(await client.commentOwnStory("999", "文面", creationKey, before, signal())).toBe("777");
		expect(before).not.toHaveBeenCalled();
		expect(f.fetcher.mock.calls.filter(([, o]) => o?.method === "POST")).toHaveLength(0);
	});
	it("通常公開・別の所有者・候補複数ではコメントしない", async () => {
		for (const items of [
			[{ ...story, audience: "everyone" }],
			[{ ...story, user: { pk: "456" } }],
			[story, { ...story, pk: "998" }],
		]) {
			const f = await fixture([ok(own), ok({ reel: { user: { pk: "123" }, items } })]);
			await expect(
				(await f.open()).resolveOwnStory(account, "close_friends", null, 100, 200, signal()),
			).rejects.toMatchObject({ code: "COMMENT_UNAVAILABLE" });
			expect(f.fetcher.mock.calls.filter(([, o]) => o?.method === "POST")).toHaveLength(0);
		}
	});
});

describe("フィード写真投稿の固定HTTP通信", () => {
	const music = { audioAssetId: "111", audioClusterId: "222", startTimeMs: 1000, durationMs: 30000 };
	const call = (f: Awaited<ReturnType<typeof fixture>>, index: number) => {
		const init = f.fetcher.mock.calls[index]?.[1];
		return { url: String(f.fetcher.mock.calls[index]?.[0]), init, body: String(init?.body ?? "") };
	};
	const signedBody = (body: string) =>
		JSON.parse((new URLSearchParams(body).get("signed_body") ?? "").replace(/^SIGNATURE\./, "")) as Record<
			string,
			unknown
		>;
	const mobileUser = () => ok({ user: { pk: "123", username: "owner" } });
	const configured = (extra: object = {}) =>
		ok({ media: { pk: "900", id: "900_123", media_type: 1, user: { pk: "123" }, ...extra } });
	const info = (extra: object = {}) =>
		ok({
			items: [{ pk: "900", media_type: 1, user: { pk: "123" }, caption: { text: "文面" }, ...extra }],
		});
	const musicInfo = {
		music_metadata: { music_info: { music_asset_info: { audio_asset_id: "111", audio_cluster_id: "222" } } },
	};

	it("story_接頭辞なしでアップロードし、configureをモバイルAPIへsigned_bodyで送る", async () => {
		const f = await fixture([
			ok({ upload_id: "777" }),
			mobileUser(),
			ok({ alacorn_session_id: "feed-alacorn" }),
			configured(musicInfo),
		]);
		const client = await f.open();
		await client.uploadFeedPhoto("777", new Uint8Array([1]), 10, 20, "image/png", signal());
		const upload = call(f, 0);
		expect(upload.url).toBe("https://i.instagram.com/rupload_igphoto/777");
		expect((upload.init?.headers as Record<string, string> | undefined)?.["X-Entity-Name"]).toBe("777");
		// 曲検索で得たノート用alacornは使わず、フィード用ブラウザーから取り直す。
		const result = await client.configureFeedPhoto(
			"777",
			account,
			"文面",
			{ width: 10, height: 20 },
			{ ...music, alacornSessionId: "note-alacorn", title: "曲", artist: "歌手" },
			signal(),
		);
		expect(result).toEqual({ mediaId: "900" });
		const browser = call(f, 2);
		expect(browser.url).toBe("https://i.instagram.com/api/v1/music/music_in_feed_audio_browser/");
		expect(new URLSearchParams(browser.body).get("product")).toBe("music_in_feed");
		const configure = call(f, 3);
		expect(configure.url).toBe("https://i.instagram.com/api/v1/media/configure/");
		const body = signedBody(configure.body);
		expect(body).toMatchObject({ upload_id: "777", caption: "文面", source_type: "4" });
		expect(body.music_params).toMatchObject({
			audio_asset_id: "111",
			audio_cluster_id: "222",
			audio_asset_start_time_in_ms: 1000,
			overlap_duration_in_ms: 30000,
			product: "music_in_feed",
			song_name: "曲",
			artist_name: "歌手",
			alacorn_session_id: "feed-alacorn",
			browse_session_id: new URLSearchParams(browser.body).get("browse_session_id"),
		});
	});
	it("フィード音楽セッションIDを取得できなければconfigureを送らない", async () => {
		const f = await fixture([mobileUser(), ok({})]);
		const client = await f.open();
		await expect(
			client.configureFeedPhoto("777", account, "", { width: 10, height: 20 }, music, signal()),
		).rejects.toMatchObject({ code: "CATALOG_STALE" });
		expect(f.fetcher).toHaveBeenCalledTimes(2);
	});
	it("曲なしではmusic_paramsを送らない", async () => {
		const f = await fixture([mobileUser(), configured()]);
		const client = await f.open();
		await client.configureFeedPhoto("777", account, "", { width: 10, height: 20 }, undefined, signal());
		expect(signedBody(call(f, 1).body)).not.toHaveProperty("music_params");
	});
	it("読み戻しで所有者・種別・キャプション・曲が一致しなければunknownにする", async () => {
		const verify = async (response: Response, withMusic = true) => {
			const f = await fixture([response]);
			const client = await f.open();
			return client.verifyFeedPost("900", account, "文面", withMusic ? music : undefined, signal());
		};
		await expect(verify(info(musicInfo))).resolves.toBeUndefined();
		await expect(verify(info())).rejects.toMatchObject({ code: "PUBLICATION_UNKNOWN", message: "music_not_confirmed" });
		await expect(verify(info({ ...musicInfo, user: { pk: "999" } }))).rejects.toMatchObject({
			code: "PUBLICATION_UNKNOWN",
			mediaId: "900",
		});
		await expect(verify(info({ ...musicInfo, media_type: 2 }))).rejects.toMatchObject({ code: "PUBLICATION_UNKNOWN" });
		await expect(verify(info({ ...musicInfo, caption: { text: "別" } }))).rejects.toMatchObject({
			code: "PUBLICATION_UNKNOWN",
		});
		await expect(
			verify(
				info({
					music_metadata: { music_info: { music_asset_info: { audio_asset_id: "9", audio_cluster_id: "222" } } },
				}),
			),
		).rejects.toMatchObject({
			code: "PUBLICATION_UNKNOWN",
		});
		await expect(verify(info(), false)).resolves.toBeUndefined();
	});
	it("リダイレクトと429では停止し、公開要求を再送しない", async () => {
		for (const response of [
			new Response("", { status: 302, headers: { Location: "https://example.com/" } }),
			new Response("", { status: 429 }),
		]) {
			const f = await fixture([mobileUser(), response, ok({})]);
			const client = await f.open();
			await expect(
				client.configureFeedPhoto("777", account, "", { width: 10, height: 20 }, undefined, signal()),
			).rejects.toMatchObject({ code: "SESSION_NOT_READY" });
			expect(f.fetcher).toHaveBeenCalledTimes(2);
		}
	});
	it("別アカウントではconfigureを送らない", async () => {
		const f = await fixture([ok({ user: { pk: "123", username: "other" } })]);
		const client = await f.open();
		await expect(
			client.configureFeedPhoto("777", account, "", { width: 10, height: 20 }, undefined, signal()),
		).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
		expect(f.fetcher).toHaveBeenCalledTimes(1);
	});
	it("試験後の片付け用の削除は所有者確認後に固定パスへ送り、削除後の取得不能を確認する", async () => {
		const f = await fixture([info(), ok({ did_delete: true }), ok({ items: [] })]);
		const client = await f.open();
		await client.deleteOwnMedia("900", signal());
		const deletion = call(f, 1);
		expect(deletion.url).toBe("https://i.instagram.com/api/v1/media/900/delete/?media_type=PHOTO");
		expect(await client.confirmMediaDeleted("900", signal())).toBe(true);
		const other = await fixture([info({ user: { pk: "999" } })]);
		await expect((await other.open()).deleteOwnMedia("900", signal())).rejects.toMatchObject({
			code: "MEDIA_NOT_ALLOWED",
		});
		expect(other.fetcher).toHaveBeenCalledTimes(1);
	});
});

describe("自動化検知対策（照合キャッシュ・ヘッダー追従・rupload統一・ペーサー・ソフトブロック検知）", () => {
	it("アカウント照合を短TTLキャッシュで再利用し、期限切れ・強制再照合・失敗時に無効化する", async () => {
		let nowMs = 1_000_000;
		const f = await fixture([
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ user: { pk: "123", username: "owner" } }),
		]);
		const client = await f.open({
			http: { accountVerifyCacheMs: 60_000 },
			now: () => nowMs,
		});
		expect(await client.getAccount(signal())).toEqual(account);
		expect(await client.getMobileAccount(signal())).toEqual(account);
		expect(await client.getAccount(signal())).toEqual(account);
		expect(f.fetcher).toHaveBeenCalledTimes(1);

		// 強制再照合は通信する
		expect(await client.getAccount(signal(), { forceRefresh: true })).toEqual(account);
		expect(f.fetcher).toHaveBeenCalledTimes(2);

		// TTL超過後は再照合する
		nowMs += 60_001;
		expect(await client.getMobileAccount(signal())).toEqual(account);
		expect(f.fetcher).toHaveBeenCalledTimes(3);
	});

	it("モバイルヘッダーの整合性を保ち、応答ヘッダーを次リクエストへ追従させる", async () => {
		const firstResponse = ok({ user: { pk: "123", username: "owner" } });
		firstResponse.headers.set("x-ig-set-www-claim", "hmac.CLAIM_VAL");
		firstResponse.headers.set("ig-set-ig-u-rur", "RUR_VAL");
		firstResponse.headers.set("ig-set-ig-u-shbid", "SHBID_VAL");
		firstResponse.headers.set("ig-set-ig-u-shbts", "SHBTS_VAL");
		firstResponse.headers.set("ig-set-x-mid", "MID_FROM_HEADER");
		const f = await fixture([firstResponse, ok({ user: { pk: "123", username: "owner" } })]);
		const client = await f.open({
			http: { accountVerifyCacheMs: 0, locale: "ja_JP", country: "JP", timezoneOffsetSeconds: 32_400 },
		});
		await client.getMobileAccount(signal());
		const firstHeaders = f.fetcher.mock.calls[0]?.[1]?.headers as Record<string, string>;
		expect(firstHeaders["X-MID"]).toBeUndefined();
		expect(firstHeaders["X-IG-App-Locale"]).toBe("ja_JP");
		expect(firstHeaders["X-IG-Device-Locale"]).toBe("ja_JP");
		expect(firstHeaders["X-IG-App-Startup-Country"]).toBe("JP");
		expect(firstHeaders["X-IG-Timezone-Offset"]).toBe("32400");
		expect(firstHeaders["X-IG-Connection-Type"]).toBe("WIFI");
		expect(firstHeaders["X-FB-HTTP-Engine"]).toBe("Liger");
		expect(firstHeaders["X-IG-WWW-Claim"]).toBe("0");
		expect(firstHeaders["Accept-Language"]).toBe("ja-JP, en-US;q=0.8");
		expect(firstHeaders["User-Agent"]).toContain("; ja_JP; ");

		await client.getMobileAccount(signal());
		const secondHeaders = f.fetcher.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(secondHeaders["X-IG-WWW-Claim"]).toBe("hmac.CLAIM_VAL");
		expect(secondHeaders["IG-U-RUR"]).toBe("RUR_VAL");
		expect(secondHeaders["IG-U-SHBID"]).toBe("SHBID_VAL");
		expect(secondHeaders["IG-U-SHBTS"]).toBe("SHBTS_VAL");
		expect(secondHeaders["X-MID"]).toBe("MID_FROM_HEADER");
		expect(
			JSON.parse(await fs.readFile(f.file, "utf8")).cookies.find((c: { name: string }) => c.name === "mid").value,
		).toBe("MID_FROM_HEADER");
	});

	it("uploadFeedPhoto・uploadVideo・モバイル写真アップロードをモバイルヘッダーへ統一する", async () => {
		const f = await fixture([
			ok({ upload_id: "700" }),
			ok({ offset: 0 }),
			ok({ status: "ok" }),
			ok({ upload_id: "701" }),
		]);
		const client = await f.open();
		await client.uploadFeedPhoto("700", new Uint8Array([1, 2]), 100, 100, "image/jpeg", signal());
		await client.uploadVideo("701", new Uint8Array([3, 4]), 720, 1280, 10, signal());
		await client.uploadPhoto("701", new Uint8Array([5, 6]), 720, 1280, "image/jpeg", signal(), true);

		for (const call of f.fetcher.mock.calls) {
			const hdrs = call[1]?.headers as Record<string, string>;
			expect(hdrs.Authorization).toMatch(/^Bearer IGT:2:/);
			expect(hdrs.Cookie).toBeUndefined();
			expect(hdrs.Origin).toBeUndefined();
			expect(hdrs["Sec-Fetch-Site"]).toBeUndefined();
		}
	});

	it("feedback_required・spam・sentry_block・モバイル401等を適切なセッション異常として即通知する", async () => {
		const cases: Array<{ response: Response; expectedState: string; expectedCode: string }> = [
			{
				response: new Response(
					JSON.stringify({ status: "fail", feedback_required: true, message: "feedback_required" }),
					{
						status: 400,
					},
				),
				expectedState: "rate_limited",
				expectedCode: "SESSION_NOT_READY",
			},
			{
				response: new Response(JSON.stringify({ status: "fail", spam: true, message: "Try again later" }), {
					status: 400,
				}),
				expectedState: "rate_limited",
				expectedCode: "SESSION_NOT_READY",
			},
			{
				response: new Response(
					JSON.stringify({ status: "fail", message: "Please wait a few minutes before you try again." }),
					{
						status: 400,
					},
				),
				expectedState: "rate_limited",
				expectedCode: "SESSION_NOT_READY",
			},
			{
				response: new Response(JSON.stringify({ status: "fail", sentry_block: true }), { status: 400 }),
				expectedState: "challenge_required",
				expectedCode: "SESSION_NOT_READY",
			},
			{
				response: new Response(
					JSON.stringify({ status: "fail", message: "We suspect automated behavior on your account" }),
					{
						status: 400,
					},
				),
				expectedState: "challenge_required",
				expectedCode: "SESSION_NOT_READY",
			},
			{
				response: new Response(JSON.stringify({ status: "fail", message: "login_required" }), { status: 403 }),
				expectedState: "login_required",
				expectedCode: "FEED_SHARE_UNAVAILABLE",
			},
		];
		for (const entry of cases) {
			const f = await fixture([entry.response]);
			const client = await f.open();
			await expect(client.getMobileAccount(signal())).rejects.toMatchObject({ code: entry.expectedCode });
			expect(f.onSessionError).toHaveBeenCalledWith(entry.expectedState, expect.any(Object));
			expect(f.fetcher).toHaveBeenCalledTimes(1);
		}
	});

	it("ペーサーが最小間隔＋ジッターと1分間上限を守って待機する", async () => {
		let nowMs = 10_000;
		const sleeps: number[] = [];
		const f = await fixture([
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ user: { pk: "123", username: "owner" } }),
			ok({ user: { pk: "123", username: "owner" } }),
		]);
		const client = await f.open({
			http: { accountVerifyCacheMs: 0, minRequestGapMs: 1_000, jitterMs: 1_000, maxRequestsPerMinute: 2 },
			now: () => nowMs,
			random: () => 0.5,
			sleep: async (ms) => {
				sleeps.push(ms);
				nowMs += ms;
			},
		});
		await client.getMobileAccount(signal());
		await client.getMobileAccount(signal());
		await client.getMobileAccount(signal());
		// 2回目は minGap(1000) + floor(0.5 * 1000) = 1500ms 待機
		expect(sleeps[0]).toBe(1_500);
		// 3回目は 1分間上限(2件)により 60秒窓明けまで待機
		expect(sleeps[1]).toBeGreaterThanOrEqual(58_000);
	});

	it("highlightItemsはreelsとreels_mediaの両方が併記された正常応答を受け入れ、矛盾はCATALOG_STALEで拒否する", async () => {
		const reel = {
			id: "highlight:9001",
			user: { pk: "123" },
			items: [{ pk: "900719925474099311", user: { pk: "123" } }],
		};
		const f = await fixture([
			ok({ reels: { "highlight:9001": reel }, reels_media: [reel] }),
			ok({
				reels: { "highlight:9001": reel },
				reels_media: [{ ...reel, items: [{ pk: "900719925474099399", user: { pk: "123" } }] }],
			}),
		]);
		const client = await f.open();
		expect(await client.highlightItems("9001", signal())).toEqual(["900719925474099311"]);
		await expect(client.highlightItems("9001", signal())).rejects.toMatchObject({ code: "CATALOG_STALE" });
	});

	it("x-ig-set-www-claimが0へ戻ったときは保存済みwwwClaimをセッションファイルから消去する", async () => {
		const first = ok({ user: { pk: "123", username: "owner" } });
		first.headers.set("x-ig-set-www-claim", "hmac.OLD_CLAIM");
		const reset = ok({ user: { pk: "123", username: "owner" } });
		reset.headers.set("x-ig-set-www-claim", "0");
		const f = await fixture([first, reset]);
		const client = await f.open({ http: { accountVerifyCacheMs: 0 } });
		await client.getMobileAccount(signal());
		expect(JSON.parse(await fs.readFile(f.file, "utf8")).mobile.wwwClaim).toBe("hmac.OLD_CLAIM");
		await client.getMobileAccount(signal());
		expect(JSON.parse(await fs.readFile(f.file, "utf8")).mobile.wwwClaim).toBeUndefined();
	});
});
