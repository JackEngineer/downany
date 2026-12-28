import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from src.harness import processors as processors_module
from src.harness.mcp_server import McpServer
from src.harness.models import (
    ArtifactKind,
    PipelineStatus,
    RunManifest,
    StepSpec,
    StepStatus,
)
from src.harness.runner import DownloadRequest, HarnessRunner

PROJECT_ROOT = Path(__file__).resolve().parents[2]
FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")

pytestmark = pytest.mark.skipif(not (FFMPEG and FFPROBE), reason="需要 ffmpeg/ffprobe")

PIPELINE_STEPS = [
    StepSpec("probe_media"),
    StepSpec("extract_audio", {"format": "mp3", "bitrate": "128k"}),
    StepSpec("extract_keyframes", {"interval_sec": 0.5, "max_frames": 3}),
    StepSpec("summarize_content"),
    StepSpec("organize_output"),
]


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


def _statuses(manifest: RunManifest) -> list[StepStatus]:
    return [result.status for result in manifest.step_results]


def test_post_process_pipeline_end_to_end_and_idempotent_rerun(sample_mp4: Path, tmp_path: Path):
    runner = HarnessRunner()
    work = tmp_path / "runs"

    manifest = runner.run_post_process(str(sample_mp4), PIPELINE_STEPS, str(work), run_id="r1")

    assert manifest.status == PipelineStatus.COMPLETED, manifest.error
    assert _statuses(manifest) == [StepStatus.COMPLETED] * 5
    by_name = {result.step_name: result for result in manifest.step_results}

    probe = by_name["probe_media"].produced[0]
    assert probe.kind == ArtifactKind.MANIFEST
    assert Path(probe.path) == work / "r1" / "probe.json"
    assert 1.5 < probe.metadata["duration_sec"] < 2.5
    assert {s["codec_type"] for s in probe.metadata["streams"]} == {"video", "audio"}

    audio = by_name["extract_audio"].produced[0]
    assert audio.kind == ArtifactKind.AUDIO and Path(audio.path).stat().st_size > 0

    frames = by_name["extract_keyframes"].produced
    assert 1 <= len(frames) <= 3
    assert all(f.kind == ArtifactKind.KEYFRAME and Path(f.path).is_file() for f in frames)

    summary = Path(by_name["summarize_content"].produced[0].path)
    text = summary.read_text(encoding="utf-8")
    assert "## 媒体信息" in text and "h264" in text and "frame_001.jpg" in text

    organized = {a.kind: a for a in by_name["organize_output"].produced}
    index = json.loads(Path(organized[ArtifactKind.MANIFEST].path).read_text(encoding="utf-8"))
    kinds = {entry["kind"] for entry in index["files"]}
    assert {"video", "audio", "keyframe", "summary", "manifest"} <= kinds
    assert all(Path(entry["path"]).is_file() for entry in index["files"])

    on_disk = RunManifest.load(work / "r1" / "manifest.json")
    assert on_disk.to_dict() == manifest.to_dict()

    audio_mtime = Path(audio.path).stat().st_mtime_ns
    rerun = runner.run_post_process(str(sample_mp4), PIPELINE_STEPS, str(work), run_id="r1")
    assert rerun.status == PipelineStatus.COMPLETED
    assert _statuses(rerun) == [StepStatus.SKIPPED] * 5
    assert rerun.step_results[1].produced == by_name["extract_audio"].produced
    assert Path(audio.path).stat().st_mtime_ns == audio_mtime
    assert rerun.created_at == manifest.created_at

    Path(audio.path).unlink()
    changed = PIPELINE_STEPS[:2] + [StepSpec("extract_keyframes", {"interval_sec": 1, "max_frames": 2})]
    third = runner.run_post_process(str(sample_mp4), changed, str(work), run_id="r1")
    assert _statuses(third) == [StepStatus.SKIPPED, StepStatus.COMPLETED, StepStatus.COMPLETED]
    assert Path(audio.path).is_file()


def test_organize_output_never_overwrites_foreign_files(sample_mp4: Path, tmp_path: Path):
    target = tmp_path / "deliver"
    (target / "video").mkdir(parents=True)
    foreign = target / "video" / "sample.mp4"
    foreign.write_bytes(b"not the same video")

    manifest = HarnessRunner().run_post_process(
        str(sample_mp4), [StepSpec("organize_output", {"target_dir": str(target)})], str(tmp_path / "runs")
    )

    assert manifest.status == PipelineStatus.COMPLETED
    assert foreign.read_bytes() == b"not the same video"
    assert (target / "video" / "sample-1.mp4").read_bytes() == sample_mp4.read_bytes()


def test_download_and_process_with_fake_downloader(sample_mp4: Path, tmp_path: Path):
    calls: list[DownloadRequest] = []

    def fake_downloader(request: DownloadRequest) -> list[str]:
        calls.append(request)
        out = Path(request.output_dir)
        out.mkdir(parents=True, exist_ok=True)
        target = out / "downloaded.mp4"
        shutil.copy2(sample_mp4, target)
        return [str(target)]

    runner = HarnessRunner(downloader=fake_downloader)
    url = "https://example.com/watch?v=abc"
    steps = [StepSpec("probe_media"), StepSpec("clip_video", {"start_sec": 0.5, "duration_sec": 1, "reencode": True})]

    manifest = runner.run_download_and_process(
        url, steps, str(tmp_path / "runs"), quality="720p", audio_only=False, download_subtitles=True, run_id="dl"
    )

    assert manifest.status == PipelineStatus.COMPLETED, manifest.error
    assert manifest.source_url == url
    assert calls[0].quality == "720p" and calls[0].download_subtitles is True
    assert Path(calls[0].output_dir) == tmp_path / "runs" / "dl" / "download"
    assert [a.kind for a in manifest.source_artifacts] == [ArtifactKind.VIDEO]
    assert manifest.source_artifacts[0].producer == "download"
    clip = manifest.step_results[1].produced[0]
    assert clip.kind == ArtifactKind.VIDEO and Path(clip.path).is_file()

    rerun = runner.run_download_and_process(url, steps, str(tmp_path / "runs"), run_id="dl")
    assert len(calls) == 1
    assert _statuses(rerun) == [StepStatus.SKIPPED, StepStatus.SKIPPED]


def test_download_failure_is_persisted(tmp_path: Path):
    def broken_downloader(_request: DownloadRequest) -> list[str]:
        raise RuntimeError("network down")

    manifest = HarnessRunner(downloader=broken_downloader).run_download_and_process(
        "https://example.com/v", [StepSpec("probe_media")], str(tmp_path), run_id="bad"
    )

    assert manifest.status == PipelineStatus.FAILED
    assert manifest.error == "DOWNLOAD_FAILED: network down"
    assert RunManifest.load(tmp_path / "bad" / "manifest.json").status == PipelineStatus.FAILED


def test_transcribe_whisper_reports_missing_tool(sample_mp4: Path, tmp_path: Path, monkeypatch):
    real_which = shutil.which
    monkeypatch.setattr(
        processors_module.shutil,
        "which",
        lambda name, *a, **kw: None if name in ("whisper", "whisper-cli") else real_which(name, *a, **kw),
    )

    manifest = HarnessRunner().run_post_process(
        str(sample_mp4), [StepSpec("transcribe_whisper"), StepSpec("summarize_content")], str(tmp_path), run_id="asr"
    )

    assert manifest.status == PipelineStatus.FAILED
    assert len(manifest.step_results) == 1
    result = manifest.step_results[0]
    assert result.status == StepStatus.FAILED
    assert result.error_code == "TOOL_NOT_INSTALLED"
    assert "openai-whisper" in result.message and result.produced == ()
    assert "TOOL_NOT_INSTALLED" in (manifest.error or "")


def _call(server: McpServer, request_id: int, name: str, arguments: dict) -> dict:
    response = server.handle(
        {"jsonrpc": "2.0", "id": request_id, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
    )
    assert response is not None and response["id"] == request_id
    return response["result"]


def test_mcp_server_round_trip_in_process(sample_mp4: Path, tmp_path: Path):
    server = McpServer(HarnessRunner())

    init = server.handle(
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}}}
    )
    assert init["result"]["protocolVersion"] == "2025-03-26"
    assert "tools" in init["result"]["capabilities"]
    assert server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None

    tools = server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})["result"]["tools"]
    assert {t["name"] for t in tools} == {
        "list_processors", "download_video", "run_post_process", "download_and_process", "get_run_status",
    }

    listed = _call(server, 3, "list_processors", {})
    assert listed["isError"] is False
    assert "transcribe_whisper" in {p["name"] for p in listed["structuredContent"]["processors"]}

    work = str(tmp_path / "mcp")
    processed = _call(
        server, 4, "run_post_process",
        {"input_path": str(sample_mp4), "work_dir": work, "run_id": "m1",
         "steps": [{"name": "probe_media"}, {"name": "extract_audio", "params": {"format": "m4a"}}]},
    )
    assert processed["isError"] is False
    assert processed["structuredContent"]["status"] == "completed"
    assert json.loads(processed["content"][0]["text"])["run_id"] == "m1"

    status = _call(server, 5, "get_run_status", {"run_id": "m1", "work_dir": work})
    assert status["structuredContent"]["step_results"][1]["produced"][0]["kind"] == "audio"

    missing = _call(server, 6, "get_run_status", {"run_id": "nope", "work_dir": work})
    assert missing["isError"] is True

    unknown = _call(server, 7, "run_post_process", {"input_path": str(sample_mp4), "work_dir": work, "steps": [{"name": "nope"}]})
    assert unknown["isError"] is True and "未知处理器" in unknown["structuredContent"]["error"]

    bad = server.handle({"jsonrpc": "2.0", "id": 8, "method": "resources/list"})
    assert bad["error"]["code"] == -32601


def _harness_env(tmp_path: Path) -> dict[str, str]:
    env = dict(os.environ)
    env["DOWNANY_DATA_DIR"] = str(tmp_path / "data")
    env["PYTHONPATH"] = str(PROJECT_ROOT)
    return env


def test_mcp_server_stdio_newline_and_content_length(sample_mp4: Path, tmp_path: Path):
    work = str(tmp_path / "stdio")
    requests = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "run_post_process", "arguments": {
            "input_path": str(sample_mp4), "work_dir": work, "run_id": "s1", "steps": [{"name": "probe_media"}]}}},
        {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "get_run_status", "arguments": {
            "run_id": "s1", "work_dir": work}}},
    ]
    stdin = "".join(json.dumps(r) + "\n" for r in requests)
    proc = subprocess.run(
        [sys.executable, "-m", "src.cli", "harness", "mcp"],
        input=stdin.encode("utf-8"), capture_output=True, cwd=PROJECT_ROOT, env=_harness_env(tmp_path), timeout=120,
    )
    assert proc.returncode == 0, proc.stderr.decode()
    responses = [json.loads(line) for line in proc.stdout.decode("utf-8").splitlines()]
    assert [r["id"] for r in responses] == [1, 2, 3, 4]
    assert responses[2]["result"]["structuredContent"]["status"] == "completed"
    assert responses[3]["result"]["structuredContent"]["step_results"][0]["status"] == "completed"

    body = json.dumps({"jsonrpc": "2.0", "id": 9, "method": "tools/list"}).encode("utf-8")
    framed = b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body
    proc = subprocess.run(
        [sys.executable, "-m", "src.cli", "harness", "mcp"],
        input=framed, capture_output=True, cwd=PROJECT_ROOT, env=_harness_env(tmp_path), timeout=60,
    )
    header, _, payload = proc.stdout.partition(b"\r\n\r\n")
    assert header.startswith(b"Content-Length: ")
    assert int(header.split(b":")[1]) == len(payload)
    assert json.loads(payload)["id"] == 9


def test_cli_processors_and_process_end_to_end(sample_mp4: Path, tmp_path: Path):
    env = _harness_env(tmp_path)
    listed = subprocess.run(
        [sys.executable, "-m", "src.cli", "harness", "processors", "--json"],
        capture_output=True, text=True, cwd=PROJECT_ROOT, env=env, timeout=60,
    )
    assert listed.returncode == 0, listed.stderr
    names = [p["name"] for p in json.loads(listed.stdout)["processors"]]
    assert names == [
        "probe_media", "extract_audio", "clip_video", "extract_keyframes",
        "transcribe_whisper", "summarize_content", "organize_output",
    ]

    work = tmp_path / "cli"
    processed = subprocess.run(
        [sys.executable, "-m", "src.cli", "harness", "process", str(sample_mp4),
         "--step", "probe_media", "--step", "extract_audio:format=mp3,bitrate=96k",
         "--work-dir", str(work), "--run-id", "c1", "--json"],
        capture_output=True, text=True, cwd=PROJECT_ROOT, env=env, timeout=120,
    )
    assert processed.returncode == 0, processed.stderr
    manifest = json.loads(processed.stdout)
    assert manifest["status"] == "completed"
    assert [r["status"] for r in manifest["step_results"]] == ["completed", "completed"]
    audio = manifest["step_results"][1]["produced"][0]
    assert audio["metadata"]["bitrate"] == "96k" and Path(audio["path"]).is_file()

    status = subprocess.run(
        [sys.executable, "-m", "src.cli", "harness", "status", "c1", "--work-dir", str(work), "--json"],
        capture_output=True, text=True, cwd=PROJECT_ROOT, env=env, timeout=60,
    )
    assert status.returncode == 0, status.stderr
    assert json.loads(status.stdout) == manifest

    unknown = subprocess.run(
        [sys.executable, "-m", "src.cli", "harness", "process", str(sample_mp4), "--step", "nope", "--work-dir", str(work)],
        capture_output=True, text=True, cwd=PROJECT_ROOT, env=env, timeout=60,
    )
    assert unknown.returncode == 2 and "未知处理器" in unknown.stderr
