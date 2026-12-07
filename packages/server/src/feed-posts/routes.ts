import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { FeedPostError, feedPostStatus } from "./errors.js";
import type { FeedPostService } from "./service.js";

export const mountFeedPostRoutes = (
	app: Hono,
	service: FeedPostService | undefined,
	resolve: (name: string | undefined) => string | undefined,
) => {
	const profile = (c: Context) => {
		if (!service) throw new FeedPostError("FEED_POSTS_DISABLED", "フィード投稿は無効です");
		const name = resolve(c.req.header("x-profile-name"));
		if (!name) throw new FeedPostError("UNKNOWN_PROFILE", "有効なx-profile-nameを指定してください");
		return name;
	};
	const failure = (c: Context, error: unknown) => {
		const safe =
			error instanceof FeedPostError ? error : new FeedPostError("UPLOAD_FAILED", "フィード投稿を確認できません");
		return c.json({ error: { code: safe.code, message: safe.message } }, feedPostStatus(safe.code));
	};

	app.use(
		"/v1/feed-posts",
		bodyLimit({
			maxSize: 8192,
			onError: (c) =>
				c.json({ error: { code: "INVALID_INPUT", message: "投稿要求のJSONは8KiB以下で指定してください" } }, 413),
		}),
	);

	app.post("/v1/feed-posts", async (c) => {
		try {
			const name = profile(c);
			let input: unknown;
			try {
				input = await c.req.json();
			} catch {
				throw new FeedPostError("INVALID_INPUT", "有効なJSONが必要です");
			}
			return c.json({ data: await service?.create(name, c.req.header("idempotency-key"), input) }, 202);
		} catch (error) {
			return failure(c, error);
		}
	});

	app.get("/v1/feed-posts/:id", (c) => {
		try {
			const name = profile(c);
			return c.json({ data: service?.get(name, c.req.param("id")) });
		} catch (error) {
			return failure(c, error);
		}
	});
};
