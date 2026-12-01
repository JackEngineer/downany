"""Cold-start import gate: hello/ping path must not preload yt_dlp."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def test_sidecar_server_module_import_does_not_load_yt_dlp():
    """
    INV/perf: importing the server module (and its handler surface) should stay
    off the yt-dlp/curl_cffi import path. Download/parse still load them later.
    """
    code = r"""
import importlib
import sys

# Import the server package entry the desktop launches.
importlib.import_module("src.sidecar.server")
heavy = sorted(
    name
    for name in sys.modules
    if name == "yt_dlp"
    or name.startswith("yt_dlp.")
    or name == "curl_cffi"
    or name.startswith("curl_cffi.")
)
print(",".join(heavy))
raise SystemExit(1 if heavy else 0)
"""
    env = os.environ.copy()
    env["PYTHONPATH"] = str(REPO) + (
        os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
    )
    unix = REPO / "venv" / "bin" / "python"
    win = REPO / "venv" / "Scripts" / "python.exe"
    if unix.exists():
        python = unix
    elif win.exists():
        python = win
    else:
        python = Path(sys.executable)

    proc = subprocess.Popen(
        [str(python), "-c", code],
        cwd=str(REPO),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=60)
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            stdout, stderr = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            stdout, stderr = "", ""
        raise AssertionError(
            "server import timed out:\n"
            f"stdout={stdout!r}\nstderr={stderr!r}"
        ) from None

    assert proc.returncode == 0, (
        "server import preloaded heavy download engines:\n"
        f"stdout={stdout!r}\nstderr={stderr!r}"
    )
