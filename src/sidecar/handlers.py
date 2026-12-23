"""协议 method 业务处理。"""
from __future__ import annotations

import threading
import time
import uuid
from dataclasses import asdict, replace
from typing import TYPE_CHECKING, Any, Callable, Dict, List, Optional

from src.core.download_manager import (
    DownloadManager,
    QueueMutationError,
    TaskActionBatchResult,
    TaskActionResult,
)
from src.core.download_task import (
    DownloadOptions,
    DownloadTask,
    Platform,
    TaskStatus,
    VideoInfo,
)
from src.core.douyin_url import is_douyin_url, normalize_douyin_url
from src.core.error_codes import OutputPathInvalid
from src.core.login_policy import effective_login_options, validate_login_mode, prefers_public_download
from src.core.output_paths import ensure_output_directory_ready
from src.core.platform_detector import PlatformDetector, normalize_thumbnail_url
from src.core.dailymotion_public import search_dailymotion_page
from src.core.task_actions import TaskAction, TaskActionOutcome
from src.core.twitter_fallback import is_twitter_url, normalize_twitter_url
from src.core.url_normalizer import normalize_download_url
from src.data.database import HistoryDB
from src.data.json_config import JsonConfig
from src.data.telegram_delivery_store import DeliveryStateConflict
from src.sidecar.telegram_delivery_service import TelegramDeliveryService
from src.sidecar import ytdlp_updater
from src.sidecar.paths import AppPaths
from src.sidecar.protocol import ErrorCode, EventName, Method
from src.sidecar.ytdlp_health import check_ytdlp_health
from src.utils.logger import setup_logger

if TYPE_CHECKING:
    # 运行时不可导入：harness_service → src.harness.runner 反向导入本模块的
    # _normalize_inbound_url。服务实例由 server.from_paths 注入 HandlerContext。
    from src.sidecar.harness_service import HarnessService

# SearchEngine / url_parser / diagnostics import yt-dlp. Defer until those methods run
# so Sidecar module import stays on the hello/ping fast path.


class SearchEngine:
    """Patchable stand-in; loads yt-dlp-backed search on first use."""

    @staticmethod
    def supports(platform):
        from src.core.search_engine import SearchEngine as _real

        return _real.supports(platform)

    @staticmethod
    def search(*args, **kwargs):
        from src.core.search_engine import SearchEngine as _real

        return _real.search(*args, **kwargs)


class ParseSession:
    """Patchable stand-in; constructs url_parser.ParseSession when not replaced."""

    def __new__(cls, *args, **kwargs):
        if cls is ParseSession:
            from src.core.url_parser import ParseSession as _real

            return _real(*args, **kwargs)
        return super().__new__(cls)


export_diagnostics = None
run_migration = None


logger = setup_logger("SidecarHandlers")

EmitEvent = Callable[[str, Dict[str, Any]], None]
_PARSE_SHUTDOWN_TIMEOUT = 5.0
_ENGINE_FROZEN_ALLOWED = frozenset({
    Method.APP_PING.value,
    Method.APP_GET_SNAPSHOT.value,
    Method.APP_SHUTDOWN.value,
    Method.UPDATER_GET_ENGINE_STATE.value,
    Method.UPDATER_CHECK_HEALTH.value,
    Method.UPDATER_UNFREEZE_ENGINE.value,
    Method.HARNESS_LIST_PROCESSORS.value,
    Method.HARNESS_GET_RUN.value,
    Method.HARNESS_LIST_RUNS.value,
    Method.HARNESS_CANCEL_RUN.value,
})
_HARNESS_SHUTDOWN_TIMEOUT = 5.0


def _normalize_inbound_url(url: str) -> str:
    """入队前归一化：抖音 modal_id → /video/{id}，Twitter 去跟踪参数。"""
    text = normalize_download_url(url)
    if not text:
        return text
    if is_douyin_url(text):
        return normalize_douyin_url(text)
    if is_twitter_url(text):
        return normalize_twitter_url(text)
    return text


class HandlerError(Exception):
    """可映射为协议 error 对象的业务错误。"""

    def __init__(
        self,
        code: ErrorCode,
        message: str,
        *,
        retryable: bool = False,
        details: Optional[Dict[str, Any]] = None,
    ):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable
        self.details = details or {}

    def to_dict(self) -> Dict[str, Any]:
        return {
            "code": self.code.value,
            "message": self.message,
            "retryable": self.retryable,
            "details": self.details,
        }


class _ParseJob:
    """可取消的批量解析任务句柄。"""

    def __init__(self) -> None:
        self.cancelled = False
        self.session: Optional[ParseSession] = None
        self.lock = threading.Lock()
        self.done = threading.Event()
        self.thread: Optional[threading.Thread] = None

    def cancel(self) -> None:
        with self.lock:
            self.cancelled = True
            if self.session is not None:
                self.session.cancel()

    def set_session(self, session: Optional[ParseSession]) -> bool:
        """设置当前会话；若已取消返回 False。"""
        with self.lock:
            if session is not None and self.cancelled:
                return False
            self.session = session
            return True

    def wait(self, timeout: float) -> bool:
        deadline = time.monotonic() + max(0.0, timeout)
        with self.lock:
            session = self.session
        if session is not None and not session.cancel_and_wait(
            timeout=max(0.0, deadline - time.monotonic()),
        ):
            return False
        if not self.done.wait(timeout=max(0.0, deadline - time.monotonic())):
            return False
        if self.thread is not None:
            self.thread.join(timeout=max(0.0, deadline - time.monotonic()))
            return not self.thread.is_alive()
        return True

    def is_cancelled(self) -> bool:
        with self.lock:
            return self.cancelled


class HandlerContext:
    def __init__(
        self,
        config: JsonConfig,
        db: HistoryDB,
        manager: DownloadManager,
        emit_event: EmitEvent,
        paths: AppPaths,
        telegram: Optional[TelegramDeliveryService] = None,
        *,
        last_migration: Optional[Dict[str, Any]] = None,
        harness: Optional["HarnessService"] = None,
    ):
        self.config = config
        self.db = db
        self.manager = manager
        self.emit_event = emit_event
        self.paths = paths
        self.telegram = telegram
        self.harness = harness
        self.last_migration = last_migration
        self.shutdown_requested = False
        self._parse_jobs: Dict[str, _ParseJob] = {}
        self._parse_lock = threading.Lock()
        self._parse_closing = False
        self._search_jobs: set[str] = set()
        self._search_controls: Dict[str, tuple[str, threading.Event]] = {}
        self._search_lock = threading.Lock()
        self.engine_updates = ytdlp_updater.EngineUpdateService(paths)
        # 准入锁只保护计数和冻结状态，不跨解析、网络或下载执行持有。
        # 冻结检查顺序：准入 -> 解析/搜索 -> manager；worker 不反向取准入锁。
        self._engine_gate_lock = threading.Lock()
        self._engine_inflight_requests = 0
        self._engine_freeze_token: Optional[str] = None

    def cancel_parse_jobs(self) -> bool:
        """停止接收解析，锁外等待全部 worker 退出，失败时保留未退出任务。"""
        with self._parse_lock:
            self._parse_closing = True
            jobs = list(self._parse_jobs.values())
        deadline = time.monotonic() + _PARSE_SHUTDOWN_TIMEOUT
        stopped = True
        for job in jobs:
            try:
                job.cancel()
            except Exception:
                stopped = False
        for job in jobs:
            try:
                if not job.wait(timeout=max(0.0, deadline - time.monotonic())):
                    stopped = False
            except Exception:
                stopped = False
        return stopped

    def snapshot_task(self, task: DownloadTask) -> Dict[str, Any]:
        return asdict(task.to_snapshot())


def dispatch(ctx: HandlerContext, method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    payload = payload or {}
    handlers = {
        Method.APP_PING.value: _ping,
        Method.APP_GET_SNAPSHOT.value: _get_snapshot,
        Method.APP_SHUTDOWN.value: _shutdown,
        Method.APP_RUN_MIGRATION.value: _run_migration,
        Method.APP_EXPORT_DIAGNOSTICS.value: _export_diagnostics,
        Method.SETTINGS_GET.value: _settings_get,
        Method.SETTINGS_UPDATE.value: _settings_update,
        Method.SETTINGS_CHECK_DOWNLOAD_DIR.value: _check_download_dir,
        Method.DOWNLOAD_CREATE_TASKS.value: _create_tasks,
        Method.DOWNLOAD_PAUSE.value: _pause,
        Method.DOWNLOAD_PAUSE_ALL.value: _pause_all,
        Method.DOWNLOAD_RESUME.value: _resume,
        Method.DOWNLOAD_RESUME_ALL.value: _resume_all,
        Method.DOWNLOAD_CANCEL.value: _cancel,
        Method.DOWNLOAD_RETRY.value: _retry,
        Method.DOWNLOAD_RETRY_EMBEDDED_DOUYIN.value: _retry_embedded_douyin,
        Method.DOWNLOAD_REMOVE.value: _remove,
        Method.DOWNLOAD_REMOVE_GROUP.value: _remove_group,
        Method.DOWNLOAD_APPLY_GROUP_ACTION.value: _apply_group_action,
        Method.DOWNLOAD_CLEAR_FINISHED.value: _clear_finished,
        Method.DOWNLOAD_UPDATE_TASK.value: _update_task,
        Method.DOWNLOAD_REORDER.value: _reorder,
        Method.DOWNLOAD_PARSE_URLS.value: _parse_urls,
        Method.DOWNLOAD_CANCEL_PARSE.value: _cancel_parse,
        Method.SEARCH_QUERY.value: _search_query,
        Method.SEARCH_CANCEL.value: _cancel_search,
        Method.HISTORY_LIST.value: _history_list,
        Method.HISTORY_DELETE.value: _history_delete,
        Method.HISTORY_CLEAR.value: _history_clear,
        Method.UPDATER_CHECK_YTDLP.value: _check_ytdlp,
        Method.UPDATER_CHECK_HEALTH.value: _check_ytdlp_health,
        Method.UPDATER_UPDATE_YTDLP.value: _update_ytdlp,
        Method.UPDATER_GET_ENGINE_STATE.value: _get_engine_state,
        Method.UPDATER_FREEZE_ENGINE.value: _freeze_engine,
        Method.UPDATER_UNFREEZE_ENGINE.value: _unfreeze_engine,
        Method.TELEGRAM_GET_CONFIG.value: _telegram_get_config,
        Method.TELEGRAM_CONFIGURE.value: _telegram_configure,
        Method.TELEGRAM_LIST_DELIVERIES.value: _telegram_list_deliveries,
        Method.TELEGRAM_CLAIM_NEXT.value: _telegram_claim_next,
        Method.TELEGRAM_RENEW_LEASE.value: _telegram_renew_lease,
        Method.TELEGRAM_RELEASE_CLAIM.value: _telegram_release_claim,
        Method.TELEGRAM_MARK_SENDING.value: _telegram_mark_sending,
        Method.TELEGRAM_SET_SEGMENT_MANIFEST.value: _telegram_set_segment_manifest,
        Method.TELEGRAM_MARK_SEGMENT_SENT.value: _telegram_mark_segment_sent,
        Method.TELEGRAM_MARK_FALLBACK_USED.value: _telegram_mark_fallback_used,
        Method.TELEGRAM_MARK_SENT.value: _telegram_mark_sent,
        Method.TELEGRAM_MARK_RETRY.value: _telegram_mark_retry,
        Method.TELEGRAM_MARK_RETRY_NOT_SUBMITTED.value: _telegram_mark_retry_not_submitted,
        Method.TELEGRAM_MARK_FAILED.value: _telegram_mark_failed,
        Method.TELEGRAM_MARK_UNCERTAIN.value: _telegram_mark_uncertain,
        Method.TELEGRAM_MARK_SKIPPED_OVERSIZE.value: _telegram_mark_skipped_oversize,
        Method.TELEGRAM_MARK_TARGET_FAILED.value: _telegram_mark_target_failed,
        Method.TELEGRAM_RETRY.value: _telegram_retry,
        Method.TELEGRAM_CANCEL_PENDING.value: _telegram_cancel_pending,
        Method.TELEGRAM_GET_TARGET_BLOCK.value: _telegram_get_target_block,
        Method.TELEGRAM_CLEAR_TARGET_BLOCK.value: _telegram_clear_target_block,
        Method.HARNESS_LIST_PROCESSORS.value: _harness_list_processors,
        Method.HARNESS_RUN.value: _harness_run,
        Method.HARNESS_GET_RUN.value: _harness_get_run,
        Method.HARNESS_LIST_RUNS.value: _harness_list_runs,
        Method.HARNESS_CANCEL_RUN.value: _harness_cancel_run,
    }
    tracked = (
        method not in _ENGINE_FROZEN_ALLOWED or method == Method.APP_SHUTDOWN.value
    ) and method != Method.UPDATER_FREEZE_ENGINE.value
    with ctx._engine_gate_lock:
        if ctx._engine_freeze_token is not None and method not in _ENGINE_FROZEN_ALLOWED:
            raise HandlerError(ErrorCode.INTERNAL, "下载组件正在切换，请稍后重试", retryable=True)
        if tracked:
            ctx._engine_inflight_requests += 1
    try:
        handler = handlers.get(method)
        if handler is None:
            raise HandlerError(ErrorCode.METHOD_NOT_FOUND, f"未知方法: {method}")
        return handler(ctx, payload)
    except QueueMutationError as exc:
        raise HandlerError(
            ErrorCode.INTERNAL, "无法保存任务更改，请重试", retryable=True,
        ) from exc
    finally:
        if tracked:
            with ctx._engine_gate_lock:
                ctx._engine_inflight_requests -= 1


def _ping(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {"ok": True}


def _get_snapshot(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    tasks = [asdict(task) for task in ctx.manager.get_snapshot()]
    body: Dict[str, Any] = {"tasks": tasks, "settings": ctx.config.to_dict()}
    if ctx.last_migration is not None:
        body["migration"] = ctx.last_migration
    return body


def _shutdown(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    if not ctx.cancel_parse_jobs():
        raise HandlerError(ErrorCode.INTERNAL, "无法停止链接解析，请重试", retryable=True)
    if ctx.harness is not None and not ctx.harness.shutdown(timeout_sec=_HARNESS_SHUTDOWN_TIMEOUT):
        logger.warning("后处理未在关闭时限内全部停止")
    ctx.manager.stop()
    ctx.shutdown_requested = True
    return {"ok": True}


def _run_migration(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    migrate = run_migration
    if migrate is None:
        from src.sidecar.migration import run_migration as migrate

    result = migrate(ctx.paths)
    ctx.last_migration = result
    return result


def _export_diagnostics(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    export = export_diagnostics
    if export is None:
        from src.sidecar.diagnostics import export_diagnostics as export

    try:
        return export(ctx.paths, ctx.manager)
    except Exception as exc:
        raise HandlerError(
            ErrorCode.INTERNAL,
            "无法导出诊断包，请稍后重试。",
            retryable=True,
        ) from exc


def _settings_get(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return ctx.config.to_dict()


def _settings_update(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        updated = ctx.config.update_from_dict(payload)
    except ValueError as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from exc
    ctx.emit_event(EventName.SETTINGS_CHANGED.value, {"settings": updated})
    return updated


def _check_download_dir(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        ensure_output_directory_ready(ctx.config.get_download_dir())
    except OutputPathInvalid:
        return {"ready": False, "reason": "output_path_invalid"}
    return {"ready": True}


def _build_item_options(base: DownloadOptions, item: Dict[str, Any]) -> DownloadOptions:
    """以全局选项为底，应用单条目的覆盖项（headers/format/音频/后处理）。"""
    opts = DownloadOptions(
        format_id=base.format_id,
        quality=base.quality,
        download_subtitles=base.download_subtitles,
        output_path=base.output_path,
        speed_limit=base.speed_limit,
        proxy=base.proxy,
        http_headers=base.http_headers,
        audio_only=base.audio_only,
        postprocessing=base.postprocessing,
        postprocessing_pipeline=list(base.postprocessing_pipeline),
        filename_template=base.filename_template,
        postprocess_script=base.postprocess_script,
        login_mode=base.login_mode,
        cookies_from_browser=base.cookies_from_browser,
        cookiefile=base.cookiefile,
        embed_metadata=base.embed_metadata,
        subtitle_langs=base.subtitle_langs,
        embed_subs=base.embed_subs,
        concurrent_fragments=base.concurrent_fragments,
        download_sections=base.download_sections,
        sponsorblock_remove=base.sponsorblock_remove,
    )
    if "login_mode" in item:
        try:
            opts.login_mode = validate_login_mode(item["login_mode"])
        except ValueError as exc:
            raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from None
    raw_headers = item.get("headers")
    if isinstance(raw_headers, dict) and raw_headers:
        headers = {
            str(k): str(v)
            for k, v in raw_headers.items()
            if k and v is not None and str(v)
        }
        if headers:
            opts.http_headers = headers
    if item.get("format_id"):
        opts.format_id = str(item["format_id"])
    if item.get("quality"):
        opts.quality = str(item["quality"])
    if item.get("audio_only") is not None:
        opts.audio_only = bool(item["audio_only"])
    if item.get("download_subtitles") is not None:
        opts.download_subtitles = bool(item["download_subtitles"])
    if item.get("postprocessing"):
        postprocessing = str(item["postprocessing"]).strip().lower()
        if postprocessing in {"none", "mp4", "mp3", "script"}:
            opts.postprocessing = postprocessing
    if item.get("browser_extension") is True:
        opts.browser_extension = True
        opts.cookies_from_browser = opts.cookiefile = ""
        if item.get("audio_only") is False and opts.postprocessing == "mp3":
            opts.postprocessing = "none"
    if item.get("direct_media") is True:
        opts.direct_media = True
        opts.embed_metadata = False
    return effective_login_options(opts, url=str(item.get("url") or ""))


def _find_item_for_url(
    items: Any, original: str, url: str
) -> Optional[Dict[str, Any]]:
    if not isinstance(items, list):
        return None
    for item in items:
        if not isinstance(item, dict):
            continue
        item_raw = str(item.get("url") or "").strip()
        item_norm = _normalize_inbound_url(item_raw)
        if item_raw == original or item_raw == url or item_norm == url:
            return item
    return None


def _new_parse_session(
    url: str,
    *,
    proxy: Optional[str],
    timeout: float,
    allow_playlist: bool,
    options: DownloadOptions,
) -> ParseSession:
    options = effective_login_options(options, url=url)
    session_options: Dict[str, Any] = {
        "proxy": proxy,
        "timeout": timeout,
        "allow_playlist": allow_playlist,
    }
    if prefers_public_download(options, url):
        session_options["public_douyin"] = True
    if options.cookies_from_browser:
        session_options["cookies_from_browser"] = options.cookies_from_browser
    if options.cookiefile:
        session_options["cookiefile"] = options.cookiefile
    return ParseSession(url, **session_options)


def _expand_playlist_specs(
    url: str,
    *,
    proxy: Optional[str],
    base_options: DownloadOptions,
    seed_item: Optional[Dict[str, Any]] = None,
) -> Optional[List[Dict[str, Any]]]:
    """把播放列表 URL 展成多条入队规格；失败或不足以展开时返回 None。"""
    from src.core.url_parser import ParseCancelled, ParseFailed, ParseTimeout

    seed_options = _build_item_options(base_options, seed_item or {})
    try:
        result = _new_parse_session(
            url,
            proxy=proxy,
            timeout=90.0,
            allow_playlist=True,
            options=seed_options,
        ).run()
    except (ParseCancelled, ParseTimeout, ParseFailed, Exception) as exc:
        logger.warning("播放列表展开失败，回退单任务: %s (%s)", url, exc)
        return None

    entries = [e for e in result.entries if str(e.get("url") or "").strip()]
    if len(entries) <= 1:
        return None

    group_id = str(uuid.uuid4())
    group_title = str(
        (result.playlist or {}).get("title")
        or result.info.title
        or "播放列表"
    ).strip() or "播放列表"
    seed_options = (
        _build_item_options(base_options, seed_item)
        if seed_item
        else base_options
    )
    specs: List[Dict[str, Any]] = []
    for entry in entries:
        entry_url = str(entry.get("url") or "").strip()
        entry_id = str(entry.get("id") or "").strip()
        title = str(entry.get("title") or "").strip()
        available = str(entry.get("available") or "1").strip() != "0"
        if not available:
            # 显式不可用（私密/下架标记）才跳过；无标题仍可入队（B 站 flat 常见）
            continue
        if not title:
            title = entry_id or entry_url or "未命名视频"
        try:
            playlist_index = int(entry.get("index") or 0)
        except (TypeError, ValueError):
            playlist_index = 0
        specs.append(
            {
                "url": entry_url,
                "title": title,
                "thumbnail_url": "",
                "page_url": url,
                "group_id": group_id,
                "group_title": group_title,
                "playlist_index": playlist_index,
                "options": seed_options,
            }
        )
    if len(specs) <= 1:
        return None
    return specs


def _create_tasks(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    from src.core.url_parser import looks_like_playlist_url

    urls = payload.get("urls") or []
    if not isinstance(urls, list) or not urls:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "urls 必须是非空数组")
    options = ctx.config.build_download_options()
    if "login_mode" in payload:
        try:
            options = replace(options, login_mode=validate_login_mode(payload["login_mode"]))
        except ValueError as exc:
            raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from None
    # Per-request overrides affect new tasks only; never persist global settings.
    overrides = payload.get("task_options")
    if overrides is not None:
        allowed = {"output_path", "quality", "postprocessing", "download_subtitles", "filename_template"}
        if not isinstance(overrides, dict) or set(overrides) - allowed:
            raise HandlerError(ErrorCode.INVALID_PARAMS, "下载选项无效")
        changes = {}
        if "output_path" in overrides:
            from pathlib import Path
            value = overrides["output_path"]
            if not isinstance(value, str) or not Path(value).is_absolute() or "\x00" in value:
                raise HandlerError(ErrorCode.OUTPUT_PATH_INVALID, "请选择有效的保存位置")
            changes["output_path"] = value
        if "quality" in overrides:
            if overrides["quality"] not in {"best", "1080p", "720p", "480p", "360p"}:
                raise HandlerError(ErrorCode.INVALID_PARAMS, "画质选项无效")
            changes["quality"] = overrides["quality"]
        if "postprocessing" in overrides:
            value = overrides["postprocessing"]
            if value not in {"none", "mp4", "mp3"}:
                raise HandlerError(ErrorCode.INVALID_PARAMS, "格式选项无效")
            changes.update(postprocessing=value, postprocessing_pipeline=[], audio_only=value == "mp3", postprocess_script="")
        if "download_subtitles" in overrides:
            if type(overrides["download_subtitles"]) is not bool:
                raise HandlerError(ErrorCode.INVALID_PARAMS, "字幕选项无效")
            changes["download_subtitles"] = overrides["download_subtitles"]
        if "filename_template" in overrides:
            value = overrides["filename_template"]
            if value not in {"", "%(title)s_%(upload_date)s.%(ext)s"}:
                raise HandlerError(ErrorCode.INVALID_PARAMS, "命名选项无效")
            changes["filename_template"] = value
        options = replace(options, **changes)
    try:
        ensure_output_directory_ready(options.output_path)
    except OutputPathInvalid as exc:
        raise HandlerError(
            ErrorCode.OUTPUT_PATH_INVALID,
            "下载位置不可用，请重新选择",
            details={"reason": "output_path_invalid"},
        ) from exc
    proxy = ctx.config.get_proxy_for_download()
    items = payload.get("items")
    expand_playlists = payload.get("expand_playlists")
    if expand_playlists is None:
        expand_playlists = payload.get("expandPlaylists")
    # 默认开启：播放列表 URL 未经客户端展开时自动拆成多任务
    should_expand = True if expand_playlists is None else bool(expand_playlists)

    work: List[Dict[str, Any]] = []
    for raw in urls:
        original = str(raw or "").strip()
        url = _normalize_inbound_url(original)
        if not url:
            continue
        item = _find_item_for_url(items, original, url)
        already_grouped = bool(
            item
            and (
                str(item.get("group_id") or "").strip()
                or item.get("playlist_index") not in (None, "", 0, "0")
            )
        )
        if (
            should_expand
            and not already_grouped
            and looks_like_playlist_url(url)
        ):
            expanded = _expand_playlist_specs(
                url,
                proxy=proxy,
                base_options=options,
                seed_item=item,
            )
            if expanded:
                work.extend(expanded)
                continue

        title = "未命名视频"
        thumbnail_url = ""
        page_url = ""
        group_id = ""
        group_title = ""
        playlist_index = 0
        task_options = options
        if item:
            if item.get("title"):
                title = str(item["title"])
            if item.get("thumbnail_url"):
                thumbnail_url = normalize_thumbnail_url(str(item["thumbnail_url"]))
            if item.get("pageUrl"):
                page_url = str(item["pageUrl"]).strip()
            elif item.get("page_url"):
                page_url = str(item["page_url"]).strip()
            if item.get("group_id"):
                group_id = str(item["group_id"]).strip()
            if item.get("group_title"):
                group_title = str(item["group_title"]).strip()
            raw_index = item.get("playlist_index")
            if raw_index is not None and str(raw_index).strip() != "":
                try:
                    playlist_index = int(raw_index)
                except (TypeError, ValueError):
                    playlist_index = 0
            task_options = _build_item_options(options, item)
        work.append(
            {
                "url": url,
                "title": title,
                "media_title_verified": bool(item and item.get("media_title_verified") is True),
                "thumbnail_url": thumbnail_url,
                "page_url": page_url,
                "group_id": group_id,
                "group_title": group_title,
                "playlist_index": playlist_index,
                "options": task_options,
            }
        )

    task_ids: List[str] = []
    for spec in work:
        url = str(spec["url"])
        title = str(spec.get("title") or "未命名视频")
        thumbnail_url = str(spec.get("thumbnail_url") or "")
        page_url = str(spec.get("page_url") or "")
        group_id = str(spec.get("group_id") or "")
        group_title = str(spec.get("group_title") or "")
        playlist_index = int(spec.get("playlist_index") or 0)
        task_options = effective_login_options(spec.get("options") or options, url=str(spec["url"]))
        referer = ""
        if task_options.http_headers and isinstance(task_options.http_headers, dict):
            referer = str(
                task_options.http_headers.get("Referer")
                or task_options.http_headers.get("referer")
                or ""
            ).strip()
        platform = PlatformDetector.detect_with_context(
            url,
            referer=referer or None,
            page_url=page_url or None,
            title=title,
        )
        task = DownloadTask(
            video_info=VideoInfo(
                url=url,
                title=title,
                media_title_verified=spec.get("media_title_verified") is True,
                thumbnail_url=thumbnail_url,
                platform=platform,
            ),
            options=task_options,
            group_id=group_id,
            group_title=group_title,
            playlist_index=playlist_index,
        )
        ctx.manager.add_task(task)
        task_ids.append(task.id)
    if not task_ids:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "没有有效的 URL")
    return {"taskIds": task_ids}


def _require_task_id(payload: Dict[str, Any]) -> str:
    task_id = str(payload.get("taskId") or payload.get("task_id") or "").strip()
    if not task_id:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "缺少 taskId")
    return task_id


def _pause(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return _single_action(ctx, payload, TaskAction.PAUSE)


def _resume(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return _single_action(ctx, payload, TaskAction.RESUME)


def _cancel(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return _single_action(ctx, payload, TaskAction.CANCEL)


def _retry_embedded_douyin(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        ctx.manager.retry_embedded_douyin(_require_task_id(payload), str(payload.get("originalUrl") or ""), str(payload.get("mediaUrl") or ""), str(payload.get("title") or ""))
    except ValueError:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "内置登录重试不可用，请刷新后重试") from None
    return {"ok": True}


def _retry(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    if "login_mode" in payload:
        task_id = _require_task_id(payload)
        try:
            ctx.manager.retry_with_login_mode(task_id, validate_login_mode(payload["login_mode"]))
        except ValueError as exc:
            raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from None
        return {"ok": True, "taskId": task_id}
    if payload.get("browser_extension") is True:
        task = ctx.manager.get_task(_require_task_id(payload))
        if task is not None and task.status.value in ("failed", "cancelled"):
            task.options.browser_extension = True
            task.options.cookies_from_browser = task.options.cookiefile = ""
    return _single_action(ctx, payload, TaskAction.RETRY)


def _single_action(
    ctx: HandlerContext, payload: Dict[str, Any], action: TaskAction,
) -> Dict[str, Any]:
    result = ctx.manager.apply_task_action(_require_task_id(payload), action)
    if result.outcome == TaskActionOutcome.SKIPPED:
        message = "任务不存在" if result.reason == "task_not_found" else "当前状态不能执行此操作"
        raise HandlerError(ErrorCode.INVALID_PARAMS, message)
    return {"ok": True, "outcome": result.outcome.value, **_action_entry(result)}


def _action_entry(result: TaskActionResult) -> Dict[str, Any]:
    entry = {"taskId": result.task_id, "status": result.status.value if result.status else None}
    if result.reason:
        entry["reason"] = result.reason
    return entry


def _action_report(report: TaskActionBatchResult) -> Dict[str, Any]:
    return {
        "action": report.action.value,
        "applied": [_action_entry(result) for result in report.applied],
        "deferred": [_action_entry(result) for result in report.deferred],
        "skipped": [_action_entry(result) for result in report.skipped],
    }


def _apply_group_action(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    group_id = payload.get("groupId")
    raw_action = payload.get("action")
    if not isinstance(group_id, str) or not group_id.strip():
        raise HandlerError(ErrorCode.INVALID_PARAMS, "请选择合集")
    if not isinstance(raw_action, str):
        raise HandlerError(ErrorCode.INVALID_PARAMS, "不支持此任务操作")
    try:
        action = TaskAction(raw_action)
    except ValueError as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "不支持此任务操作") from exc
    return _action_report(ctx.manager.apply_group_action(group_id, action))


def _remove(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    task_id = _require_task_id(payload)
    delete_files = bool(payload.get("delete_files") or payload.get("deleteFiles"))
    force = bool(payload.get("force"))
    ok = ctx.manager.remove_task(task_id, delete_files=delete_files, force=force)
    if ok:
        ctx.emit_event(EventName.TASK_REMOVED.value, {"taskId": task_id})
    return {"ok": ok}


def _remove_group(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    group_id = str(payload.get("groupId") or payload.get("group_id") or "").strip()
    if not group_id:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "缺少 groupId")
    delete_files = bool(payload.get("delete_files") or payload.get("deleteFiles"))
    result = ctx.manager.remove_group(group_id, delete_files=delete_files)
    for task_id in result.removed:
        ctx.emit_event(EventName.TASK_REMOVED.value, {"taskId": task_id})
    return {
        "ok": True,
        "removed": list(result.removed),
        "fileDeleteFailures": [
            {"taskId": failure.task_id, "message": failure.message}
            for failure in result.file_delete_failures
        ],
    }


def _update_task(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    task_id = _require_task_id(payload)
    kwargs: Dict[str, Any] = {}
    if "title" in payload:
        kwargs["title"] = str(payload["title"])
    if "format_id" in payload:
        value = payload.get("format_id")
        kwargs["format_id"] = str(value) if value else ""
        if not value:
            kwargs["clear_format"] = True
    if "login_mode" in payload:
        try:
            kwargs["login_mode"] = validate_login_mode(payload["login_mode"])
        except ValueError as exc:
            raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from None
    if "quality" in payload:
        kwargs["quality"] = str(payload["quality"])
    if "audio_only" in payload:
        kwargs["audio_only"] = bool(payload["audio_only"])
    if "postprocessing" in payload:
        postprocessing = str(payload["postprocessing"]).strip().lower()
        if postprocessing not in {"none", "mp4", "mp3", "script"}:
            raise HandlerError(
                ErrorCode.INVALID_PARAMS, "postprocessing 必须是 none/mp4/mp3/script"
            )
        kwargs["postprocessing"] = postprocessing
    if "priority" in payload:
        kwargs["priority"] = int(payload["priority"])
    try:
        task = ctx.manager.update_task(task_id, **kwargs)
    except ValueError as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from exc
    if task is None:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "任务不存在")
    result = {"task": ctx.snapshot_task(task)}
    if "priority" in kwargs:
        group_id = (task.group_id or "").strip()
        result["tasks"] = [
            asdict(snapshot) for snapshot in ctx.manager.get_snapshot()
            if snapshot.id == task_id or (
                group_id and snapshot.group_id.strip() == group_id and snapshot.status != "completed"
            )
        ]
    return result


def _reorder(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    ordered_ids = payload.get("ordered_ids") if "ordered_ids" in payload else payload.get("orderedIds", [])
    if not isinstance(ordered_ids, list):
        raise HandlerError(ErrorCode.INVALID_PARAMS, "ordered_ids 必须是数组")
    try:
        snapshots = ctx.manager.reorder_tasks(ordered_ids)
    except ValueError as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from exc
    return {"ok": True, "tasks": [asdict(task) for task in snapshots], "settings": ctx.config.to_dict()}


def _pause_all(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return _action_report(ctx.manager.apply_all_action(TaskAction.PAUSE))


def _resume_all(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return _action_report(ctx.manager.apply_all_action(TaskAction.RESUME))


def _clear_finished(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    removed = []
    for task_id, task in list(ctx.manager.get_all_tasks().items()):
        if task.status in (TaskStatus.COMPLETED, TaskStatus.CANCELLED, TaskStatus.FAILED):
            if ctx.manager.remove_task(task_id):
                removed.append(task_id)
                ctx.emit_event(EventName.TASK_REMOVED.value, {"taskId": task_id})
    return {"removed": removed}


def _parse_urls(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    from src.core.url_parser import ParseCancelled, ParseFailed, ParseTimeout

    urls = payload.get("urls") or []
    if not isinstance(urls, list) or not urls:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "urls 必须是非空数组")
    parse_id = str(uuid.uuid4())
    proxy = ctx.config.get_proxy_for_download()
    options = ctx.config.build_download_options()
    if "login_mode" in payload:
        try:
            options = effective_login_options(options, validate_login_mode(payload["login_mode"]))
        except ValueError as exc:
            raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from None
    timeout = float(payload.get("timeout") or 30)
    allow_playlist = bool(payload.get("allow_playlist") or payload.get("allowPlaylist"))
    job = _ParseJob()

    def worker():
        try:
            for index, raw in enumerate(urls):
                if job.is_cancelled():
                    break
                url = str(raw or "").strip()
                if not url:
                    ctx.emit_event(
                        EventName.PARSE_RESULT.value,
                        {
                            "parseId": parse_id,
                            "index": index,
                            "url": url,
                            "ok": False,
                            "error": "空链接",
                        },
                    )
                    continue
                session = _new_parse_session(
                    url,
                    proxy=proxy,
                    timeout=timeout,
                    allow_playlist=allow_playlist,
                    options=options,
                )
                if not job.set_session(session):
                    break
                try:
                    result = session.run()
                    info = result.info
                    event_payload: Dict[str, Any] = {
                        "parseId": parse_id,
                        "index": index,
                        "url": url,
                        "ok": True,
                        "info": {
                            "title": info.title,
                            "duration": info.duration,
                            "thumbnail_url": info.thumbnail_url,
                            "uploader": info.uploader,
                            "platform": info.platform.value,
                            "file_size": info.file_size,
                            "formats": info.formats,
                        },
                    }
                    if result.entries:
                        event_payload["entries"] = result.entries
                    if result.playlist:
                        event_payload["playlist"] = result.playlist
                    ctx.emit_event(EventName.PARSE_RESULT.value, event_payload)
                except ParseCancelled:
                    ctx.emit_event(
                        EventName.PARSE_RESULT.value,
                        {
                            "parseId": parse_id,
                            "index": index,
                            "url": url,
                            "ok": False,
                            "cancelled": True,
                        },
                    )
                    break
                except (ParseTimeout, ParseFailed, Exception) as exc:
                    ctx.emit_event(
                        EventName.PARSE_RESULT.value,
                        {
                            "parseId": parse_id,
                            "index": index,
                            "url": url,
                            "ok": False,
                            "error": str(exc),
                        },
                    )
        finally:
            job.set_session(None)
            with ctx._parse_lock:
                ctx._parse_jobs.pop(parse_id, None)
            job.done.set()

    job.thread = threading.Thread(target=worker, daemon=True)
    with ctx._parse_lock:
        if ctx._parse_closing:
            raise HandlerError(ErrorCode.INTERNAL, "应用正在关闭，请稍后重试", retryable=True)
        ctx._parse_jobs[parse_id] = job
    try:
        job.thread.start()
    except Exception:
        with ctx._parse_lock:
            ctx._parse_jobs.pop(parse_id, None)
        job.done.set()
        raise
    return {"parseId": parse_id}


def _cancel_parse(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    parse_id = str(payload.get("parseId") or "").strip()
    if not parse_id:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "缺少 parseId")
    with ctx._parse_lock:
        job = ctx._parse_jobs.get(parse_id)
    if job is not None:
        job.cancel()
    return {"ok": True}


def _search_query(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    query = str(payload.get("query") or "").strip()
    if not query or len(query) > 300:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "缺少 query")
    platform_name = str(payload.get("platform") or "youtube").strip().lower()
    try:
        platform = Platform(platform_name)
    except ValueError as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, f"未知平台: {platform_name}") from exc
    if not SearchEngine.supports(platform):
        raise HandlerError(ErrorCode.INVALID_PARAMS, f"平台 {platform_name} 不支持搜索")
    try:
        max_results = int(payload.get("maxResults") or payload.get("max_results") or 10)
    except (TypeError, ValueError):
        max_results = 10
    max_results = max(1, min(max_results, 30))
    try:
        page = int(payload.get("page", 1))
    except (ValueError, TypeError) as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "分页参数无效") from exc
    if not 1 <= page <= 100 or (page > 1 and platform != Platform.DAILYMOTION):
        raise HandlerError(ErrorCode.INVALID_PARAMS, "该平台不支持此分页")
    proxy = ctx.config.get_proxy_for_download()
    # Renderer 在发请求前登记 searchId，避免快速结果先于 response 到达时
    # 被客户端误判为旧事件。未传时继续生成，保持旧客户端兼容。
    requested_search_id = str(
        payload.get("searchId") or payload.get("search_id") or ""
    ).strip()
    search_id = requested_search_id or str(uuid.uuid4())
    if len(search_id) > 160:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "searchId过长")
    # 客户端可以重复 searchId；内部句柄必须逐次独立，防止较快任务遮住旧任务。
    job_id = str(uuid.uuid4())
    cancelled = threading.Event()

    def worker():
        try:
            has_more = False
            if platform == Platform.DAILYMOTION:
                result = search_dailymotion_page(query, page=page, count=max_results, proxy=proxy, cancelled=cancelled.is_set)
                videos, has_more = result.items, result.has_more
            else:
                videos = SearchEngine.search(
                    platform, query, max_results=max_results, proxy=proxy, cancelled=cancelled.is_set
                )
            if cancelled.is_set():
                return
            ctx.emit_event(
                EventName.SEARCH_RESULT.value,
                {
                    "searchId": search_id,
                    "ok": True,
                    "query": query,
                    "platform": platform.value,
                    "page": page,
                    "hasMore": has_more,
                    "items": [
                        {
                            "url": v.url,
                            "title": v.title,
                            "duration": v.duration,
                            "thumbnail_url": v.thumbnail_url,
                            "uploader": v.uploader,
                            "platform": v.platform.value,
                        }
                        for v in videos
                    ],
                },
            )
        except Exception as exc:
            logger.warning("搜索失败: %s", type(exc).__name__)
            if cancelled.is_set():
                return
            ctx.emit_event(
                EventName.SEARCH_RESULT.value,
                {
                    "searchId": search_id,
                    "ok": False,
                    "query": query,
                    "platform": platform.value,
                    "error": str(exc),
                },
            )
        finally:
            with ctx._search_lock:
                ctx._search_jobs.discard(job_id)
                ctx._search_controls.pop(job_id, None)

    with ctx._search_lock:
        ctx._search_jobs.add(job_id)
        ctx._search_controls[job_id] = (search_id, cancelled)
    try:
        threading.Thread(target=worker, daemon=True).start()
    except Exception:
        with ctx._search_lock:
            ctx._search_jobs.discard(job_id)
            ctx._search_controls.pop(job_id, None)
        raise
    return {"searchId": search_id}



def _cancel_search(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    search_id = str(payload.get("searchId") or "").strip()
    if not search_id or len(search_id) > 160:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "缺少有效searchId")
    with ctx._search_lock:
        for owned_id, cancelled in ctx._search_controls.values():
            if owned_id == search_id:
                cancelled.set()
    return {"ok": True}


def _history_list(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    offset = int(payload.get("offset") or 0)
    limit = int(payload.get("limit") or 50)
    status = payload.get("status")
    query = payload.get("query")
    records = ctx.db.list_download_records(
        offset=offset,
        limit=limit,
        status=str(status) if status else None,
        query=str(query) if query else None,
        sort_order=str(payload.get("sort_order") or "newest"),
    )
    return {
        "items": [
            {
                "id": r.id,
                "url": r.url,
                "title": r.title,
                "platform": r.platform,
                "status": r.status,
                "file_path": r.file_path,
                "file_size": r.file_size,
                "error_message": r.error_message,
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in records
        ]
    }


def _history_delete(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    ids = payload.get("ids") or []
    if isinstance(payload.get("id"), str):
        ids = [payload["id"]]
    if not isinstance(ids, list) or not ids:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "缺少 ids")
    deleted = ctx.db.delete_download_records([str(i) for i in ids])
    ctx.emit_event(EventName.HISTORY_CHANGED.value, {"action": "delete", "ids": ids})
    return {"deleted": deleted}


def _history_clear(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    ctx.db.clear_download_history()
    ctx.emit_event(EventName.HISTORY_CHANGED.value, {"action": "clear"})
    return {"ok": True}


def _telegram_service(ctx: HandlerContext) -> TelegramDeliveryService:
    if ctx.telegram is None:
        raise HandlerError(ErrorCode.NOT_IMPLEMENTED, "Telegram 服务尚未启动")
    return ctx.telegram


def _telegram_get_config(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return _telegram_service(ctx).get_config()


def _telegram_configure(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        return _telegram_service(ctx).configure(payload)
    except ValueError as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from exc


def _telegram_list_deliveries(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return _telegram_service(ctx).list_summaries(offset=int(payload.get("offset", 0)), limit=int(payload.get("limit", 50)), status=str(payload["status"]) if payload.get("status") else None)


def _telegram_claim_next(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    account_id = str(payload.get("accountId") or "").strip()
    lease_id = str(payload.get("leaseId") or "").strip()
    if not account_id or not lease_id:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "缺少 accountId 或 leaseId")
    return {"claim": service.claim_next(account_id=account_id, now=str(payload.get("now") or service._now()), lease_id=lease_id, lease_expires_at=str(payload.get("leaseExpiresAt") or service.lease_deadline()))}


def _telegram_renew_lease(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    service.renew_lease(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""), str(payload.get("leaseExpiresAt") or service.lease_deadline()))
    return {"ok": True}


def _telegram_release_claim(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return service.release_claim(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""), str(payload.get("releasedAt") or service._now()))


def _telegram_mark_sending(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return service.mark_sending(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""), str(payload.get("requestStartedAt") or service._now()), str(payload.get("mediaKind") or "document"), bool(payload.get("fallbackUsed")), bool(payload.get("chargeAttempt", True)))


def _telegram_set_segment_manifest(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    manifest = payload.get("manifest")
    if not isinstance(manifest, dict):
        raise HandlerError(ErrorCode.INVALID_PARAMS, "缺少分段清单")
    try:
        return service.set_segment_manifest(
            str(payload.get("deliveryId") or ""),
            str(payload.get("leaseId") or ""),
            manifest,
            str(payload.get("preparedAt") or service._now()),
        )
    except (ValueError, DeliveryStateConflict) as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from exc


def _telegram_mark_segment_sent(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    index = payload.get("segmentIndex")
    if not isinstance(index, int) or isinstance(index, bool):
        raise HandlerError(ErrorCode.INVALID_PARAMS, "分段索引无效")
    try:
        return service.mark_segment_sent(
            str(payload.get("deliveryId") or ""),
            str(payload.get("leaseId") or ""),
            index,
            str(payload.get("messageId") or ""),
            str(payload.get("sentAt") or service._now()),
        )
    except DeliveryStateConflict as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from exc


def _telegram_mark_fallback_used(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return service.mark_fallback_used(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""))


def _telegram_mark_sent(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return service.mark_sent(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""), str(payload.get("messageId") or ""), str(payload.get("sentAt") or service._now()))


def _telegram_mark_skipped_oversize(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return service.mark_skipped_oversize(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""), str(payload.get("messageId") or ""), str(payload.get("sentAt") or service._now()))


def _telegram_mark_retry(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return service.mark_retry(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""), str(payload.get("code") or "NETWORK_ERROR"), str(payload.get("message") or ""), str(payload.get("nextAttemptAt") or service._now()))


def _telegram_mark_retry_not_submitted(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return service.mark_retry_not_submitted(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""), str(payload.get("code") or "NETWORK_NOT_SUBMITTED"), str(payload.get("message") or ""), str(payload.get("nextAttemptAt") or service._now()))


def _telegram_mark_failed(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return service.mark_failed(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""), str(payload.get("code") or "SEND_FAILED"), str(payload.get("message") or ""), str(payload.get("failedAt") or service._now()))


def _telegram_mark_uncertain(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return service.mark_uncertain(str(payload.get("deliveryId") or ""), str(payload.get("leaseId") or ""), str(payload.get("code") or "SEND_UNKNOWN"), str(payload.get("message") or ""), str(payload.get("failedAt") or service._now()))


def _telegram_mark_target_failed(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _telegram_service(ctx)
    return {"items": service.mark_target_failed(delivery_id=str(payload.get("deliveryId") or ""), lease_id=str(payload.get("leaseId") or ""), account_id=str(payload.get("accountId") or ""), target_chat_id=str(payload.get("targetChatId") or ""), code=str(payload.get("code") or "TARGET_PERMISSION_DENIED"), message=str(payload.get("message") or ""), failed_at=str(payload.get("failedAt") or service._now()))}


def _telegram_retry(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    import asyncio
    service = _telegram_service(ctx)
    try:
        return asyncio.run(service.retry(str(payload.get("deliveryId") or ""), confirm_possible_duplicate=bool(payload.get("confirmPossibleDuplicate")), confirm_interrupted_output=bool(payload.get("confirmInterruptedOutput"))))
    except Exception as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from exc


def _telegram_cancel_pending(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    account = payload.get("accountId")
    return {"cancelled": _telegram_service(ctx).cancel_pending(str(account) if account else None)}


def _telegram_get_target_block(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {"block": _telegram_service(ctx).get_target_block(str(payload.get("accountId") or ""), str(payload.get("targetChatId") or ""))}


def _telegram_clear_target_block(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {"cleared": _telegram_service(ctx).clear_target_block(str(payload.get("accountId") or ""), str(payload.get("targetChatId") or ""))}


def _harness_service(ctx: HandlerContext) -> "HarnessService":
    if ctx.harness is None:
        raise HandlerError(ErrorCode.NOT_IMPLEMENTED, "后处理服务尚未启动")
    return ctx.harness


def _require_run_id(payload: Dict[str, Any]) -> str:
    run_id = payload.get("runId")
    if not isinstance(run_id, str) or not run_id.strip():
        raise HandlerError(ErrorCode.INVALID_PARAMS, "缺少 runId")
    return run_id.strip()


def _harness_list_processors(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {"processors": _harness_service(ctx).describe_processors()}


def _harness_run(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    service = _harness_service(ctx)
    task = ctx.manager.get_task(_require_task_id(payload))
    if task is None:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "任务不存在")
    raw_steps = payload.get("steps")
    run_id = payload.get("runId")
    if run_id is not None and not isinstance(run_id, str):
        raise HandlerError(ErrorCode.INVALID_PARAMS, "runId 无效")
    try:
        steps = service.parse_steps(raw_steps if raw_steps is not None else ctx.config.get_harness_steps())
        return service.run_task_post_process(task, steps, run_id=(run_id or "").strip() or None)
    except ValueError as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, str(exc)) from exc


def _harness_get_run(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    run = _harness_service(ctx).get_run(_require_run_id(payload))
    if run is None:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "未找到后处理记录")
    return run


def _harness_list_runs(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    task_id = payload.get("taskId")
    try:
        limit = int(payload.get("limit") or 20)
    except (TypeError, ValueError) as exc:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "limit 无效") from exc
    runs = _harness_service(ctx).list_runs(
        task_id=str(task_id).strip() if task_id else None, limit=limit,
    )
    return {"runs": runs}


def _harness_cancel_run(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {"cancelled": _harness_service(ctx).cancel_run(_require_run_id(payload))}


def _check_ytdlp(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        return ctx.engine_updates.start_check()
    except Exception as exc:
        raise HandlerError(ErrorCode.INTERNAL, "暂时无法检查下载组件，请稍后重试", retryable=True) from exc


def _check_ytdlp_health(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        return check_ytdlp_health(ctx.paths)
    except Exception as exc:
        raise HandlerError(ErrorCode.INTERNAL, f"检查 yt-dlp 健康状态失败: {exc}") from exc


def _update_ytdlp(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    if "downloadUrl" in payload or "download_url" in payload:
        raise HandlerError(ErrorCode.INVALID_PARAMS, "请从应用内检查并更新下载组件")
    try:
        return ctx.engine_updates.start_prepare()
    except Exception as exc:
        raise HandlerError(ErrorCode.INTERNAL, "暂时无法准备下载组件，请稍后重试", retryable=True) from exc


def _get_engine_state(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    return ctx.engine_updates.snapshot()


def _freeze_engine(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    with ctx._engine_gate_lock:
        if ctx.shutdown_requested or ctx._engine_freeze_token is not None or ctx._engine_inflight_requests:
            return {"frozen": False, "reason": "busy"}
        with ctx._parse_lock, ctx._search_lock:
            if ctx._parse_jobs or ctx._search_jobs:
                return {"frozen": False, "reason": "busy"}
        state = ctx.engine_updates.snapshot()
        operation = state.get("operation")
        if operation and operation.get("state") == "running":
            return {"frozen": False, "reason": "busy"}
        try:
            pending = ytdlp_updater.read_pending(ctx.paths)
        except Exception:
            pending = None
        if not pending or payload.get("sha256") != pending["sha256"]:
            return {"frozen": False, "reason": "not_ready"}
        if ctx.telegram is not None:
            # 领取已由 Main 暂停。所有领取/续约协议请求也受同一准入门禁约束。
            # 无法证明已空闲时保守阻止；等待发送的队列不影响切换。
            try:
                if any(ctx.telegram.store.list_deliveries(status=status, limit=1).total
                       for status in ("preparing", "sending")):
                    return {"frozen": False, "reason": "busy"}
            except Exception:
                return {"frozen": False, "reason": "busy"}
        token = str(uuid.uuid4())
        if not ctx.manager.freeze_for_engine_update():
            return {"frozen": False, "reason": "busy"}
        ctx._engine_freeze_token = token
        return {"frozen": True, "token": token, "current": state["current"], "pending": pending}


def _unfreeze_engine(ctx: HandlerContext, payload: Dict[str, Any]) -> Dict[str, Any]:
    with ctx._engine_gate_lock:
        if not ctx._engine_freeze_token or payload.get("token") != ctx._engine_freeze_token:
            raise HandlerError(ErrorCode.INVALID_PARAMS, "切换状态已失效，请重试", retryable=True)
        ctx.manager.unfreeze_engine_update()
        ctx._engine_freeze_token = None
        return {"ok": True}
