from unittest.mock import patch

import pytest

from src.core.douyin_public import parse_public_douyin
from src.core.url_parser import ParseCancelled, ParseSession

URL = "https://www.douyin.com/video/123456"
MEDIA = "https://v6-default.365yg.com/public-media.mp4"


def _item():
    return {
        "aweme_id": "123456",
        "desc": "Public title",
        "author": {"nickname": "Public author"},
        "video": {
            "duration": 12345,
            "play_addr": {
                "url_list": [MEDIA],
                "width": 640,
                "height": 360,
                "data_size": 1234,
            },
        },
    }


def test_explicit_public_parse_does_not_start_ytdlp_or_browser_reader():
    info, _ = parse_public_douyin({"status_code": 0, "aweme_details": [_item()]}, URL)
    with (
        patch("src.core.url_parser.resolve_public_douyin", return_value=(info, MEDIA)),
        patch.object(ParseSession, "_run_ytdlp") as legacy,
    ):
        assert ParseSession(URL, public_douyin=True).run().info == info
        legacy.assert_not_called()


def test_inherited_parse_keeps_existing_cookie_source():
    with (
        patch.object(ParseSession, "_run_ytdlp", return_value="legacy") as legacy,
        patch("src.core.url_parser.resolve_public_douyin") as public,
    ):
        assert ParseSession(URL, cookies_from_browser="chrome", public_douyin=True).run() == "legacy"
        public.assert_not_called()
        legacy.assert_called_once()


def test_cancelled_public_parse_never_requests():
    session = ParseSession(URL, public_douyin=True)
    session.cancel()
    with patch("src.core.url_parser.resolve_public_douyin") as public:
        with pytest.raises(ParseCancelled):
            session.run()
        public.assert_not_called()
