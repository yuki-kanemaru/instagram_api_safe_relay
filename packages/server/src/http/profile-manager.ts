import type { MediaSession } from "../media-session.js";
import { StoryError } from "../stories/errors.js";
import type { RelayProfile } from "../types.js";
import { SerialQueue } from "../utils/queue.js";
import type { Settings } from "../utils/settings.js";
import {
	createHttpFeedPosts,
	createHttpFollowers,
	createHttpHighlights,
	createHttpNotes,
	createHttpStoryPublisher,
} from "./adapters.js";
import { type HttpClientConfig, InstagramHttpClient, type SessionErrorState } from "./client.js";

export type HttpProfileManagerOptions = {
	http?: Partial<Settings["http"]>;
	now?: () => number;
	openClient?: typeof InstagramHttpClient.open;
	fetch?: typeof fetch;
};

/** ブラウザーも常時ポーリングも起動しない。認証は開始時・各操作前に確認し、異常時は即座に停止・クールダウンする。 */
export class HttpProfileManager {
	readonly #profile: RelayProfile;
	readonly #file: string;
	readonly #ffmpegPath: string;
	readonly #httpSettings: Partial<Settings["http"]>;
	readonly #now: () => number;
	readonly #openClient: typeof InstagramHttpClient.open;
	readonly #fetch: typeof fetch | undefined;
	readonly #queue = new SerialQueue();
	#client?: InstagramHttpClient;
	#stopped = false;
	#controller = new AbortController();
	#cooldownUntilMs = 0;
	#consecutiveRateLimits = 0;
	#cooldownTimer: ReturnType<typeof setTimeout> | undefined;
	constructor(
		profile: RelayProfile,
		sessionFile: string,
		ffmpegPath = "ffmpeg",
		feedPostSharingEnabled = false,
		options: HttpProfileManagerOptions = {},
	) {
		this.#profile = profile;
		this.#file = sessionFile;
		this.#ffmpegPath = ffmpegPath;
		this.#httpSettings = options.http ?? {};
		this.#now = options.now ?? (() => Date.now());
		this.#openClient = options.openClient ?? InstagramHttpClient.open;
		this.#fetch = options.fetch;
		profile.runMediaExclusive = (task) =>
			this.#queue.run(async () => {
				const client = this.#client;
				if (this.#stopped || !client) throw new StoryError("SESSION_NOT_READY", "HTTPセッションの準備ができていません");
				if (profile.state === "rate_limited") {
					if (this.#now() < this.#cooldownUntilMs)
						throw new StoryError("SESSION_NOT_READY", "Instagramの利用制限クールダウン中のため操作を停止しています");
					this.#clearCooldown();
					profile.state = "ready";
				}
				if (profile.state !== "ready")
					throw new StoryError("SESSION_NOT_READY", "HTTPセッションの準備ができていません");
				const session: MediaSession = {
					getSessionStatus: async () => ({ state: profile.state === "ready" ? "ready" : "unknown" }),
					createPublisher: (signal) =>
						createHttpStoryPublisher(
							client,
							AbortSignal.any([signal, this.#controller.signal]),
							this.#ffmpegPath,
							feedPostSharingEnabled,
						),
					createHighlights: (signal) =>
						createHttpHighlights(client, AbortSignal.any([signal, this.#controller.signal])),
					createNotes: (signal) => createHttpNotes(client, AbortSignal.any([signal, this.#controller.signal])),
					createFollowers: (signal) => createHttpFollowers(client, AbortSignal.any([signal, this.#controller.signal])),
					createFeedPosts: (signal) => createHttpFeedPosts(client, AbortSignal.any([signal, this.#controller.signal])),
				};
				const result = await task(session);
				if (profile.state === "ready") {
					this.#consecutiveRateLimits = 0;
					if (client.hasVerifiedAccount) profile.onlineVerified = true;
				}
				return result;
			});
	}
	#clearCooldown() {
		if (this.#cooldownTimer) {
			clearTimeout(this.#cooldownTimer);
			this.#cooldownTimer = undefined;
		}
		this.#cooldownUntilMs = 0;
		delete this.#profile.cooldownUntil;
	}
	#handleSessionError(state: SessionErrorState, detail?: { reason?: string }) {
		this.#profile.lastError = detail?.reason ?? state;
		if (state === "rate_limited") {
			this.#consecutiveRateLimits += 1;
			const baseMs = (this.#httpSettings.cooldownMinutes ?? 30) * 60_000;
			const durationMs = Math.min(baseMs * 2 ** (this.#consecutiveRateLimits - 1), 6 * 60 * 60_000);
			this.#clearCooldown();
			this.#cooldownUntilMs = this.#now() + durationMs;
			this.#profile.state = "rate_limited";
			this.#profile.cooldownUntil = new Date(this.#cooldownUntilMs).toISOString();
			this.#cooldownTimer = setTimeout(() => {
				if (!this.#stopped && this.#profile.state === "rate_limited") {
					this.#clearCooldown();
					this.#profile.state = "ready";
				}
			}, durationMs);
			this.#cooldownTimer.unref?.();
			return;
		}
		this.#clearCooldown();
		this.#profile.onlineVerified = false;
		this.#profile.state = state;
	}
	async start(options: { verifyOnline?: boolean } = {}) {
		const verifyOnline = options.verifyOnline ?? true;
		const httpConfig: HttpClientConfig = {
			...(this.#httpSettings.accountCheckMode !== undefined
				? { accountCheckMode: this.#httpSettings.accountCheckMode }
				: {}),
			...(this.#httpSettings.accountVerifyCacheMs !== undefined
				? { accountVerifyCacheMs: this.#httpSettings.accountVerifyCacheMs }
				: {}),
			...(this.#httpSettings.minRequestGapMs !== undefined
				? { minRequestGapMs: this.#httpSettings.minRequestGapMs }
				: {}),
			...(this.#httpSettings.jitterMs !== undefined ? { jitterMs: this.#httpSettings.jitterMs } : {}),
			...(this.#httpSettings.maxRequestsPerMinute !== undefined
				? { maxRequestsPerMinute: this.#httpSettings.maxRequestsPerMinute }
				: {}),
			...(this.#httpSettings.locale !== undefined ? { locale: this.#httpSettings.locale } : {}),
			...(this.#httpSettings.country !== undefined ? { country: this.#httpSettings.country } : {}),
			...(this.#httpSettings.timezoneOffsetSeconds !== undefined
				? { timezoneOffsetSeconds: this.#httpSettings.timezoneOffsetSeconds }
				: {}),
			...(this.#httpSettings.postPublishHighlightDelayMs !== undefined
				? { postPublishHighlightDelayMs: this.#httpSettings.postPublishHighlightDelayMs }
				: {}),
			...(this.#httpSettings.highlightListCacheMs !== undefined
				? { highlightListCacheMs: this.#httpSettings.highlightListCacheMs }
				: {}),
		};
		try {
			this.#client = await this.#openClient(this.#file, {
				...(this.#fetch ? { fetch: this.#fetch } : {}),
				http: httpConfig,
				now: this.#now,
				onSessionError: (state, detail) => this.#handleSessionError(state, detail),
			});
			if (!verifyOnline) {
				this.#profile.account = this.#client.sessionAccount;
				this.#profile.onlineVerified = false;
				this.#profile.state = "ready";
				return;
			}
			try {
				this.#profile.account = await this.#client.getAccount(this.#controller.signal);
			} catch (error) {
				if (
					error instanceof StoryError &&
					error.code === "CATALOG_STALE" &&
					this.#httpSettings.accountCheckMode === "web_then_mobile"
				) {
					this.#profile.account = await this.#client.getMobileAccount(this.#controller.signal);
				} else {
					throw error;
				}
			}
			this.#profile.onlineVerified = true;
			this.#profile.state = "ready";
		} catch (error) {
			this.#profile.onlineVerified = false;
			this.#profile.lastError = error instanceof StoryError ? error.code : "SESSION_NOT_READY";
			if (this.#profile.state === "starting") this.#profile.state = "session_not_ready";
		}
	}
	async stop() {
		this.#stopped = true;
		this.#clearCooldown();
		this.#controller.abort();
		await this.#queue.run(async () => {
			this.#client?.close();
		});
		this.#profile.state = "session_not_ready";
	}
}
