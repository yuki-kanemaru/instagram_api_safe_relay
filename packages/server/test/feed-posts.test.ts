import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { FeedPostClient } from "../src/feed-posts/client.js";
import { FeedPostError } from "../src/feed-posts/errors.js";
import { FeedPostService } from "../src/feed-posts/service.js";
import { FeedPostStore } from "../src/feed-posts/store.js";
import { prepareMedia } from "../src/stories/media.js";
import type { RelayProfile } from "../src/types.js";

const token = "a".repeat(32);
const headers = { authorization: `Bearer ${token}`, host: "127.0.0.1:3000", "content-type": "application/json" };
const png = Buffer.from("89504e470d0a1a0a", "hex");
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
const account = { id: "123", username: "owner" };
const secret = "秘密のキャプション本文XYZ";
const directories: string[] = [];
const services: FeedPostService[] = [];
afterEach(async () => {
	await Promise.all(services.splice(0).map((service) => service.close()));
	await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});
const probe = async (_path: string) => ({
	streams: [{ codec_type: "video", codec_name: "png", width: 1080, height: 1350 }],
	format: { format_name: "png_pipe" },
});
const videoProbe = async () => ({
	streams: [{ codec_type: "video", codec_name: "h264", width: 1080, height: 1920 }],
	format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "10" },
});

const fixture = async (
	options: {
		client?: Partial<FeedPostClient>;
		musicVerified?: boolean;
		enabled?: boolean;
		file?: Buffer;
		name?: string;
	} = {},
) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ig-feed-"));
	directories.push(directory);
	const mediaDirectory = path.join(directory, "media");
	await fs.mkdir(mediaDirectory);
	const filePath = path.join(mediaDirectory, options.name ?? "post.png");
	await fs.writeFile(filePath, options.file ?? png);
	const stateDir = path.join(directory, "state");
	const open = async () => {
		const store = new FeedPostStore(stateDir);
		await store.open();
		return store;
	};
	const client: FeedPostClient = {
		getAccount: vi.fn(async () => account),
		upload: vi.fn(async () => undefined),
		publish: vi.fn(async () => ({ mediaId: "900" })),
		close: vi.fn(async () => undefined),
		...options.client,
	};
	const profile: RelayProfile = {
		name: "one",
		state: "ready",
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
	const build = async () => {
		const store = await open();
		const service = new FeedPostService({
			settings: {
				enabled: options.enabled ?? true,
				stateDir,
				operationTimeoutMs: 30_000,
				musicVerified: options.musicVerified ?? false,
			},
			allowedMediaDirectories: [mediaDirectory],
			ffprobePath: "ffprobe",
			profiles: [profile],
			store,
			client: async () => client,
			prepare: (file, roots, assets, id, ffprobe) =>
				prepareMedia(file, roots, assets, id, ffprobe, options.file ? videoProbe : probe),
		});
		services.push(service);
		return { store, service, app: createApp({ profiles: [profile], token, feedPosts: service }) };
	};
	return { directory, filePath, stateDir, client, profile, build };
};
const post = (app: ReturnType<typeof createApp>, key: string | undefined, body: unknown) =>
	app.request("/v1/feed-posts", {
		method: "POST",
		headers: { ...headers, ...(key ? { "idempotency-key": key } : {}) },
		body: JSON.stringify(body),
	});
const finish = async (app: ReturnType<typeof createApp>, id: string) => {
	for (let index = 0; index < 100; index++) {
		const body = (await (await app.request(`/v1/feed-posts/${id}`, { headers })).json()) as {
			data: Record<string, unknown>;
		};
		if (["published", "failed", "unknown"].includes(String(body.data.status))) return body.data;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("完了しません");
};

describe("フィード写真投稿サービス", () => {
	it("投稿・冪等性・409・キャプション非保存・再起動後の重複防止", async () => {
		const f = await fixture();
		const { app } = await f.build();
		expect((await app.request("/v1/feed-posts/x", { headers: { host: headers.host } })).status).toBe(401);
		expect((await post(app, undefined, { filePath: f.filePath })).status).toBe(400);
		expect((await post(app, "k0", { filePath: "relative.png" })).status).toBe(400);
		const body = { filePath: f.filePath, caption: secret };
		const response = await post(app, "key-1", body);
		expect(response.status).toBe(202);
		const created = ((await response.json()) as { data: { id: string } }).data;
		const done = await finish(app, created.id);
		expect(done).toMatchObject({ status: "published", mediaId: "900", captionLength: secret.length });
		expect(JSON.stringify(done)).not.toContain(secret);
		const ledger = await fs.readFile(path.join(f.stateDir, "jobs", `${created.id}.json`), "utf8");
		expect(ledger).not.toContain(secret);
		expect(f.client.publish).toHaveBeenCalledWith(account, secret, undefined);
		// 同じキー・同じ内容は再送しない。
		const again = await post(app, "key-1", body);
		expect(again.status).toBe(202);
		expect(((await again.json()) as { data: { id: string } }).data.id).toBe(created.id);
		expect(f.client.publish).toHaveBeenCalledTimes(1);
		// 同じキーで別内容は409。
		expect((await post(app, "key-1", { ...body, caption: "別" })).status).toBe(409);
		// 一時コピーは残らない。
		expect(await fs.readdir(path.join(f.stateDir, "assets"))).toEqual([]);
		// 再起動後も同じキーの再送は既存ジョブを返し、公開しない。
		await services[0]?.close();
		const restarted = await f.build();
		const replay = await post(restarted.app, "key-1", body);
		expect(((await replay.json()) as { data: { id: string } }).data.id).toBe(created.id);
		expect(f.client.publish).toHaveBeenCalledTimes(1);
	});
	it("公開要求の失敗は再送せずunknownになり、メディアIDを保持する", async () => {
		const f = await fixture({
			client: {
				publish: vi.fn(async () => {
					throw new FeedPostError("PUBLICATION_UNKNOWN", "music_not_confirmed", "901");
				}),
			},
		});
		const { app } = await f.build();
		const created = ((await (await post(app, "k", { filePath: f.filePath })).json()) as { data: { id: string } }).data;
		const done = await finish(app, created.id);
		expect(done).toMatchObject({
			status: "unknown",
			error: "PUBLICATION_UNKNOWN",
			mediaId: "901",
			detail: "music_not_confirmed",
		});
		expect(f.client.publish).toHaveBeenCalledTimes(1);
	});
	it("起動時にpublishingはunknown、uploadingはfailedになる", async () => {
		const f = await fixture();
		const { store, service } = await f.build();
		const now = new Date().toISOString();
		const base = { version: 1 as const, requestHash: "b".repeat(64) };
		const job = (id: string, status: "publishing" | "uploading") => ({
			id,
			profile: "one",
			status,
			captionLength: 0,
			createdAt: now,
			updatedAt: now,
		});
		await store.save({
			...base,
			keyHash: "c".repeat(64),
			job: job("11111111-1111-4111-8111-111111111111", "publishing"),
		});
		await store.save({
			...base,
			keyHash: "d".repeat(64),
			job: job("22222222-2222-4222-8222-222222222222", "uploading"),
		});
		await service.close();
		const reopened = new FeedPostStore(f.stateDir);
		await reopened.open();
		expect(reopened.get("11111111-1111-4111-8111-111111111111")?.job).toMatchObject({
			status: "unknown",
			error: "PUBLICATION_UNKNOWN",
		});
		expect(reopened.get("22222222-2222-4222-8222-222222222222")?.job).toMatchObject({
			status: "failed",
			error: "INTERRUPTED",
		});
		await reopened.close();
	});
	it("アップロード後にアカウントが変わると公開せずfailed/ACCOUNT_CHANGEDになる", async () => {
		const getAccount = vi.fn(async () => account);
		getAccount.mockResolvedValueOnce(account).mockResolvedValueOnce({ id: "999", username: "other" });
		const f = await fixture({ client: { getAccount } });
		const { app } = await f.build();
		const created = ((await (await post(app, "k", { filePath: f.filePath })).json()) as { data: { id: string } }).data;
		expect(await finish(app, created.id)).toMatchObject({ status: "failed", error: "ACCOUNT_CHANGED" });
		expect(f.client.publish).not.toHaveBeenCalled();
	});
	it("動画はMEDIA_INVALIDで拒否し、通信しない", async () => {
		const f = await fixture({ file: mp4, name: "movie.mp4" });
		const { app } = await f.build();
		const response = await post(app, "k", { filePath: f.filePath });
		expect(response.status).toBe(400);
		expect(((await response.json()) as { error: { code: string } }).error.code).toBe("MEDIA_INVALID");
		expect(f.client.getAccount).not.toHaveBeenCalled();
	});
	it("musicVerifiedがfalseなら曲付きをMUSIC_UNVERIFIEDで通信前に拒否し、trueなら曲を渡す", async () => {
		const music = { audioAssetId: "111", audioClusterId: "222" };
		const blocked = await fixture();
		const { app } = await blocked.build();
		const response = await post(app, "k", { filePath: blocked.filePath, music });
		expect(response.status).toBe(403);
		expect(((await response.json()) as { error: { code: string } }).error.code).toBe("MUSIC_UNVERIFIED");
		expect(blocked.client.getAccount).not.toHaveBeenCalled();
		expect(await fs.readdir(path.join(blocked.stateDir, "jobs"))).toEqual([]);

		const allowed = await fixture({ musicVerified: true });
		const second = await allowed.build();
		const created = (
			(await (await post(second.app, "k", { filePath: allowed.filePath, music })).json()) as {
				data: { id: string };
			}
		).data;
		const done = await finish(second.app, created.id);
		expect(done.music).toEqual({ audioAssetId: "111", audioClusterId: "222", startTimeMs: 0, durationMs: 30000 });
		expect(allowed.client.publish).toHaveBeenCalledWith(account, "", expect.objectContaining({ audioAssetId: "111" }));
	});
	it("無効時は403を返す", async () => {
		const f = await fixture({ enabled: false });
		const { app } = await f.build();
		expect((await post(app, "k", { filePath: f.filePath })).status).toBe(403);
		const disabled = createApp({ profiles: [f.profile], token });
		const response = await disabled.request("/v1/feed-posts/x", { headers });
		expect(response.status).toBe(403);
		expect(((await response.json()) as { error: { code: string } }).error.code).toBe("FEED_POSTS_DISABLED");
	});
});
