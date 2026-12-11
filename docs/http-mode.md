# ブラウザーを起動しないストーリー・ハイライト用HTTPモード

`browser.type: "http"` ではChromium・Playwrightのブラウザープロセスを起動せず、Node.jsのHTTP通信で操作します。既存のストーリー・ハイライトAPI、プレビュー、素材検証、投稿台帳、アカウント照合、プロファイル排他を共用します。公開要求・ハイライト保存の自動再送はありません。既存ブラウザー方式も選択できます。

## 設定

Node.js 24・pnpm 11.5.0で依存関係を導入してビルドします。動画の検証にffprobe、動画本体を加工せずサムネイル1枚を作るためにffmpegを使用します。

```json
{
  "name": "account1",
  "home": "https://www.instagram.com/",
  "browser": {
    "type": "http",
    "sessionFile": "../../private_sessions/account1.json"
  }
}
```

`sessionFile`の相対パスはRelayの作業ディレクトリ（通常は`packages/server/`）が基準です。`stories.enabled`、許可素材ディレクトリ、Bearer設定は従来と共通です。必要なら`stories.ffmpegPath`にffmpegの実行パスを指定できます。

HTTPモードはURL投稿Skillのストーリー・ハイライト専用です。公開情報の従来4操作・DM・メンション受付は移植していません。HTTPプロファイルがある設定では`direct.enabled`・`storyMentions.enabled`を無効にしてください。公開情報の4操作はブラウザープロファイルを使用します。

## ログインの移行

ユーザーが許可した自分の専用Chromiumプロファイルだけを対象にします。ログイン・2FA・challengeは手動で完了してください。パスワード入力や追加認証の自動化は行いません。専用ブラウザーを正常終了してから、yt-dlpの入ったPythonで次を実行します。

```bash
python scripts/import-browser-session.py \
  --user-data-dir packages/server/user_data/account1 \
  --account-id '<確認済みの自分の数値ID>' \
  --username '<確認済みの自分のユーザー名>' \
  --output private_sessions/account1.json \
  --keyring BASICTEXT
```

`BASICTEXT`はこのLinux PCのPlaywright専用プロファイル（`--password-store=basic`）向けです。別の保存方式では対応するkeyringを指定してください。通常使っているブラウザーのセッションへ対象を広げません。

セッションはGit管理外の`private_sessions/`へ保存し、ディレクトリを700、ファイルを600にします。既存ファイルは上書きしません。通常運用では移行を繰り返す必要はありません。起動時に実ログインアカウントを読み取り、Cookieが更新された場合は同じローカルファイルへ権限600で保存します。認証値は応答・ログ・DriveのSkill同期へ含めません。

再ログインが必要なときはHTTPモードを停止し、保存してある専用ブラウザー設定に戻して手動ログインします。その後、旧HTTPセッションを保全した別ファイルに移行し、`sessionFile`を切り替えます。台帳・元の専用ブラウザープロファイルを削除しません。

## 固定通信と検証

- 実アカウント：Webの`GET /api/v1/accounts/edit/web_form_data/`を読み取り、サーバーが返したユーザー名と保存済みのアカウントを照合します。編集・保存は行いません。
- ハイライト一覧・登録済みメディア：`PolarisProfileStoryHighlightsTrayContentQuery`と`PolarisStoriesV3HighlightsPageQuery`の固定2クエリだけを使います。ページングが完了しない場合は途中結果を返しません。
- 素材：検証したコピーを固定rupload先へ送ります。動画本体の再エンコードは行いません。
- 公開：固定の`/api/v1/media/configure_to_story/`を1回だけ呼び、メディアID・所有者・親しい友達の`audience: besties`・指定キャプションを照合します。根拠がなければ`unknown`です。
- 動画：文面なしでもモバイル形式の`configure_to_story/?video=1`へ、検証済みの実寸・尺と署名形式の本文を送ります。文面の有無でWebの簡易形式へ切り替えません。素材送信前と公開直前にモバイルの実アカウントを照合します。文面を指定しなければ本人コメント用の項目も送りません。
- 投稿時コメント：モバイルAPIで実アカウントを照合し、公開要求に `comment_as_caption: 指定文面` と `use_comment_as_caption_type: "true"` を送ります。通常の`caption`は空にし、`story_captions`は送りません。動画は実寸・長さと`?video=1`を使います。公開応答で所有者・公開範囲・IDを照合し、同じIDの専用コメント一覧で本文・本人ID・メディアID・本人コメントの印・コメントIDを確認します。根拠がなければIDを保持して`unknown`とし、公開要求を再送しません。
- ハイライト登録：モバイルAPIの`i.instagram.com`固定`/api/v1/highlights/highlight:<ID>/edit_reel/`へ対象IDの追加だけを送り、削除・名前・カバーの変更をしません。`added_media_ids`はユーザーID接尾辞なしのメディアID配列です。`applying`保存後に1回だけ呼び、トレイ照会（`GET /v1/highlights/:id/stories`）で対象と既存選択を検証します。Webの同名エンドポイントへのPOSTは2026-11-11からボット判定で遮断されるため使いません。
- 公開後のコメント（URL投稿Skillからは呼ばない別機能）：通常投稿の `media/<ID>/comment/` と分離し、固定の `media/story_comment/post/` へ `signed_body` 形式で送ります。内容は `comment_text`、所有者込みの `media_id`、`container_module: stories_viewer`、保存済み端末の `_uuid`、本人の `_uid` です。`media/story_comment/fetch/` の全件読み戻しで、自分の同じ文面を一意に確認できた場合だけ完了します。受付応答だけでは完了にしません。

リダイレクト、追加認証、利用制限では停止します。別ホストへの認証転送、任意URL・任意GraphQLの外部公開、自動再ログインは追加していません。内部APIや固定クエリの仕様が変わった場合はエラーとして停止します。

2026-11-11に、投稿時コメント付きの43秒動画をMusicハイライトへ登録し、トレイ照会で対象IDの追加と既存60件の維持を確認しました。投稿直後の登録はWeb POST遮断で失敗し、モバイルAPI移行後の時間を置いた再試行で成功しました。2026-11-06に、文面なしの約15秒の縦動画がWebの簡易公開形式を通って結果不明になりました。ユーザーがスマホで未掲載を確認した後、元の台帳・素材・結果不明を保持し、新しい試行との対応を記録して検証しました。文面なし動画もモバイル形式にする修正後は、同じ素材の親しい友達への公開応答でメディアID・所有者・bestiesを確認できました。指定済みidolハイライト内にも同じIDを読み戻して確認しました。登録前後の既存一覧全体の一致を確認できなかったハイライト台帳はunknownのまま保持し、追加要求を再送していません。

2026-10-17に、ユーザー指定のYouTube動画の冒頭60秒をURL投稿Skillで縦変換し、HTTPモードで素材アップロード・通常公開・既存「Music」ハイライトへの新規追加と登録後のID照合まで確認しました。2026-10-25には親しい友達での60秒動画の公開と、同じメディアの既存idolハイライト内への追加を読み戻して確認しました。キャプションは保存されませんでした。コメントは通常投稿用経路で対象外と拒否され、専用経路でも受付応答だけで保存を確認できていません。ユーザーの意図は投稿画面で一緒に添える文面と確認できたため、Skillを投稿時クイックキャプションへ変更しました。この形式でもユーザーの許可に基づく1回の再投稿を実施しましたが、投稿情報・ストーリー一覧・専用コメント一覧のいずれにも指定文面を確認できませんでした。動画は親しい友達へ公開され、既存idol内の同じIDを確認済みです。ジョブはメディアIDを保持して`unknown`のままとし、追加の削除・再投稿は行いません。当時は文面付きの新規操作をアップロード前に停止しました。SkillはRelayへ渡す前に横動画を変換し、Relayのアップロード処理自体は動画本体を再エンコードしません。

通信形式の参考：

- [Instagram配信コードのハイライト編集処理](https://www.instagram.com/)：2026-10-17に`PolarisStoryAPIActions`の`editHighlight`で追加・削除IDと固定pathを確認。
- [gallery-dlのハイライト読み取り更新](https://codeberg.org/mikf/gallery-dl/commit/8770e6e9c0)：固定2クエリと必要なリクエスト項目。
- [instagrapiのアップロード実装](https://github.com/subzeroid/instagrapi/blob/master/instagrapi/mixins/video.py)：ruploadの開始位置・ヘッダー・メタデータ。

ストーリー専用コメント経路の調査では、[アプリのコメント投稿処理を再構成したコード](https://github.com/carter-0/instagram-decompiled/blob/52284f22a48cecfd448ae9516cf49bcdfaa03db2/sources/com/instagram/reels/comments/repository/StoryCommentsRepository.java)と[応答のパーサー](https://github.com/carter-0/instagram-decompiled/blob/52284f22a48cecfd448ae9516cf49bcdfaa03db2/sources/X/C56214Huh.java)を参照しました。公式のサポート契約ではなく、互換性や実アカウントでの利用可否を保証するものではありません。

旧経路の結果不明は通常のコメントAPI呼び出しで自動再送しません。今回の手動修復では、記録済みのHTTP 400と拒否キー、専用欄の空の全件一覧を照合し、元の状態・日時・拒否理由を`comment.recovery`に残しました。専用経路への送信前も`sending`を永続化し、受付応答だけの場合は`unknown`を維持します。本文や認証情報は回復履歴に含めません。

投稿時クイックキャプションは、アプリの[公開要求builder](https://github.com/carter-0/instagram-decompiled/blob/52284f22a48cecfd448ae9516cf49bcdfaa03db2/sources/X/C64177LSe.java)と[文面serializer](https://github.com/carter-0/instagram-decompiled/blob/52284f22a48cecfd448ae9516cf49bcdfaa03db2/sources/X/C282695Ej.java)を参照しました。公式のAPI契約ではありません。従来の公開後コメントの台帳は保持し、投稿時文面への自動変換・再送は行いません。`--comment`と`--caption`は同義のため、初回からどちらか一方を指定します。

ユーザーのスマホでも、この再投稿の文面が表示されないことを確認しました。投稿時コメントは失敗として扱います。アプリの[クイックキャプション生成処理](https://github.com/carter-0/instagram-decompiled/blob/52284f22a48cecfd448ae9516cf49bcdfaa03db2/sources/X/AnonymousClass8ME.java)と比較し、`text`、`is_quick_caption: true`、`sticker_id: -1`の形式は一致していますが、それだけで保存・表示されることは保証されません。必要な条件は未特定であり、推測した追加パラメーターで実公開を繰り返しません。次の切り分けには、アプリで文面表示に成功した既存ストーリーのデータとの比較が必要です。

## スマホの成功例との比較（2026-10-25）

同じアカウントの親しい友達ストーリーで、ユーザーが投稿時に添えた文面を確認しました。`media/<ID>/info/` の`caption`はnullで、`story_captions`もありませんでした。一方、自分のストーリー一覧には`story_comments`があり、専用の`media/story_comment/fetch/`でも同じコメントID・本文・投稿者ID・メディアIDと`is_created_by_media_owner: true`を確認できました。必要な機能は、この本人コメントであり、クイックキャプションではありません。成功例の本文・認証値・素材URLはログやリポジトリへ保存していません。

Relayで公開済みの自分の60秒動画へ、専用経路の2項目フォームで指定文面を1回追記しましたが、応答は`status: ok`のみで、保存を確認できませんでした。動画の削除・再公開は行っていません。この結果不明は専用のローカル記録に保持し、再送しません。この公開後の専用経路では送信成功は未解決です。読み戻しは本文と本人IDだけでなく、対象メディアIDと本人コメントの印も照合します。

## 現在版アプリとの送信形式の比較

2026-10-25に、[Android版449.0.0.52.84の配布パッケージ](https://apkpure.net/instagram-app/com.instagram.android/download/449.0.0.52.84)をインストールせず静的解析しました。XAPKのSHA256は`5da1cc2385064cf39f24385cfa3a07815e308f207b96bfc86078e984c48f617a`で配布ページと一致し、本体署名のSHA1は`c56fb7d591ba6704df047fd98f535372fea00211`でした。

`CommentPostingRequestExtensionsKt.A01`では、専用POSTに本文・メディアIDだけでなく`container_module`を渡し、リクエストbuilderの署名形式を有効にしていました。builderは本人の`_uid`と端末の`_uuid`を含め、`SIGNATURE.`を付けたJSONを`signed_body`へ格納します。`ReelViewerFragment.A19`で確認した通常のストーリー表示の文脈`stories_viewer`を使います。任意項目の`story_ranking_token`や`nav_chain`は捏造せず省略します。メディアIDはアプリのモデルと同じ所有者込みの形式を維持します。

この差分に基づいて送信形式を修正しました。過去の結果不明を自動再送する変更ではありません。この公開後の追記方式をURL投稿Skillから自動実行することはありません。


## 投稿時の本人コメント専用項目

現在版APKの `LX/0Ben.A04` に、クイックキャプションと別の `comment_as_caption` と `use_comment_as_caption_type` がありました。前者には文面文字列、後者には文字列の `true` を渡します。今回の実装はこの投稿時フィールドへ変更し、読み戻しも本人コメントへ限定しました。`caption` や `story_captions` の一致だけでは成功にしません。新規Skill操作には `captionTransport: comment_as_caption_v1` を保存し、旧方式の非空文面を持つ操作は自動変換せず停止します。新形式は親しい友達の写真で本人コメントの保存を厳密に確認でき、ユーザーのスマホでも下部の文面表示を確認しました。

専用経路を署名形式に直した既存動画への追記でも保存を確認できませんでした。ユーザーが追加で許可した親しい友達向けの写真1件でも、統合コメント経路は拒否応答、専用経路は保存未確認でした。動画だけの問題とは断定できず、これらを成功として扱いません。各試験の元台帳・結果不明・対象IDをローカルへ保持し、再送しません。


新形式で同じ冒頭60秒の動画を親しい友達へ新規公開し、動画の長さ60秒・公開範囲besties・本人コメントを確認しました。コメントは専用一覧とストーリー一覧で、本文・本人ID・メディアID・本人コメントの印・同じコメントIDが一致しています。写真でのスマホ表示はユーザーが確認済みです。既存idol内の新しい動画IDも読み戻せましたが、登録前後の既存一覧全体の一致を確認できなかったため、ハイライト台帳はunknownを保持します。追加要求は再送しません。旧投稿と検証用写真2件は削除せず保持しています。

## 自動化検知の軽減と安全運用

HTTPモードでは、Instagram側の自動化検知や利用制限を誘発しないよう、`settings.json` の `http` 設定（省略時は安全な既定値が自動適用）で以下を制御します。

- `accountCheckMode`（既定 `"mobile"`）：アカウント照合で `web_form_data`（Web）→ `current_user`（モバイル）の二重・混在アクセスを避け、単一経路に揃えます。
- `startupVerifyMode`（既定 `"selected_only"`）：Relay起動時は選択中プロファイルのみオンライン照合し、他のプロファイルはローカルセッション検証（権限・必須Cookie・期限・`ds_user_id` 一致）のみ行って初回切替・利用時に照合します。複数プロファイルの同時並列アクセスを行いません。
- `accountVerifyCacheMs`（既定 `300000` = 5分）：同一セッション内での重複照合を抑え、公開直前も30秒以内の照合結果を再利用します（セッション異常・不一致時は即無効化）。
- `minRequestGapMs`（既定 `1000`）・`jitterMs`（既定 `1200`）・`maxRequestsPerMinute`（既定 `20`）：プロファイル単位でリクエスト間の最小間隔・ランダムジッター・1分間上限を強制します。
- `cooldownMinutes`（既定 `30`）：`429`・`feedback_required`・`spam` 等のソフトブロック応答を検知するとプロファイルを `rate_limited` へ遷移させ、クールダウン満了まで外部通信を停止します（連続検知時は指数バックオフで最大6時間）。`challenge_required`・`sentry_block`・`automated behavior` 等は自動復帰せず手動確認が必要です。
- `locale`（既定 `"ja_JP"`）・`country`（既定 `"JP"`）・`timezoneOffsetSeconds`（既定 `32400`）：モバイルAPIのロケール・タイムゾーンを揃えます。応答ヘッダー（`x-ig-set-www-claim`、`ig-set-ig-u-rur`、`ig-set-x-mid` 等）も追従します。
- `postPublishHighlightDelayMs`（既定 `15000`、0〜120000）：ストーリー公開直後のハイライト操作前に待つ最小時間（＋`jitterMs`の揺らぎ）。`0`で待機しません。
- `highlightListCacheMs`（既定 `30000`、0〜300000）：ハイライト一覧の短期キャッシュ。アカウント不一致・エラー・登録後に破棄します。
- HTTPモードは`www.instagram.com`へ通信せず、すべてモバイルAPI（`i.instagram.com`）を使います。ハイライト一覧は`highlights/<id>/highlights_tray/`、中身は`feed/reels_media/`で読みます。応答ヘッダー`x-ig-set-www-claim`・`ig-set-ig-u-rur`・`ig-set-ig-u-shbid`・`ig-set-ig-u-shbts`はセッションファイル（権限600）へ保存し、再起動後も引き継ぎます。

運用上の注意：
- InstagramアプリやWeb側で自動化警告が出た直後は、24〜48時間ほどRelayからの操作を控えてください。
- 不要なRelayの再起動や、ローカル診断用スクリプト（`scripts/probe_*.py` 等）の連続実行を避けてください。
- セッションを再移行する際は、`scripts/import-browser-session.py` で実行環境に合った User-Agent（必要に応じて `--user-agent` 指定）を保存してください。

