import { describe, expect, it } from "vitest";
import {
	createFeedPostInputSchema,
	createNoteInputSchema,
	feedMusicSchema,
	followerRelationshipKindSchema,
	followerUserSchema,
	getOperationHttpPath,
	getPublicProfileInputSchema,
	listPublicProfileMediaInputSchema,
	mapVerifiedPublic,
	PublicAccessError,
	syncFollowersInputSchema,
} from "./index.js";

describe("入力契約", () => {
	it("未知のキーと 50 を超える limit を拒否する", () => {
		expect(() => getPublicProfileInputSchema.parse({ username: "openai", extra: true })).toThrow();
		expect(() => listPublicProfileMediaInputSchema.parse({ username: "openai", limit: 51 })).toThrow();
	});
});

describe("HTTP パス", () => {
	it("識別子を URL エンコードして対応する公開パスを返す", () => {
		expect(getOperationHttpPath("getPublicMedia", { shortcode: "Ab_c-1" })).toBe("/v1/media/Ab_c-1");
	});
});

describe("公開性の境界", () => {
	it("private 判定なら DTO 変換を実行せず NOT_PUBLIC を送出する", () => {
		let converted = false;
		const convert = () => {
			converted = true;
			return "実行されてはいけない";
		};
		expect(() => mapVerifiedPublic({ visibility: "private" }, convert)).toThrow(PublicAccessError);
		expect(converted).toBe(false);
	});
});

describe("ノート入力契約", () => {
	it("テキストのみ・曲のみ・テキスト＋曲を受理し、両方空と61文字以上を拒否する", () => {
		expect(createNoteInputSchema.parse({ text: "今日はいい天気" })).toEqual({
			text: "今日はいい天気",
			audience: "all",
		});
		expect(
			createNoteInputSchema.parse({
				audience: "close_friends",
				music: { audioAssetId: "12345", audioClusterId: "67890" },
			}),
		).toEqual({
			text: "",
			audience: "close_friends",
			music: {
				audioAssetId: "12345",
				audioClusterId: "67890",
				startTimeMs: 0,
				durationMs: 30000,
			},
		});
		expect(() => createNoteInputSchema.parse({ text: "   " })).toThrow();
		expect(() => createNoteInputSchema.parse({ text: "a".repeat(61) })).toThrow();
		expect(() =>
			createNoteInputSchema.parse({
				text: "ok",
				music: { audioAssetId: "abc", audioClusterId: "67890" },
			}),
		).toThrow();
	});
});

describe("フォロワー追跡契約", () => {
	it("同期入力・関係種別・ユーザーをstrictに検証する", () => {
		expect(syncFollowersInputSchema.parse({})).toEqual({ force: false });
		expect(syncFollowersInputSchema.parse({ force: true })).toEqual({ force: true });
		expect(() => syncFollowersInputSchema.parse({ force: true, extra: 1 })).toThrow();
		expect(followerRelationshipKindSchema.parse("not_following_back")).toBe("not_following_back");
		expect(() => followerRelationshipKindSchema.parse("unknown")).toThrow();
		expect(
			followerUserSchema.parse({
				id: "123456",
				username: "alice",
				fullName: "Alice",
				isPrivate: false,
				isVerified: true,
			}),
		).toMatchObject({ id: "123456", username: "alice" });
		expect(() =>
			followerUserSchema.parse({
				id: "not-a-number",
				username: "alice",
				fullName: "Alice",
				isPrivate: false,
				isVerified: false,
			}),
		).toThrow();
	});
});

describe("フィード投稿の契約", () => {
	it("曲の既定値・範囲・必須IDを検証する", () => {
		const music = feedMusicSchema.parse({ audioAssetId: "1", audioClusterId: "2" });
		expect(music).toMatchObject({ startTimeMs: 0, durationMs: 30_000 });
		expect(() => feedMusicSchema.parse({ audioAssetId: "1" })).toThrow();
		expect(() => feedMusicSchema.parse({ audioAssetId: "a", audioClusterId: "2" })).toThrow();
		expect(() => feedMusicSchema.parse({ audioAssetId: "1", audioClusterId: "2", durationMs: 4_999 })).toThrow();
		expect(() => feedMusicSchema.parse({ audioAssetId: "1", audioClusterId: "2", durationMs: 90_001 })).toThrow();
		expect(() => feedMusicSchema.parse({ audioAssetId: "1", audioClusterId: "2", startTimeMs: -1 })).toThrow();
		expect(() => feedMusicSchema.parse({ audioAssetId: "1", audioClusterId: "2", extra: 1 })).toThrow();
	});
	it("投稿入力のキャプション上限と未知キーを検証する", () => {
		expect(createFeedPostInputSchema.parse({ filePath: "C:/a.png" }).caption).toBe("");
		expect(() => createFeedPostInputSchema.parse({ filePath: "C:/a.png", caption: "a".repeat(2201) })).toThrow();
		expect(() => createFeedPostInputSchema.parse({ filePath: "C:/a.png", audience: "all" })).toThrow();
	});
});
