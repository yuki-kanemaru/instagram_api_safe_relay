import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { FollowerRelationshipKind } from "instagram-api-safe-contracts";
import { FollowerError, followerStatus } from "./errors.js";
import type { FollowerService } from "./service.js";

const parseQueryInt = (raw: string | undefined, fallback: number, name: string): number => {
	if (raw === undefined || raw === "") return fallback;
	if (!/^\d{1,9}$/.test(raw)) {
		throw new FollowerError("INVALID_INPUT", `${name}は非負の整数で指定してください`);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value)) {
		throw new FollowerError("INVALID_INPUT", `${name}は有効な整数で指定してください`);
	}
	return value;
};

export const mountFollowerRoutes = (
	app: Hono,
	service: FollowerService | undefined,
	resolve: (name: string | undefined) => string | undefined,
) => {
	const profile = (c: Context) => {
		if (!service) throw new FollowerError("FOLLOWERS_DISABLED", "フォロワー追跡機能は無効です");
		const name = resolve(c.req.header("x-profile-name"));
		if (!name) throw new FollowerError("UNKNOWN_PROFILE", "有効なx-profile-nameを指定してください");
		return name;
	};
	const failure = (c: Context, error: unknown) => {
		const safe =
			error instanceof FollowerError ? error : new FollowerError("CATALOG_STALE", "フォロワー操作を確認できません");
		return c.json({ error: { code: safe.code, message: safe.message } }, followerStatus(safe.code));
	};

	app.use(
		"/v1/followers/sync",
		bodyLimit({
			maxSize: 8192,
			onError: (c) =>
				c.json(
					{ error: { code: "INVALID_INPUT", message: "フォロワー同期要求のJSONは8KiB以下で指定してください" } },
					413,
				),
		}),
	);

	app.post("/v1/followers/sync", async (c) => {
		try {
			const name = profile(c);
			const rawText = await c.req.text();
			let input: unknown = {};
			if (rawText.trim() !== "") {
				try {
					input = JSON.parse(rawText);
				} catch {
					throw new FollowerError("INVALID_INPUT", "有効なJSONが必要です");
				}
			}
			const job = await service?.startSync(name, c.req.header("idempotency-key"), input);
			return c.json({ data: job }, 202);
		} catch (error) {
			return failure(c, error);
		}
	});

	app.get("/v1/followers/sync-jobs/:id", (c) => {
		try {
			const name = profile(c);
			return c.json({ data: service?.getJob(name, c.req.param("id")) });
		} catch (error) {
			return failure(c, error);
		}
	});

	app.get("/v1/followers/summary", (c) => {
		try {
			const name = profile(c);
			return c.json({ data: service?.getSummary(name) });
		} catch (error) {
			return failure(c, error);
		}
	});

	app.get("/v1/followers/changes", (c) => {
		try {
			const name = profile(c);
			const limit = parseQueryInt(c.req.query("limit"), 20, "limit");
			return c.json({ data: service?.getChanges(name, limit) });
		} catch (error) {
			return failure(c, error);
		}
	});

	app.get("/v1/followers/unfollowers", (c) => {
		try {
			const name = profile(c);
			const limit = parseQueryInt(c.req.query("limit"), 50, "limit");
			return c.json({ data: service?.getUnfollowers(name, limit) });
		} catch (error) {
			return failure(c, error);
		}
	});

	app.get("/v1/followers/relationships", (c) => {
		try {
			const name = profile(c);
			const kind = (c.req.query("kind") || "not_following_back") as FollowerRelationshipKind;
			const limit = parseQueryInt(c.req.query("limit"), 200, "limit");
			const offset = parseQueryInt(c.req.query("offset"), 0, "offset");
			return c.json({ data: service?.getRelationships(name, kind, limit, offset) });
		} catch (error) {
			return failure(c, error);
		}
	});
};
