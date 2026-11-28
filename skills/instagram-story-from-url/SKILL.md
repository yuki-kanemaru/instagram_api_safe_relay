---
name: instagram-story-from-url
description: YouTube・TikTok動画の投稿と、Instagram投稿URLの元投稿リンク付きカード共有を、ローカルRelayからストーリーズへ行う。指定された既存ハイライトへの登録にも対応する。横動画の縦変換と指定範囲の切り出しに対応し、公開範囲と登録先を維持する。投稿時の本人コメントを添え、保存を照合する。
---

# URLからInstagramストーリーズ

## 実行環境

このLinux PCでは以下のラッパーを使う。作業ディレクトリに依存せず、Relayの配置先、Node.js 24のPATH、yt-dlp入りPython仮想環境を設定する。以下の例の `python '<skill-dir>/scripts/story_from_url.py'` をラッパーの絶対パスへ置き換え、引数はそのまま渡す。

```bash
/path/to/instagram-story --check --start-relay
```

Relay本体は `/path/to/instagram_api_safe_relay`。このPCは `browser.type: "http"` で設定済み。通常運用でブラウザーを起動しない。投稿先は保存した選択を一覧・プレビューで確認し、固定のアカウントだと決めつけない。

起動ラッパーが無い環境では `python '<skill-dir>/scripts/story_from_url.py' ...` を直接実行する。`instagram` MCPはRelayリポジトリ内の `skills/instagram-story-from-url/scripts/` のコピーを使うため、スクリプトを変更する場合はリポジトリ側を編集してビルド・再起動する。

別環境では `INSTAGRAM_RELAY_REPOSITORY` にRelayのルートを指定する。リポジトリ内の配布版は親ディレクトリから検出でき、未指定・未検出時の既定値はホーム配下の `Documents/Program/instagram_api_safe_relay`。Python、yt-dlp、ffmpeg、ffprobe、Node.jsが必要。yt-dlpは実行に使うPythonへ `python -m pip install -U "yt-dlp[default,curl-cffi]"` で導入する。

`settings.json` の `stories.enabled` を有効にし、`work/story-smoke` を素材許可ディレクトリに含める。Bearerは環境変数またはRelayのGit管理外 `.env` から読む。`.env`、`settings.json`、`private_sessions/`、専用ブラウザープロファイル、投稿・ハイライト台帳、実行環境を保持し、認証情報を出力・Git・SkillのDrive同期へ含めない。

## ブラウザーなしのHTTPモード

ユーザーが内部APIの直接利用を許可した環境では、Relayの `profiles[].browser` を `{"type":"http","sessionFile":"../../private_sessions/account1.json"}` に設定できる。HTTPモードでもこのSkillの引数・台帳・プレビュー・親しい友達・コメント・ハイライトの扱いは共通。Chromiumを起動せず、固定のHTTP通信だけで処理する。設定・専用ブラウザーからの移行・手動再ログインはRelayの `docs/http-mode.md` に従う。認証ファイルはローカルのGit管理外へ権限600で保存し、SkillのDrive同期対象へ入れない。ログイン・2FA・challengeは手動で行い、自動再ログイン・書き込み要求の再送はしない。

## MCP経由での実行

`instagram` MCPのツールを利用できる場合は、URL投稿にMCPを優先する。利用できない場合は、このSkillのローカルCLIを使う。同じ依頼を両方から新規操作として送らない。

最初に `instagram_status` と `instagram_accounts` で接続・選択中の投稿先を確認する。アカウントの呼称、コメント、横動画の変換、切り出し、公開範囲はこのSkillの規則を使う。MCPでもブラウザーを起動せず、既存HTTP Relayとローカル認証を再利用する。

`instagram_preview_url` の初回からURL、`audience`、`comment`、`clip_start` / `clip_end`、指定されたハイライトを渡す。これは素材準備とプレビューだけで公開しない。明示的な投稿依頼がある場合は、返された `operationId`、`preview.account.id`、`preview.audience` を、それぞれ `instagram_publish_operation` の `operation_id`、`expected_account_id`、`expected_audience` に渡す。プレビュー期限は10分で、期限切れは同じ操作ID・同じ引数でプレビューを更新する。

処理中・成功済み・結果不明は `instagram_operation_status` で照会し、新IDで再投稿しない。`commandSucceeded` だけで成功と判断せず、`result.state: published` と投稿先・公開範囲・メディアIDを照合する。ハイライトは `highlightResult.state` で別に確認する。`instagram_resume_highlight` は初回から登録先を指定した動画の同じ登録だけを再開し、`unknown` を再送しない。公開後の追加コメントPOSTは呼ばない。

ハイライトの有無確認は読み取り専用の `instagram_highlight_stories`（ハイライト名または数値ID）でも行える。CLIが台帳へ記録する `highlightVerified`（トレイ照会の結果）は `instagram_operation_status` の応答に含まれる。Relayは `GET /v1/highlight-jobs/:id` の時点で `unknown`・`failed` のジョブを読み取り専用の内容照会で再確認し、対象が存在すれば `state: completed` と `verifiedPresent: true` を返す。保存要求は再送しない。投稿時コメントの `commentId` は、公開成功時のジョブ（`captionComment`）に残る。

MCPの依存関係と接続設定はRelay側の `docs/mcp.md` を参照する。MCPのコード・仮想環境・認証ファイル・Codex設定はSkillのDrive同期に含めない。

### MCPが「処理を完了できませんでした」だけを返したとき

MCPは子プロセスの標準エラーを捨てるため、原因がメッセージに出ない。次の順で切り分ける。

1. 操作フォルダ `work/story-smoke/<操作ID>/` を見る。`operation.json` だけで `original.mp4` / `video.mp4` が無ければ、素材準備より前（ファイル権限・Relay接続・yt-dlp）で止まっている。
2. サンドボックスやファイル権限でRelayの `work/story-smoke` へ書き込めないと、`.lock` 作成で失敗する。MCPの子プロセスも同じ制約を受けることがある。
3. 権限を疑う前に、同じ操作ID・同じ引数でCLIを直接実行して標準エラーを見る。新しい操作IDは作らない。MCPは子プロセスの標準エラーを操作フォルダの `.stderr.log` に残し、失敗メッセージには最後の1行だけを付ける（URLのクエリは伏字）。
4. CLIでプレビューまで通ったら、その後の `instagram_publish_operation` は同じ台帳・同じプレビューを読むのでMCPから公開してよい。逆にMCPでプレビュー済みなら、CLIから同じ操作IDで続行できる。


## 起動・診断

```bash
python '<skill-dir>/scripts/story_from_url.py' --check --profile account1
# Relayが停止中なら、既存設定・セッション・台帳でバックグラウンド起動する
python '<skill-dir>/scripts/story_from_url.py' --check --start-relay --profile account1
```

`ready: true`とプロファイルの`state: ready`を確認する。`--check --profile` の成功だけでは実アカウントの再照合は保証しないため、投稿前のプレビューでアカウントを確認する。トークン、素材許可、ツール不足、未ログインは理由付きで停止する。`.env`は起動時にも読み込み、接続先ポートは`settings.json`に従う。既存Relayは再起動せず、台帳・セッション・設定を削除しない。起動ログはRelayの`work/skill-relay/`に保存する。ログイン・2FA・challengeが必要ならユーザーが手動で完了する。

再ログイン時だけ `docs/http-mode.md` と保存済みの `work/skill-relay/browser-settings.json` を参照し、専用プロファイルで手動ログインして、旧認証を保全した別ファイルへ移行する。移行・アカウント追加時の専用ブラウザーと、通常運用のHTTPモードを区別する。CDPを利用する場合はユーザーのAGENTS.mdに従う。

依存関係やビルドが不足する場合はRelayのリポジトリで`pnpm install --frozen-lockfile`、`pnpm build`を実行する。Node.js 24・pnpm 11.5.0と、リポジトリのlockfileを使用する。GitHubから更新する際は未コミット変更を保全する。

## アカウント切り替え

このPCでは「オタク垢」は `@example.account1`（`account1`）を指す。追加登録した `@example.account2` は `account2`。呼称で投稿先を指定された場合も、公開前に一覧・プレビューの実アカウントと照合する。

`--list-accounts --start-relay`で登録済みアカウントと現在の選択を表示する。`--use-account '@username'`または`--use-account account2`で実ログイン先を照合して次の投稿先を保存する。いずれもInstagramへのアップロード・公開は行わない。新規操作は`--profile`省略時に選択済みの投稿先を使い、明示した`--profile`はその操作で優先する。既存の操作IDの再開では操作JSONの元のプロファイルを優先し、現在の選択で置き換えない。アカウント管理とURL投稿は別コマンドで行う。

別アカウントは専用プロファイルへ手動ログインし、別の`private_sessions`ファイルへ移行してから、Relayリポジトリの`pnpm accounts:register --name account2 --session-file private_sessions/account2.json`で照合・登録する。既存アカウントを上書きしない。追加後は処理中の投稿がないことを確認してRelayを正常終了・再起動する。詳細は`docs/accounts.md`。登録・切り替えも通常運用ではブラウザーを起動しない。

## 投稿時に添えるコメント

ユーザーの「コメント」は、ストーリーの投稿画面で一緒に添える文面を意味する。新規操作の初回から `--comment '指定文面'` を渡す。`--caption` は同じ指定の別名で、両方を同時に使わない。画像・動画への文字焼き込みは行わない。HTTPモードでは公開要求の `comment_as_caption` に文面、`use_comment_as_caption_type` に文字列の `true` を渡す。公開後に別のコメントPOSTを送る方式は使わない。

曲・MV・楽曲紹介では `--comment '曲名 / アーティスト名'` を既定とする。ユーザーが別の文面・表記・コメントなしを明示した場合はその指定を優先する。曲名とアーティスト名は配信元の楽曲メタデータ、公式タイトル・説明欄、ユーザーの指定から確認する。投稿者名をアーティスト名とみなさず、特定できなければ公開前に確認する。

本人コメントは、通常の `caption` や `story_captions` のクイックキャプションと区別する。公開前にモバイルAPIの実アカウントを照合し、公開後は同じメディアの `media/story_comment/fetch/` を全件取得して本文・投稿者ID・対象メディアID・`is_created_by_media_owner: true`・コメントIDを照合する。確認できなければメディアIDを保持して `unknown` とし、再投稿しない。親しい友達の写真ではAPIの保存とユーザーのスマホ表示を確認済み。ブラウザー方式の文面付き投稿は `COMMENT_UNAVAILABLE` でアップロード前に停止する。HTTPへ勝手に接続を切り替えたり、指定文面を省略したりしない。

新規の非空文面を持つ操作には `captionTransport: comment_as_caption_v1` を記録する。旧 `comment` フィールド、またはこの印がない旧形式の非空 `caption` を持つ操作は、自動変換・追記・再投稿せず停止する。過去の失敗・結果不明・削除履歴を保持する。原因を修正した新規検証は既存のユーザー許可の範囲で行い、元操作・新形式の根拠・新操作との対応を残す。削除は対象を指定した許可の範囲だけ行う。

## Instagram投稿のカード共有

Instagramの `/p/<shortcode>/` または `/reel/<shortcode>/` URLをストーリーへ共有する場合は、`scripts/share_instagram_post.py` を使う。YouTube/TikTok用スクリプトへ渡さない。このPCでは起動ラッパーへ `--share-post` を最初の引数として追加する。 ラッパーが無い環境では `python '<skill-dir>/scripts/share_instagram_post.py' '<URL>' --audience all --operation '<UUID>' --preview-only` のように直接実行する。

```bash
/path/to/instagram-story --share-post 'https://www.instagram.com/p/<shortcode>/' --audience all --operation '<UUID>' --preview-only
```

HTTPモード専用。`stories.feedPostSharingEnabled` を `true` にすると公開でき、未指定または `false` ならアップロード前に `FEED_SHARE_UNAVAILABLE` で止まる。このPCでは実公開検証後に有効化済み。描画には実行用PythonのPillowが必要。元投稿の公開性、`can_viewer_reshare: true`、共有無効化なしを照合し、共有用クエリを除いたURL・操作ID・投稿先・公開範囲・文面を固定する。プレビュー応答で元投稿ID・投稿者と投稿先を確認する。明示的な共有依頼の範囲で、同じ引数から `--preview-only` を外すと公開する。

先頭画像から1080×1920のぼかし背景を作り、角丸の写真と共同投稿者を含むユーザー名を描画する。同じ写真の領域に、元投稿ID・投稿者IDを持つ `feed_media` カードの参照を指定する。元画像、画像、操作JSONは `work/story-smoke/<UUID>/` に保持し、CDNの署名付きURL・認証値を応答やログへ出さない。写真の配置はプレビューで、元投稿への参照は公開後のデータで別々に確認する。

カード共有のアップロード前と公開直前には、固定のモバイルAPIで実アカウントを照合する。保存済みセッションをモバイル用のBearer形式で送り、端末IDは既存の非公開セッションファイルに権限600で保存して再利用する。Web CookieとWeb用User-AgentだけをモバイルAPIへ流用しない。ブラウザーの起動や自動再ログインは不要で、2FA・challengeが返った場合は手動認証の境界で止まる。

公開後にアカウント・公開範囲・指定キャプションに加え、`story_feed_media` が同じ元投稿を参照していることをRelayが検証する。確認できない場合は `unknown` として再投稿せず、確認できた公開メディアIDは保持する。同じプロファイル・元投稿の受理済み/公開済み/結果不明は、別の操作キーでも重複させない。`--comment` と `--highlight` / `--highlight-id` を使える。指定していないハイライトには登録しない。

2026-10-21に、カルーセル投稿の先頭写真と共同投稿者名を含むカードを通常公開し、公開応答・WebとモバイルAPIの読み戻しで同じ元投稿への参照を確認した。Instagram配信画像の表示確認後、ユーザーの指定どおり試験投稿を削除し、両方の一覧からの消失まで確認済み。アプリ画面でのタップ操作、カード共有の親しい友達・リール・キャプション・ハイライト登録は未検証。

失敗した試験の経緯と再試行の扱いはRelayの `docs/feed-post-stories.md` を参照する。削除済みは `removal` 注記、公開中全件に見当たらない結果不明は明示許可を得た手動照合の `retryRelease` 注記を使い、元の台帳・状態は保持する。新しい試行は元操作と原因を記録し、再公開についての既存のユーザー許可を確認する。自分宛てメンションストーリーの再投稿とは別機能で、未検証のメンション再投稿は有効化しない。

## YouTube・TikTok動画の手順

1. ユーザーが指定したURL、投稿先、公開範囲、任意のコメント文面を確認する。明示的な投稿依頼は実行許可として扱う。「親しい」は `close_friends`、通常ストーリーは `all`。公開範囲が省略された場合も `all` とする。曲の場合は上記のコメント規則を適用する。指定範囲と文面を変更しない。「コメント付き」は `--comment` で公開時に文面を添える。画像・動画上への文字描画は行わない。
2. 依頼ごとにUUIDの操作IDを作る。再開時は同じIDを使う。成功済み・結果不明の操作に新しいIDを作らない。公開要求前の`failed`は、Relayの状態と実装から未公開を確認し、原因を修正できた場合に限り、継続中の明示的な投稿依頼の範囲で新しい試行IDを使える。その操作JSONへ旧操作ID・失敗ジョブID・確認した原因を残し、旧台帳は保持する。キャプション・投稿先・公開範囲・指定された切り出し範囲を変えない。
3. 同梱 `scripts/story_from_url.py` を実行する。URL投稿には `--audience` と `--operation` が必須。新規操作では `--profile` を省略すると選択中の投稿先を使う。`--download-only`は素材取得・ストーリー用変換まで、`--preview-only`は取得素材・実ログインアカウント・公開範囲の確認までで、Instagramへのアップロード・公開を行わない。プレビューの確認だけを依頼された場合はここで止める。配信元のH.264/AAC（または音声なし）MP4を `original.mp4` に保存する。横動画のストーリーは同梱 `story_media.py` で1080×1920へ変換する。元映像を幅1080で中央に置き、背景は元映像の拡大・中央切り抜き・明るさ+0.2・ぼかしsigma17を使う。縦動画・正方形動画は切り出し指定がなければ無変換。音声の置換・自動分割は行わない。
4. 明示的な投稿依頼がある場合、必要なプレビュー確認を済ませ、同じ操作ID・URL・公開範囲・文面・切り出し範囲・登録先で `--preview-only` を外して投稿する。Relayは既存設定・台帳で起動する。`published`、media ID、ジョブの`audience`を確認する。親しい友達ではRelayが公開応答の`audience: besties`を検証する。`unknown` はInstagram上で確認し、自動再投稿しない。

```bash
python '<skill-dir>/scripts/story_from_url.py' 'https://vt.tiktok.com/ZSb5JR1mx/' --audience close_friends --profile account1 --operation '<UUID>' --download-only
# 実ログインアカウントも確認する場合は --download-only を --preview-only に変更する
# 明示的な投稿依頼がある場合に限り、同じコマンドから上記のフラグを外して投稿する
# コメント・切り出し・登録先は取得やプレビューの初回から同じ引数を指定する
# 例: --comment '曲名 / アーティスト名' --clip-start 0 --clip-end 60 --highlight 'Music'
```

`<skill-dir>` はこのSKILL.mdの所在ディレクトリ。途中停止・タイムアウトは同じコマンドと操作IDで再開する。スクリプトは操作JSONとAPIのIdempotency-Keyを保持し、既存の投稿ジョブがあればストーリーを再投稿せず状態照会を再開し、指定済みハイライトの未完了処理があれば同じキーで続行する。投稿時のコメントは任意の文字列（UTF-16で2200文字以内）。同じ操作IDでURL・公開範囲・プロファイル・文面・切り出し範囲・登録先を変更しない。切り出し引数は再開時も省略しない。旧操作のキャプション省略は空文字として扱う。

素材・変換内容・ジョブIDは `work/story-smoke/<操作UUID>/operation.json` へ保存する。`.lock` がある場合は、同じ操作のプロセスが停止したと確認するまで削除・再実行しない。スクリプトの終了コード0だけで公開成功と判断せず、「処理継続中」の場合は同じ操作IDのコマンドで照会を再開する。

通常の投稿は互換APIの`POST /v1/stories`を使い、公開を開始する。`--preview-only`は最新版の`POST /v1/story-previews`を使う。同じ操作の未期限切れプレビューは再利用する。プレビューは10分で期限切れになり、後からの投稿は元のURL・公開範囲・プロファイル・文面を指定した明示的な投稿コマンドで行う。取得・プレビュー・診断の成功を投稿成功として扱わない。

## 検証

2026-10-17にYouTube冒頭60秒の縦変換・通常公開・既存Musicハイライト追加をHTTPモードで確認済み。2026-10-25にTikTok冒頭60秒の親しい友達への公開と既存idol内の同じIDを確認した。従来の単独 `caption` と `story_captions` による文面送信は保存・スマホ表示の両方で失敗した。公開後の専用コメント追記も保存未確認だったため、それらを成功として扱わない。元台帳・メディアID・削除・置換・追加試験の履歴を保持する。

同日にスマホ成功例と現在版Androidアプリ449.0.0.52.84の投稿処理を比較し、投稿時の本人コメントは `comment_as_caption` と `use_comment_as_caption_type` を使うことを確認した。修正後は親しい友達の写真で本人コメントの厳密な読み戻しに成功し、ユーザーのスマホでも表示を確認した。同じ文面付きの60秒動画も親しい友達へ公開し、専用一覧と自分のストーリー一覧の本人コメントID・本文・メディアIDの一致を確認した。既存idol内にも同じ動画IDを確認したが、既存一覧全体の一致を確認できなかったため、ハイライト登録台帳は `unknown` のまま保持し、再追加しない。2026-11-11に、YouTube動画の2:50〜最後（43秒）を通常公開・投稿時コメント付きでMusicハイライトへ登録し、トレイ読み取りで対象IDの追加と既存60件の維持を自分で確認した。同日にWeb edit_reelのPOST遮断を発見し、モバイルAPI移行とunknown時の自己確認・試行キーによる1回再試行（旧ジョブは`retryOf`で保持）を実装した。投稿直後（1〜2分後）の登録は失敗し、投稿から十数分後の再試行は成功したため、動画公開直後のハイライト登録は時間を置いて再試行する。同日に、YouTube取得が単一MP4（360p）を選んで画質が粗くなっていたのを、高さ1080以下のH.264映像+AAC音声の分割配信を優先する形式選択へ修正し、43秒の縦変換素材が約4.7Mbpsになったことを確認した。

2026-11-20に、TikTokの縦動画（15.8秒）を親しい友達へ公開し、投稿時コメントの読み戻しと既存ハイライトへの登録を確認した。`highlightJob` が `unknown` でも、`GET /v1/highlights/:id/stories` のトレイ照会で対象IDを確認できれば完了として扱う。CLIでプレビューした後、同じ操作IDのままMCPの `instagram_publish_operation` で公開できることも確認した。

以下はInstagramへ公開しないローカルテスト。1本目は操作の再開・アカウント選択・コメント引数の同義性・旧操作の停止・ハイライト対象照合、2本目は実際のffmpegによる縦変換・原本保持・60秒境界を確認する。

```bash
python '<skill-dir>/scripts/test_story_from_url.py'
python '<skill-dir>/scripts/test_story_media.py'
python '<skill-dir>/scripts/test_share_instagram_post.py'
```

## ハイライト登録

ユーザーが登録先を指定した場合は、投稿コマンドに`--highlight 'idol'`を追加する。名前は既存ハイライトへの完全一致で、同名が複数ある場合は`--highlight-id '<数値ID>'`を使用する。新規ハイライト作成、名前・カバーの変更、元ストーリーの再投稿は行わない。

ユーザーの呼称がカタカナ・英字などの表記違いで、既存ハイライトの対応先が一意に決まる場合は、その既存タイトルへ読み替えてよい。候補が複数ある場合や対応するハイライトが無い場合は、新規作成せず確認する。

すでに公開した操作へ後から追加する場合は、元のURL・公開範囲・プロファイル・操作IDを使い、`--highlight-only --highlight 'idol'`を指定する。文面は台帳の値を自動で引き継ぐため`--comment`の再指定は不要（明示する場合は既存と同一の文面を渡す。異なる文面は拒否される）。受理済みストーリーの状態を照会し、公開済みの同じメディアだけを登録する。未公開操作に`--highlight-only`を指定しても投稿しない。`--download-only`・`--preview-only`ではハイライト登録も行わない。

```bash
# 投稿からハイライト登録まで
python '<skill-dir>/scripts/story_from_url.py' '<URL>' --audience close_friends --profile account1 --operation '<UUID>' --highlight 'idol'
# 同じ公開済み操作を再投稿せず登録
python '<skill-dir>/scripts/story_from_url.py' '<元のURL>' --audience close_friends --profile account1 --operation '<元のUUID>' --highlight-only --highlight 'idol'
```

Relayの`GET /v1/highlights`で実アカウントと登録先IDを確認し、`POST /v1/highlights/:id/stories`へ`storyJobId`を渡す。登録は専用の永続台帳とプロファイル排他を使う。HTTPモードでは固定クエリで登録前のストーリーIDを取得し、保存直前の `applying` を永続化して対象IDの追加だけを1回送る。登録後に一覧を再取得し、対象が追加され、既存IDがすべて維持され、件数が一致することを確認する。ブラウザー方式はWeb編集画面でIDを照合し、保存後に開き直して確認する。親しい友達の元ストーリーを通常公開へ変更しない。

同じ操作で登録先を変更しない。登録済みは`alreadyPresent: true`で完了し、保存操作を省く。`GET /v1/highlight-jobs/:id`の`completed`とアカウント・登録先・メディアID・公開範囲を照合する。`failed`・`unknown`は、読み取り専用の`GET /v1/highlights/:id/stories`（ハイライト内メディアID一覧のトレイ照会）で対象の有無をユーザーに頼らず自分で確認する。存在すれば完了として扱い、不在を確認できた場合に限り、同じ操作ID・同じ登録先の新しい試行キー（`<キー>-retry<回数>`）で再登録する。自動再試行は1回までで、旧ジョブ・照会結果は台帳に保持し、上限に達したら不在確認の事実とともに報告して停止する。トレイ照会自体が失敗した場合のみ、ユーザーにスマホでの確認を依頼する。投稿完了とハイライト登録完了は別々に報告する。

ハイライト内のメディアID一覧は、読み取り専用の`GET /v1/highlights/:id/stories`で取得できる（アカウント・登録先・`mediaIds`を返す）。unknown・failedの有無確認と登録後の最終確認に使う。HTTPモードでは一覧と登録済みIDの全件取得を確認し、ページングが完了しない場合は停止する。ブラウザー方式の画面文言は日本語と英語に対応し、アーカイブで対象IDを識別できない場合は別の動画を選ばず停止する。

## 投稿の制約

ハイライト登録の追加要求は、投稿・本人コメントと同じモバイルAPI（`i.instagram.com`の`highlights/highlight:<id>/edit_reel/`、`added_media_ids`はユーザーID接尾辞なしのメディアID配列）で送る。2026-11-11に、Webの`www.instagram.com/api/v1/highlights/.../edit_reel/`へのPOSTはjazoest等を添えてもボット判定でHTMLシェルを返され受理されないことを確認したため、Web POSTへ戻さない。30秒以上の動画ではRelayがアップロード後、公開前に30秒の処理待ちを入れる。公開要求の自動再送はしない。親しい友達は固定の `/api/v1/media/configure_to_story/` へ `audience: besties` を送る。HTTPモードはNode.jsから、ブラウザー方式はブラウザー内から送信する。仕様変更で限定公開の根拠が得られなければ結果不明として停止し、通常公開で代用しない。ブラウザー方式ではCookieや認証値をブラウザー内に留める。ユーザーが許可したHTTPモードでは、専用セッションを権限600のローカルファイルだけに保持し、認証値を応答・ログへ出さない。

投稿時コメントは成功例と同じ本人コメントの保存を確認し、通常の `caption` や `story_captions` の一致で代用しない。確認できなければメディアIDを保持して `unknown` にし、文面を省略して再投稿しない。

動画はMP4、H.264、音声はAACまたはなし、1〜60秒、100MiB以下、各辺4096px以下。取得時のyt-dlpの制限 `--max-filesize 300M` と、投稿用ファイルの上限100MiBを区別する。取得できない形式や変換後の制限超過は理由を報告して停止する。ダウンロード成功を投稿成功と報告しない。

ユーザーが明示的に切り出しを指定した場合は `--clip-start 0 --clip-end 60` のように秒数を指定する。再開時も同じ範囲を指定し、同じ操作IDの範囲を変更しない。指定範囲は元動画内の1〜60秒。原本を保存し、ffprobeで変換後の長さと形式を検証する。23.976fpsなどの端数による60秒超過を避けるため、変換時は切り上げた整数fps（最大60）を使い、音声は指定尺のサンプル数で切ってタイムスタンプを0から振り直す。変換内容・コマンド・原本と出力のSHA256を操作JSONに保存する。50MiB超の検証済み素材はRelayのファイルパス転送を使う（Playwrightのbuffer転送は50MiBまで）。

縦変換の見た目は [MediaDownloaderTool.py](https://github.com/shirafukayayoi/Shirafuka-Practice/blob/main/Python/MediaDownloaderTool.py) のCPU処理に合わせる。エンコードはこのPCのCPU負荷と投稿上限を考慮してlibx264 veryfast/CRF20を使う。映像の配置・背景効果は同じ。原本は保持し、既存の操作で `downloaded: true` の素材を再開時に勝手に作り直さない。
