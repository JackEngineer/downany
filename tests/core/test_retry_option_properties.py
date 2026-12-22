"""Property checks that retry keeps task-owned download options (INV-3 / fix aece756)."""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime
from unittest.mock import MagicMock

import pytest

from src.core.download_manager import DownloadManager
from src.core.download_task import DownloadOptions, DownloadTask, TaskStatus, VideoInfo
from src.core.task_actions import TaskAction, TaskActionOutcome
from src.data.queue_store import QueueStore


def _manager(tmp_path):
    store = QueueStore(str(tmp_path / "queue.db"))
    config = MagicMock()
    config.get_concurrent_downloads.return_value = 1
    config.build_download_options.return_value = DownloadOptions(
        proxy="http://127.0.0.1:9000",
        cookies_from_browser="firefox",
        speed_limit=524288,
        concurrent_fragments=16,
        quality="best",
        output_path=str(tmp_path / "global-out"),
        postprocessing="none",
    )
    return (
        DownloadManager(config=config, db=MagicMock(), queue_store=store),
        store,
        config,
    )


def _task(tmp_path, status: TaskStatus, **option_fields) -> DownloadTask:
    opts = DownloadOptions(
        output_path=str(tmp_path / "task-out"),
        quality="720p",
        format_id="chosen",
        audio_only=True,
        postprocessing="mp3",
        http_headers={"Referer": "https://example.com/"},
        cookiefile="per-task-cookies.txt",
        proxy="old",
        cookies_from_browser="old",
        speed_limit=10,
        concurrent_fragments=4,
    )
    opts = replace(opts, **option_fields)
    return DownloadTask(
        id="task-retry-prop",
        video_info=VideoInfo(url="https://example.com/v"),
        status=status,
        options=opts,
        created_at=datetime(2026, 1, 1),
    )


@pytest.mark.parametrize("status", [TaskStatus.FAILED, TaskStatus.CANCELLED])
@pytest.mark.parametrize(
    "quality,postprocessing,audio_only,format_id",
    [
        ("best", "none", False, None),
        ("1080p", "mp4", False, "fmt-1"),
        ("720p", "mp3", True, "audio"),
        ("360p", "none", False, "x"),
    ],
)
def test_retry_keeps_task_owned_options_across_quality_matrix(
    tmp_path, status, quality, postprocessing, audio_only, format_id
):
    manager, store, config = _manager(tmp_path)
    out = str(tmp_path / f"out-{quality}-{postprocessing}")
    task = _task(
        tmp_path,
        status,
        quality=quality,
        postprocessing=postprocessing,
        audio_only=audio_only,
        format_id=format_id,
        output_path=out,
    )
    manager.tasks[task.id] = task
    store.upsert_task(task)

    result = manager.apply_task_action(task.id, TaskAction.RETRY)
    assert result.outcome is TaskActionOutcome.APPLIED

    # Recovery settings refresh from current config.
    assert task.options.proxy == "http://127.0.0.1:9000"
    assert task.options.cookies_from_browser == "firefox"
    assert task.options.speed_limit == 524288
    assert task.options.concurrent_fragments == 16

    # Task-owned options stay put (bug aece756 / INV-3).
    assert task.options.quality == quality
    assert task.options.postprocessing == postprocessing
    assert task.options.audio_only is audio_only
    assert task.options.format_id == format_id
    assert task.options.output_path == out
    assert task.options.http_headers == {"Referer": "https://example.com/"}
    assert task.options.cookiefile == "per-task-cookies.txt"
    global_quality = config.build_download_options.return_value.quality
    if quality != global_quality:
        assert task.options.quality != global_quality
    assert config.build_download_options.called
