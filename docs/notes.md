# ノート投稿・曲追加（HTTPモード）

`notes` は公開情報の読み取りカタログ（4操作）とは分離した別サービス（`packages/server/src/notes/`）です。HTTPモード（`browser.type: "http"`）のモバイルAPI経路を使って、自分のノート照会、ノート向け楽曲検索・候補取得、テキストノートおよび曲付きノートの投稿を行います。

## 設定

`settings.json` で `notes.enabled` を `true` に設定します。台帳の保存先 `stateDir`（既定 `./note_data`）は Git 管理外です。

```json
{
  "notes": {
    "enabled": true,
    "stateDir": "./note_data",
    "operationTimeoutMs": 60000
  }
}
```

## API

全エンドポイントで Bearer 認証と（複数プロファイル時は）`x-profile-name` ヘッダーが必要です。

- `GET /v1/notes/current`: 実アカウントを照合し、現在の自分のノート（本文・公開範囲・曲情報）を返します。
- `GET /v1/notes/music` / `GET /v1/notes/music?q=<検索語>`: ノートに追加可能な曲候補を返します。`q` 省略時はおすすめ候補（`/api/v1/music/notes_audio_browser/`）、`q` 指定時はキーワード検索（`/api/v1/music/audio_global_search/`）を行います。署名付き音声URLや生レスポンスは返しません。
- `POST /v1/notes`（`Idempotency-Key` 必須、202 Accepted）: ノート投稿ジョブを作成します。
  - `text`: ノート本文（最大60文字。`music` を省略した場合は必須）
  - `audience`: `"all"`（相互フォロワー、既定）または `"close_friends"`（親しい友達）
  - `music`（任意）: `{ audioAssetId, audioClusterId, startTimeMs?, durationMs?, browseSessionId?, alacornSessionId? }`
- `GET /v1/notes/:id`: ノート投稿ジョブの状態（`queued` / `publishing` / `published` / `failed` / `unknown`）を返します。

## 安全設計

- 送信直前に `publishing` を台帳へ永続化します。送信後に応答確認できない場合や再起動した場合は `unknown`（`PUBLICATION_UNKNOWN`）とし、自動再送しません。
- ノート本文はログおよび台帳へ生保存せず、冪等性判定用のハッシュと有無フラグのみを保持します。
- 公開応答でノートID・投稿者ID・公開範囲・スタイル（および曲付き応答時の曲ID）を照合し、根拠がない場合は `unknown` とします。
