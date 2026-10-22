"""冷进程检查 macOS 原生依赖，避免被测试导入顺序掩盖。"""
import subprocess
import sys

import pytest


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS framework loading")
def test_core_initializes_browser_compatibility_in_cold_process():
    result = subprocess.run(
        [sys.executable, "-c", (
            "import src.core; import curl_cffi; import yt_dlp; "
            "from yt_dlp.networking.impersonate import ImpersonateTarget; "
            "y = yt_dlp.YoutubeDL({'quiet': True}); "
            "assert y._impersonate_target_available(ImpersonateTarget())"
        )],
        capture_output=True, text=True, timeout=20,
    )
    assert result.returncode == 0, result.stderr
