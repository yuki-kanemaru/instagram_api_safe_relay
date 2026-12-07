// 実機の写真フィード投稿＋曲付与の試験用スクリプト。通常のCI・テストでは実行しない。
// 使い方: docs/feed-posts.md を参照。試験用プロファイルのHTTPセッションだけで動き、
// 投稿後は同じmediaIdを必ず削除して後片付けする（unknownでもmediaIdが分かれば削除のみ行う）。
import fs from "node:fs/promises";
import path from "node:path";
import { extractFeedMusic, InstagramHttpClient } from "../packages/server/src/http/client.ts";

const required = (name: string): string => {
	const value = process.env[name];
	if (!value) throw new Error(`環境変数 ${name} が必要です`);
	return value;
};
const keysOf = (value: unknown, depth = 0): unknown => {
	// 値は出さず、キー構造だけを残す。曲関連の候補だけでなく全体の形を保存して後で確定できるようにする。
	if (Array.isArray(value)) return value.length === 0 ? [] : [keysOf(value[0], depth + 1)];
	if (typeof value === "object" && value !== null) {
		if (depth > 6) return "{…}";
		return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, keysOf(child, depth + 1)]));
	}
	return typeof value;
};

const sessionFile = required("INSTAGRAM_SMOKE_SESSION_FILE");
const imagePath = required("INSTAGRAM_SMOKE_IMAGE");
const musicQuery = process.env.INSTAGRAM_SMOKE_MUSIC_QUERY;
const caption = process.env.INSTAGRAM_SMOKE_CAPTION ?? "relay smoke test";
// pnpm --filter 経由では cwd が packages/server になるため、スクリプト位置からリポジトリ直下を求める。
const outDir = path.resolve(import.meta.dirname, "..", "work", "feed-post-smoke");
await fs.mkdir(outDir, { recursive: true });

const client = await InstagramHttpClient.open(sessionFile);
const controller = new AbortController();
const signal = controller.signal;
const structures: Record<string, unknown> = {};
const result: Record<string, unknown> = { startedAt: new Date().toISOString() };
let mediaId: string | undefined;
try {
	const account = await client.getMobileAccount(signal);
	result.accountId = account.id;
	// 曲検索。試験時のみ musicVerified 相当（サービス層を介さず client を直接使う）で曲を付ける。
	let music: Parameters<typeof client.configureFeedPhoto>[4];
	if (musicQuery) {
		const search = await client.searchNoteMusic(musicQuery, signal);
		const track = search.tracks[0];
		if (!track) throw new Error("曲が見つかりません");
		music = {
			audioAssetId: track.audioAssetId,
			audioClusterId: track.audioClusterId,
			startTimeMs: track.highlightStartTimesMs[0] ?? 0,
			durationMs: 30_000,
			title: track.title,
			artist: track.artist,
			...(search.browseSessionId ? { browseSessionId: search.browseSessionId } : {}),
			...(search.alacornSessionId ? { alacornSessionId: search.alacornSessionId } : {}),
		};
		result.music = { audioAssetId: music.audioAssetId, audioClusterId: music.audioClusterId };
	}
	const bytes = await fs.readFile(imagePath);
	const mime = imagePath.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
	const width = Number(process.env.INSTAGRAM_SMOKE_WIDTH ?? 1080);
	const height = Number(process.env.INSTAGRAM_SMOKE_HEIGHT ?? 1350);
	const uploadId = `${Date.now()}${Math.floor(1000 + Math.random() * 9000)}`;
	await client.uploadFeedPhoto(uploadId, bytes, width, height, mime, signal);
	try {
		const configured = await client.configureFeedPhoto(
			uploadId,
			account,
			caption,
			{ width, height },
			music,
			signal,
			(stage, raw) => {
				structures[stage] = keysOf(raw);
			},
		);
		mediaId = configured.mediaId;
		result.mediaId = mediaId;
		await client.verifyFeedPost(mediaId, account, caption, music, signal, (stage, raw) => {
			structures[stage] = keysOf(raw);
			const item = Array.isArray(raw.items) ? (raw.items[0] as Record<string, unknown>) : {};
			// 曲IDは公開情報なので値も残す（認証値は含まない）。
			result.musicFound = extractFeedMusic(item);
		});
		result.verified = true;
	} catch (error) {
		// 公開要求の再送はしない。mediaIdが分かれば削除だけ行う。
		const known = (error as { mediaId?: string }).mediaId;
		if (known) mediaId = known;
		result.state = "unknown";
		result.errorCode = (error as { code?: string }).code ?? "UNKNOWN";
		result.errorDetail = (error as Error).message.slice(0, 200);
	}
} finally {
	if (mediaId) {
		try {
			await client.deleteOwnMedia(mediaId, signal);
			result.deleted = await client.confirmMediaDeleted(mediaId, signal);
		} catch (error) {
			result.deleted = false;
			result.deleteError = (error as { code?: string }).code ?? "UNKNOWN";
		}
	}
	client.close();
	result.finishedAt = new Date().toISOString();
	await fs.writeFile(path.join(outDir, "structure.json"), JSON.stringify(structures, null, 2));
	await fs.writeFile(path.join(outDir, "result.json"), JSON.stringify(result, null, 2));
	console.log(JSON.stringify(result, null, 2));
}
