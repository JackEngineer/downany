"""harness.* 协议方法：处理器列表、任务后处理运行、查询、取消与自动运行。"""
import shutil
import subprocess
import time
from pathlib import Path

import pytest

from src.core.download_manager import DownloadManager
from src.core.download_task import DownloadTask, TaskStatus, VideoInfo
from src.data.database import HistoryDB
from src.data.json_config import JsonConfig
from src.data.queue_store import QueueStore
from src.sidecar.handlers import _ENGINE_FROZEN_ALLOWED, HandlerContext, HandlerError, dispatch
from src.sidecar.harness_service import HarnessService
from src.sidecar.paths import AppPaths
from src.sidecar.protocol import ErrorCode, EventName, Method

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")
needs_ffmpeg = pytest.mark.skipif(not (FFMPEG and FFPROBE), reason="需要 ffmpeg/ffprobe")


def _ctx(tmp_path: Path):
    HistoryDB._instance = None
    paths = AppPaths(data_dir=tmp_path / "data", log_dir=tmp_path / "logs").ensure()
    cfg = JsonConfig(str(paths.config_path))
    cfg.set_download_dir(str(tmp_path / "downloads"))
    db = HistoryDB(db_path=str(paths.history_db_path))
    manager = DownloadManager(config=cfg, db=db, queue_store=QueueStore(str(paths.history_db_path)))
    events: list = []
    harness = HarnessService(paths, cfg)
    harness.set_event_emitter(lambda name, payload: events.append((name, payload)))
    ctx = HandlerContext(
        config=cfg,
        db=db,
        manager=manager,
        emit_event=lambda name, payload: events.append((name, payload)),
        paths=paths,
        harness=harness,
    )
    return ctx, events


@pytest.fixture
def sample_mp4(tmp_path: Path) -> Path:
    out = tmp_path / "sample.mp4"
    subprocess.run(
        [
            FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "smptebars=size=320x240:rate=25:duration=2",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
            str(out),
        ],
        check=True,
        capture_output=True,
    )
    return out


def _add_task(ctx, *, status=TaskStatus.COMPLETED, file_path="") -> DownloadTask:
    task = DownloadTask(
        video_info=VideoInfo(url="https://example.com/v", title="成品"),
        status=status,
    )
    task.file_path = file_path
    ctx.manager.add_task(task)
    return task


def _wait_finished(ctx, run_id: str, timeout: float = 60.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        run = dispatch(ctx, Method.HARNESS_GET_RUN.value, {"runId": run_id})
        if run["status"] in ("completed", "failed") and not run["active"]:
            return run
        time.sleep(0.05)
    raise AssertionError(f"后处理未在 {timeout}s 内结束")


def test_list_processors_matches_cli_shape(tmp_path):
    ctx, _ = _ctx(tmp_path)
    processors = dispatch(ctx, Method.HARNESS_LIST_PROCESSORS.value, {})["processors"]
    assert [p["name"] for p in processors] == [
        "probe_media", "extract_audio", "clip_video", "extract_keyframes",
        "transcribe_whisper", "summarize_content", "organize_output",
    ]
    assert set(processors[0]) == {"name", "domain", "description", "params"}


def test_run_rejects_incomplete_task_missing_file_and_unknown_step(tmp_path):
    ctx, _ = _ctx(tmp_path)
    pending = _add_task(ctx, status=TaskStatus.PENDING)
    with pytest.raises(HandlerError, match="已完成") as error:
        dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": pending.id, "steps": [{"name": "probe_media"}]})
    assert error.value.code is ErrorCode.INVALID_PARAMS

    missing = _add_task(ctx, file_path=str(tmp_path / "gone.mp4"))
    with pytest.raises(HandlerError, match="文件不存在"):
        dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": missing.id, "steps": [{"name": "probe_media"}]})

    with pytest.raises(HandlerError, match="未知处理器"):
        dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": missing.id, "steps": [{"name": "nope"}]})

    with pytest.raises(HandlerError, match="至少选择"):
        dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": missing.id})

    with pytest.raises(HandlerError, match="任务不存在"):
        dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": "missing", "steps": [{"name": "probe_media"}]})
    assert dispatch(ctx, Method.HARNESS_LIST_RUNS.value, {})["runs"] == []


@needs_ffmpeg
def test_run_completed_task_then_query_rerun_and_cancel_finished(tmp_path, sample_mp4):
    ctx, events = _ctx(tmp_path)
    task = _add_task(ctx, file_path=str(sample_mp4))
    steps = [{"name": "probe_media"}, {"name": "extract_audio", "params": {"format": "mp3"}}]

    started = dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": task.id, "steps": steps, "runId": "t1"})
    assert started == {"runId": "t1", "status": "pending"}
    run = _wait_finished(ctx, "t1")

    assert run["status"] == "completed", run["error"]
    assert run["task_id"] == task.id
    assert run["source_artifacts"][0]["metadata"]["task_id"] == task.id
    assert [r["status"] for r in run["step_results"]] == ["completed", "completed"]
    assert Path(run["work_dir"]) == tmp_path / "data" / "harness-runs" / "t1"
    updates = [p for name, p in events if name == EventName.HARNESS_UPDATED.value]
    assert updates and all(p["runId"] == "t1" and p["taskId"] == task.id for p in updates)
    assert updates[-1]["status"] == "completed"

    listed = dispatch(ctx, Method.HARNESS_LIST_RUNS.value, {"taskId": task.id})["runs"]
    assert [r["run_id"] for r in listed] == ["t1"]
    assert dispatch(ctx, Method.HARNESS_LIST_RUNS.value, {"taskId": "other"})["runs"] == []

    assert dispatch(ctx, Method.HARNESS_CANCEL_RUN.value, {"runId": "t1"}) == {"cancelled": False}

    dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": task.id, "steps": steps, "runId": "t1"})
    rerun = _wait_finished(ctx, "t1")
    assert [r["status"] for r in rerun["step_results"]] == ["skipped", "skipped"]

    with pytest.raises(HandlerError, match="未找到") as error:
        dispatch(ctx, Method.HARNESS_GET_RUN.value, {"runId": "nope"})
    assert error.value.code is ErrorCode.INVALID_PARAMS


@needs_ffmpeg
def test_run_falls_back_to_configured_steps(tmp_path, sample_mp4):
    ctx, _ = _ctx(tmp_path)
    ctx.config.update_from_dict({"harness_steps": [{"name": "probe_media"}]})
    task = _add_task(ctx, file_path=str(sample_mp4))
    run_id = dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": task.id})["runId"]
    run = _wait_finished(ctx, run_id)
    assert [r["step_name"] for r in run["step_results"]] == ["probe_media"]


@needs_ffmpeg
def test_cancel_stops_before_next_step(tmp_path, sample_mp4):
    ctx, _ = _ctx(tmp_path)
    task = _add_task(ctx, file_path=str(sample_mp4))
    service = ctx.harness

    def cancel_after_first_step(name, payload):
        results = payload["manifest"]["step_results"]
        if results and results[-1]["status"] == "completed":
            service.cancel_run(payload["runId"])

    service.set_event_emitter(cancel_after_first_step)
    steps = [{"name": "probe_media"}, {"name": "extract_audio"}, {"name": "summarize_content"}]
    dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": task.id, "steps": steps, "runId": "c1"})
    run = _wait_finished(ctx, "c1")
    assert run["status"] == "failed"
    assert run["error"] == "CANCELLED: 用户取消"
    assert [r["step_name"] for r in run["step_results"]] == ["probe_media"]


@needs_ffmpeg
def test_auto_run_on_output_ready_only_when_enabled(tmp_path, sample_mp4):
    ctx, _ = _ctx(tmp_path)
    task = _add_task(ctx, file_path=str(sample_mp4))
    ctx.harness.on_output_ready(task)
    assert dispatch(ctx, Method.HARNESS_LIST_RUNS.value, {"taskId": task.id})["runs"] == []

    ctx.config.update_from_dict({"harness_auto_run": True, "harness_steps": [{"name": "probe_media"}]})
    ctx.harness.on_output_ready(task)
    deadline = time.monotonic() + 30
    runs: list = []
    while time.monotonic() < deadline and not runs:
        runs = dispatch(ctx, Method.HARNESS_LIST_RUNS.value, {"taskId": task.id})["runs"]
        time.sleep(0.05)
    assert runs
    assert _wait_finished(ctx, runs[0]["run_id"])["status"] == "completed"

    ctx.config.update_from_dict({"harness_steps": [{"name": "nope"}]})
    ctx.harness.on_output_ready(task)


def test_read_and_cancel_methods_stay_available_during_engine_freeze(tmp_path):
    for method in (
        Method.HARNESS_LIST_PROCESSORS, Method.HARNESS_GET_RUN,
        Method.HARNESS_LIST_RUNS, Method.HARNESS_CANCEL_RUN,
    ):
        assert method.value in _ENGINE_FROZEN_ALLOWED
    assert Method.HARNESS_RUN.value not in _ENGINE_FROZEN_ALLOWED

    ctx, _ = _ctx(tmp_path)
    ctx._engine_freeze_token = "frozen"
    assert dispatch(ctx, Method.HARNESS_LIST_RUNS.value, {})["runs"] == []
    with pytest.raises(HandlerError, match="正在切换"):
        dispatch(ctx, Method.HARNESS_RUN.value, {"taskId": "x"})


def test_shutdown_stops_harness_and_rejects_new_runs(tmp_path):
    ctx, _ = _ctx(tmp_path)
    assert dispatch(ctx, Method.APP_SHUTDOWN.value, {}) == {"ok": True}
    task = _add_task(ctx, file_path=__file__)
    with pytest.raises(ValueError, match="正在关闭"):
        ctx.harness.run_task_post_process(task, ctx.harness.parse_steps([{"name": "probe_media"}]))


def test_harness_methods_report_missing_service(tmp_path):
    ctx, _ = _ctx(tmp_path)
    ctx.harness = None
    with pytest.raises(HandlerError) as error:
        dispatch(ctx, Method.HARNESS_LIST_PROCESSORS.value, {})
    assert error.value.code is ErrorCode.NOT_IMPLEMENTED
