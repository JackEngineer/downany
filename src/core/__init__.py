"""在下载引擎导入前初始化平台原生依赖。"""
import sys

if sys.platform == "darwin":
    # curl_cffi 的 macOS wheel 漏链接 CF/SC 框架；标准库模块会加载两者。
    # 必须早于 yt_dlp 的可选依赖探测，否则该进程会禁用浏览器兼容请求。
    import _scproxy  # noqa: F401
