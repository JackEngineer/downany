"""Cold-start import gate: hello/ping path must not preload yt_dlp."""

from __future__ import annotations

import importlib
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
    proc = subprocess.run(
        [str(python), "-c", code],
        cwd=str(REPO),
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    assert proc.returncode == 0, (
        "server import preloaded heavy download engines:\n"
        f"stdout={proc.stdout!r}\nstderr={proc.stderr!r}"
    )
