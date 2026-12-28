"""Sidecar 内的下载后处理服务：对已完成任务在后台线程运行 harness 流水线。"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from src.core.download_task import DownloadTask, TaskStatus
from src.data.json_config import JsonConfig
from src.harness.models import PipelineStatus, RunManifest, StepSpec
from src.harness.processors import UnknownProcessorError
from src.harness.runner import MANIFEST_NAME, HarnessRunner, load_run, new_run_id, run_dir_for
from src.sidecar.paths import AppPaths
from src.sidecar.protocol import EventName
from src.utils.logger import setup_logger

logger = setup_logger("HarnessService")

EmitEvent = Callable[[str, Dict[str, Any]], None]
MAX_CONCURRENT_RUNS = 2
MAX_LISTED_RUNS = 100
TERMINAL_STATUSES = (PipelineStatus.COMPLETED, PipelineStatus.FAILED)


@dataclass
class _ActiveRun:
    task_id: str
    cancel: threading.Event
    thread: threading.Thread


def _task_id_of(manifest: RunManifest) -> str:
    if not manifest.source_artifacts:
        return ""
    return str(manifest.source_artifacts[0].metadata.get("task_id") or "")


class HarnessService:
    def __init__(
        self,
        paths: AppPaths,
        config: JsonConfig,
        runner: Optional[HarnessRunner] = None,
    ):
        self.config = config
        self.work_dir = paths.data_dir / "harness-runs"
        self._runner = runner or HarnessRunner()
        self._emit: EmitEvent = lambda _name, _payload: None
        self._lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(MAX_CONCURRENT_RUNS)
        self._active: Dict[str, _ActiveRun] = {}
        self._closing = False

    def set_event_emitter(self, emitter: EmitEvent) -> None:
        self._emit = emitter

    def describe_processors(self) -> List[Dict[str, Any]]:
        return self._runner.registry.describe()

    def parse_steps(self, raw: Any) -> List[StepSpec]:
        if not isinstance(raw, list) or not raw:
            raise ValueError("请至少选择一个后处理步骤")
        steps: List[StepSpec] = []
        for item in raw:
            if not isinstance(item, dict):
                raise ValueError("后处理步骤格式无效")
            spec = StepSpec.from_dict(item)
            try:
                self._runner.registry.get(spec.name)
            except UnknownProcessorError as exc:
                raise ValueError(str(exc)) from exc
            steps.append(spec)
        return steps

    def configured_steps(self) -> List[StepSpec]:
        return self.parse_steps(self.config.get_harness_steps())

    def run_task_post_process(
        self,
        task: DownloadTask,
        steps: List[StepSpec],
        run_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        if task.status != TaskStatus.COMPLETED:
            raise ValueError("只有已完成的任务可以运行后处理")
        if not task.file_path or not Path(task.file_path).is_file():
            raise ValueError("下载文件不存在，无法运行后处理")
        resolved_id = run_id or new_run_id()
        run_dir_for(self.work_dir, resolved_id)
        with self._lock:
            if self._closing:
                raise ValueError("应用正在关闭，请稍后重试")
            if resolved_id in self._active:
                raise ValueError("该后处理正在运行")
            if not self._slots.acquire(blocking=False):
                raise ValueError(f"同时最多运行 {MAX_CONCURRENT_RUNS} 个后处理，请稍后再试")
            cancel = threading.Event()
            thread = threading.Thread(
                target=self._execute,
                args=(resolved_id, task.id, task.file_path, steps, cancel),
                name=f"harness-{resolved_id}",
                daemon=True,
            )
            self._active[resolved_id] = _ActiveRun(task.id, cancel, thread)
            try:
                thread.start()
            except Exception:
                self._active.pop(resolved_id, None)
                self._slots.release()
                raise
        return {"runId": resolved_id, "status": PipelineStatus.PENDING.value}

    def _execute(
        self,
        run_id: str,
        task_id: str,
        file_path: str,
        steps: List[StepSpec],
        cancel: threading.Event,
    ) -> None:
        def on_update(manifest: RunManifest) -> None:
            try:
                self._emit(
                    EventName.HARNESS_UPDATED.value,
                    {
                        "runId": run_id,
                        "taskId": task_id,
                        "status": manifest.status.value,
                        "manifest": self._view(manifest, active=manifest.status not in TERMINAL_STATUSES),
                    },
                )
            except Exception as exc:
                logger.warning("后处理事件发送失败 %s: %s", run_id, exc)

        try:
            self._runner.run_post_process(
                file_path,
                steps,
                str(self.work_dir),
                run_id,
                source_metadata={"task_id": task_id},
                cancel_event=cancel,
                on_update=on_update,
            )
        except Exception:
            logger.exception("后处理运行失败 %s", run_id)
        finally:
            with self._lock:
                self._active.pop(run_id, None)
            self._slots.release()

    def _view(self, manifest: RunManifest, *, active: bool) -> Dict[str, Any]:
        return {**manifest.to_dict(), "task_id": _task_id_of(manifest), "active": active}

    def _is_active(self, run_id: str) -> bool:
        with self._lock:
            return run_id in self._active

    def get_run(self, run_id: str) -> Optional[Dict[str, Any]]:
        try:
            manifest = load_run(self.work_dir, run_id)
        except (FileNotFoundError, ValueError, KeyError, OSError):
            with self._lock:
                active = self._active.get(run_id)
            if active is None:
                return None
            # 线程刚启动、清单尚未落盘时，仍向调用方报告排队中的运行。
            pending = RunManifest(run_id, None, PipelineStatus.PENDING, str(run_dir_for(self.work_dir, run_id)))
            return {**pending.to_dict(), "task_id": active.task_id, "active": True}
        return self._view(manifest, active=self._is_active(run_id))

    def list_runs(self, task_id: Optional[str] = None, limit: int = 20) -> List[Dict[str, Any]]:
        limit = max(1, min(int(limit), MAX_LISTED_RUNS))
        if not self.work_dir.is_dir():
            return []
        candidates = []
        for path in self.work_dir.glob(f"*/{MANIFEST_NAME}"):
            try:
                candidates.append((path.stat().st_mtime_ns, path))
            except OSError:
                continue
        candidates.sort(key=lambda item: item[0], reverse=True)
        runs: List[Dict[str, Any]] = []
        for _mtime, path in candidates:
            try:
                manifest = RunManifest.load(path)
            except (OSError, ValueError, KeyError):
                continue
            if task_id and _task_id_of(manifest) != task_id:
                continue
            runs.append(self._view(manifest, active=self._is_active(manifest.run_id)))
            if len(runs) >= limit:
                break
        return runs

    def cancel_run(self, run_id: str) -> bool:
        with self._lock:
            active = self._active.get(run_id)
        if active is None:
            return False
        active.cancel.set()
        return True

    def shutdown(self, timeout_sec: float = 5.0) -> bool:
        with self._lock:
            self._closing = True
            runs = list(self._active.values())
        for run in runs:
            run.cancel.set()
        deadline = time.monotonic() + max(0.0, timeout_sec)
        for run in runs:
            run.thread.join(timeout=max(0.0, deadline - time.monotonic()))
        return not any(run.thread.is_alive() for run in runs)

    def on_output_ready(self, task: DownloadTask) -> None:
        try:
            if not self.config.is_harness_auto_run():
                return
            steps = self.configured_steps()
            if task.status != TaskStatus.COMPLETED or not task.file_path:
                return
            self.run_task_post_process(task, steps)
        except Exception as exc:
            logger.warning("自动后处理未启动 %s: %s", task.id, exc)
