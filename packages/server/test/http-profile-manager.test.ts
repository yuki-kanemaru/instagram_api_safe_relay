import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpProfileManager } from "../src/http/profile-manager.js";
import type { RelayProfile } from "../src/types.js";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const createSession = async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ig-http-pm-"));
	dirs.push(dir);
	const file = path.join(dir, "session.json");
	await fs.writeFile(
		file,
		JSON.stringify({
			version: 1,
			account: { id: "123", username: "owner" },
			userAgent: "Mozilla/5.0",
			cookies: [
				{ name: "sessionid", value: "SECRET", domain: ".instagram.com", path: "/", secure: true, expires: null },
				{ name: "csrftoken", value: "CSRF", domain: ".instagram.com", path: "/", secure: true, expires: null },
				{ name: "ds_user_id", value: "123", domain: ".instagram.com", path: "/", secure: true, expires: null },
			],
		}),
		{ mode: 0o600 },
	);
	return file;
};

const okUser = () =>
	new Response(JSON.stringify({ status: "ok", user: { pk: "123", username: "owner" } }), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});

describe("HttpProfileManager の起動照合抑制とクールダウン保護", () => {
	it("verifyOnline: false では起動時に外部通信せず、初回操作時に1回だけ照合する", async () => {
		const sessionFile = await createSession();
		const fetcher = vi.fn<typeof fetch>(async () => okUser());
		const profile: RelayProfile = { name: "account2", state: "starting" };
		const manager = new HttpProfileManager(profile, sessionFile, "ffmpeg", false, {
			fetch: fetcher,
			http: { minRequestGapMs: 0, jitterMs: 0, accountVerifyCacheMs: 300_000 },
		});
		try {
			await manager.start({ verifyOnline: false });
			expect(profile.state).toBe("ready");
			expect(profile.account).toEqual({ id: "123", username: "owner" });
			expect(profile.onlineVerified).toBe(false);
			expect(fetcher).toHaveBeenCalledTimes(0);

			// 初回操作で1回だけオンライン照合される
			await profile.runMediaExclusive?.(async (session) => {
				const publisher = await session.createPublisher(new AbortController().signal);
				try {
					expect(await publisher.getAccount()).toEqual({ id: "123", username: "owner" });
					// キャッシュ有効期間内の連続呼び出しは再通信しない
					expect(await publisher.getAccount()).toEqual({ id: "123", username: "owner" });
				} finally {
					await publisher.close();
				}
			});
			expect(fetcher).toHaveBeenCalledTimes(1);
			expect(profile.onlineVerified).toBe(true);
		} finally {
			await manager.stop();
		}
	});

	it("429・feedback_required 検知時はクールダウン状態へ移行し、満了まで外部通信を完全に遮断する", async () => {
		const sessionFile = await createSession();
		let nowMs = 1_000_000;
		const responses: Response[] = [
			okUser(),
			new Response(JSON.stringify({ status: "fail", feedback_required: true, message: "feedback_required" }), {
				status: 400,
				headers: { "Content-Type": "application/json" },
			}),
			new Response("rate limited", { status: 429 }),
			okUser(),
		];
		const fetcher = vi.fn<typeof fetch>(async () => {
			const next = responses.shift();
			if (!next) throw new Error("unexpected fetch");
			return next;
		});
		const profile: RelayProfile = { name: "account1", state: "starting" };
		const manager = new HttpProfileManager(profile, sessionFile, "ffmpeg", false, {
			fetch: fetcher,
			now: () => nowMs,
			http: { minRequestGapMs: 0, jitterMs: 0, accountVerifyCacheMs: 0, cooldownMinutes: 10 },
		});
		try {
			await manager.start({ verifyOnline: true });
			expect(profile.state).toBe("ready");
			expect(fetcher).toHaveBeenCalledTimes(1);

			// 1回目のソフトブロックで10分クールダウン
			await expect(
				profile.runMediaExclusive?.(async (session) => {
					const publisher = await session.createPublisher(new AbortController().signal);
					try {
						return await publisher.getAccount();
					} finally {
						await publisher.close();
					}
				}),
			).rejects.toMatchObject({ code: "SESSION_NOT_READY" });
			expect(profile.state).toBe("rate_limited");
			expect(profile.lastError).toBe("feedback_required");
			expect(profile.cooldownUntil).toBe(new Date(nowMs + 10 * 60_000).toISOString());
			expect(fetcher).toHaveBeenCalledTimes(2);

			// クールダウン中は外部通信ゼロで即拒否される
			await expect(profile.runMediaExclusive?.(async () => "should-not-run")).rejects.toMatchObject({
				code: "SESSION_NOT_READY",
			});
			expect(fetcher).toHaveBeenCalledTimes(2);

			// 10分経過後に再試行し、連続で429を受けると指数バックオフ（20分）になる
			nowMs += 10 * 60_000 + 1;
			await expect(
				profile.runMediaExclusive?.(async (session) => {
					const publisher = await session.createPublisher(new AbortController().signal);
					try {
						return await publisher.getAccount();
					} finally {
						await publisher.close();
					}
				}),
			).rejects.toMatchObject({ code: "SESSION_NOT_READY" });
			expect(profile.state).toBe("rate_limited");
			expect(profile.cooldownUntil).toBe(new Date(nowMs + 20 * 60_000).toISOString());

			// 20分経過後に成功すると ready に復帰する
			nowMs += 20 * 60_000 + 1;
			await profile.runMediaExclusive?.(async (session) => {
				const publisher = await session.createPublisher(new AbortController().signal);
				try {
					expect(await publisher.getAccount()).toEqual({ id: "123", username: "owner" });
				} finally {
					await publisher.close();
				}
			});
			expect(profile.state).toBe("ready");
			expect(profile.cooldownUntil).toBeUndefined();
		} finally {
			await manager.stop();
		}
	});
});
