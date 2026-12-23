"""零依赖 MCP stdio 服务：JSON-RPC 2.0，支持换行分隔与 Content-Length 两种分帧。"""
from __future__ import annotations

import contextlib
import json
import sys
from dataclasses import dataclass
from typing import Any, BinaryIO, Callable, Mapping, Optional

from src.harness.models import PipelineStatus, RunManifest, StepSpec
from src.harness.processors import UnknownProcessorError
from src.harness.runner import HarnessRunner, load_run
from src.sidecar.protocol import APP_VERSION

SERVER_NAME = "downany-harness"
DEFAULT_PROTOCOL_VERSION = "2025-06-18"

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602

_STEPS_SCHEMA = {
    "type": "array",
    "description": "后处理步骤，按顺序执行",
    "items": {
        "type": "object",
        "properties": {
            "name": {"type": "string"},
            "params": {"type": "object"},
            "idempotency_key": {"type": "string"},
        },
        "required": ["name"],
    },
}
_DOWNLOAD_PROPS = {
    "url": {"type": "string"},
    "work_dir": {"type": "string", "description": "运行根目录；每次运行写入 <work_dir>/<run_id>/"},
    "quality": {"type": "string", "description": "best / 1080p / 720p 等"},
    "audio_only": {"type": "boolean"},
    "download_subtitles": {"type": "boolean"},
    "run_id": {"type": "string", "description": "复用同一 run_id 可幂等续跑"},
}

TOOLS: list[dict[str, Any]] = [
    {
        "name": "list_processors",
        "description": "列出可用后处理器及其领域与参数",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "download_video",
        "description": "用 Downany 下载引擎下载视频，不执行后处理",
        "inputSchema": {"type": "object", "properties": _DOWNLOAD_PROPS, "required": ["url", "work_dir"]},
    },
    {
        "name": "run_post_process",
        "description": "对本地媒体文件执行后处理步骤",
        "inputSchema": {
            "type": "object",
            "properties": {
                "input_path": {"type": "string"},
                "steps": _STEPS_SCHEMA,
                "work_dir": {"type": "string"},
                "run_id": {"type": "string"},
            },
            "required": ["input_path", "steps", "work_dir"],
        },
    },
    {
        "name": "download_and_process",
        "description": "下载视频后依次执行后处理步骤",
        "inputSchema": {
            "type": "object",
            "properties": {**_DOWNLOAD_PROPS, "steps": _STEPS_SCHEMA},
            "required": ["url", "steps", "work_dir"],
        },
    },
    {
        "name": "get_run_status",
        "description": "读取某次运行的 manifest.json",
        "inputSchema": {
            "type": "object",
            "properties": {"run_id": {"type": "string"}, "work_dir": {"type": "string"}},
            "required": ["run_id", "work_dir"],
        },
    },
]


class ToolInputError(ValueError):
    pass


def _require_str(args: Mapping[str, Any], key: str) -> str:
    value = args.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ToolInputError(f"缺少字符串参数 {key}")
    return value


def _optional_str(args: Mapping[str, Any], key: str) -> Optional[str]:
    value = args.get(key)
    return value if isinstance(value, str) and value.strip() else None


def _steps(args: Mapping[str, Any]) -> list[StepSpec]:
    raw = args.get("steps")
    if not isinstance(raw, list):
        raise ToolInputError("steps 必须是数组")
    try:
        return [StepSpec.from_dict(item if isinstance(item, Mapping) else {}) for item in raw]
    except ValueError as exc:
        raise ToolInputError(str(exc))


@dataclass(frozen=True)
class Framing:
    content_length: bool


class McpServer:
    def __init__(self, runner: Optional[HarnessRunner] = None):
        self.runner = runner or HarnessRunner()
        self._tool_handlers: dict[str, Callable[[Mapping[str, Any]], Any]] = {
            "list_processors": self._list_processors,
            "download_video": self._download_video,
            "run_post_process": self._run_post_process,
            "download_and_process": self._download_and_process,
            "get_run_status": self._get_run_status,
        }
        self._method_handlers: dict[str, Callable[[Mapping[str, Any]], Any]] = {
            "initialize": self._initialize,
            "ping": lambda _params: {},
            "tools/list": lambda _params: {"tools": TOOLS},
            "tools/call": self._tools_call,
        }

    def handle(self, message: Any) -> Optional[dict[str, Any]]:
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
            return _error(message.get("id") if isinstance(message, dict) else None, INVALID_REQUEST, "无效 JSON-RPC 请求")
        is_notification = "id" not in message
        method = message["method"]
        handler = self._method_handlers.get(method)
        if is_notification:
            return None
        if handler is None:
            return _error(message["id"], METHOD_NOT_FOUND, f"未知方法：{method}")
        params = message.get("params") or {}
        if not isinstance(params, Mapping):
            return _error(message["id"], INVALID_PARAMS, "params 必须是对象")
        try:
            result = handler(params)
        except ToolInputError as exc:
            return _error(message["id"], INVALID_PARAMS, str(exc))
        return {"jsonrpc": "2.0", "id": message["id"], "result": result}

    def _initialize(self, params: Mapping[str, Any]) -> dict[str, Any]:
        requested = params.get("protocolVersion")
        return {
            "protocolVersion": requested if isinstance(requested, str) and requested else DEFAULT_PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": SERVER_NAME, "version": APP_VERSION},
        }

    def _tools_call(self, params: Mapping[str, Any]) -> dict[str, Any]:
        name = params.get("name")
        handler = self._tool_handlers.get(name) if isinstance(name, str) else None
        if handler is None:
            raise ToolInputError(f"未知工具：{name}")
        args = params.get("arguments") or {}
        if not isinstance(args, Mapping):
            raise ToolInputError("arguments 必须是对象")
        try:
            payload = handler(args)
        except (ToolInputError, UnknownProcessorError, FileNotFoundError, ValueError) as exc:
            return _tool_result({"error": str(exc)}, is_error=True)
        if isinstance(payload, RunManifest):
            return _tool_result(payload.to_dict(), is_error=payload.status == PipelineStatus.FAILED)
        return _tool_result(payload, is_error=False)

    def _list_processors(self, _args: Mapping[str, Any]) -> dict[str, Any]:
        return {"processors": self.runner.registry.describe()}

    def _download_video(self, args: Mapping[str, Any]) -> RunManifest:
        return self._download_and_process({**args, "steps": []})

    def _run_post_process(self, args: Mapping[str, Any]) -> RunManifest:
        return self.runner.run_post_process(
            input_path=_require_str(args, "input_path"),
            steps=_steps(args),
            work_dir=_require_str(args, "work_dir"),
            run_id=_optional_str(args, "run_id"),
        )

    def _download_and_process(self, args: Mapping[str, Any]) -> RunManifest:
        return self.runner.run_download_and_process(
            url=_require_str(args, "url"),
            steps=_steps(args),
            work_dir=_require_str(args, "work_dir"),
            quality=_optional_str(args, "quality"),
            audio_only=bool(args.get("audio_only", False)),
            download_subtitles=bool(args.get("download_subtitles", False)),
            run_id=_optional_str(args, "run_id"),
        )

    def _get_run_status(self, args: Mapping[str, Any]) -> RunManifest:
        return load_run(_require_str(args, "work_dir"), _require_str(args, "run_id"))

    def serve(self, stdin: BinaryIO, stdout: BinaryIO) -> None:
        while True:
            read = _read_message(stdin)
            if read is None:
                return
            body, framing = read
            try:
                message = json.loads(body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                _write_message(stdout, _error(None, PARSE_ERROR, f"JSON 解析失败：{exc}"), framing)
                continue
            if isinstance(message, list):
                responses = [r for r in (self.handle(m) for m in message) if r is not None]
                if responses:
                    _write_message(stdout, responses, framing)
                continue
            response = self.handle(message)
            if response is not None:
                _write_message(stdout, response, framing)


def _tool_result(payload: Any, is_error: bool) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
        "structuredContent": payload,
        "isError": is_error,
    }


def _error(request_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def _read_message(stdin: BinaryIO) -> Optional[tuple[bytes, Framing]]:
    while True:
        line = stdin.readline()
        if not line:
            return None
        stripped = line.strip()
        if not stripped:
            continue
        if not stripped.lower().startswith(b"content-length:"):
            return stripped, Framing(content_length=False)
        length = int(stripped.split(b":", 1)[1].strip())
        while True:
            header = stdin.readline()
            if not header or not header.strip():
                break
        return stdin.read(length), Framing(content_length=True)


def _write_message(stdout: BinaryIO, payload: Any, framing: Framing) -> None:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    if framing.content_length:
        stdout.write(f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body)
    else:
        stdout.write(body + b"\n")
    stdout.flush()


def serve_stdio() -> int:
    server = McpServer()
    protocol_out = sys.stdout.buffer
    with contextlib.redirect_stdout(sys.stderr):
        server.serve(sys.stdin.buffer, protocol_out)
    return 0
