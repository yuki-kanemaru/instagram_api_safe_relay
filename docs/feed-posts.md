# 写真フィード投稿と曲付与

ローカルRelayの `POST /v1/feed-posts` で、写真1枚のフィード投稿（任意で曲付き）を行います。`settings.feedPosts.enabled` を有効にし、`browser.type: "http"` のプロファイルがある場合だけ有効です。ストーリーズ・ノートとは別サービス（`packages/server/src/feed-posts/`）です。

## 仕様

- 入力: `filePath`（絶対パス・許可ディレクトリ内の JPEG/PNG）、`caption`（0〜2200文字）、任意の `music`。動画は `MEDIA_INVALID`。
- `Idempotency-Key` 必須。`requestHash` はプロファイル・パス・素材SHA-256・キャプションのハッシュ（非空のみ）・曲（ID・開始・長さ）から作る。
- キャプション本文は台帳・ログ・応答に保存しない（`captionLength` のみ）。実行時だけメモリに保持するため、再起動で `queued` が `failed/INTERRUPTED` になっても本文は残らない。
- 公開直前に `publishing` を永続化する。以後の失敗・読み戻し不一致は `unknown` / `PUBLICATION_UNKNOWN`（取得できれば `mediaId` を保持）で、自動再送しない。起動時に `publishing` は `unknown`、`queued`/`uploading` は `failed/INTERRUPTED` になる。
- `GET /v1/feed-posts/:id` で状態を確認する。無効時は `FEED_POSTS_DISABLED`（403）。

## 曲（実機未検証）

`settings.feedPosts.musicVerified` が `false`（既定）のとき、曲付き要求は通信前に `MUSIC_UNVERIFIED` で拒否します。曲の `music_params` の形は推測であり、実機で確定するまで有効化しないでください。曲の候補は `instagram_notes_music_search`（`audio_global_search`）で取得でき、フィード投稿にも使えます。

未検証の箇所（すべて `packages/server/src/http/client.ts`）:

- `buildFeedMusicParams()` と `FEED_MUSIC_PRODUCT`: `music_params` のキー名・`product` 値・開始/長さの単位。
- `extractFeedMusic()`: configure 応答と `/api/v1/media/<pk>/info/` から曲の asset/cluster ID を探す候補フィールド。
- `configureFeedPhoto()`: `/api/v1/media/configure/` のボディ項目（device情報等）。
- 曲が確認できない場合は、公開済みの可能性があるため `unknown` とし `music_not_confirmed` を `detail` に残す。

## 試験手順

`scripts/feed-post-live-smoke.ts` を、試験用アカウントの HTTP セッションファイルで手動実行します（通常CIでは実行しない）。

```pwsh
$env:INSTAGRAM_SMOKE_SESSION_FILE = "<試験用セッション>"
$env:INSTAGRAM_SMOKE_IMAGE = "<画像の絶対パス>"
$env:INSTAGRAM_SMOKE_MUSIC_QUERY = "<曲検索語>"   # 省略すると曲なし
pnpm --filter instagram-api-safe-relay exec node --import tsx/esm ../../scripts/feed-post-live-smoke.ts
```

投稿後は同じ `mediaId` を `deleteOwnMedia()` で削除し、`confirmMediaDeleted()` で確認します。configure/info 応答のキー構造（値なし）は `work/feed-post-smoke/structure.json`、結果は `result.json` に保存されます。これを見て `buildFeedMusicParams()` と `extractFeedMusic()` を確定し、正常に曲が付くと確認できてから `musicVerified` を有効にします。削除はテスト後片付け専用で、HTTPルート・MCPには出しません。
