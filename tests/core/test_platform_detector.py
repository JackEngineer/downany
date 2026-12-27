"""平台识别单测。"""
from src.core.download_task import Platform
from src.core.platform_detector import PlatformDetector, normalize_thumbnail_url


def test_known_page_and_cdn_hosts():
    assert (
        PlatformDetector.detect("https://cn.pornhub.com/view_video.php?viewkey=abc")
        == Platform.PORNHUB
    )
    assert (
        PlatformDetector.detect(
            "https://ev.phncdn.com/videos/202604/30/47103015/240P_1000K_47103015.mp4"
        )
        == Platform.PORNHUB
    )
    assert (
        PlatformDetector.detect("https://www.pornhub.com/view_video.php?viewkey=x")
        == Platform.PORNHUB
    )


def test_detect_with_referer_for_cdn():
    assert (
        PlatformDetector.detect_with_context(
            "https://ev.phncdn.com/x.mp4",
            referer="https://cn.pornhub.com/view_video.php?viewkey=1",
        )
        == Platform.PORNHUB
    )


def test_xiaohongshu_page_cdn_and_title():
    assert (
        PlatformDetector.detect(
            "https://www.xiaohongshu.com/explore/6411cf99000000001300b6d9"
        )
        == Platform.XIAOHONGSHU
    )
    assert (
        PlatformDetector.detect(
            "https://sns-video-bd.xhscdn.com/stream/110/258/01e48.mp4"
        )
        == Platform.XIAOHONGSHU
    )
    assert (
        PlatformDetector.detect_with_context(
            "https://sns-video-bd.xhscdn.com/a.mp4",
            referer="https://www.xiaohongshu.com/explore/abc",
        )
        == Platform.XIAOHONGSHU
    )
    assert (
        PlatformDetector.detect_with_context(
            "https://cdn.example/a.mp4",
            title="每天从这里醒来该有多快乐 - 小红书",
        )
        == Platform.XIAOHONGSHU
    )


def test_kuaishou_page_and_cdn():
    assert (
        PlatformDetector.detect(
            "https://www.kuaishou.com/short-video/3xgkyyaubzycwyy"
        )
        == Platform.KUAISHOU
    )
    assert (
        PlatformDetector.detect("https://tymov2.a.kwimgs.com/public-media.mp4")
        == Platform.KUAISHOU
    )


def test_normalize_thumbnail_upgrades_http():
    assert (
        normalize_thumbnail_url("http://i0.hdslb.com/bfs/archive/abc.jpg")
        == "https://i0.hdslb.com/bfs/archive/abc.jpg"
    )
    assert normalize_thumbnail_url("https://example.com/a.jpg") == "https://example.com/a.jpg"
    assert normalize_thumbnail_url("") == ""
