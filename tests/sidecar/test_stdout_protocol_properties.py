"""Protocol stdout properties (INV-4): service mode emits JSON lines only."""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path

from src.sidecar.protocol import PROTOCOL_VERSION

REPO = Path(__file__).resolve().parents[2]
READ_TIMEOUT_S = 30


def _python() -> str:
    unix = REPO / "venv" / "bin" / "python"
    win = REPO / "venv" / "Scripts" / "python.exe"
    if unix.exists():
        return str(unix)
    if win.exists():
        return str(win)
    return str(Path(sys.executable))


def _ts() -> str:
    return datetime.now(timezone.utc).isoformat()


def _drain_stderr(proc: subprocess.Popen[str]) -> list[str]:
    chunks: list[str] = []

    def _reader() -> None:
        if proc.stderr is None:
            return
        chunks.append(proc.stderr.read())

    thread = threading.Thread(target=_reader, daemon=True)
    thread.start()
    return chunks


def _readline_timeout(stream, timeout_s: float = READ_TIMEOUT_S) -> str:
    result: queue.Queue[str] = queue.Queue(maxsize=1)

    def _reader() -> None:
        result.put(stream.readline())

    thread = threading.Thread(target=_reader, daemon=True)
    thread.start()
    try:
        return result.get(timeout=timeout_s)
    except queue.Empty as exc:
        raise TimeoutError(f"stdout readline exceeded {timeout_s}s") from exc


def test_service_mode_stdout_lines_are_json_objects_only(tmp_path):
    env = os.environ.copy()
    env["DOWNANY_DATA_DIR"] = str(tmp_path / "data")
    env["PYTHONUNBUFFERED"] = "1"
    proc = subprocess.Popen(
        [_python(), "-m", "src.sidecar"],
        cwd=str(REPO),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        bufsize=1,
    )
    assert proc.stdin is not None and proc.stdout is not None
    stderr_chunks = _drain_stderr(proc)
    try:
        hello_line = _readline_timeout(proc.stdout)
        hello = json.loads(hello_line)
        assert hello["type"] == "hello"
        assert "\n" not in hello_line.strip()

        proc.stdin.write(
            json.dumps(
                {
                    "protocolVersion": PROTOCOL_VERSION,
                    "type": "hello",
                    "payload": {"app": "test", "appVersion": "0"},
                    "timestamp": _ts(),
                },
                ensure_ascii=False,
            )
            + "\n"
        )
        proc.stdin.flush()

        def request(req_id: str, method: str, payload: dict) -> dict:
            proc.stdin.write(
                json.dumps(
                    {
                        "protocolVersion": PROTOCOL_VERSION,
                        "type": "request",
                        "id": req_id,
                        "method": method,
                        "payload": payload,
                        "timestamp": _ts(),
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )
            proc.stdin.flush()
            while True:
                line = _readline_timeout(proc.stdout)
                assert line, "stdout ended"
                msg = json.loads(line)
                if msg.get("type") == "event":
                    continue
                return msg

        ping = request("1", "app.ping", {})
        assert ping["payload"]["ok"] is True
        bye = request("2", "app.shutdown", {})
        assert bye["payload"]["ok"] is True
        assert proc.wait(timeout=10) == 0

        leftover = proc.stdout.read()
        for line in leftover.splitlines():
            if not line.strip():
                continue
            json.loads(line)

        stderr_text = "".join(stderr_chunks)
        # Startup banner is allowed on stderr, not stdout.
        assert "Sidecar 启动" in stderr_text or stderr_text == ""
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_non_hello_first_line_exits_before_serving(tmp_path):
    env = os.environ.copy()
    env["DOWNANY_DATA_DIR"] = str(tmp_path / "data")
    env["PYTHONUNBUFFERED"] = "1"
    proc = subprocess.Popen(
        [_python(), "-m", "src.sidecar"],
        cwd=str(REPO),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        bufsize=1,
    )
    assert proc.stdin is not None and proc.stdout is not None
    _drain_stderr(proc)
    try:
        hello_line = _readline_timeout(proc.stdout)
        json.loads(hello_line)
        # Business request as the peer's first line (illegal).
        proc.stdin.write(
            json.dumps(
                {
                    "protocolVersion": PROTOCOL_VERSION,
                    "type": "request",
                    "id": "x",
                    "method": "app.ping",
                    "payload": {},
                    "timestamp": _ts(),
                }
            )
            + "\n"
        )
        proc.stdin.flush()
        code = proc.wait(timeout=15)
        assert code != 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
