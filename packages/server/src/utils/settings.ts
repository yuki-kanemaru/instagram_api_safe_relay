import { z } from "zod";

const viewportSchema = z.strictObject({
	width: z.number().int().positive().default(1280),
	height: z.number().int().positive().default(900),
});

const proxySchema = z.strictObject({
	server: z.string().min(1),
	bypass: z.string().optional(),
	username: z.string().optional(),
	password: z.string().optional(),
});

const launchBrowserSchema = z.strictObject({
	type: z.literal("launch"),
	browserType: z.enum(["chromium", "firefox", "webkit"]).default("chromium"),
	userDataDir: z.string().min(1),
	headless: z.boolean().default(false),
	executablePath: z.string().optional(),
	args: z.array(z.string()).default([]),
	viewport: viewportSchema.optional(),
	proxy: proxySchema.optional(),
});

const cdpBrowserSchema = z.strictObject({
	type: z.literal("cdp"),
	browserType: z.literal("chromium").default("chromium"),
	cdpEndpoint: z.string().url(),
});

const httpBrowserSchema = z.strictObject({
	type: z.literal("http"),
	sessionFile: z.string().min(1),
});

const profileSchema = z.strictObject({
	name: z.string().trim().min(1).max(64),
	home: z
		.string()
		.url()
		.refine((value) => new URL(value).hostname === "www.instagram.com")
		.default("https://www.instagram.com/"),
	pageReloadIntervalMinutes: z.number().int().min(5).max(1440).optional(),
	browser: z.discriminatedUnion("type", [launchBrowserSchema, cdpBrowserSchema, httpBrowserSchema]),
});

export const settingsSchema = z
	.strictObject({
		port: z.number().int().min(1).max(65535).default(3000),
		accountSelectionFile: z.string().min(1).default("../../work/skill-relay/selected-account.json"),
		logLevel: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
		logPrettyPrint: z.boolean().default(true),
		dashboard: z.boolean().default(true),
		requestTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
		storyMentions: z
			.strictObject({
				enabled: z.boolean().default(false),
				stateDir: z.string().min(1).default("./story_mention_data"),
				operationTimeoutMs: z.number().int().min(30000).max(900000).default(300000),
			})
			.default({ enabled: false, stateDir: "./story_mention_data", operationTimeoutMs: 300000 }),
		direct: z
			.strictObject({
				enabled: z.boolean().default(false),
				stateDir: z.string().min(1).default("./dm_data"),
				operationTimeoutMs: z.number().int().min(30000).max(300000).default(60000),
			})
			.default({ enabled: false, stateDir: "./dm_data", operationTimeoutMs: 60000 }),
		notes: z
			.strictObject({
				enabled: z.boolean().default(false),
				stateDir: z.string().min(1).default("./note_data"),
				operationTimeoutMs: z.number().int().min(30000).max(300000).default(60000),
			})
			.default({ enabled: false, stateDir: "./note_data", operationTimeoutMs: 60000 }),
		followers: z
			.strictObject({
				enabled: z.boolean().default(false),
				stateDir: z.string().min(1).default("./follower_data"),
				operationTimeoutMs: z.number().int().min(10_000).max(600_000).default(180_000),
				pageDelayMs: z.number().int().min(0).max(10_000).default(2_500),
				maxPagesPerList: z.number().int().min(1).max(200).default(60),
				minSyncIntervalSeconds: z.number().int().min(0).max(86_400).default(1_800),
			})
			.default({
				enabled: false,
				stateDir: "./follower_data",
				operationTimeoutMs: 180_000,
				pageDelayMs: 2_500,
				maxPagesPerList: 60,
				minSyncIntervalSeconds: 1_800,
			}),
		http: z
			.strictObject({
				accountCheckMode: z.enum(["mobile", "web_then_mobile", "web"]).default("mobile"),
				startupVerifyMode: z.enum(["selected_only", "all", "lazy"]).default("selected_only"),
				accountVerifyCacheMs: z.number().int().min(0).max(3_600_000).default(300_000),
				minRequestGapMs: z.number().int().min(0).max(30_000).default(1_000),
				jitterMs: z.number().int().min(0).max(30_000).default(1_200),
				maxRequestsPerMinute: z.number().int().min(1).max(120).default(20),
				cooldownMinutes: z.number().int().min(1).max(1_440).default(30),
				locale: z
					.string()
					.regex(/^[a-z]{2}_[A-Z]{2}$/)
					.default("ja_JP"),
				country: z
					.string()
					.regex(/^[A-Z]{2}$/)
					.default("JP"),
				timezoneOffsetSeconds: z.number().int().min(-43_200).max(50_400).default(32_400),
				postPublishHighlightDelayMs: z.number().int().min(0).max(120_000).default(15_000),
				highlightListCacheMs: z.number().int().min(0).max(300_000).default(30_000),
			})
			.default({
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
				postPublishHighlightDelayMs: 15_000,
				highlightListCacheMs: 30_000,
			}),
		feedPosts: z
			.strictObject({
				enabled: z.boolean().default(false),
				stateDir: z.string().min(1).default("feed_post_data"),
				operationTimeoutMs: z.number().int().min(30_000).max(900_000).default(300_000),
				// 曲付き投稿の通信仕様（music_params）は2026-12-07に実機検証済み。falseで曲付きを通信前に拒否する。
				musicVerified: z.boolean().default(true),
			})
			.default({ enabled: false, stateDir: "feed_post_data", operationTimeoutMs: 300_000, musicVerified: true }),
		stories: z
			.strictObject({
				enabled: z.boolean().default(false),
				allowedMediaDirectories: z.array(z.string().min(1)).default([]),
				stateDir: z.string().min(1).default("./story_data"),
				ffprobePath: z.string().min(1).default("ffprobe"),
				ffmpegPath: z.string().min(1).optional(),
				feedPostSharingEnabled: z.boolean().optional(),
				operationTimeoutMs: z.number().int().min(30_000).max(900_000).default(300_000),
			})
			.default({
				enabled: false,
				allowedMediaDirectories: [],
				stateDir: "./story_data",
				ffprobePath: "ffprobe",
				operationTimeoutMs: 300_000,
			}),
		sessionCheckIntervalSeconds: z.number().int().min(10).max(300).default(30),
		recoveryRetrySeconds: z.number().int().min(1).max(300).default(5),
		profiles: z
			.array(profileSchema)
			.min(1)
			.superRefine((profiles, context) => {
				const names = new Set<string>();
				for (const [index, profile] of profiles.entries()) {
					if (names.has(profile.name))
						context.addIssue({ code: "custom", path: [index, "name"], message: "profile名が重複しています" });
					names.add(profile.name);
				}
			}),
	})
	.superRefine((settings, context) => {
		if (
			settings.profiles.some((profile) => profile.browser.type === "http") &&
			(settings.direct.enabled || settings.storyMentions.enabled)
		)
			context.addIssue({
				code: "custom",
				message: "HTTPモードはストーリー・ハイライト専用です。DM・メンション受付は無効にしてください",
			});
		if (settings.feedPosts.enabled && settings.stories.allowedMediaDirectories.length === 0)
			context.addIssue({
				code: "custom",
				path: ["stories", "allowedMediaDirectories"],
				message: "フィード投稿には許可ディレクトリ（stories.allowedMediaDirectories）が必要です",
			});
		if (!settings.stories.enabled) return;
		if (settings.stories.allowedMediaDirectories.length === 0) {
			context.addIssue({
				code: "custom",
				path: ["stories", "allowedMediaDirectories"],
				message: "投稿用の許可ディレクトリが必要です",
			});
		}
		for (const [index, profile] of settings.profiles.entries()) {
			if (profile.browser.type !== "http" && profile.browser.browserType !== "chromium") {
				context.addIssue({
					code: "custom",
					path: ["profiles", index, "browser", "browserType"],
					message: "ストーリーズ投稿にはChromiumが必要です",
				});
			}
		}
	});

export type Settings = z.infer<typeof settingsSchema>;
export const loadSettings = (input: unknown) => settingsSchema.parse(input);
