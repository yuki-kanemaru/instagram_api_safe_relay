import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { NoteError, noteStatus } from "./errors.js";
import type { NoteService } from "./service.js";

export const mountNoteRoutes = (
	app: Hono,
	service: NoteService | undefined,
	resolve: (name: string | undefined) => string | undefined,
) => {
	const profile = (c: Context) => {
		if (!service) throw new NoteError("NOTES_DISABLED", "ノート機能は無効です");
		const name = resolve(c.req.header("x-profile-name"));
		if (!name) throw new NoteError("UNKNOWN_PROFILE", "有効なx-profile-nameを指定してください");
		return name;
	};
	const failure = (c: Context, error: unknown) => {
		const safe = error instanceof NoteError ? error : new NoteError("CATALOG_STALE", "ノート操作を確認できません");
		return c.json({ error: { code: safe.code, message: safe.message } }, noteStatus(safe.code));
	};

	app.use(
		"/v1/notes",
		bodyLimit({
			maxSize: 8192,
			onError: (c) =>
				c.json({ error: { code: "INVALID_INPUT", message: "ノート要求のJSONは8KiB以下で指定してください" } }, 413),
		}),
	);

	app.get("/v1/notes/current", async (c) => {
		try {
			const name = profile(c);
			return c.json({ data: await service?.current(name) });
		} catch (error) {
			return failure(c, error);
		}
	});

	app.get("/v1/notes/music", async (c) => {
		try {
			const name = profile(c);
			return c.json({ data: await service?.searchMusic(name, c.req.query("q")) });
		} catch (error) {
			return failure(c, error);
		}
	});

	app.post("/v1/notes", async (c) => {
		try {
			const name = profile(c);
			let input: unknown;
			try {
				input = await c.req.json();
			} catch {
				throw new NoteError("INVALID_INPUT", "有効なJSONが必要です");
			}
			return c.json({ data: await service?.create(name, c.req.header("idempotency-key"), input) }, 202);
		} catch (error) {
			return failure(c, error);
		}
	});

	app.get("/v1/notes/:id", (c) => {
		try {
			const name = profile(c);
			return c.json({ data: service?.get(name, c.req.param("id")) });
		} catch (error) {
			return failure(c, error);
		}
	});
};
