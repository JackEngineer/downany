from src.core.download_task import Platform
from src.core.kuaishou_public import parse_public_kuaishou, public_kuaishou_id, PublicKuaishouUnavailable
import pytest

URL = "https://www.kuaishou.com/short-video/3xabc123"
MEDIA = "https://tymov2.a.kwimgs.com/public-media.mp4"


def html_for(photo_id="3xabc123", media=MEDIA, title="公开作品", extra_photo=False):
    photo = {
        "caption": title,
        "photoType": "VIDEO",
        "singlePicture": False,
        "duration": 120625,
        "share_info": f"userId=user1&photoId={photo_id}",
        "coverUrls": [{"url": "https://p5.a.yximgs.com/cover.jpg"}],
        "mainMvUrls": [{"url": media}],
    }
    payload = {"page": {"photo": photo}}
    if extra_photo:
        payload["other"] = {"photo": dict(photo, share_info="userId=user1&photoId=otherid", caption="推荐")}
    import json
    return "<script>window.INIT_STATE = " + json.dumps(payload, ensure_ascii=False) + ";</script>"


def test_public_kuaishou_id_accepts_short_video_and_mobile_photo():
    assert public_kuaishou_id(URL) == "3xabc123"
    assert public_kuaishou_id("https://m.gifshow.com/fw/photo/3xabc123") == "3xabc123"


@pytest.mark.parametrize("url", [
    "https://evil.invalid/short-video/3xabc123",
    "https://www.kuaishou.com/short-video/3xabc123/extra",
    "http://www.kuaishou.com/short-video/3xabc123",
    "https://user@www.kuaishou.com/short-video/3xabc123",
])
def test_public_kuaishou_id_rejects_untrusted_urls(url):
    assert public_kuaishou_id(url) == ""


def test_parse_keeps_original_share_id_and_https_media():
    info, media = parse_public_kuaishou(html_for(), URL)
    assert info.platform == Platform.KUAISHOU
    assert info.url == URL
    assert info.title == "公开作品"
    assert info.duration == 121
    assert media == MEDIA


def test_parse_rejects_recommendation_and_untrusted_media():
    with pytest.raises(PublicKuaishouUnavailable):
        parse_public_kuaishou(html_for(photo_id="otherid"), URL)
    with pytest.raises(PublicKuaishouUnavailable):
        parse_public_kuaishou(html_for(media="https://evil.invalid/a.mp4"), URL)
    with pytest.raises(PublicKuaishouUnavailable):
        parse_public_kuaishou("window.INIT_STATE = {};", URL)
