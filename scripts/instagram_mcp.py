"""既存RelayとURL投稿スクリプトを利用する、ローカルstdio MCP。"""

import asyncio
from datetime import datetime, timezone
import json
import math
import os
import re
from pathlib import Path
import subprocess
import sys
import threading
from typing import Any, Literal
import urllib.parse
import uuid

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError
from mcp.types import ToolAnnotations

REPOSITORY = Path(__file__).resolve().parents[1]
SCRIPTS = REPOSITORY / "skills/instagram-story-from-url/scripts"
os.environ.setdefault("INSTAGRAM_RELAY_REPOSITORY", str(REPOSITORY))
sys.path.insert(0, str(SCRIPTS))
import relay_runtime as relay
from share_instagram_post import canonical_url
from story_from_url import HOSTS, check_caption_transport, save

Audience = Literal["all", "close_friends"]
RelationshipKind = Literal["followers", "following", "mutual", "not_following_back", "fans"]
READ = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=True)
LOCAL = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=True)
WRITE = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=True)
mcp = FastMCP(
    "instagram-relay",
    instructions=(
        "InstagramのURL投稿用MCP。最初にinstagram_statusで接続と選択先を確認する。"
        "プレビューは公開しない。公開はユーザーの明示的な依頼があるときだけ行い、"
        "プレビューの操作ID・アカウントID・公開範囲をinstagram_publish_operationへ渡す。写真のフィード投稿はinstagram_feed_post_preview→instagram_publish_feed_postで行い、曲付きは実機確認済みの設定でのみ使える。"
        "親しい友達はclose_friends。曲のコメントはスキルの規則で曲名 / アーティスト名とする。"
        "処理中・成功済み・結果不明は同じ操作IDで状態を確認し、新IDで再投稿しない。"
        "コメント・切り出し・指定ハイライトはプレビュー初回から指定する。"
        "認証、ログイン、2FA、challengeの自動化や削除は提供しない。"
    ),
    log_level="ERROR",
)
_startup_lock = threading.Lock()
_command_lock = asyncio.Lock()


def _ensure_relay():
    """MCPから専用ブラウザーを誤って起動しない。"""
    with _startup_lock:
        try:
            config = relay.settings()
            if any(p.get("browser", {}).get("type") != "http" for p in config.get("profiles", [])):
                raise ToolError("MCPは設定済みのHTTPプロファイル専用です")
            relay.ensure_running(start=True)
        except ToolError:
            raise
        except Exception:
            raise ToolError("Relayを確認できません。設定・ビルド・ローカル認証を確認してください") from None


def _request(endpoint, profile="", key="", payload=None):
    _ensure_relay()
    try:
        return relay.request(endpoint, profile, key, payload)
    except Exception:
        raise ToolError("Relayが処理を拒否したか接続を確認できません。状態を確認し、自動再送しないでください") from None


def _operation_path(operation_id):
    try:
        name = str(uuid.UUID(operation_id))
    except (ValueError, TypeError, AttributeError):
        raise ToolError("操作IDはUUIDで指定してください") from None
    root = relay.ROOT.resolve()
    directory = (root / name).resolve()
    if directory.parent != root:
        raise ToolError("操作フォルダーが許可範囲外です")
    return directory


def _ledger(operation_id):
    file = _operation_path(operation_id) / "operation.json"
    if not file.is_file() or file.is_symlink() or file.stat().st_size > 1024 * 1024:
        raise ToolError("保存済みの操作がありません")
    try:
        return json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise ToolError("操作の記録を読み取れません") from None


def _summary(operation_id):
    data = _ledger(operation_id)
    # 元投稿の生データ、署名付きURL、子プロセスの出力は返さない。
    keys = ("profile", "audience", "caption", "clip", "preview", "job", "result",
            "highlightIntent", "highlightTarget", "highlightJob", "highlightResult",
            "highlightVerified", "highlightAttempts", "mcpPublishAttempt")
    return {"operationId": str(uuid.UUID(operation_id)), **{key: data[key] for key in keys if key in data}}


def _profile(explicit):
    listing = _request("v1/accounts")["data"]
    profile = explicit or (listing.get("selected") or {}).get("profile")
    if not profile or not any(p["profile"] == profile for p in listing["accounts"]):
        raise ToolError("投稿先を一意に確認できません。アカウントを選択してください")
    return profile


def _validate_url(url):
    parsed = urllib.parse.urlsplit(url)
    if parsed.hostname in {"instagram.com", "www.instagram.com"}:
        try:
            return canonical_url(url)[0], "instagram_post"
        except ValueError:
            raise ToolError("Instagramの投稿またはリールのHTTPS URLを指定してください") from None
    try:
        allowed = (parsed.scheme == "https" and parsed.hostname in HOSTS and not parsed.username
                   and not parsed.password and parsed.port is None)
    except ValueError:
        allowed = False
    if not allowed:
        raise ToolError("YouTube・TikTok・Instagram投稿のHTTPS URLを指定してください")
    return url, "video"


def _command(data, operation_id, preview=False, highlight_only=False):
    url, kind = _validate_url(data["url"])
    script = "share_instagram_post.py" if kind == "instagram_post" else "story_from_url.py"
    args = [sys.executable, "-B", str(SCRIPTS / script), url, "--audience", data["audience"],
            "--operation", str(uuid.UUID(operation_id)), "--profile", data["profile"],
            "--comment", data.get("caption", ""), "--start-relay"]
    if preview:
        args.append("--preview-only")
    if highlight_only:
        if kind == "instagram_post":
            raise ToolError("Instagramカードの追加登録は初回プレビューで登録先を指定してください")
        args.append("--highlight-only")
    for key, flag in (("name", "--highlight"), ("id", "--highlight-id")):
        if data.get("highlightIntent", {}).get(key):
            args.extend([flag, data["highlightIntent"][key]])
    if data.get("clip"):
        if kind != "video":
            raise ToolError("Instagramカードに動画の切り出しは指定できません")
        for key in ("start", "end"):
            if data["clip"].get(key) is not None:
                args.extend(["--clip-" + key, str(data["clip"][key])])
    return args


def _failure_hint(text):
    """子プロセスの標準エラーから、応答へ出してよい最後の1行だけを取り出す。"""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines:
        return None
    line = lines[-1]
    line = re.sub(r"(?i)bearer\s+\S+", "Bearer <redacted>", line)
    line = re.sub(r"(https?://[^\s?]+)\?\S*", r"\1?…", line)
    line = line.replace(str(REPOSITORY), "<Relay>")
    if len(line) > 300:
        line = line[:300] + "…"
    return line


async def _run(args, operation_id):
    await asyncio.to_thread(_ensure_relay)
    # 標準エラーはパイプで受けると閉塞しやすいので、操作フォルダのログへ書かせる。
    log = _operation_path(operation_id) / ".stderr.log"
    try:
        log.parent.mkdir(parents=True, exist_ok=True)
        offset = log.stat().st_size if log.exists() else 0
        stream = log.open("ab")
    except OSError:
        stream = open(os.devnull, "ab")
        offset = 0
    with stream as stderr:
        process = await asyncio.create_subprocess_exec(
            *args, cwd=REPOSITORY, env=dict(os.environ, PYTHONUTF8="1"),
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL, stderr=stderr,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        try:
            await asyncio.wait_for(process.wait(), timeout=540)
        except (TimeoutError, asyncio.CancelledError):
            # 途中の公開結果は不明のまま。同じ台帳・冪等キーでのみ再開する。
            if process.returncode is None:
                process.terminate()
                await process.wait()
            raise ToolError(f"処理を中断しました。新しいIDを作らず操作ID {operation_id} の状態を確認してください") from None
    file = _operation_path(operation_id) / "operation.json"
    result = _summary(operation_id) if file.is_file() else {"operationId": operation_id}
    result["commandSucceeded"] = process.returncode == 0
    if process.returncode:
        hint = None
        try:
            with log.open("rb") as handle:
                handle.seek(offset)
                hint = _failure_hint(handle.read(64 * 1024).decode("utf-8", "replace"))
        except OSError:
            hint = None
        result["message"] = (
            f"処理を完了できませんでした（{hint}）。保存状態を確認し、結果不明を再投稿しないでください"
            if hint
            else "処理を完了できませんでした。保存状態を確認し、結果不明を再投稿しないでください"
        )
    return result


@mcp.tool(annotations=READ)
def instagram_status() -> dict[str, Any]:
    """HTTP Relayを必要時だけ起動し、依存ツール・接続・選択中の投稿先を診断する。"""
    _ensure_relay()
    # healthの応答後もプロファイルは準備中の場合があるため、起動時の照合を待つ。
    return relay.diagnose(start=True)


@mcp.tool(annotations=READ)
def instagram_accounts() -> dict[str, Any]:
    """登録済みのアカウント・状態・選択中の投稿先を取得する。"""
    return _request("v1/accounts")["data"]


@mcp.tool(annotations=LOCAL)
def instagram_select_account(target: str) -> dict[str, Any]:
    """@ユーザー名またはプロファイル名で今後の投稿先を選択する。投稿はしない。"""
    _ensure_relay()
    try:
        return relay.select_account(target)
    except Exception:
        raise ToolError("アカウントを選択できません。一覧とログイン状態を確認してください") from None


@mcp.tool(annotations=LOCAL)
async def instagram_preview_url(
    url: str, audience: Audience = "all", profile: str | None = None,
    comment: str = "", clip_start: float | None = None, clip_end: float | None = None,
    highlight: str | None = None, highlight_id: str | None = None,
    operation_id: str | None = None,
) -> dict[str, Any]:
    """URL素材を準備し投稿先・公開範囲をプレビューする。Instagramへアップロード・公開しない。

    コメント・切り出し・指定ハイライトは初回から指定する。再開は同じ操作IDと同じ引数を使う。
    """
    async with _command_lock:
        url, kind = _validate_url(url)
        operation_id = str(uuid.UUID(operation_id)) if operation_id else str(uuid.uuid4())
        directory = _operation_path(operation_id)
        if highlight and highlight_id:
            raise ToolError("ハイライト名とIDはどちらか一方を指定してください")
        if highlight_id and not highlight_id.isdecimal():
            raise ToolError("ハイライトIDは数値です")
        if len(comment.encode("utf-16-le")) // 2 > 2200:
            raise ToolError("コメントはUTF-16で2200文字以内です")
        values = (clip_start, clip_end)
        if any(v is not None and (not math.isfinite(v) or v < 0) for v in values):
            raise ToolError("切り出し秒数は0以上の有限数です")
        if kind == "instagram_post" and any(v is not None for v in values):
            raise ToolError("Instagramカードに動画の切り出しは指定できません")
        if (directory / "operation.json").exists():
            previous = _ledger(operation_id)
            if previous.get("job"):
                raise ToolError("受理済みの操作です。instagram_operation_statusで確認してください")
            profile = profile or previous["profile"]
        else:
            profile = await asyncio.to_thread(_profile, profile)
        data = {"url": url, "audience": audience, "profile": profile, "caption": comment}
        if any(v is not None for v in values):
            data["clip"] = {"start": clip_start, "end": clip_end}
        if highlight or highlight_id:
            data["highlightIntent"] = {"name": highlight, "id": highlight_id}
        return await _run(_command(data, operation_id, preview=True), operation_id)


@mcp.tool(annotations=WRITE)
async def instagram_publish_operation(
    operation_id: str, expected_account_id: str, expected_audience: Audience,
) -> dict[str, Any]:
    """ユーザーの明示的な投稿依頼に基づき、プレビュー済みの同じ操作を公開する。

    プレビューのaccount.idとaudienceを指定する。成功済み・結果不明・処理中は再投稿しない。
    """
    async with _command_lock:
        data = _ledger(operation_id)
        if data.get("job"):
            return await asyncio.to_thread(instagram_operation_status, operation_id)
        if data.get("comment"):
            raise ToolError("旧方式の公開後コメントを持つ操作は公開しません")
        try:
            check_caption_transport(data, existing=True)
        except RuntimeError:
            raise ToolError("旧方式の投稿時コメントを持つ操作は公開しません") from None
        preview = data.get("preview")
        if not preview or preview.get("account", {}).get("id") != expected_account_id:
            raise ToolError("プレビューと指定アカウントが一致しません")
        if preview.get("audience") != expected_audience or data.get("audience") != expected_audience:
            raise ToolError("プレビューと指定公開範囲が一致しません")
        if preview.get("profile") != data.get("profile"):
            raise ToolError("プレビューと保存した投稿先が一致しません")
        try:
            expiry = datetime.fromisoformat(preview["expiresAt"].replace("Z", "+00:00"))
            if expiry <= datetime.now(timezone.utc):
                raise ValueError()
            preview_id = str(uuid.UUID(preview["id"]))
        except (KeyError, ValueError, TypeError):
            raise ToolError("プレビュー期限を確認できません。同じ操作IDでプレビューを更新してください") from None
        current = await asyncio.to_thread(_request, "v1/story-previews/" + preview_id, data["profile"])
        if (current.get("data", {}).get("preview") != preview or current.get("data", {}).get("job")):
            raise ToolError("プレビューの状態が変わりました。同じ操作の状態を確認してください")
        # 確認した素材コピーを公開する。通常投稿APIへの作り直しは行わない。
        lock = _operation_path(operation_id) / ".lock"
        try:
            lock.mkdir()
        except FileExistsError:
            raise ToolError("同じ操作が実行中です。停止を確認するまで再実行しません") from None
        try:
            if _ledger(operation_id) != data:
                raise ToolError("操作が同時に変更されました。状態を確認してください")
            data["job"] = preview_id
            data["mcpPublishAttempt"] = {
                "previewId": preview_id, "state": "sending",
                "at": datetime.now(timezone.utc).isoformat(),
            }
            file = _operation_path(operation_id) / "operation.json"
            # 応答喪失・キャンセル時も送信済みとして扱い、同じ要求を自動再送しない。
            save(file, data)
            try:
                response = await asyncio.to_thread(
                    _request, "v1/story-previews/" + preview_id + "/publish", data["profile"],
                    data["key"], {"confirmed": True},
                )
            except ToolError:
                return {**_summary(operation_id), "commandSucceeded": False,
                        "message": "公開要求の結果を確認できません。同じ操作IDで状態だけを照会してください"}
            job = response.get("data", {})
            if job.get("id") != preview_id or job.get("profile") != data["profile"]:
                raise ToolError("公開ジョブの対象を照合できません。再送せず状態を確認してください")
            data["result"] = job
            data["mcpPublishAttempt"]["state"] = "accepted"
            save(file, data)
        finally:
            lock.rmdir()
        # 既存ジョブのポーリングと指定済みハイライト処理だけを共用する。
        return await _run(_command(data, operation_id), operation_id)


@mcp.tool(annotations=READ)
def instagram_operation_status(operation_id: str) -> dict[str, Any]:
    """保存した操作と既存ジョブの最新状態を取得する。公開やハイライト登録は開始しない。"""
    data = _ledger(operation_id)
    result = _summary(operation_id)
    for saved, endpoint, output in (("job", "story-jobs", "result"),
                                    ("highlightJob", "highlight-jobs", "highlightResult")):
        if data.get(saved):
            job_id = str(uuid.UUID(data[saved]))
            try:
                result[output] = _request("v1/" + endpoint + "/" + job_id, data["profile"])["data"]
            except ToolError:
                if saved != "job" or not data.get("mcpPublishAttempt"):
                    raise
                result[output] = {"id": job_id, "state": "unknown",
                                  "message": "公開要求の受付状態を確認できません。自動再送しません"}
    return result


@mcp.tool(annotations=READ)
def instagram_highlights(profile: str | None = None) -> dict[str, Any]:
    """既存ハイライトの一覧と実アカウントを照合して返す。"""
    return _request("v1/highlights", _profile(profile))["data"]


@mcp.tool(annotations=READ)
def instagram_highlight_stories(
    highlight: str | None = None,
    highlight_id: str | None = None,
    profile: str | None = None,
) -> dict[str, Any]:
    """既存ハイライト内のメディアID一覧を読み取る。登録も変更もしない。

    ハイライト名（完全一致）か数値IDのどちらか一方を指定する。登録済みかどうかの
    確認と、登録後の最終確認に使う。存在有無の判断はmediaIdsで行う。
    """
    if bool(highlight) == bool(highlight_id):
        raise ToolError("ハイライト名か数値IDのどちらか一方を指定してください")
    if highlight_id and not highlight_id.isdecimal():
        raise ToolError("ハイライトIDは数値で指定してください")
    selected = _profile(profile)
    own = _request("v1/highlights", selected)["data"]
    matches = []
    for item in own.get("highlights", []):
        if highlight_id:
            wanted = item.get("id") == highlight_id
        else:
            wanted = item.get("title") == highlight
        if wanted:
            matches.append(item)
    if len(matches) != 1:
        raise ToolError("ハイライトを一意に確認できません。既存ハイライトの数値IDを指定してください")
    target = matches[0]
    tray = _request("v1/highlights/" + target["id"] + "/stories", selected)["data"]
    if tray.get("account") != own.get("account") or tray.get("highlight") != target:
        raise ToolError("ハイライトの読み取り結果が実アカウントと一致しません")
    media_ids = tray.get("mediaIds", [])
    return {"account": own.get("account"), "highlight": target, "mediaIds": media_ids, "count": len(media_ids)}


@mcp.tool(annotations=WRITE)
async def instagram_resume_highlight(operation_id: str) -> dict[str, Any]:
    """初回から登録先を指定した公開済み動画を同じハイライトへ登録・再開する。再投稿しない。"""
    async with _command_lock:
        data = _ledger(operation_id)
        if not data.get("job") or not data.get("highlightIntent"):
            raise ToolError("公開済みジョブと初回のハイライト指定が必要です")
        status = await asyncio.to_thread(instagram_operation_status, operation_id)
        if status.get("result", {}).get("state") != "published":
            raise ToolError("公開成功を確認できません。再投稿・登録はしません")
        if status.get("highlightResult", {}).get("state") in {"unknown", "failed", "completed"}:
            return status
        return await _run(_command(data, operation_id, highlight_only=True), operation_id)


@mcp.tool(annotations=READ)
def instagram_notes_current(profile: str | None = None) -> dict[str, Any]:
    """現在の自分のノートと実アカウントを照合して返す。投稿や変更はしない。"""
    return _request("v1/notes/current", _profile(profile))["data"]


@mcp.tool(annotations=READ)
def instagram_notes_music_search(query: str | None = None, profile: str | None = None) -> dict[str, Any]:
    """ノートやフィード投稿に付けられる曲を検索する（フィード投稿にも使える）。query省略時はおすすめ候補を返す。"""
    trimmed = (query or "").strip()
    if len(trimmed) > 120:
        raise ToolError("検索クエリは120文字以内で指定してください")
    endpoint = "v1/notes/music"
    if trimmed:
        endpoint += "?" + urllib.parse.urlencode({"q": trimmed})
    return _request(endpoint, _profile(profile))["data"]


@mcp.tool(annotations=WRITE)
async def instagram_create_note(
    text: str = "",
    audience: Audience = "all",
    audio_asset_id: str | None = None,
    audio_cluster_id: str | None = None,
    start_time_ms: int = 0,
    duration_ms: int = 30000,
    browse_session_id: str | None = None,
    alacorn_session_id: str | None = None,
    profile: str | None = None,
    operation_id: str | None = None,
) -> dict[str, Any]:
    """ユーザーの明示的な依頼に基づき、ノート（テキストまたは曲付き）を投稿する。

    曲を追加する場合は audio_asset_id と audio_cluster_id の両方を指定する。
    結果不明・処理中は同じ operation_id / job_id で状態照会のみ行い、新IDで再投稿しない。
    """
    if len(text) > 60:
        raise ToolError("ノート本文は60文字以内で指定してください")
    has_music = bool(audio_asset_id or audio_cluster_id)
    if has_music:
        if not (audio_asset_id and audio_cluster_id and audio_asset_id.isdecimal() and audio_cluster_id.isdecimal()):
            raise ToolError("曲を追加する場合は数値のaudio_asset_idとaudio_cluster_idの両方が必要です")
        if start_time_ms < 0 or start_time_ms > 3_600_000:
            raise ToolError("start_time_msは0から3600000の整数で指定してください")
        if duration_ms < 1000 or duration_ms > 60000:
            raise ToolError("duration_msは1000から60000の整数で指定してください")
        if browse_session_id:
            try:
                browse_session_id = str(uuid.UUID(browse_session_id))
            except (ValueError, TypeError, AttributeError):
                raise ToolError("browse_session_idはUUID形式で指定してください") from None
    elif not text.strip():
        raise ToolError("曲を指定しない場合はノート本文が必要です")
    key = str(uuid.UUID(operation_id)) if operation_id else str(uuid.uuid4())
    selected = await asyncio.to_thread(_profile, profile)
    payload: dict[str, Any] = {"text": text, "audience": audience}
    if has_music:
        music_payload: dict[str, Any] = {
            "audioAssetId": audio_asset_id,
            "audioClusterId": audio_cluster_id,
            "startTimeMs": start_time_ms,
            "durationMs": duration_ms,
        }
        if browse_session_id:
            music_payload["browseSessionId"] = browse_session_id
        if alacorn_session_id:
            music_payload["alacornSessionId"] = alacorn_session_id
        payload["music"] = music_payload
    job = (await asyncio.to_thread(_request, "v1/notes", selected, key, payload))["data"]
    job_id = job.get("id")
    if not job_id:
        return {"operationId": key, "job": job}
    for _ in range(30):
        if job.get("state") not in {"queued", "publishing"}:
            break
        await asyncio.sleep(1)
        job = (await asyncio.to_thread(_request, "v1/notes/" + str(uuid.UUID(job_id)), selected))["data"]
    return {"operationId": key, "job": job}


@mcp.tool(annotations=READ)
def instagram_note_status(job_id: str, profile: str | None = None) -> dict[str, Any]:
    """ノート投稿ジョブの最新状態を取得する。再投稿は行わない。"""
    try:
        normalized = str(uuid.UUID(job_id))
    except (ValueError, TypeError, AttributeError):
        raise ToolError("job_idはUUIDで指定してください") from None
    return _request("v1/notes/" + normalized, _profile(profile))["data"]


def _feed_operation_file(operation_id):
    return _operation_path(operation_id) / "feed_post.json"


def _validate_feed_music(audio_asset_id, audio_cluster_id, start_time_ms, duration_ms, browse_session_id, alacorn_session_id):
    if not (audio_asset_id or audio_cluster_id):
        return None
    if not (audio_asset_id and audio_cluster_id and audio_asset_id.isdecimal() and audio_cluster_id.isdecimal()):
        raise ToolError("曲を付ける場合は数値のaudio_asset_idとaudio_cluster_idの両方が必要です")
    if start_time_ms < 0 or start_time_ms > 3_600_000:
        raise ToolError("start_time_msは0から3600000の整数で指定してください")
    if duration_ms < 5000 or duration_ms > 90000:
        raise ToolError("duration_msは5000から90000の整数で指定してください")
    music: dict[str, Any] = {
        "audioAssetId": audio_asset_id,
        "audioClusterId": audio_cluster_id,
        "startTimeMs": start_time_ms,
        "durationMs": duration_ms,
    }
    if browse_session_id:
        try:
            music["browseSessionId"] = str(uuid.UUID(browse_session_id))
        except (ValueError, TypeError, AttributeError):
            raise ToolError("browse_session_idはUUID形式で指定してください") from None
    if alacorn_session_id:
        music["alacornSessionId"] = alacorn_session_id
    return music


@mcp.tool(annotations=LOCAL)
def instagram_feed_post_preview(
    file_path: str,
    caption: str = "",
    audio_asset_id: str | None = None,
    audio_cluster_id: str | None = None,
    start_time_ms: int = 0,
    duration_ms: int = 30000,
    browse_session_id: str | None = None,
    alacorn_session_id: str | None = None,
    profile: str | None = None,
) -> dict[str, Any]:
    """写真1枚のフィード投稿を入力検証し、操作を保存する。Instagramへは送信しない。

    曲付きは設定のfeedPosts.musicVerifiedが有効な場合だけ公開できる（2026-12-07に実機検証済みで既定は有効）。
    """
    path = Path(file_path)
    if not path.is_absolute() or not path.is_file() or path.is_symlink():
        raise ToolError("file_pathは存在する通常ファイルの絶対パスで指定してください")
    if path.suffix.lower() not in {".jpg", ".jpeg", ".png"}:
        raise ToolError("フィード投稿は画像（JPEG/PNG）のみ対応です")
    if len(caption) > 2200:
        raise ToolError("キャプションは2200文字以内で指定してください")
    music = _validate_feed_music(audio_asset_id, audio_cluster_id, start_time_ms, duration_ms,
                                 browse_session_id, alacorn_session_id)
    selected = _profile(profile)
    operation_id = str(uuid.uuid4())
    directory = _operation_path(operation_id)
    directory.mkdir(parents=True, exist_ok=False)
    record = {"profile": selected, "filePath": str(path), "caption": caption, **({"music": music} if music else {})}
    _feed_operation_file(operation_id).write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    return {
        "operationId": operation_id,
        "profile": selected,
        "filePath": str(path),
        "captionLength": len(caption),
        "music": music,
        "published": False,
    }


@mcp.tool(annotations=WRITE)
async def instagram_publish_feed_post(operation_id: str) -> dict[str, Any]:
    """ユーザーの明示的な依頼があるときだけ、プレビュー済みのフィード投稿を公開する。

    同じoperation_idをIdempotency-Keyとして使う。結果不明・処理中は再送せず、
    instagram_feed_post_statusで状態を確認する。
    """
    try:
        key = str(uuid.UUID(operation_id))
    except (ValueError, TypeError, AttributeError):
        raise ToolError("操作IDはUUIDで指定してください") from None
    file = _feed_operation_file(key)
    if not file.is_file() or file.is_symlink() or file.stat().st_size > 1024 * 1024:
        raise ToolError("保存済みのフィード投稿操作がありません。先にプレビューしてください")
    record = json.loads(file.read_text(encoding="utf-8"))
    payload: dict[str, Any] = {"filePath": record["filePath"], "caption": record.get("caption", "")}
    if record.get("music"):
        payload["music"] = record["music"]
    job = (await asyncio.to_thread(_request, "v1/feed-posts", record["profile"], key, payload))["data"]
    # 送信後の記録にはジョブIDだけを残し、キャプション本文は消す。
    record["jobId"] = job.get("id")
    record["caption"] = ""
    file.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    for _ in range(60):
        if job.get("status") not in {"queued", "uploading", "publishing"}:
            break
        await asyncio.sleep(1)
        job = (await asyncio.to_thread(_request, "v1/feed-posts/" + str(uuid.UUID(job["id"])), record["profile"]))["data"]
    return {"operationId": key, "job": job}


@mcp.tool(annotations=READ)
def instagram_feed_post_status(job_id: str, profile: str | None = None) -> dict[str, Any]:
    """フィード投稿ジョブの最新状態を取得する。再投稿は行わない。"""
    try:
        normalized = str(uuid.UUID(job_id))
    except (ValueError, TypeError, AttributeError):
        raise ToolError("job_idはUUIDで指定してください") from None
    return _request("v1/feed-posts/" + normalized, _profile(profile))["data"]

@mcp.tool(annotations=LOCAL)
async def instagram_followers_sync(
    force: bool = False,
    profile: str | None = None,
    operation_id: str | None = None,
) -> dict[str, Any]:
    """ログイン中アカウントのフォロワー/フォロー一覧を同期し、前回との差分（フォロー解除された相手等）を記録する。

    Instagram側には読み取りのみ行い、フォロー・解除等の書き込みは行わない。
    進行中のまま戻った場合は新しいoperation_idで再実行せず、instagram_followers_sync_statusで状態を確認する。
    """
    if operation_id:
        try:
            key = str(uuid.UUID(operation_id))
        except (ValueError, TypeError, AttributeError):
            raise ToolError("operation_idはUUIDで指定してください") from None
    else:
        key = str(uuid.uuid4())
    selected = await asyncio.to_thread(_profile, profile)
    job = (await asyncio.to_thread(_request, "v1/followers/sync", selected, key, {"force": bool(force)}))["data"]
    job_id = job.get("id")
    if not job_id:
        return {"operationId": key, "job": job}
    normalized_id = str(uuid.UUID(job_id))
    for _ in range(60):
        if job.get("state") not in {"queued", "syncing"}:
            break
        await asyncio.sleep(1)
        job = (await asyncio.to_thread(_request, "v1/followers/sync-jobs/" + normalized_id, selected))["data"]
    return {"operationId": key, "job": job}


@mcp.tool(annotations=READ)
def instagram_followers_sync_status(job_id: str, profile: str | None = None) -> dict[str, Any]:
    """フォロワー同期ジョブの最新状態と差分結果を取得する。再同期は行わない。"""
    try:
        normalized = str(uuid.UUID(job_id))
    except (ValueError, TypeError, AttributeError):
        raise ToolError("job_idはUUIDで指定してください") from None
    return _request("v1/followers/sync-jobs/" + normalized, _profile(profile))["data"]


@mcp.tool(annotations=READ)
def instagram_followers_summary(profile: str | None = None) -> dict[str, Any]:
    """保存済みの最新フォロワー数・フォロー数・相互/片思い数・直近の差分要約を返す。Instagramへ通信しない。"""
    return _request("v1/followers/summary", _profile(profile))["data"]


@mcp.tool(annotations=READ)
def instagram_followers_unfollowers(limit: int = 50, profile: str | None = None) -> dict[str, Any]:
    """過去の同期で検出した「誰がいつフォローを外したか」の履歴を新しい順で返す。Instagramへ通信しない。"""
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 500:
        raise ToolError("limitは1から500の整数で指定してください")
    query = urllib.parse.urlencode({"limit": limit})
    return _request("v1/followers/unfollowers?" + query, _profile(profile))["data"]


@mcp.tool(annotations=READ)
def instagram_followers_changes(limit: int = 20, profile: str | None = None) -> dict[str, Any]:
    """過去の同期ごとのフォロワー・フォロー増減差分（外された人・新規・ユーザー名変更）を新しい順で返す。"""
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 200:
        raise ToolError("limitは1から200の整数で指定してください")
    query = urllib.parse.urlencode({"limit": limit})
    return _request("v1/followers/changes?" + query, _profile(profile))["data"]


@mcp.tool(annotations=READ)
def instagram_followers_relationships(
    kind: RelationshipKind = "not_following_back",
    limit: int = 200,
    offset: int = 0,
    profile: str | None = None,
) -> dict[str, Any]:
    """最新スナップショットのフォロワー/フォロー関係一覧（片思い・相互・ファン等）を返す。"""
    if kind not in {"followers", "following", "mutual", "not_following_back", "fans"}:
        raise ToolError("kindはfollowers/following/mutual/not_following_back/fansのいずれかを指定してください")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 500:
        raise ToolError("limitは1から500の整数で指定してください")
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise ToolError("offsetは0以上の整数で指定してください")
    query = urllib.parse.urlencode({"kind": kind, "limit": limit, "offset": offset})
    return _request("v1/followers/relationships?" + query, _profile(profile))["data"]


if __name__ == "__main__":
    mcp.run(transport="stdio")
