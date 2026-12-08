import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
	CreateNoteInput,
	CurrentNote,
	CurrentNoteResponse,
	FeedMusic,
	FollowerUser,
	Highlight,
	NoteMusicSearchResult,
	NoteMusicTrack,
	StoryAccount,
	StoryFeedPost,
	StoryFeedPostReference,
} from "instagram-api-safe-contracts";
import { z } from "zod";
import { StoryError } from "../stories/errors.js";
import type { StoryMedia } from "../stories/media.js";

const cookieNames = new Set(["sessionid", "csrftoken", "ds_user_id", "mid", "ig_did", "rur"]);
const safeValue = z
	.string()
	.min(1)
	.max(8192)
	.regex(/^[^;\r\n\0]+$/);
const sessionSchema = z.object({
	version: z.literal(1),
	account: z.object({ id: z.string().regex(/^\d+$/), username: z.string().regex(/^[A-Za-z0-9._]{1,30}$/) }),
	userAgent: z
		.string()
		.min(1)
		.max(512)
		.regex(/^[^\r\n]+$/),
	mobile: z
		.object({
			uuid: z.string().uuid(),
			androidId: z.string().regex(/^android-[a-f0-9]{16}$/),
			familyDeviceId: z.string().uuid().optional(),
			locale: z
				.string()
				.regex(/^[a-z]{2}_[A-Z]{2}$/)
				.optional(),
			country: z
				.string()
				.regex(/^[A-Z]{2}$/)
				.optional(),
			timezoneOffsetSeconds: z.number().int().min(-43_200).max(50_400).optional(),
		})
		.optional(),
	cookies: z
		.array(
			z.object({
				name: z.string().refine((name) => cookieNames.has(name)),
				value: safeValue,
				domain: z.string().refine((domain) => domain.replace(/^\./, "") === "instagram.com"),
				path: z.literal("/"),
				secure: z.boolean(),
				expires: z.number().nullable(),
			}),
		)
		.max(20),
});
type Session = z.infer<typeof sessionSchema>;
type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
const numericId = (value: unknown): string | null => {
	if (typeof value === "string" && /^\d+$/.test(value)) return value;
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
	return null;
};
// Node.js 24のreviver contextで大きなIDを丸めずに読む。文字列の内容には手を加えない。
const parseJson = (text: string): unknown =>
	JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) =>
		typeof value === "number" && !Number.isSafeInteger(value) && /^\d+$/.test(context?.source ?? "")
			? context?.source
			: value,
	);
const validateId = (value: string) => {
	if (!/^\d+$/.test(value)) throw new StoryError("INVALID_INPUT", "数値IDが必要です");
};

export type HttpClientConfig = {
	accountCheckMode?: "mobile" | "web_then_mobile" | "web";
	accountVerifyCacheMs?: number;
	minRequestGapMs?: number;
	jitterMs?: number;
	maxRequestsPerMinute?: number;
	locale?: string;
	country?: string;
	timezoneOffsetSeconds?: number;
};

type ResolvedHttpClientConfig = {
	accountCheckMode: "mobile" | "web_then_mobile" | "web";
	accountVerifyCacheMs: number;
	minRequestGapMs: number;
	jitterMs: number;
	maxRequestsPerMinute: number;
	locale: string;
	country: string;
	timezoneOffsetSeconds: number;
};

const defaultHttpConfig: ResolvedHttpClientConfig = {
	accountCheckMode: "mobile",
	accountVerifyCacheMs: 300_000,
	minRequestGapMs: 1_000,
	jitterMs: 1_200,
	maxRequestsPerMinute: 20,
	locale: "ja_JP",
	country: "JP",
	timezoneOffsetSeconds: 32_400,
};

export type SessionErrorState = "login_required" | "challenge_required" | "session_not_ready" | "rate_limited";

export type AccountVerifyOptions = {
	forceRefresh?: boolean;
	maxAgeMs?: number;
};

type ClientOptions = {
	fetch?: typeof fetch;
	onSessionError?: (state: SessionErrorState, detail?: { reason?: string }) => void;
	http?: HttpClientConfig;
	now?: () => number;
	random?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const detectBlockKind = (data: Json): { state: "challenge_required" | "rate_limited"; reason: string } | null => {
	const message = typeof data.message === "string" ? data.message : "";
	const lower = message.toLowerCase();
	if (
		data.challenge ||
		data.checkpoint_url ||
		data.lock === true ||
		data.sentry_block === true ||
		data.error_type === "sentry_block" ||
		message === "challenge_required" ||
		message === "checkpoint_required" ||
		message === "consent_required" ||
		lower.includes("automated behavior") ||
		lower.includes("compromised")
	) {
		const reason =
			data.sentry_block === true || data.error_type === "sentry_block"
				? "sentry_block"
				: message === "consent_required"
					? "consent_required"
					: "challenge_required";
		return { state: "challenge_required", reason };
	}
	if (
		data.feedback_required === true ||
		data.spam === true ||
		message === "feedback_required" ||
		lower.includes("please wait a few minutes") ||
		lower.includes("try again later") ||
		lower.includes("too many requests")
	) {
		const reason =
			data.spam === true
				? "spam"
				: data.feedback_required === true || message === "feedback_required"
					? "feedback_required"
					: "rate_limited";
		return { state: "rate_limited", reason };
	}
	return null;
};

/** 認証を保持するローカル専用クライアント。外部へ任意path・raw応答を公開しない。 */
export class InstagramHttpClient {
	readonly #session: Session;
	readonly #file: string;
	readonly #options: ClientOptions;
	readonly #httpConfig: ResolvedHttpClientConfig;
	readonly #now: () => number;
	readonly #random: () => number;
	readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	#closed = false;
	#wwwClaim = "0";
	#igURur = "";
	#igUShbid = "";
	#igUShbts = "";
	#tokens: { lsd: string; dtsg: string; av: string } | undefined;
	#verifiedAccount: { account: StoryAccount; at: number } | null = null;
	#lastRequestFinishedAt = 0;
	#recentRequestTimestamps: number[] = [];
	readonly #commentTargets = new Set<string>();
	readonly #commentAttempts = new Set<string>();
	private constructor(session: Session, file: string, options: ClientOptions) {
		this.#session = session;
		this.#file = file;
		this.#options = options;
		this.#httpConfig = {
			...defaultHttpConfig,
			...options.http,
		};
		this.#now = options.now ?? (() => Date.now());
		this.#random = options.random ?? (() => Math.random());
		this.#sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
	}
	get sessionAccount(): StoryAccount {
		return { ...this.#session.account };
	}
	get hasVerifiedAccount(): boolean {
		return this.#verifiedAccount !== null;
	}
	invalidateVerifiedAccount(): void {
		this.#verifiedAccount = null;
	}
	#cachedAccount(maxAgeMs: number): StoryAccount | null {
		if (maxAgeMs <= 0 || !this.#verifiedAccount) return null;
		if (this.#now() - this.#verifiedAccount.at < maxAgeMs) return { ...this.#verifiedAccount.account };
		return null;
	}
	#locale(): string {
		return this.#session.mobile?.locale ?? this.#httpConfig.locale;
	}
	#country(): string {
		return this.#session.mobile?.country ?? this.#httpConfig.country;
	}
	#timezoneOffsetSeconds(): number {
		return this.#session.mobile?.timezoneOffsetSeconds ?? this.#httpConfig.timezoneOffsetSeconds;
	}
	async #pace(signal: AbortSignal, isWrite: boolean): Promise<void> {
		const { minRequestGapMs, jitterMs, maxRequestsPerMinute } = this.#httpConfig;
		const now = this.#now();
		this.#recentRequestTimestamps = this.#recentRequestTimestamps.filter((ts) => now - ts < 60_000);
		if (this.#recentRequestTimestamps.length >= maxRequestsPerMinute) {
			const oldest = this.#recentRequestTimestamps[0] ?? now;
			const windowWait = Math.max(0, 60_000 - (now - oldest) + 50);
			if (windowWait > 0) {
				try {
					await this.#sleep(windowWait, signal);
				} catch {
					throw new StoryError("INTERRUPTED", "HTTP操作が中断されました");
				}
			}
			const afterWindow = this.#now();
			this.#recentRequestTimestamps = this.#recentRequestTimestamps.filter((ts) => afterWindow - ts < 60_000);
		}
		if (this.#lastRequestFinishedAt > 0 && (minRequestGapMs > 0 || jitterMs > 0)) {
			const baseGap = isWrite ? Math.round(minRequestGapMs * 1.5) : minRequestGapMs;
			const extra = jitterMs > 0 ? Math.floor(Math.max(0, Math.min(0.999999, this.#random())) * jitterMs) : 0;
			const elapsed = this.#now() - this.#lastRequestFinishedAt;
			const waitMs = baseGap + extra - elapsed;
			if (waitMs > 0) {
				try {
					await this.#sleep(waitMs, signal);
				} catch {
					throw new StoryError("INTERRUPTED", "HTTP操作が中断されました");
				}
			}
		}
		this.#recentRequestTimestamps.push(this.#now());
	}
	static async open(file: string, options: ClientOptions = {}) {
		try {
			const stat = await fs.lstat(file);
			if (
				!stat.isFile() ||
				stat.size > 65536 ||
				(process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))
			)
				throw new Error("SESSION_PERMISSIONS");
			const session = sessionSchema.parse(JSON.parse(await fs.readFile(file, "utf8")));
			const names = session.cookies.map((cookie) => cookie.name);
			if (
				new Set(names).size !== names.length ||
				!["sessionid", "csrftoken", "ds_user_id"].every((name) => names.includes(name))
			)
				throw new Error("SESSION_COOKIES");
			if (session.cookies.find((cookie) => cookie.name === "ds_user_id")?.value !== session.account.id)
				throw new Error("SESSION_ACCOUNT");
			return new InstagramHttpClient(session, file, options);
		} catch {
			throw new StoryError("SESSION_NOT_READY", "HTTP用セッションがないか、内容・所有者・アクセス権が不正です");
		}
	}
	#cookie(name: string) {
		return this.#session.cookies.find((cookie) => cookie.name === name)?.value ?? "";
	}
	async #saveSession() {
		const temporary = path.join(path.dirname(this.#file), `.${randomUUID()}.tmp`);
		try {
			await fs.writeFile(temporary, `${JSON.stringify(this.#session)}\n`, { mode: 0o600, flag: "wx" });
			await fs.rename(temporary, this.#file);
		} catch {
			throw new StoryError("STORAGE_UNAVAILABLE", "HTTPセッションを保存できません");
		} finally {
			await fs.unlink(temporary).catch(() => undefined);
		}
	}
	async #mobileHeaders(): Promise<Record<string, string>> {
		let mobileChanged = false;
		const previousMobile = this.#session.mobile ? { ...this.#session.mobile } : undefined;
		if (!this.#session.mobile) {
			this.#session.mobile = {
				uuid: randomUUID(),
				androidId: `android-${randomBytes(8).toString("hex")}`,
				familyDeviceId: randomUUID(),
			};
			mobileChanged = true;
		} else if (!this.#session.mobile.familyDeviceId) {
			this.#session.mobile = {
				...this.#session.mobile,
				familyDeviceId: randomUUID(),
			};
			mobileChanged = true;
		}
		if (mobileChanged) {
			try {
				await this.#saveSession();
			} catch (error) {
				this.#session.mobile = previousMobile;
				throw error;
			}
		}
		// 保存済みセッションの表現だけを変える。ログイン要求や端末認証の偽造は行わない。
		const authorization = Buffer.from(
			JSON.stringify({
				ds_user_id: this.#session.account.id,
				sessionid: this.#cookie("sessionid"),
				should_use_header_over_cookies: true,
			}),
		).toString("base64");
		const locale = this.#locale();
		const country = this.#country();
		const timezoneOffset = String(this.#timezoneOffsetSeconds());
		const acceptLanguage = locale === "en_US" ? "en-US" : `${locale.replace("_", "-")}, en-US;q=0.8`;
		const mid = this.#cookie("mid");
		const rur = this.#igURur || this.#cookie("rur");
		return {
			"User-Agent": `Instagram 449.0.0.52.84 Android (34/14; 480dpi; 1344x2992; Google/google; Pixel 8 Pro; husky; husky; ${locale}; 1079242191)`,
			Authorization: `Bearer IGT:2:${authorization}`,
			"Accept-Language": acceptLanguage,
			"X-IG-App-ID": "567067343352427",
			"IG-INTENDED-USER-ID": this.#session.account.id,
			"IG-U-DS-USER-ID": this.#session.account.id,
			"X-IG-Device-ID": this.#session.mobile.uuid,
			"X-IG-Android-ID": this.#session.mobile.androidId,
			...(this.#session.mobile.familyDeviceId ? { "X-IG-Family-Device-ID": this.#session.mobile.familyDeviceId } : {}),
			"X-IG-Capabilities": "3brTv10=",
			"X-IG-Connection-Type": "WIFI",
			"X-IG-App-Locale": locale,
			"X-IG-Device-Locale": locale,
			"X-IG-App-Startup-Country": country,
			"X-IG-Timezone-Offset": timezoneOffset,
			"X-IG-WWW-Claim": this.#wwwClaim,
			"X-FB-HTTP-Engine": "Liger",
			...(mid ? { "X-MID": mid } : {}),
			...(rur ? { "IG-U-RUR": rur } : {}),
			...(this.#igUShbid ? { "IG-U-SHBID": this.#igUShbid } : {}),
			...(this.#igUShbts ? { "IG-U-SHBTS": this.#igUShbts } : {}),
		};
	}
	async #json(
		host: "www.instagram.com" | "i.instagram.com",
		endpoint: string,
		signal: AbortSignal,
		body?: URLSearchParams | Uint8Array,
		extraHeaders: Record<string, string> = {},
		kind: "json" | "html" | "rupload-init" = "json",
		mobile = false,
	): Promise<Json> {
		if (this.#closed || signal.aborted) throw new StoryError("INTERRUPTED", "HTTP操作が中断されました");
		const now = this.#now() / 1000;
		if (
			this.#session.cookies.some(
				(cookie) =>
					cookie.name === "sessionid" && cookie.expires !== null && cookie.expires > 0 && cookie.expires <= now,
			)
		) {
			this.#verifiedAccount = null;
			this.#options.onSessionError?.("login_required", { reason: "session_expired" });
			throw new StoryError("SESSION_NOT_READY", "保存済みログインの有効期限が切れています");
		}
		const headers = mobile
			? { ...(await this.#mobileHeaders()), ...extraHeaders }
			: {
					"User-Agent": this.#session.userAgent,
					Cookie: this.#session.cookies
						.filter((cookie) => cookie.expires === null || cookie.expires <= 0 || cookie.expires > now)
						.map((cookie) => `${cookie.name}=${cookie.value}`)
						.join("; "),
					"X-CSRFToken": this.#cookie("csrftoken"),
					"X-IG-App-ID": "936619743392459",
					"X-IG-WWW-Claim": this.#wwwClaim,
					"X-Requested-With": "XMLHttpRequest",
					Origin: "https://www.instagram.com",
					Referer: "https://www.instagram.com/",
					// 2026-12以降、Sec-Fetch-*のないWeb API要求にはJSONではなくHTMLシェルが返る。
					...(kind === "html"
						? {}
						: { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }),
					...extraHeaders,
				};
		if (body instanceof URLSearchParams && !mobile) {
			// Webアプリ（PolarisInstapi + SprinkleConfig）と同じjazoestをPOSTへ添える。
			const csrf = this.#cookie("csrftoken");
			if (csrf && !body.has("jazoest")) {
				let sum = 0;
				for (let index = 0; index < csrf.length; index++) sum += csrf.charCodeAt(index);
				body.set("jazoest", `2${sum}`);
			}
		}
		await this.#pace(signal, body !== undefined);
		try {
			// fetchには再試行を実装しない。認証付きリダイレクトも追跡しない。
			const response = await (this.#options.fetch ?? fetch)(`https://${host}${endpoint}`, {
				method: body === undefined ? "GET" : "POST",
				headers,
				redirect: "manual",
				signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
				...(body === undefined ? {} : { body: body instanceof URLSearchParams ? body : Buffer.from(body) }),
			});
			if (response.status >= 300 && response.status < 400) {
				this.#verifiedAccount = null;
				this.#options.onSessionError?.("login_required", { reason: "redirect" });
				throw new StoryError(
					"SESSION_NOT_READY",
					"Instagramのリダイレクトを拒否しました。手動でログインを確認してください",
				);
			}
			if (response.status === 429) {
				this.#verifiedAccount = null;
				this.#options.onSessionError?.("rate_limited", { reason: "http_429" });
				throw new StoryError("SESSION_NOT_READY", "Instagramの利用制限により停止しました。自動再試行しません");
			}
			if ([401, 403].includes(response.status) && kind === "html") {
				this.#verifiedAccount = null;
				this.#options.onSessionError?.("login_required", { reason: "html_auth_rejected" });
				throw new StoryError("SESSION_NOT_READY", "Instagramへ手動で再ログインしてください");
			}
			if (kind === "html") {
				if (!response.ok) throw new StoryError("CATALOG_STALE", "Webの認証情報を確認できません");
				await this.#refreshCookies(response.headers);
				return { html: await response.text() };
			}
			let data: Json;
			const raw = (await response.text()).replace(/^for \(;;\);/, "");
			try {
				data = object(parseJson(raw));
			} catch {
				const firstLine = raw.trim().split(/\r?\n/)[0] ?? "";
				if (endpoint === "/graphql/query" && firstLine.startsWith("{")) {
					try {
						data = object(parseJson(firstLine));
					} catch {
						throw new StoryError(
							"CATALOG_STALE",
							`Instagramの応答形式を確認できません: HTTP ${response.status} ${raw.slice(0, 200)}`,
						);
					}
				} else {
					// 認証値を含まない応答先頭だけを残し、応答形式の変化を調査できるようにする。
					throw new StoryError(
						"CATALOG_STALE",
						`Instagramの応答形式を確認できません: HTTP ${response.status} ${raw.slice(0, 200)}`,
					);
				}
			}
			const block = detectBlockKind(data);
			if (block) {
				this.#verifiedAccount = null;
				this.#options.onSessionError?.(block.state, { reason: block.reason });
				throw new StoryError(
					"SESSION_NOT_READY",
					block.state === "challenge_required"
						? "Instagramで手動の追加認証が必要です"
						: "Instagramの利用制限または自動化警告を検知したため停止しました。自動再試行しません",
				);
			}
			if ([401, 403].includes(response.status) || data.message === "login_required") {
				this.#verifiedAccount = null;
				this.#options.onSessionError?.("login_required", {
					reason: mobile ? "mobile_auth_rejected" : "web_auth_rejected",
				});
				if (mobile)
					throw new StoryError(
						"FEED_SHARE_UNAVAILABLE",
						"モバイルAPIで保存済みセッションを利用できません。公開しません",
					);
				throw new StoryError("SESSION_NOT_READY", "Instagramへ手動で再ログインしてください");
			}
			if (
				!response.ok ||
				(kind === "rupload-init"
					? !Number.isSafeInteger(data.offset) ||
						Number(data.offset) < 0 ||
						data.error ||
						(data.status !== undefined && data.status !== "ok")
					: endpoint === "/graphql/query"
						? !data.data || data.errors || data.error
						: data.status !== "ok")
			) {
				// 認証値を含まない応答概要を残し、受理されなかった理由を調査できるようにする。
				const summary = JSON.stringify(data).slice(0, 400);
				throw new StoryError("CATALOG_STALE", `Instagramによる受付を確認できません: ${summary}`);
			}
			await this.#refreshCookies(response.headers);
			return data;
		} catch (error) {
			if (error instanceof StoryError) throw error;
			throw new StoryError(
				signal.aborted ? "INTERRUPTED" : "CATALOG_STALE",
				"InstagramとのHTTP通信を確認できません。自動再試行しません",
			);
		} finally {
			this.#lastRequestFinishedAt = this.#now();
		}
	}
	async #refreshCookies(headers: Headers) {
		const claim = headers.get("x-ig-set-www-claim");
		if (claim && safeValue.safeParse(claim).success) this.#wwwClaim = claim;
		const rurHeader = headers.get("ig-set-ig-u-rur");
		if (rurHeader && safeValue.safeParse(rurHeader).success) this.#igURur = rurHeader;
		const shbid = headers.get("ig-set-ig-u-shbid");
		if (shbid && safeValue.safeParse(shbid).success) this.#igUShbid = shbid;
		const shbts = headers.get("ig-set-ig-u-shbts");
		if (shbts && safeValue.safeParse(shbts).success) this.#igUShbts = shbts;
		let changed = false;
		const midHeader = headers.get("ig-set-x-mid");
		if (midHeader && safeValue.safeParse(midHeader).success) {
			const oldMid = this.#session.cookies.find((cookie) => cookie.name === "mid");
			if (oldMid) {
				if (oldMid.value !== midHeader) {
					oldMid.value = midHeader;
					changed = true;
				}
			} else {
				this.#session.cookies.push({
					name: "mid",
					value: midHeader,
					domain: ".instagram.com",
					path: "/",
					secure: true,
					expires: null,
				});
				changed = true;
			}
		}
		for (const value of headers.getSetCookie()) {
			const parts = value.split(";");
			const first = parts[0] ?? "";
			const separator = first.indexOf("=");
			const name = first.slice(0, separator);
			const raw = first.slice(separator + 1);
			if (!cookieNames.has(name)) continue;
			if (!safeValue.safeParse(raw).success) {
				this.#verifiedAccount = null;
				this.#options.onSessionError?.("login_required", { reason: "cookie_cleared" });
				throw new StoryError("SESSION_NOT_READY", "認証Cookieが無効化されました");
			}
			if (name === "ds_user_id" && raw !== this.#session.account.id) {
				this.#verifiedAccount = null;
				this.#options.onSessionError?.("session_not_ready", { reason: "account_changed" });
				throw new StoryError("ACCOUNT_CHANGED", "認証アカウントが変わりました");
			}
			const old = this.#session.cookies.find((cookie) => cookie.name === name);
			const expiresText = parts
				.find((part) => /^\s*expires=/i.test(part))
				?.trim()
				.slice(8);
			const expires = expiresText ? Date.parse(expiresText) / 1000 : (old?.expires ?? null);
			if (expires !== null && !Number.isFinite(expires)) continue;
			if (old) {
				changed ||= old.value !== raw || old.expires !== expires;
				old.value = raw;
				old.expires = expires;
			} else {
				this.#session.cookies.push({ name, value: raw, domain: ".instagram.com", path: "/", secure: true, expires });
				changed = true;
			}
		}
		if (changed) await this.#saveSession();
	}
	async getMobileAccount(signal: AbortSignal, options: AccountVerifyOptions = {}): Promise<StoryAccount> {
		if (!options.forceRefresh) {
			const cached = this.#cachedAccount(options.maxAgeMs ?? this.#httpConfig.accountVerifyCacheMs);
			if (cached) return cached;
		}
		const data = await this.#json(
			"i.instagram.com",
			"/api/v1/accounts/current_user/?edit=true",
			signal,
			undefined,
			{},
			"json",
			true,
		);
		const user = object(data.user);
		if (numericId(user.pk) !== this.#session.account.id || user.username !== this.#session.account.username) {
			this.#verifiedAccount = null;
			this.#options.onSessionError?.("session_not_ready", { reason: "account_changed" });
			throw new StoryError("ACCOUNT_CHANGED", "モバイルAPIの投稿先アカウントが一致しません");
		}
		this.#verifiedAccount = { account: { ...this.#session.account }, at: this.#now() };
		return { ...this.#session.account };
	}
	async resolveOwnStory(
		account: StoryAccount,
		audience: "all" | "close_friends",
		mediaId: string | null,
		after: number,
		before: number,
		signal: AbortSignal,
	): Promise<string> {
		const current = await this.getMobileAccount(signal);
		if (current.id !== account.id || current.username !== account.username)
			throw new StoryError("ACCOUNT_CHANGED", "コメント先のアカウントが一致しません");
		const data = await this.#json(
			"i.instagram.com",
			`/api/v1/feed/user/${account.id}/story/`,
			signal,
			undefined,
			{},
			"json",
			true,
		);
		const reel = object(data.reel);
		if (numericId(object(reel.user).pk) !== account.id || !Array.isArray(reel.items))
			throw new StoryError("COMMENT_UNAVAILABLE", "自分のストーリー一覧を確認できません");
		const candidates = reel.items.map(object).filter((item) => {
			const id = numericId(item.pk);
			return id && (mediaId ? id === mediaId : Number(item.taken_at) >= after && Number(item.taken_at) <= before);
		});
		const item = candidates[0];
		if (
			candidates.length !== 1 ||
			!item ||
			(item.user && numericId(object(item.user).pk) !== account.id) ||
			(audience === "close_friends" ? item.audience !== "besties" : item.audience === "besties") ||
			item.comments_disabled === true ||
			item.commenting_disabled_for_viewer === true
		)
			throw new StoryError("COMMENT_UNAVAILABLE", "コメント先の所有者・公開範囲・コメント許可を照合できません");
		this.#commentTargets.add(String(item.pk));
		return String(item.pk);
	}
	async findOwnStoryComment(mediaId: string, text: string, signal: AbortSignal): Promise<string | null> {
		validateId(mediaId);
		if (!this.#commentTargets.has(mediaId))
			throw new StoryError("MEDIA_NOT_ALLOWED", "自分のストーリーの照合が必要です");
		const data = await this.#json(
			"i.instagram.com",
			`/api/v1/media/story_comment/fetch/?${new URLSearchParams({ media_id: `${mediaId}_${this.#session.account.id}` })}`,
			signal,
			undefined,
			{},
			"json",
			true,
		);
		if (!Array.isArray(data.comments) || data.has_more_comments !== false || data.has_more_headload_comments === true)
			throw new StoryError("COMMENT_UNAVAILABLE", "コメントの全件照合ができません");
		const matches = data.comments
			.map(object)
			.filter(
				(c) =>
					object(c.user).pk !== undefined &&
					numericId(object(c.user).pk) === this.#session.account.id &&
					numericId(c.media_id) === mediaId &&
					c.is_created_by_media_owner === true &&
					c.text === text,
			);
		if (matches.length > 1) throw new StoryError("COMMENT_UNKNOWN", "同じコメントが複数あり、一意に確認できません");
		return matches.length === 1 ? numericId(matches[0]?.pk) : null;
	}
	async commentOwnStory(
		mediaId: string,
		text: string,
		creationKey: string,
		beforeSend: () => Promise<void>,
		signal: AbortSignal,
	): Promise<string> {
		validateId(mediaId);
		if (!text || text.length > 2200 || !z.string().uuid().safeParse(creationKey).success)
			throw new StoryError("INVALID_INPUT", "コメント本文と操作IDが必要です");
		const existing = await this.findOwnStoryComment(mediaId, text, signal);
		if (existing) return existing;
		if (this.#commentAttempts.has(creationKey)) throw new StoryError("COMMENT_UNKNOWN", "コメント要求は再送しません");
		const mobile = this.#session.mobile;
		if (!mobile) throw new StoryError("SESSION_NOT_READY", "モバイル用の端末情報を確認できません");
		// 449系の専用経路は文脈・本人ID・端末IDをsigned_bodyに含める。任意の画面履歴は捏造しない。
		const body = new URLSearchParams({
			signed_body: `SIGNATURE.${JSON.stringify({
				comment_text: text,
				media_id: `${mediaId}_${this.#session.account.id}`,
				container_module: "stories_viewer",
				_uuid: mobile.uuid,
				_uid: this.#session.account.id,
			})}`,
		});
		await beforeSend();
		this.#commentAttempts.add(creationKey);
		const data = await this.#json(
			"i.instagram.com",
			"/api/v1/media/story_comment/post/",
			signal,
			body,
			{},
			"json",
			true,
		);
		const comment = object(data.comment_dict);
		const id = numericId(comment.pk);
		const found = await this.findOwnStoryComment(mediaId, text, signal);
		if (
			!found ||
			(id !== null &&
				(numericId(object(comment.user).pk) !== this.#session.account.id || comment.text !== text || found !== id))
		)
			throw new StoryError("COMMENT_UNKNOWN", "コメント送信後の照合ができません。再送しません");
		return found;
	}
	/** 自分のアカウント固定のプロフィール数値読み取り。任意のユーザー指定は受け付けない。 */
	async getOwnProfileCounts(
		signal: AbortSignal,
	): Promise<{ account: StoryAccount; followerCount: number | null; followingCount: number | null }> {
		const account = await this.getMobileAccount(signal);
		const data = await this.#json(
			"i.instagram.com",
			`/api/v1/users/${account.id}/info/`,
			signal,
			undefined,
			{},
			"json",
			true,
		);
		const user = object(data.user);
		const userId = numericId(user.pk ?? user.pk_id ?? user.id);
		if (userId !== null && userId !== account.id)
			throw new StoryError("ACCOUNT_CHANGED", "モバイルAPIのプロフィール読み取り先が一致しません");
		if (userId === null) throw new StoryError("CATALOG_STALE", "自分のユーザーIDを確認できません");
		const toCount = (value: unknown): number | null =>
			typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
		let followerCount = toCount(user.follower_count);
		let followingCount = toCount(user.following_count);
		if (followerCount === null && followingCount === null) {
			// モバイル応答から両方のカウントが欠けた場合だけ、自分のユーザー名固定のWeb読み取りへフォールバックする。
			try {
				const webData = await this.#json(
					"www.instagram.com",
					`/api/v1/users/web_profile_info/?username=${encodeURIComponent(account.username)}`,
					signal,
				);
				const webUser = object(object(webData.data).user);
				if (numericId(webUser.id) === account.id) {
					followerCount = toCount(object(webUser.edge_followed_by).count);
					followingCount = toCount(object(webUser.edge_follow).count);
				}
			} catch (error) {
				if (
					error instanceof StoryError &&
					(error.code === "SESSION_NOT_READY" || error.code === "ACCOUNT_CHANGED" || error.code === "INTERRUPTED")
				)
					throw error;
				// Web API側の応答形式変化（CATALOG_STALE 等）はフォールバック失敗として扱い、nullのまま進める。
			}
		}
		return { account, followerCount, followingCount };
	}
	/** 自分のフォロワー/フォロー1ページ分の読み取り。セッションの本人ID以外へは送らない。 */
	async listOwnFriendshipsPage(
		kind: "followers" | "following",
		maxId: string | null,
		signal: AbortSignal,
	): Promise<{ users: FollowerUser[]; nextMaxId: string | null; hasMore: boolean }> {
		validateId(this.#session.account.id);
		if (
			maxId !== null &&
			(typeof maxId !== "string" || maxId.length === 0 || maxId.length > 512 || /[\r\n\0]/.test(maxId))
		)
			throw new StoryError("INVALID_INPUT", "ページングIDが不正です");
		const params = new URLSearchParams({ count: "50" });
		if (kind === "followers") params.set("search_surface", "follow_list_page");
		if (maxId !== null) params.set("max_id", maxId);
		const data = await this.#json(
			"i.instagram.com",
			`/api/v1/friendships/${this.#session.account.id}/${kind}/?${params.toString()}`,
			signal,
			undefined,
			{},
			"json",
			true,
		);
		if (!Array.isArray(data.users)) throw new StoryError("CATALOG_STALE", "フォロワー一覧の応答形式を確認できません");
		const users: FollowerUser[] = [];
		for (const rawEntry of data.users) {
			const entry = object(rawEntry);
			const id = numericId(entry.pk ?? entry.pk_id ?? entry.id);
			const rawUsername = entry.username;
			const username =
				typeof rawUsername === "string" &&
				rawUsername.length > 0 &&
				rawUsername.length <= 64 &&
				![...rawUsername].some((char) => char.charCodeAt(0) < 0x20)
					? rawUsername
					: null;
			if (!id || !username)
				throw new StoryError("CATALOG_STALE", "フォロワー一覧の要素にIDまたはユーザー名がありません");
			const fullName = typeof entry.full_name === "string" ? entry.full_name.slice(0, 300) : "";
			users.push({
				id,
				username,
				fullName,
				isPrivate: entry.is_private === true,
				isVerified: entry.is_verified === true,
			});
		}
		const nextMaxId =
			typeof data.next_max_id === "string" && data.next_max_id.length > 0
				? data.next_max_id
				: typeof data.next_max_id === "number" && Number.isSafeInteger(data.next_max_id)
					? String(data.next_max_id)
					: null;
		return { users, nextMaxId, hasMore: data.has_more === true || nextMaxId !== null };
	}
	async getAccount(signal: AbortSignal, options: AccountVerifyOptions = {}): Promise<StoryAccount> {
		if (!options.forceRefresh) {
			const cached = this.#cachedAccount(options.maxAgeMs ?? this.#httpConfig.accountVerifyCacheMs);
			if (cached) return cached;
		}
		if (this.#httpConfig.accountCheckMode === "mobile") return await this.getMobileAccount(signal, options);
		// Web用の固定読み取りAPI。編集・保存の要求は送らない。
		const data = await this.#json("www.instagram.com", "/api/v1/accounts/edit/web_form_data/", signal);
		const username = object(data.form_data).username;
		// 2026-12以降、web_form_dataからusernameが消えた。web_then_mobile指定時のみモバイルAPIへ切り替える。
		if (username === undefined) {
			if (this.#httpConfig.accountCheckMode === "web_then_mobile") return await this.getMobileAccount(signal, options);
			throw new StoryError("CATALOG_STALE", "Webアカウント照合の応答にユーザー名がありません");
		}
		if (username !== this.#session.account.username) {
			this.#verifiedAccount = null;
			this.#options.onSessionError?.("session_not_ready", { reason: "account_changed" });
			throw new StoryError("ACCOUNT_CHANGED", "保存した投稿先と実ログインアカウントが一致しません");
		}
		this.#verifiedAccount = { account: { ...this.#session.account }, at: this.#now() };
		return { ...this.#session.account };
	}
	async #feedPost(shortcode: string, signal: AbortSignal): Promise<{ post: StoryFeedPost; image: string }> {
		if (!/^[A-Za-z0-9_-]{1,16}$/.test(shortcode)) throw new StoryError("INVALID_INPUT", "投稿コードが不正です");
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		const id = [...shortcode].reduce((n, c) => n * 64n + BigInt(alphabet.indexOf(c)), 0n).toString();
		const data = await this.#json("www.instagram.com", `/api/v1/media/${id}/info/`, signal);
		const items = Array.isArray(data.items) ? data.items : [];
		const media = object(items[0]);
		const user = object(media.user);
		const owner = numericId(user.pk ?? user.id);
		if (items.length !== 1 || numericId(media.pk) !== id || media.code !== shortcode || !owner)
			throw new StoryError("CATALOG_STALE", "元投稿のIDと所有者を照合できません");
		if (user.is_private !== false || media.can_viewer_reshare !== true || media.ig_media_sharing_disabled !== false)
			throw new StoryError("MEDIA_NOT_ALLOWED", "公開・ストーリー共有の許可を確認できません");
		const candidates = object(media.image_versions2).candidates;
		const image = object(Array.isArray(candidates) ? candidates[0] : undefined);
		if (
			typeof user.username !== "string" ||
			!/^[A-Za-z0-9._]{1,30}$/.test(user.username) ||
			typeof image.url !== "string" ||
			!Number.isSafeInteger(image.width) ||
			!Number.isSafeInteger(image.height) ||
			Number(image.width) <= 0 ||
			Number(image.height) <= 0 ||
			![1, 2, 8].includes(Number(media.media_type))
		)
			throw new StoryError("CATALOG_STALE", "元投稿の画像情報を確認できません");
		return {
			post: {
				shortcode,
				mediaId: id,
				ownerId: owner,
				username: user.username,
				width: Number(image.width),
				height: Number(image.height),
				carouselCount: Array.isArray(media.carousel_media) ? media.carousel_media.length : 1,
				...(Array.isArray(media.coauthor_producers)
					? {
							collaborators: media.coauthor_producers
								.map((item) => object(item).username)
								.filter((name): name is string => typeof name === "string" && /^[A-Za-z0-9._]{1,30}$/.test(name)),
						}
					: {}),
			},
			image: image.url,
		};
	}
	async getFeedPost(shortcode: string, signal: AbortSignal): Promise<StoryFeedPost> {
		return (await this.#feedPost(shortcode, signal)).post;
	}
	async getFeedImage(shortcode: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; mimeType: string }> {
		const { image } = await this.#feedPost(shortcode, signal);
		const url = new URL(image);
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.port ||
			![".cdninstagram.com", ".fbcdn.net"].some((domain) => url.hostname.endsWith(domain))
		)
			throw new StoryError("MEDIA_NOT_ALLOWED", "Instagram画像CDN以外へアクセスしません");
		try {
			// 署名付きURLはローカル応答・ログへ返さず、CDNへ認証Cookieを送らない。
			const response = await (this.#options.fetch ?? fetch)(url.href, {
				redirect: "manual",
				signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
			});
			const mimeType = response.headers.get("content-type")?.split(";")[0] ?? "";
			if (!response.ok || !["image/jpeg", "image/png"].includes(mimeType) || !response.body)
				throw new StoryError("MEDIA_INVALID", "元投稿の画像を取得できません");
			const chunks: Uint8Array[] = [];
			let size = 0;
			for await (const chunk of response.body) {
				size += chunk.length;
				if (size > 8 * 1024 * 1024) throw new StoryError("MEDIA_TOO_LARGE", "元投稿の画像は8MiB以下が必要です");
				chunks.push(chunk);
			}
			return { bytes: Buffer.concat(chunks), mimeType };
		} catch (error) {
			if (error instanceof StoryError) throw error;
			throw new StoryError("MEDIA_INVALID", "元投稿の画像通信を確認できません");
		}
	}
	async #webTokens(signal: AbortSignal) {
		if (this.#tokens) return this.#tokens;
		const { html } = await this.#json(
			"www.instagram.com",
			`/${this.#session.account.username}/`,
			signal,
			undefined,
			{ "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none" },
			"html",
		);
		if (typeof html !== "string") throw new StoryError("CATALOG_STALE", "Webの認証情報を取得できません");
		const lsd = /"LSD",\[\],\{"token":"([^"]+)"/.exec(html)?.[1] ?? /"lsd":"([^"]+)"/.exec(html)?.[1];
		const dtsg =
			/"DTSGInitialData",\[\],\{"token":"([^"]+)"/.exec(html)?.[1] ?? /"dtsg":\{"token":"([^"]+)"/.exec(html)?.[1];
		const av = /"IG_USER_EIMU":"(\d+)"/.exec(html)?.[1];
		if (!lsd || !dtsg || !av || lsd.length > 1024 || dtsg.length > 2048)
			throw new StoryError("CATALOG_STALE", "Webの認証形式が変わりました");
		this.#tokens = { lsd, dtsg, av };
		return this.#tokens;
	}
	async #highlightConnection(
		kind: "tray" | "items",
		variables: Json,
		signal: AbortSignal,
	): Promise<{ nodes: Json[]; next: string | null }> {
		// gallery-dl 8770e6e9c0で更新された固定の読み取りクエリ2件だけを使用する。
		const operation =
			kind === "tray" ? "PolarisProfileStoryHighlightsTrayContentQuery" : "PolarisStoriesV3HighlightsPageQuery";
		const field = kind === "tray" ? "highlights" : "xdt_api__v1__feed__reels_media__connection";
		const docId = kind === "tray" ? "26970053832668570" : "28325328583775973";
		const { lsd, dtsg, av } = await this.#webTokens(signal);
		const data = await this.#json(
			"www.instagram.com",
			"/graphql/query",
			signal,
			new URLSearchParams({
				av,
				__d: "www",
				__user: "0",
				__a: "1",
				__comet_req: "7",
				__crn: "comet.igweb.PolarisProfilePostsTabRoute",
				fb_dtsg: dtsg,
				lsd,
				jazoest: `2${Array.from(dtsg).reduce((sum, char) => sum + char.charCodeAt(0), 0)}`,
				fb_api_caller_class: "RelayModern",
				fb_api_req_friendly_name: operation,
				server_timestamps: "true",
				doc_id: docId,
				variables: JSON.stringify(variables),
			}),
			{
				"X-FB-Friendly-Name": operation,
				"X-FB-LSD": lsd,
				"X-Root-Field-Name": field,
				"X-ASBD-ID": "359341",
				"Sec-Fetch-Site": "same-origin",
				"Sec-Fetch-Mode": "cors",
				"Sec-Fetch-Dest": "empty",
			},
		);
		const connection = object(object(data.data)[field]);
		if (!Array.isArray(connection.edges)) throw new StoryError("CATALOG_STALE", "ハイライトの応答形式を確認できません");
		const info = object(connection.page_info);
		if (
			typeof info.has_next_page !== "boolean" ||
			(info.has_next_page && (typeof info.end_cursor !== "string" || !info.end_cursor))
		)
			throw new StoryError("CATALOG_STALE", "ハイライトの全件取得を確認できません");
		return {
			nodes: connection.edges.map((edge: unknown) => object(object(edge).node)),
			next: info.has_next_page ? String(info.end_cursor) : null,
		};
	}
	async #allHighlights(kind: "tray" | "items", variables: Json, signal: AbortSignal): Promise<Json[]> {
		const nodes: Json[] = [];
		const cursors = new Set<string>();
		let after: string | null = null;
		for (let page = 0; page < 100; page++) {
			const result = await this.#highlightConnection(kind, { ...variables, after }, signal);
			nodes.push(...result.nodes);
			if (!result.next) return nodes;
			if (cursors.has(result.next)) break;
			cursors.add(result.next);
			after = result.next;
		}
		throw new StoryError("CATALOG_STALE", "ハイライトのページングが完了しません。途中結果は返しません");
	}
	async listHighlights(signal: AbortSignal): Promise<{ account: StoryAccount; highlights: Highlight[] }> {
		const account = await this.getAccount(signal);
		const nodes = await this.#allHighlights("tray", { user_id: account.id }, signal);
		const highlights = nodes.map((reel) => {
			const id = typeof reel.id === "string" ? /^highlight:(\d+)$/.exec(reel.id)?.[1] : undefined;
			if (
				!id ||
				typeof reel.title !== "string" ||
				numericId(object(reel.user).pk ?? object(reel.user).id) !== account.id
			)
				throw new StoryError("CATALOG_STALE", "自分のハイライトを照合できません");
			return { id, title: reel.title };
		});
		return { account, highlights };
	}
	async highlightItems(id: string, signal: AbortSignal): Promise<string[]> {
		validateId(id);
		const reels = await this.#allHighlights(
			"items",
			{
				initial_reel_id: `highlight:${id}`,
				reel_ids: [`highlight:${id}`],
				first: 3,
				last: 2,
				__relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true,
			},
			signal,
		);
		if (reels.length !== 1) throw new StoryError("CATALOG_STALE", "対象ハイライトを一意に照合できません");
		const reel = reels[0] ?? {};
		if (
			reel.id !== `highlight:${id}` ||
			numericId(object(reel.user).pk ?? object(reel.user).id) !== this.#session.account.id ||
			!Array.isArray(reel.items)
		)
			throw new StoryError("CATALOG_STALE", "登録済みストーリーを照合できません");
		return reel.items.map((item: unknown) => {
			const media = object(item);
			const pk = numericId(media.pk);
			if (!pk || (media.user && numericId(object(media.user).pk ?? object(media.user).id) !== this.#session.account.id))
				throw new StoryError("CATALOG_STALE", "登録済みメディアのIDを確認できません");
			return pk;
		});
	}
	async addHighlightStory(
		id: string,
		mediaId: string,
		signal: AbortSignal,
		title: string | undefined = undefined,
	): Promise<void> {
		validateId(id);
		validateId(mediaId);
		// Webのedit_reelはPOSTがボット判定で遮断されるため、投稿実績のあるモバイルAPIで登録する。
		// added_media_idsはユーザーID接尾辞なしのメディアID配列（instagrapiと同じ形式）。
		if (!this.#session.mobile) await this.#mobileHeaders();
		const payload: Record<string, unknown> = {
			source: "self_profile",
			_uid: this.#session.account.id,
			_uuid: this.#session.mobile?.uuid ?? "",
			added_media_ids: JSON.stringify([mediaId]),
			removed_media_ids: "[]",
			supported_capabilities_new: JSON.stringify([
				{
					value:
						"119.0,120.0,121.0,122.0,123.0,124.0,125.0,126.0,127.0,128.0," +
						"129.0,130.0,131.0,132.0,133.0,134.0,135.0,136.0,137.0,138.0," +
						"139.0,140.0,141.0,142.0",
					name: "SUPPORTED_SDK_VERSIONS",
				},
				{ value: "14", name: "FACE_TRACKER_VERSION" },
				{ value: "ETC2_COMPRESSION", name: "COMPRESSION" },
				{ value: "gyroscope_enabled", name: "gyroscope" },
			]),
		};
		// タイトルは照合済みの現在値をそのまま送り、上書き変更はしない。
		if (title) payload.title = title;
		await this.#json(
			"i.instagram.com",
			`/api/v1/highlights/highlight:${id}/edit_reel/`,
			signal,
			new URLSearchParams({ signed_body: `SIGNATURE.${JSON.stringify(payload)}` }),
			{},
			"json",
			true,
		);
	}
	async uploadPhoto(
		id: string,
		bytes: Uint8Array,
		width: number,
		height: number,
		mime: string,
		signal: AbortSignal,
		mobile = false,
	) {
		await this.#uploadPhotoEntity(`story_${id}`, id, bytes, width, height, mime, signal, mobile);
	}
	/** フィード用の写真アップロード。story_接頭辞を付けず、rupload_igphoto/<upload_id>へモバイル経路で送る。 */
	async uploadFeedPhoto(
		id: string,
		bytes: Uint8Array,
		width: number,
		height: number,
		mime: string,
		signal: AbortSignal,
	) {
		await this.#uploadPhotoEntity(id, id, bytes, width, height, mime, signal, true);
	}
	async #uploadPhotoEntity(
		entity: string,
		id: string,
		bytes: Uint8Array,
		width: number,
		height: number,
		mime: string,
		signal: AbortSignal,
		mobile = false,
	) {
		validateId(id);
		const response = await this.#json(
			"i.instagram.com",
			`/rupload_igphoto/${entity}`,
			signal,
			bytes,
			{
				"Content-Type": "application/octet-stream",
				"X-Entity-Type": mime,
				"X-Entity-Name": entity,
				"X-Entity-Length": String(bytes.length),
				Offset: "0",
				"X-Instagram-Rupload-Params": JSON.stringify({
					upload_id: id,
					media_type: "1",
					upload_media_width: String(width),
					upload_media_height: String(height),
				}),
			},
			"json",
			mobile,
		);
		if (numericId(response.upload_id) !== id)
			throw new StoryError("UPLOAD_FAILED", "アップロードした画像のIDが一致しません");
	}
	async uploadVideo(
		id: string,
		bytes: Uint8Array,
		width: number,
		height: number,
		seconds: number,
		signal: AbortSignal,
	) {
		validateId(id);
		const entity = `story_${id}`;
		const headers = {
			"X-Instagram-Rupload-Params": JSON.stringify({
				upload_id: id,
				media_type: "2",
				upload_media_width: String(width),
				upload_media_height: String(height),
				upload_media_duration_ms: String(Math.round(seconds * 1000)),
				extract_cover_frame: "1",
				for_album: "1",
				content_tags: "has-overlay",
				retry_context: JSON.stringify({ num_step_auto_retry: 0, num_reupload: 0, num_step_manual_retry: 0 }),
			}),
		};
		const initialized = await this.#json(
			"i.instagram.com",
			`/rupload_igvideo/${entity}`,
			signal,
			undefined,
			headers,
			"rupload-init",
			true,
		);
		if (initialized.offset !== 0) throw new StoryError("UPLOAD_FAILED", "アップロード開始位置が不正です。再送しません");
		await this.#json(
			"i.instagram.com",
			`/rupload_igvideo/${entity}`,
			signal,
			bytes,
			{
				...headers,
				"Content-Type": "application/octet-stream",
				"X-Entity-Type": "video/mp4",
				"X-Entity-Name": entity,
				"X-Entity-Length": String(bytes.length),
				Offset: "0",
			},
			"json",
			true,
		);
	}
	async publish(
		id: string,
		account: StoryAccount,
		audience: "all" | "close_friends",
		caption: string,
		signal: AbortSignal,
		feedPost?: StoryFeedPostReference,
		metadata?: Pick<StoryMedia, "width" | "height" | "mimeType" | "durationSeconds">,
	): Promise<{ mediaId: string; commentId: string | null }> {
		validateId(id);
		const video = metadata?.mimeType === "video/mp4";
		const native = video || Boolean(feedPost) || caption !== "";
		if (caption !== "" && !feedPost && !metadata)
			throw new StoryError("MEDIA_INVALID", "投稿時コメントには検証済みの素材情報が必要です");
		if (native) {
			const current = await this.getMobileAccount(signal, {
				maxAgeMs: Math.min(this.#httpConfig.accountVerifyCacheMs, 30_000),
			});
			if (current.id !== account.id || current.username !== account.username)
				throw new StoryError("ACCOUNT_CHANGED", "モバイルAPIの公開先が一致しません");
		}
		let attachment: Record<string, string> = {};
		if (feedPost) {
			const source = await this.getFeedPost(feedPost.shortcode, signal);
			if (source.mediaId !== feedPost.mediaId || source.ownerId !== feedPost.ownerId)
				throw new StoryError("MEDIA_NOT_ALLOWED", "元投稿の参照先が変わりました");
			attachment = {
				reshared_media_id: source.mediaId,
				tap_models: JSON.stringify([
					{
						x: 0.5,
						y: 0.5,
						z: 0,
						width: (Math.min(950 / source.width, 1360 / source.height) * source.width) / 1080,
						height: (Math.min(950 / source.width, 1360 / source.height) * source.height + 80) / 1920,
						rotation: 0,
						type: "feed_media",
						media_id: source.mediaId,
						media_owner_id: source.ownerId,
						product_type: "feed",
						is_sticker: true,
						tap_state: 0,
						tap_state_str_id: "feed_post_sticker_square",
					},
				]),
			};
		}
		const body = {
			upload_id: id,
			...attachment,
			configure_mode: "1",
			caption: "",
			...(caption !== "" ? { comment_as_caption: caption, use_comment_as_caption_type: "true" } : {}),
			share_to_facebook: "",
			share_to_fb_destination_id: "",
			share_to_fb_destination_type: "USER",
			...(audience === "close_friends" ? { audience: "besties" } : {}),
		};
		// 動画は文面が空でも、実寸・尺とvideo=1を持つモバイル形式で公開する。
		const nativeBody = {
			...body,
			_uid: this.#session.account.id,
			_csrftoken: this.#cookie("csrftoken"),
			source_type: "4",
			creation_surface: "camera",
			capture_type: "normal",
			original_media_type: video ? "video" : "photo",
			camera_session_id: randomUUID(),
			client_timestamp: String(Math.floor(Date.now() / 1000)),
			client_shared_at: String(Math.floor(Date.now() / 1000) - 1),
			extra: { source_width: metadata?.width ?? 1080, source_height: metadata?.height ?? 1920 },
			_uuid: this.#session.mobile?.uuid,
			device_id: this.#session.mobile?.androidId,
			...(video
				? {
						length: metadata.durationSeconds,
						clips: [{ length: metadata.durationSeconds, source_type: "4", camera_position: "back" }],
						poster_frame_index: 0,
						audio_muted: false,
						video_result: "deprecated",
					}
				: {}),
		};
		const data = await this.#json(
			native ? "i.instagram.com" : "www.instagram.com",
			`/api/v1/media/configure_to_story/${native && video ? "?video=1" : ""}`,
			signal,
			native
				? new URLSearchParams({ signed_body: `SIGNATURE.${JSON.stringify(nativeBody)}` })
				: new URLSearchParams(body),
			{},
			"json",
			native,
		);

		const media = object(data.media);
		const exactId = typeof media.id === "string" ? /^(\d+)_(\d+)$/.exec(media.id) : null;
		const pk = numericId(media.pk) ?? (exactId?.[2] === account.id ? exactId[1] : null);
		if (
			!pk ||
			numericId(object(media.user).pk) !== account.id ||
			(audience === "close_friends" && media.audience !== "besties") ||
			(audience === "all" && media.audience === "besties")
		)
			throw new StoryError(
				"PUBLICATION_UNKNOWN",
				"投稿ID・アカウント・公開範囲・文面の公開結果を確認できません。再送しません",
				pk ?? undefined,
			);
		let commentId: string | null = null;
		if (caption !== "") {
			// 公開応答で所有者・公開範囲を照合済み。同じIDの本人コメントを専用一覧で確認する。
			this.#commentTargets.add(pk);
			try {
				commentId = await this.findOwnStoryComment(pk, caption, signal);
			} catch {
				commentId = null;
			}
			if (!commentId) throw new StoryError("PUBLICATION_UNKNOWN", "投稿時コメントを確認できません。再投稿しません", pk);
		}
		if (feedPost) {
			let proof = media;
			if (!Array.isArray(proof.story_feed_media)) {
				try {
					const read = await this.#json(
						"i.instagram.com",
						`/api/v1/media/${pk}/info/`,
						signal,
						undefined,
						{},
						"json",
						true,
					);
					proof = object(Array.isArray(read.items) && read.items.length === 1 ? read.items[0] : undefined);
				} catch {
					throw new StoryError("PUBLICATION_UNKNOWN", "公開後の読み戻しを確認できません。再送しません", pk);
				}
			}
			const links = Array.isArray(proof.story_feed_media) ? proof.story_feed_media : [];
			if (
				numericId(proof.pk) !== pk ||
				numericId(object(proof.user).pk) !== account.id ||
				!links.some(
					(link) =>
						numericId(object(link).media_id) === feedPost.mediaId &&
						(object(link).media_owner_id === undefined || numericId(object(link).media_owner_id) === feedPost.ownerId),
				)
			)
				throw new StoryError("PUBLICATION_UNKNOWN", "公開後の元投稿リンクを確認できません。再送しません", pk);
		}
		return { mediaId: pk, commentId };
	}
	async #mobileGraphql(
		friendlyName: string,
		rootFieldName: string,
		clientDocId: string,
		variables: Json,
		signal: AbortSignal,
		extraHeaders: Record<string, string> = {},
	): Promise<Json> {
		return this.#json(
			"i.instagram.com",
			"/graphql/query",
			signal,
			new URLSearchParams({
				client_doc_id: clientDocId,
				method: "post",
				pretty: "false",
				format: "json",
				server_timestamps: "true",
				fb_api_req_friendly_name: friendlyName,
				variables: JSON.stringify(variables),
				enable_canonical_naming: "true",
				enable_canonical_variable_overrides: "true",
				enable_canonical_naming_ambiguous_type_prefixing: "true",
				locale: this.#locale(),
			}),
			{
				"Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
				"X-FB-Friendly-Name": friendlyName,
				"X-Root-Field-Name": rootFieldName,
				"X-Client-Doc-Id": clientDocId,
				...extraHeaders,
			},
			"json",
			true,
		);
	}
	#extractTracks(items: unknown, alacornSessionId: string | null, browseSessionId: string | null): NoteMusicTrack[] {
		if (!Array.isArray(items)) return [];
		const rawTracks: Json[] = [];
		for (const entry of items) {
			const item = object(entry);
			if (item.track && typeof item.track === "object") rawTracks.push(object(item.track));
			const previewItems = object(item.playlist).preview_items;
			if (Array.isArray(previewItems)) {
				for (const preview of previewItems) {
					const previewObj = object(preview);
					if (previewObj.track && typeof previewObj.track === "object") rawTracks.push(object(previewObj.track));
				}
			}
		}
		const seen = new Set<string>();
		const tracks: NoteMusicTrack[] = [];
		for (const track of rawTracks) {
			const audioAssetId = numericId(track.audio_asset_id ?? track.id);
			const audioClusterId = numericId(track.audio_cluster_id);
			if (!audioAssetId || !audioClusterId || seen.has(audioAssetId)) continue;
			seen.add(audioAssetId);
			const rawHighlights = Array.isArray(track.highlight_start_times_in_ms) ? track.highlight_start_times_in_ms : [];
			const highlightStartTimesMs = rawHighlights
				.filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
				.slice(0, 20);
			const durationMs =
				typeof track.duration_in_ms === "number" &&
				Number.isSafeInteger(track.duration_in_ms) &&
				track.duration_in_ms >= 0
					? track.duration_in_ms
					: null;
			tracks.push({
				audioAssetId,
				audioClusterId,
				title: typeof track.title === "string" ? track.title.slice(0, 300) : "",
				artist: typeof track.display_artist === "string" ? track.display_artist.slice(0, 300) : "",
				durationMs,
				highlightStartTimesMs,
				alacornSessionId,
				browseSessionId,
			});
			if (tracks.length >= 100) break;
		}
		return tracks;
	}
	#extractNoteMusic(noteDict: Json): CurrentNote["music"] {
		const musicInfo = object(object(object(noteDict.note_response_info).music_note_response_info).music_info);
		const asset = object(musicInfo.music_asset_info);
		const consumption = object(musicInfo.music_consumption_info);
		const audioAssetId = numericId(asset.audio_asset_id ?? asset.id);
		const audioClusterId = numericId(asset.audio_cluster_id);
		if (!audioAssetId || !audioClusterId) return null;
		const startTimeMs =
			typeof consumption.audio_asset_start_time_in_ms === "number" &&
			Number.isSafeInteger(consumption.audio_asset_start_time_in_ms) &&
			consumption.audio_asset_start_time_in_ms >= 0
				? consumption.audio_asset_start_time_in_ms
				: null;
		const durationMs =
			typeof consumption.overlap_duration_in_ms === "number" &&
			Number.isSafeInteger(consumption.overlap_duration_in_ms) &&
			consumption.overlap_duration_in_ms >= 0
				? consumption.overlap_duration_in_ms
				: null;
		return {
			audioAssetId,
			audioClusterId,
			title: typeof asset.title === "string" ? asset.title.slice(0, 300) : null,
			artist: typeof asset.display_artist === "string" ? asset.display_artist.slice(0, 300) : null,
			startTimeMs,
			durationMs,
		};
	}
	async getOwnNote(signal: AbortSignal): Promise<CurrentNoteResponse> {
		const account = await this.getMobileAccount(signal);
		const data = await this.#mobileGraphql(
			"InboxTrayRequest",
			"xdt_get_inbox_tray_items",
			"26838444193647008103482058049",
			{
				should_fetch_friend_map_user: true,
				should_fetch_friend_map_entrypoint: false,
				should_fetch_comment_info: false,
				request: {
					include_quicksnap_pog: false,
					include_friend_map_pog: false,
					inbox_tray_item_ids_on_client: [],
				},
				is_saved_media_on_map_enabled: false,
				is_location_likes_v2_enabled: true,
			},
			signal,
			{ Priority: "u=3, i" },
		);
		const root = object(data.data);
		const tray = Object.values(root)
			.map(object)
			.find((payload) => Array.isArray(payload.inbox_tray_items));
		if (!tray || !Array.isArray(tray.inbox_tray_items))
			throw new StoryError("CATALOG_STALE", "ノート一覧の応答形式を確認できません");
		for (const rawItem of tray.inbox_tray_items) {
			const item = object(rawItem);
			const noteDict = object(item.note_dict);
			if (Object.keys(noteDict).length === 0) continue;
			const author = object(noteDict.author);
			const pogUsers = Array.isArray(object(item.pog_info).pog_users)
				? (object(item.pog_info).pog_users as unknown[])
				: [];
			const authorId =
				numericId(noteDict.author_id) ??
				numericId(author.pk ?? author.id) ??
				numericId(object(pogUsers[0]).pk ?? object(pogUsers[0]).id);
			if (authorId !== account.id) continue;
			const id = numericId(noteDict.note_id ?? noteDict.id ?? item.inbox_tray_item_id ?? item.id);
			if (!id) throw new StoryError("CATALOG_STALE", "自分のノートIDを確認できません");
			const text = typeof noteDict.text === "string" ? noteDict.text.slice(0, 200) : "";
			const createdRaw = Number(noteDict["1lcreated_at"] ?? noteDict.created_at ?? 0);
			const expiresRaw = Number(
				noteDict["1lexpires_at"] ?? noteDict.expires_at ?? (createdRaw > 0 ? createdRaw + 86400 : 0),
			);
			const createdAt =
				Number.isFinite(createdRaw) && createdRaw > 0 ? new Date(createdRaw * 1000).toISOString() : null;
			const expiresAt =
				Number.isFinite(expiresRaw) && expiresRaw > 0 ? new Date(expiresRaw * 1000).toISOString() : null;
			return {
				account,
				note: {
					id,
					audience: Number(noteDict.audience) === 1 ? "close_friends" : "all",
					noteStyle:
						typeof noteDict.note_style === "number" &&
						Number.isSafeInteger(noteDict.note_style) &&
						noteDict.note_style >= 0
							? noteDict.note_style
							: 0,
					hasText: text.length > 0,
					text,
					createdAt,
					expiresAt,
					music: this.#extractNoteMusic(noteDict),
				},
			};
		}
		return { account, note: null };
	}
	/** フィード写真用の曲ブラウザー。configure の music_params に必要な alacorn_session_id を得る。 */
	async #feedAudioBrowser(signal: AbortSignal, browseSessionId: string): Promise<Json> {
		if (!this.#session.mobile) await this.#mobileHeaders();
		return this.#json(
			"i.instagram.com",
			"/api/v1/music/music_in_feed_audio_browser/",
			signal,
			new URLSearchParams({
				product: "music_in_feed",
				_uuid: this.#session.mobile?.uuid ?? "",
				browse_session_id: browseSessionId,
			}),
			{},
			"json",
			true,
		);
	}
	async #notesAudioBrowser(signal: AbortSignal): Promise<Json> {
		if (!this.#session.mobile) await this.#mobileHeaders();
		return this.#json(
			"i.instagram.com",
			"/api/v1/music/notes_audio_browser/",
			signal,
			new URLSearchParams({
				product: "music_notes",
				_uuid: this.#session.mobile?.uuid ?? "",
			}),
			{},
			"json",
			true,
		);
	}
	async searchNoteMusic(query: string | undefined, signal: AbortSignal): Promise<NoteMusicSearchResult> {
		const account = await this.getMobileAccount(signal);
		if (!this.#session.mobile) await this.#mobileHeaders();
		const trimmed = query?.trim() || "";
		if (!trimmed) {
			const data = await this.#notesAudioBrowser(signal);
			const alacornSessionId =
				typeof data.alacorn_session_id === "string" && data.alacorn_session_id ? data.alacorn_session_id : null;
			return {
				account,
				query: null,
				alacornSessionId,
				browseSessionId: null,
				tracks: this.#extractTracks(data.items, alacornSessionId, null),
			};
		}
		const browseSessionId = randomUUID();
		const data = await this.#json(
			"i.instagram.com",
			`/api/v1/music/audio_global_search/?${new URLSearchParams({
				query: trimmed,
				browse_session_id: browseSessionId,
			})}`,
			signal,
			undefined,
			{},
			"json",
			true,
		);
		const alacornSessionId =
			typeof data.alacorn_session_id === "string" && data.alacorn_session_id ? data.alacorn_session_id : null;
		return {
			account,
			query: trimmed,
			alacornSessionId,
			browseSessionId,
			tracks: this.#extractTracks(data.items, alacornSessionId, browseSessionId),
		};
	}
	async createNote(
		account: StoryAccount,
		input: CreateNoteInput,
		beforePublish: () => Promise<void>,
		signal: AbortSignal,
	): Promise<{ noteId: string }> {
		const current = await this.getMobileAccount(signal, {
			maxAgeMs: Math.min(this.#httpConfig.accountVerifyCacheMs, 30_000),
		});
		if (current.id !== account.id || current.username !== account.username)
			throw new StoryError("ACCOUNT_CHANGED", "ノート投稿先のアカウントが一致しません");
		const audienceValue = input.audience === "close_friends" ? 1 : 0;
		const noteCreateParams: Json = {
			text: input.text,
			note_style: input.music ? 1 : 0,
		};
		if (input.music) {
			let alacornSessionId = input.music.alacornSessionId;
			if (!alacornSessionId) {
				const browserData = await this.#notesAudioBrowser(signal);
				if (typeof browserData.alacorn_session_id === "string" && browserData.alacorn_session_id)
					alacornSessionId = browserData.alacorn_session_id;
			}
			if (!alacornSessionId)
				throw new StoryError("CATALOG_STALE", "ノート音楽セッションIDを取得できないため投稿しません");
			noteCreateParams.note_create_info = {
				music_note_create_info: {
					start_time: input.music.startTimeMs,
					is_reshare_eligible: false,
					selected_lyrics: null,
					audio_asset_id: input.music.audioAssetId,
					duration: input.music.durationMs,
					original_note_id: null,
					original_author_id: null,
					audio_cluster_id: input.music.audioClusterId,
					browse_session_id: input.music.browseSessionId ?? randomUUID(),
					alacorn_session_id: alacornSessionId,
				},
			};
		}
		await beforePublish();
		const data = await this.#mobileGraphql(
			"CreateInboxTrayItemRequest",
			"xdt_create_inbox_tray_item",
			"3510400299951610199199089856",
			{
				should_fetch_content_note_stack_video_info: false,
				request: {
					inbox_tray_item_type: "note",
					audience: audienceValue,
					additional_params: {
						note_create_params: noteCreateParams,
					},
				},
			},
			signal,
			{ "X-GraphQL-Client-Library": "pando" },
		);
		const root = object(data.data);
		const created = Object.values(root)
			.map(object)
			.find((payload) => payload.success === true && typeof payload.inbox_tray_item === "object");
		const item = object(created?.inbox_tray_item);
		const noteDict = object(item.note_dict);
		const noteId = numericId(noteDict.note_id ?? noteDict.id ?? item.inbox_tray_item_id ?? item.id);
		const authorId = numericId(noteDict.author_id ?? object(noteDict.author).pk ?? object(noteDict.author).id);
		const returnedMusic = this.#extractNoteMusic(noteDict);
		if (
			!noteId ||
			(authorId !== null && authorId !== account.id) ||
			(noteDict.audience !== undefined && Number(noteDict.audience) !== audienceValue) ||
			(noteDict.note_style !== undefined && Number(noteDict.note_style) !== (input.music ? 1 : 0)) ||
			(input.music &&
				returnedMusic !== null &&
				(returnedMusic.audioAssetId !== input.music.audioAssetId ||
					returnedMusic.audioClusterId !== input.music.audioClusterId))
		)
			throw new StoryError("PUBLICATION_UNKNOWN", "ノート投稿の応答を照合できません。再送しません");
		return { noteId };
	}
	/**
	 * 写真1枚のフィード投稿を確定する（モバイルAPI）。送信前に必ずアカウントを再照合する。
	 * 再送はしない。公開要求以後に確認できない結果は、mediaIdを保持した PUBLICATION_UNKNOWN で返す。
	 */
	async configureFeedPhoto(
		uploadId: string,
		account: StoryAccount,
		caption: string,
		metadata: Pick<StoryMedia, "width" | "height">,
		music: FeedMusic | undefined,
		signal: AbortSignal,
		observe?: (stage: "configure", raw: Record<string, unknown>) => void,
	): Promise<{ mediaId: string }> {
		validateId(uploadId);
		const current = await this.getMobileAccount(signal, {
			maxAgeMs: Math.min(this.#httpConfig.accountVerifyCacheMs, 30_000),
		});
		if (current.id !== account.id || current.username !== account.username)
			throw new StoryError("ACCOUNT_CHANGED", "モバイルAPIの公開先が一致しません");
		if (music) {
			// 曲検索結果のalacornはノート用（music_notes）なので使わず、常にフィード用の曲ブラウザーから取得する。
			const browseSessionId = music.browseSessionId ?? randomUUID();
			const browserData = await this.#feedAudioBrowser(signal, browseSessionId);
			const alacorn = browserData.alacorn_session_id;
			if (typeof alacorn !== "string" || !alacorn)
				throw new StoryError("CATALOG_STALE", "フィード音楽セッションIDを取得できないため投稿しません");
			music = { ...music, browseSessionId, alacornSessionId: alacorn };
		}
		const timestamp = String(Math.floor(Date.now() / 1000));
		const body: Json = {
			upload_id: uploadId,
			caption,
			source_type: "4",
			media_folder: "Camera",
			_uid: this.#session.account.id,
			_uuid: this.#session.mobile?.uuid,
			_csrftoken: this.#cookie("csrftoken"),
			device_id: this.#session.mobile?.androidId,
			timezone_offset: String(this.#timezoneOffsetSeconds()),
			client_timestamp: timestamp,
			camera_session_id: randomUUID(),
			extra: { source_width: metadata.width, source_height: metadata.height },
			edits: {
				crop_original_size: [metadata.width, metadata.height],
				crop_center: [0, 0],
				crop_zoom: 1,
			},
			device: {
				manufacturer: "Google",
				model: "Pixel 8 Pro",
				android_version: 34,
				android_release: "14",
			},
			share_to_facebook: "",
			...(music ? { music_params: buildFeedMusicParams(music) } : {}),
		};
		const data = await this.#json(
			"i.instagram.com",
			"/api/v1/media/configure/",
			signal,
			new URLSearchParams({ signed_body: `SIGNATURE.${JSON.stringify(body)}` }),
			{},
			"json",
			true,
		);
		observe?.("configure", data);
		const media = object(data.media);
		const exactId = typeof media.id === "string" ? /^(\d+)_(\d+)$/.exec(media.id) : null;
		const pk = numericId(media.pk) ?? (exactId?.[2] === account.id ? exactId[1] : null);
		if (!pk || numericId(object(media.user).pk) !== account.id || Number(media.media_type) !== 1)
			throw new StoryError(
				"PUBLICATION_UNKNOWN",
				"投稿ID・アカウント・種別の公開結果を確認できません。再送しません",
				pk ?? undefined,
			);
		// 曲の照合は読み戻し（verifyFeedPost）で行う。configure応答に曲情報が無い版もあるため、ここでは判定しない。
		return { mediaId: pk };
	}
	/** 公開直後の読み戻し。所有者・media_type 1・キャプション一致と、指定した場合は曲IDを照合する。 */
	async verifyFeedPost(
		mediaId: string,
		account: StoryAccount,
		caption: string,
		music: FeedMusic | undefined,
		signal: AbortSignal,
		observe?: (stage: "info", raw: Record<string, unknown>) => void,
	): Promise<void> {
		validateId(mediaId);
		let item: Json;
		try {
			const read = await this.#json(
				"i.instagram.com",
				`/api/v1/media/${mediaId}/info/`,
				signal,
				undefined,
				{},
				"json",
				true,
			);
			observe?.("info", read);
			item = object(Array.isArray(read.items) && read.items.length === 1 ? read.items[0] : undefined);
		} catch {
			throw new StoryError("PUBLICATION_UNKNOWN", "公開後の読み戻しを確認できません。再送しません", mediaId);
		}
		if (
			numericId(item.pk) !== mediaId ||
			numericId(object(item.user).pk) !== account.id ||
			Number(item.media_type) !== 1 ||
			(object(item.caption).text ?? "") !== caption
		)
			throw new StoryError("PUBLICATION_UNKNOWN", "公開後の所有者・種別・キャプションを確認できません", mediaId);
		if (music) {
			const found = extractFeedMusic(item);
			if (!found || found.audioAssetId !== music.audioAssetId || found.audioClusterId !== music.audioClusterId)
				throw new StoryError("PUBLICATION_UNKNOWN", "music_not_confirmed", mediaId);
		}
	}
	/** 試験後の片付け専用。HTTPルート・MCPには公開しない。所有者を読み戻して確認してから削除する。 */
	async deleteOwnMedia(mediaId: string, signal: AbortSignal): Promise<void> {
		validateId(mediaId);
		const read = await this.#json(
			"i.instagram.com",
			`/api/v1/media/${mediaId}/info/`,
			signal,
			undefined,
			{},
			"json",
			true,
		);
		const item = object(Array.isArray(read.items) && read.items.length === 1 ? read.items[0] : undefined);
		if (numericId(item.pk) !== mediaId || numericId(object(item.user).pk) !== this.#session.account.id)
			throw new StoryError("MEDIA_NOT_ALLOWED", "自分のメディアではないため削除しません");
		const data = await this.#json(
			"i.instagram.com",
			`/api/v1/media/${mediaId}/delete/?media_type=PHOTO`,
			signal,
			new URLSearchParams({
				signed_body: `SIGNATURE.${JSON.stringify({
					_uid: this.#session.account.id,
					_uuid: this.#session.mobile?.uuid,
					_csrftoken: this.#cookie("csrftoken"),
					media_id: mediaId,
				})}`,
			}),
			{},
			"json",
			true,
		);
		if (data.did_delete !== true) throw new StoryError("CATALOG_STALE", "メディアの削除を確認できません");
	}
	/** 削除後にinfoが取得不能（404等）か空になったことを確認する。通信拒否・中断は確認不能として再送出する。 */
	async confirmMediaDeleted(mediaId: string, signal: AbortSignal): Promise<boolean> {
		validateId(mediaId);
		try {
			const read = await this.#json(
				"i.instagram.com",
				`/api/v1/media/${mediaId}/info/`,
				signal,
				undefined,
				{},
				"json",
				true,
			);
			return !Array.isArray(read.items) || read.items.length === 0;
		} catch (error) {
			if (error instanceof StoryError && error.code === "CATALOG_STALE") return true;
			throw error;
		}
	}
	close() {
		this.#closed = true;
	}
}

// music_params の形は instagrapi の photo_upload_with_music（_feed_music_params、2026-05 マージ・実機確認済み）に合わせる。
// signed_body のJSON内にオブジェクトとして入れる（文字列化しない）。読み戻しフィールドは smoke で確定すること。
export const FEED_MUSIC_PRODUCT = "music_in_feed";

/** configure に付ける music_params。形はここだけで定義する。 */
export const buildFeedMusicParams = (music: FeedMusic): Json => ({
	audio_asset_id: music.audioAssetId,
	audio_cluster_id: music.audioClusterId,
	audio_asset_start_time_in_ms: music.startTimeMs,
	derived_content_start_time_in_ms: 0,
	overlap_duration_in_ms: music.durationMs,
	browse_session_id: music.browseSessionId ?? null,
	product: FEED_MUSIC_PRODUCT,
	song_name: music.title ?? "",
	artist_name: music.artist ?? "",
	alacorn_session_id: music.alacornSessionId ?? null,
	audio_apply_source: 0,
});

/** メディアから曲のasset/cluster IDを探す。候補フィールドを順に見る（実機未検証）。 */
export const extractFeedMusic = (item: Json): { audioAssetId: string; audioClusterId: string } | null => {
	const candidates = [
		object(object(object(item.music_metadata).music_info).music_asset_info),
		object(object(object(item.clips_metadata).music_info).music_asset_info),
		object(object(item.clips_metadata).original_sound_info),
		object(object(item.music_metadata).music_canonical_id),
	];
	for (const candidate of candidates) {
		const audioAssetId = numericId(candidate.audio_asset_id);
		const audioClusterId = numericId(candidate.audio_cluster_id);
		if (audioAssetId && audioClusterId) return { audioAssetId, audioClusterId };
	}
	return null;
};
