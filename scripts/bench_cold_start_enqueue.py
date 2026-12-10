#!/usr/bin/env python3
"""Baseline harness for ambitious-hardening Unit 0 / Unit 4.

Metrics (Sidecar JSON Lines path the desktop Main already waits on):

1. cold_start_ms: process spawn → first app.ping success after hello handshake
2. enqueue_visible_ms: download.createTasks RTT until response (skip events)

UI paint and network download throughput are out of scope. Bridge HTTP lives in
Electron; this measures the Sidecar half that dominates ready-for-work.

Usage:
  ./venv/bin/python scripts/bench_cold_start_enqueue.py
  RUNS=5 ./venv/bin/python scripts/bench_cold_start_enqueue.py
"""
from __future__ import annotations

import json
import os
import statistics
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROTOCOL_VERSION = 1
RUNS = max(1, int(os.environ.get("RUNS", "5")))
OUT_JSON = Path(
    os.environ.get(
        "OUT_JSON",
        str(ROOT / "docs/superpowers/audit/bench-cold-start-enqueue-latest.json"),
    )
)


def _ts() -> str:
    return datetime.now(timezone.utc).isoformat()


def _python() -> str:
    if os.environ.get("DOWNANY_PYTHON"):
        return os.environ["DOWNANY_PYTHON"]
    local = ROOT / "venv" / "bin" / "python"
    return str(local if local.exists() else Path(sys.executable))


def _read_json_line(proc: subprocess.Popen) -> dict:
    assert proc.stdout is not None
    line = proc.stdout.readline()
    if not line:
        raise RuntimeError("stdout ended unexpectedly")
    return json.loads(line)


def _write(proc: subprocess.Popen, msg: dict) -> None:
    assert proc.stdin is not None
    proc.stdin.write(json.dumps(msg, ensure_ascii=False, separators=(",", ":")) + "\n")
    proc.stdin.flush()


def _request(proc: subprocess.Popen, req_id: str, method: str, payload: dict) -> dict:
    _write(
        proc,
        {
            "protocolVersion": PROTOCOL_VERSION,
            "type": "request",
            "id": req_id,
            "method": method,
            "payload": payload,
            "timestamp": _ts(),
        },
    )
    while True:
        msg = _read_json_line(proc)
        if msg.get("type") == "event":
            continue
        return msg


def _percentile(xs: list[float], p: float) -> float:
    if not xs:
        return float("nan")
    ordered = sorted(xs)
    idx = min(len(ordered) - 1, max(0, int((p / 100.0) * len(ordered) + 0.999999) - 1))
    return ordered[idx]


def one_run(index: int) -> dict:
    data = Path(tempfile.mkdtemp(prefix=f"downany-bench-{os.getpid()}-{index}-"))
    env = os.environ.copy()
    env["DOWNANY_DATA_DIR"] = str(data / "data")
    env["DOWNANY_SKIP_PROTOCOL_REGISTRATION"] = "1"
    env["PYTHONUNBUFFERED"] = "1"

    result: dict = {
        "run": index,
        "cold_start_ms": None,
        "enqueue_visible_ms": None,
        "create_tasks_ok": None,
        "error": None,
    }
    proc: subprocess.Popen | None = None
    t_spawn = time.perf_counter()
    try:
        proc = subprocess.Popen(
            [_python(), "-m", "src.sidecar"],
            cwd=str(ROOT),
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        hello = _read_json_line(proc)
        if hello.get("type") != "hello":
            raise RuntimeError(f"expected hello, got {hello.get('type')}")
        _write(
            proc,
            {
                "protocolVersion": PROTOCOL_VERSION,
                "type": "hello",
                "payload": {"app": "bench", "appVersion": "0"},
                "timestamp": _ts(),
            },
        )
        ping = _request(proc, f"ping-{index}", "app.ping", {})
        if not (ping.get("payload") or {}).get("ok"):
            raise RuntimeError(f"ping failed: {ping}")
        result["cold_start_ms"] = (time.perf_counter() - t_spawn) * 1000.0

        out_dir = data / "downloads"
        out_dir.mkdir(parents=True, exist_ok=True)
        settings = _request(
            proc,
            f"settings-{index}",
            "settings.update",
            {"download_dir": str(out_dir), "auto_start_downloads": False},
        )
        if settings.get("type") != "response" or "error" in settings:
            raise RuntimeError(f"settings.update failed: {settings}")

        t_enq = time.perf_counter()
        created = _request(
            proc,
            f"create-{index}",
            "download.createTasks",
            {"urls": [f"https://example.com/watch?v=bench-probe-{index}"]},
        )
        result["enqueue_visible_ms"] = (time.perf_counter() - t_enq) * 1000.0
        payload = created.get("payload") or {}
        result["create_tasks_ok"] = (
            created.get("type") == "response"
            and "error" not in created
            and isinstance(payload.get("taskIds"), list)
            and len(payload["taskIds"]) == 1
        )
        if not result["create_tasks_ok"]:
            raise RuntimeError(f"createTasks failed: {created}")

        _request(proc, f"bye-{index}", "app.shutdown", {})
        proc.wait(timeout=15)
    except Exception as exc:  # noqa: BLE001 - bench must record any failure
        result["error"] = str(exc)
        if proc is not None and proc.poll() is None:
            proc.kill()
            try:
                proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                pass
    return result


def summarize(runs: list[dict], key: str) -> dict | None:
    vals = [float(r[key]) for r in runs if isinstance(r.get(key), (int, float))]
    if not vals:
        return None
    return {
        "n": len(vals),
        "p50": statistics.median(vals),
        "p95": _percentile(vals, 95),
        "min": min(vals),
        "max": max(vals),
        "values": vals,
    }


def main() -> int:
    print(
        json.dumps(
            {
                "python": _python(),
                "runs": RUNS,
                "claim": (
                    "baseline cold_start_ms (sidecar spawn→app.ping) and "
                    "enqueue_visible_ms (download.createTasks RTT)"
                ),
            },
            indent=2,
        )
    )
    runs = []
    for i in range(RUNS):
        r = one_run(i)
        runs.append(r)
        print(json.dumps(r, ensure_ascii=False))

    report = {
        "recorded_at": _ts(),
        "config": {"RUNS": RUNS, "python": _python()},
        "runs": runs,
        "summary": {
            "cold_start_ms": summarize(runs, "cold_start_ms"),
            "enqueue_visible_ms": summarize(runs, "enqueue_visible_ms"),
        },
        "errors": sum(1 for r in runs if r.get("error")),
        "limiter_notes": (
            "cold_start bounded by interpreter start + early hello + migration/"
            "DownloadManager init before serve_after_handshake; enqueue bounded "
            "by createTasks handler + SQLite queue write"
        ),
    }
    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {OUT_JSON}")
    print(json.dumps(report["summary"], indent=2))
    return 2 if report["errors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
