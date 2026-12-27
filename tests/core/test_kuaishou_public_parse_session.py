from unittest.mock import patch

import pytest

from src.core.kuaishou_public import parse_public_kuaishou
from src.core.url_parser import ParseCancelled, ParseSession

URL = "https://www.kuaishou.com/short-video/3xabc123"
MEDIA = "https://tymov2.a.kwimgs.com/public-media.mp4"


def _html():
    import json
    payload = {"page": {"photo": {
        "caption": "公开作品",
        "photoType": "VIDEO",
        "singlePicture": False,
        "duration": 120625,
        "share_info": "userId=user1&photoId=3xabc123",
        "coverUrls": [{"url": "https://p5.a.yximgs.com/cover.jpg"}],
        "mainMvUrls": [{"url": MEDIA}],
    }}}
    return "<script>window.INIT_STATE = " + json.dumps(payload, ensure_ascii=False) + ";</script>"


def test_public_kuaishou_parse_does_not_start_ytdlp():
    info, _ = parse_public_kuaishou(_html(), URL)
    with (
        patch("src.core.url_parser.resolve_public_kuaishou", return_value=(info, MEDIA)),
        patch.object(ParseSession, "_run_ytdlp") as legacy,
    ):
        assert ParseSession(URL).run().info == info
        legacy.assert_not_called()


def test_cancelled_public_kuaishou_parse_never_requests():
    session = ParseSession(URL)
    session.cancel()
    with patch("src.core.url_parser.resolve_public_kuaishou") as public:
        with pytest.raises(ParseCancelled):
            session.run()
        public.assert_not_called()
