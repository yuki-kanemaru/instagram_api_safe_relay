# 写真フィード投稿と曲付与

ローカルRelayの `POST /v1/feed-posts` で、写真1枚のフィード投稿（任意で曲付き）を行います。`settings.feedPosts.enabled` を有効にし、`browser.type: "http"` のプロファイルがある場合だけ有効です。ストーリーズ・ノートとは別サービス（`packages/server/src/feed-posts/`）です。

## 仕様

- 入力: `filePath`（絶対パス・許可ディレクトリ内の JPEG/PNG）、`caption`（0〜2200文字）、任意の `music`。動画は `MEDIA_INVALID`。
- `Idempotency-Key` 必須。`requestHash` はプロファイル・パス・素材SHA-256・キャプションのハッシュ（非空のみ）・曲（ID・開始・長さ）から作る。
- キャプション本文は台帳・ログ・応答に保存しない（`captionLength` のみ）。実行時だけメモリに保持するため、再起動で `queued` が `failed/INTERRUPTED` になっても本文は残らない。
- 公開直前に `publishing` を永続化する。以後の失敗・読み戻し不一致は `unknown` / `PUBLICATION_UNKNOWN`（取得できれば `mediaId` を保持）で、自動再送しない。起動時に `publishing` は `unknown`、`queued`/`uploading` は `failed/INTERRUPTED` になる。
- `GET /v1/feed-posts/:id` で状態を確認する。無効時は `FEED_POSTS_DISABLED`（403）。

## 曲

曲の候補は `instagram_notes_music_search`（`audio_global_search`）で取得し、`audioAssetId`・`audioClusterId`・開始位置 `startTimeMs`・長さ `durationMs` を指定します。`settings.feedPosts.musicVerified`（既定 `true`）を `false` にすると、曲付き要求は通信前に `MUSIC_UNVERIFIED` で拒否します。

通信の形（`packages/server/src/http/client.ts`）:

- `configureFeedPhoto()`: 曲がある場合、まずフィード用曲ブラウザー `POST /api/v1/music/music_in_feed_audio_browser/`（`product=music_in_feed`）でフィード用の `alacorn_session_id` を取得します。検索結果のノート用セッションIDは使いません。取得できなければ `CATALOG_STALE` で、configure を送りません。
- `buildFeedMusicParams()`: `/api/v1/media/configure/` の `signed_body` JSON に、`music_params` をオブジェクトとして入れます。中身は `audio_asset_id`、`audio_cluster_id`、`audio_asset_start_time_in_ms`、`derived_content_start_time_in_ms: 0`、`overlap_duration_in_ms`、`browse_session_id`、`product: "music_in_feed"`、`song_name`、`artist_name`、`alacorn_session_id`、`audio_apply_source: 0` です。形は instagrapi の `photo_upload_with_music` に合わせています。
- `verifyFeedPost()` / `extractFeedMusic()`: `/api/v1/media/<pk>/info/` の `items[0].music_metadata.music_info.music_asset_info` から asset/cluster ID を読み戻し、指定と一致することを確認します。一致しない場合は、公開済みの可能性があるため `unknown` にし、`detail` に `music_not_confirmed` を残します。

## 実機検証記録

- 2026-12-07: 試験用アカウント（sy0614.owo）で、曲付き写真（YOASOBI「アイドル」検索結果の先頭曲）を1回投稿しました。
- 投稿後に読み戻し、曲の asset/cluster ID が指定と一致することを確認しました。
- 試験投稿は直後に `deleteOwnMedia()` で削除し、`confirmMediaDeleted()` で取得できないことも確認しました。
- 結果は `work/feed-post-smoke/result.json` に記録しています。

## 試験手順

`scripts/feed-post-live-smoke.ts` を、試験用アカウントの HTTP セッションファイルで手動実行します（通常CIでは実行しない）。

```pwsh
$env:INSTAGRAM_SMOKE_SESSION_FILE = "<試験用セッション>"
$env:INSTAGRAM_SMOKE_IMAGE = "<画像の絶対パス>"
$env:INSTAGRAM_SMOKE_MUSIC_QUERY = "<曲検索語>"   # 省略すると曲なし
pnpm --filter instagram-api-safe-relay exec node --import tsx/esm ../../scripts/feed-post-live-smoke.ts
```

投稿後は同じ `mediaId` を `deleteOwnMedia()` で削除し、`confirmMediaDeleted()` で確認します。configure/info 応答のキー構造（値なし）は `work/feed-post-smoke/structure.json`、結果は `result.json` に保存されます。Instagram側の仕様変更が疑われるときは、この試験で形を確かめ直します。削除はテスト後片付け専用で、HTTPルート・MCPには出しません。
