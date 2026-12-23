"""Harness 运行器：下载 → 后处理步骤，逐步原子持久化 manifest.json 并支持幂等重跑。"""
from __future__ import annotations

import re
import threading
import time
import uuid
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Mapping, Optional, Sequence

from src.cli.manager import build_manager
from src.core.download_task import DownloadTask, TaskStatus, VideoInfo
from src.core.platform_detector import PlatformDetector
from src.core.quality import normalize_quality
from src.harness.models import (
    Artifact,
    PipelineStatus,
    RunManifest,
    StepResult,
    StepSpec,
    StepStatus,
    utc_now_iso,
)
from src.harness.processors import (
    MediaTools,
    ProcessorRegistry,
    StepContext,
    build_default_registry,
    classify_path,
)
from src.sidecar.handlers import _normalize_inbound_url
from src.sidecar.paths import AppPaths

MANIFEST_NAME = "manifest.json"
RUN_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
PARTIAL_SUFFIXES = (".part", ".ytdl", ".tmp", ".temp")
REUSABLE_STATUSES = (StepStatus.COMPLETED, StepStatus.SKIPPED)
CANCELLED_ERROR = "CANCELLED: 用户取消"


@dataclass(frozen=True)
class DownloadRequest:
    url: str
    output_dir: str
    quality: Optional[str] = None
    audio_only: bool = False
    download_subtitles: bool = False


class DownloadFailed(Exception):
    def __init__(self, error_code: str, message: str):
        super().__init__(message)
        self.error_code = error_code
        self.message = message


Downloader = Callable[[DownloadRequest], Sequence[str]]
ManifestListener = Callable[[RunManifest], None]


@dataclass(frozen=True)
class _RunHooks:
    cancel_event: Optional[threading.Event] = None
    on_update: Optional[ManifestListener] = None

    def cancelled(self) -> bool:
        return self.cancel_event is not None and self.cancel_event.is_set()


class DownanyDownloader:
    """以 Downany DownloadManager 下载单个 URL 到 request.output_dir，返回落盘文件路径。"""

    def __init__(self, paths: Optional[AppPaths] = None, poll_interval_sec: float = 0.5):
        self._paths = paths
        self._poll_interval_sec = poll_interval_sec

    def __call__(self, request: DownloadRequest) -> list[str]:
        url = _normalize_inbound_url(request.url)
        if not url:
            raise DownloadFailed("INVALID_URL", f"无效 URL：{request.url}")
        output_dir = Path(request.output_dir)
        output_dir.mkdir(parents=True, exist_ok=True)
        paths = (self._paths or AppPaths.default()).ensure()
        manager, config = build_manager(paths)
        try:
            options = config.build_download_options(output_path=str(output_dir))
            if request.quality:
                options.quality = normalize_quality(request.quality)
            if request.audio_only:
                options.audio_only = True
            if request.download_subtitles:
                options.download_subtitles = True
            task = DownloadTask(
                video_info=VideoInfo(url=url, title="未命名视频", platform=PlatformDetector.detect_with_context(url)),
                options=options,
            )
            manager.add_task(task)
            while True:
                current = manager.get_task(task.id)
                if current is None:
                    raise DownloadFailed("DOWNLOAD_FAILED", "下载任务已被移除")
                if current.status == TaskStatus.COMPLETED:
                    return _collect_downloaded_files(current.file_path, output_dir)
                if current.status in (TaskStatus.FAILED, TaskStatus.CANCELLED):
                    raise DownloadFailed(
                        current.error_code or "DOWNLOAD_FAILED",
                        current.error_message or current.status.value,
                    )
                time.sleep(self._poll_interval_sec)
        finally:
            manager.stop()


def _collect_downloaded_files(primary: str, output_dir: Path) -> list[str]:
    files: list[str] = []
    if primary and Path(primary).is_file():
        files.append(str(Path(primary).resolve()))
    for candidate in sorted(output_dir.rglob("*")):
        resolved = str(candidate.resolve())
        if candidate.is_file() and resolved not in files and not candidate.name.endswith(PARTIAL_SUFFIXES):
            files.append(resolved)
    return files


def new_run_id() -> str:
    return f"{datetime.now().strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}"


def run_dir_for(work_dir: str | Path, run_id: str) -> Path:
    if not RUN_ID_PATTERN.match(run_id) or ".." in run_id:
        raise ValueError(f"非法 run_id：{run_id!r}（仅允许字母、数字、. _ -）")
    return Path(work_dir).expanduser().resolve() / run_id


def load_run(work_dir: str | Path, run_id: str) -> RunManifest:
    path = run_dir_for(work_dir, run_id) / MANIFEST_NAME
    if not path.is_file():
        raise FileNotFoundError(f"未找到运行记录：{path}")
    return RunManifest.load(path)


def _load_previous(run_dir: Path) -> Optional[RunManifest]:
    path = run_dir / MANIFEST_NAME
    if not path.is_file():
        return None
    try:
        return RunManifest.load(path)
    except (OSError, ValueError, KeyError):
        return None


def _source_paths(manifest: RunManifest) -> list[str]:
    return [artifact.path for artifact in manifest.source_artifacts]


class HarnessRunner:
    def __init__(
        self,
        registry: Optional[ProcessorRegistry] = None,
        downloader: Optional[Downloader] = None,
        tools: Optional[MediaTools] = None,
    ):
        self.registry = registry or build_default_registry()
        self._downloader: Downloader = downloader or DownanyDownloader()
        self._tools = tools

    @property
    def tools(self) -> MediaTools:
        if self._tools is None:
            self._tools = MediaTools.resolve()
        return self._tools

    def run_post_process(
        self,
        input_path: str,
        steps: list[StepSpec],
        work_dir: str,
        run_id: Optional[str] = None,
        *,
        source_metadata: Optional[Mapping[str, Any]] = None,
        cancel_event: Optional[threading.Event] = None,
        on_update: Optional[ManifestListener] = None,
    ) -> RunManifest:
        self._validate(steps)
        hooks = _RunHooks(cancel_event, on_update)
        manifest, previous = self._start(work_dir, run_id, source_url=None, hooks=hooks)
        source = Path(input_path).expanduser().resolve()
        if not source.is_file():
            return self._fail(manifest, f"INPUT_NOT_FOUND: 输入文件不存在：{source}", hooks)
        metadata = {**dict(source_metadata or {}), "size_bytes": source.stat().st_size}
        manifest.source_artifacts = [Artifact(classify_path(source), str(source), "source", metadata)]
        return self._process(manifest, steps, previous, hooks)

    def run_download_and_process(
        self,
        url: str,
        steps: list[StepSpec],
        work_dir: str,
        quality: Optional[str] = None,
        audio_only: bool = False,
        download_subtitles: bool = False,
        run_id: Optional[str] = None,
        *,
        cancel_event: Optional[threading.Event] = None,
        on_update: Optional[ManifestListener] = None,
    ) -> RunManifest:
        self._validate(steps)
        hooks = _RunHooks(cancel_event, on_update)
        manifest, previous = self._start(work_dir, run_id, source_url=url, hooks=hooks)
        if (
            previous is not None
            and previous.source_url == url
            and previous.source_artifacts
            and all(artifact.exists() for artifact in previous.source_artifacts)
        ):
            manifest.source_artifacts = list(previous.source_artifacts)
            return self._process(manifest, steps, previous, hooks)

        manifest.status = PipelineStatus.DOWNLOADING
        self._save(manifest, hooks)
        request = DownloadRequest(
            url=url,
            output_dir=str(Path(manifest.work_dir) / "download"),
            quality=quality,
            audio_only=audio_only,
            download_subtitles=download_subtitles,
        )
        try:
            files = list(self._downloader(request))
        except DownloadFailed as exc:
            return self._fail(manifest, f"{exc.error_code}: {exc.message}", hooks)
        except Exception as exc:  # noqa: BLE001 — 下载器异常须落盘为失败状态而非留在 DOWNLOADING
            return self._fail(manifest, f"DOWNLOAD_FAILED: {exc}", hooks)
        existing = [Path(f).resolve() for f in files if Path(f).is_file()]
        if not existing:
            return self._fail(manifest, "DOWNLOAD_FAILED: 下载器未返回存在的文件", hooks)
        manifest.source_artifacts = [
            Artifact(classify_path(path), str(path), "download", {"size_bytes": path.stat().st_size, "url": url})
            for path in existing
        ]
        return self._process(manifest, steps, previous, hooks)

    def _validate(self, steps: list[StepSpec]) -> None:
        for spec in steps:
            self.registry.get(spec.name)

    def _start(
        self, work_dir: str, run_id: Optional[str], source_url: Optional[str], hooks: _RunHooks
    ) -> tuple[RunManifest, Optional[RunManifest]]:
        resolved_id = run_id or new_run_id()
        run_dir = run_dir_for(work_dir, resolved_id)
        run_dir.mkdir(parents=True, exist_ok=True)
        previous = _load_previous(run_dir)
        manifest = RunManifest(
            run_id=resolved_id,
            source_url=source_url,
            status=PipelineStatus.PENDING,
            work_dir=str(run_dir),
            created_at=previous.created_at if previous else utc_now_iso(),
        )
        self._save(manifest, hooks)
        return manifest, previous

    @staticmethod
    def _manifest_path(manifest: RunManifest) -> Path:
        return Path(manifest.work_dir) / MANIFEST_NAME

    def _save(self, manifest: RunManifest, hooks: _RunHooks) -> None:
        manifest.save_atomic(self._manifest_path(manifest))
        if hooks.on_update is not None:
            hooks.on_update(manifest)

    def _fail(self, manifest: RunManifest, error: str, hooks: _RunHooks) -> RunManifest:
        manifest.status = PipelineStatus.FAILED
        manifest.error = error
        self._save(manifest, hooks)
        return manifest

    def _process(
        self,
        manifest: RunManifest,
        steps: list[StepSpec],
        previous: Optional[RunManifest],
        hooks: _RunHooks,
    ) -> RunManifest:
        reusable: list[StepResult] = []
        if previous is not None and _source_paths(previous) == _source_paths(manifest):
            reusable = [r for r in previous.step_results if r.status in REUSABLE_STATUSES]
        manifest.status = PipelineStatus.POST_PROCESSING
        self._save(manifest, hooks)

        for spec in steps:
            if hooks.cancelled():
                return self._fail(manifest, CANCELLED_ERROR, hooks)
            key = spec.effective_key
            prior = next(
                (
                    r for r in reusable
                    if r.step_name == spec.name and r.idempotency_key == key and r.produced_files_exist()
                ),
                None,
            )
            if prior is not None:
                result = replace(prior, status=StepStatus.SKIPPED, duration_ms=0, message=f"复用已完成结果：{prior.message}")
                manifest.step_results.append(result)
                self._save(manifest, hooks)
                continue

            processor = self.registry.get(spec.name)
            manifest.step_results.append(
                StepResult(step_name=spec.name, domain=processor.domain, status=StepStatus.RUNNING, idempotency_key=key)
            )
            self._save(manifest, hooks)
            started = time.monotonic()
            ctx = StepContext(step_name=spec.name, params=dict(spec.params), manifest=manifest, tools=self.tools)
            try:
                result = processor.run(ctx)
            except Exception as exc:  # noqa: BLE001 — 处理器未预期异常须落盘为 FAILED
                result = StepResult(
                    step_name=spec.name,
                    domain=processor.domain,
                    status=StepStatus.FAILED,
                    message=str(exc),
                    error_code="INTERNAL_ERROR",
                )
            result = replace(result, duration_ms=int((time.monotonic() - started) * 1000), idempotency_key=key)
            manifest.step_results[-1] = result
            self._save(manifest, hooks)
            if result.status == StepStatus.FAILED:
                return self._fail(manifest, f"{spec.name}: {result.error_code}: {result.message}", hooks)

        manifest.status = PipelineStatus.COMPLETED
        manifest.error = None
        self._save(manifest, hooks)
        return manifest
