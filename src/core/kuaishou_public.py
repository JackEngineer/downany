"""Bounded anonymous public Kuaishou metadata from the mobile share page."""
from __future__ import annotations

import json
import re
import ssl
import urllib.error
import urllib.parse
import urllib.request

from src.core.download_task import Platform, VideoInfo
from src.core.error_codes import ACCESS_DENIED, NETWORK, SITE_RESPONSE_UNAVAILABLE, OutputContractError

_PAGE_HOSTS = frozenset({
    "www.kuaishou.com", "kuaishou.com", "v.kuaishou.com",
    "m.gifshow.com", "www.gifshow.com", "gifshow.com",
})
_PHOTO_PATH = re.compile(r"^/(?:short-video|fw/photo)/([A-Za-z0-9]+)/?$")
_IPHONE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
)


class PublicKuaishouUnavailable(OutputContractError):
    error_code = SITE_RESPONSE_UNAVAILABLE


class PublicKuaishouDenied(PublicKuaishouUnavailable):
    error_code = ACCESS_DENIED


class PublicKuaishouNetwork(PublicKuaishouUnavailable):
    error_code = NETWORK


def public_kuaishou_id(url: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return ""
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port:
        return ""
    host = (parsed.hostname or "").lower()
    if host not in _PAGE_HOSTS:
        return ""
    match = _PHOTO_PATH.fullmatch(parsed.path or "")
    return match.group(1) if match else ""


def _https_host(value: object, suffixes: tuple[str, ...]) -> str:
    if not isinstance(value, str):
        return ""
    try:
        parsed = urllib.parse.urlsplit(value)
    except ValueError:
        return ""
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port:
        return ""
    if not any(host == suffix[1:] or host.endswith(suffix) for suffix in suffixes):
        return ""
    return value


def _media_address(value: object) -> str:
    address = _https_host(value, (".kwimgs.com",))
    if not address:
        return ""
    path = urllib.parse.urlsplit(address).path.lower()
    return address if path.endswith(".mp4") else ""


def _cover_address(value: object) -> str:
    return _https_host(value, (".yximgs.com", ".kwimgs.com"))


def _init_state(html: str) -> dict:
    marker = html.find("window.INIT_STATE")
    if marker < 0:
        raise PublicKuaishouUnavailable("快手公开页没有作品状态")
    start = html.find("{", marker)
    if start < 0:
        raise PublicKuaishouUnavailable("快手公开页没有作品状态")
    depth = 0
    in_string = False
    escape = False
    end = None
    for index, char in enumerate(html[start:], start):
        if in_string:
            if escape:
                escape = False
            elif char == "\\":
                escape = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                end = index + 1
                break
    if end is None:
        raise PublicKuaishouUnavailable("快手公开页作品状态不完整")
    try:
        payload = json.loads(html[start:end])
    except (ValueError, UnicodeError):
        raise PublicKuaishouUnavailable("快手公开页作品状态无效") from None
    if not isinstance(payload, dict) or not payload:
        raise PublicKuaishouUnavailable("快手公开页没有返回原作品")
    return payload


def _photos(payload: object) -> list[dict]:
    found: list[dict] = []

    def walk(node: object) -> None:
        if isinstance(node, dict):
            if isinstance(node.get("mainMvUrls"), list) and isinstance(node.get("caption"), str):
                found.append(node)
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(payload)
    return found


def _share_photo_id(photo: dict) -> str:
    raw = photo.get("share_info")
    if not isinstance(raw, str):
        return ""
    values = urllib.parse.parse_qs(raw).get("photoId") or []
    return str(values[0]) if values else ""


def parse_public_kuaishou(html: str, url: str) -> tuple[VideoInfo, str]:
    target = public_kuaishou_id(url)
    if not target:
        raise PublicKuaishouUnavailable("快手链接缺少有效原作品 ID")
    photos = _photos(_init_state(html))
    matched = [photo for photo in photos if _share_photo_id(photo) == target]
    if len(matched) != 1:
        raise PublicKuaishouUnavailable("快手公开页没有唯一匹配的原作品")
    photo = matched[0]
    title = str(photo.get("caption") or "").strip()
    if photo.get("photoType") not in (None, "VIDEO") or photo.get("singlePicture") is True or not title:
        raise PublicKuaishouUnavailable("快手公开页没有可验证的视频和标题")
    media = ""
    for item in photo.get("mainMvUrls") or []:
        candidate = item.get("url") if isinstance(item, dict) else item
        media = _media_address(candidate)
        if media:
            break
    if not media:
        raise PublicKuaishouUnavailable("快手公开页没有可信的 HTTPS 媒体地址")
    cover = ""
    for item in photo.get("coverUrls") or []:
        candidate = item.get("url") if isinstance(item, dict) else item
        cover = _cover_address(candidate)
        if cover:
            break
    duration = photo.get("duration") if isinstance(photo.get("duration"), (int, float)) else 0
    info = VideoInfo(
        url=f"https://www.kuaishou.com/short-video/{target}",
        title=title[:500],
        duration=round(float(duration) / 1000) if duration else 0,
        thumbnail_url=cover,
        platform=Platform.KUAISHOU,
    )
    return info, media


class _AllowPageRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urllib.parse.urlsplit(newurl)
        host = (parsed.hostname or "").lower()
        if parsed.scheme != "https" or host not in _PAGE_HOSTS or parsed.username or parsed.password or parsed.port:
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _build_public_opener(proxy: str | None) -> urllib.request.OpenerDirector:
    import certifi

    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    context.load_verify_locations(cafile=certifi.where())
    handlers: list[urllib.request.BaseHandler] = [_AllowPageRedirect(), urllib.request.HTTPSHandler(context=context)]
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return urllib.request.build_opener(*handlers)


def resolve_public_kuaishou(url: str, *, proxy: str | None = None, timeout: float = 15) -> tuple[VideoInfo, str]:
    target = public_kuaishou_id(url)
    if not target:
        raise PublicKuaishouUnavailable("快手链接缺少有效原作品 ID")
    request = urllib.request.Request(
        f"https://www.kuaishou.com/short-video/{target}",
        headers={"User-Agent": _IPHONE_UA, "Accept": "*/*", "Accept-Language": "zh-CN,zh;q=0.9"},
    )
    opener = _build_public_opener(proxy)
    try:
        with opener.open(request, timeout=min(max(timeout, .1), 15)) as response:
            final = urllib.parse.urlsplit(response.geturl())
            if (final.hostname or "").lower() not in _PAGE_HOSTS or public_kuaishou_id(response.geturl()) not in {"", target}:
                raise PublicKuaishouUnavailable("快手公开页跳转到了其他作品")
            body = response.read(2 * 1024 * 1024 + 1)
            if len(body) > 2 * 1024 * 1024:
                raise PublicKuaishouUnavailable("快手公开响应过大，未开始下载")
            html = body.decode("utf-8")
    except PublicKuaishouUnavailable:
        raise
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            raise PublicKuaishouDenied("HTTP Error 403: 快手拒绝了公开媒体解析；未继续请求") from None
        raise PublicKuaishouUnavailable("快手公开页没有返回可用信息") from None
    except (urllib.error.URLError, TimeoutError, OSError, UnicodeError):
        raise PublicKuaishouNetwork("快手公开页连接失败") from None
    return parse_public_kuaishou(html, f"https://www.kuaishou.com/short-video/{target}")
