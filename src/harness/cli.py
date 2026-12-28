"""`downany harness ...` 子命令：处理器列表、本地后处理、下载+后处理、状态查询与 MCP 服务。"""
from __future__ import annotations

import argparse
import json
import sys
from typing import Any

from src.harness.mcp_server import serve_stdio
from src.harness.models import PipelineStatus, RunManifest, StepSpec
from src.harness.processors import UnknownProcessorError, build_default_registry
from src.harness.runner import HarnessRunner, load_run
from src.sidecar.paths import AppPaths


def parse_step(raw: str) -> StepSpec:
    """解析 `name[:k=v,...]`；值按 JSON 字面量解析，失败则保留字符串。"""
    name, _, rest = raw.partition(":")
    name = name.strip()
    if not name:
        raise argparse.ArgumentTypeError(f"无效步骤：{raw!r}")
    params: dict[str, Any] = {}
    for pair in filter(None, (p.strip() for p in rest.split(","))):
        key, sep, value = pair.partition("=")
        if not sep or not key.strip():
            raise argparse.ArgumentTypeError(f"步骤参数需为 k=v：{pair!r}")
        try:
            params[key.strip()] = json.loads(value)
        except json.JSONDecodeError:
            params[key.strip()] = value
    key = params.pop("idempotency_key", None)
    return StepSpec(name=name, params=params, idempotency_key=str(key) if key else None)


def _default_work_dir() -> str:
    return str(AppPaths.default().data_dir / "harness")


def _emit(manifest: RunManifest, as_json: bool) -> int:
    if as_json:
        print(json.dumps(manifest.to_dict(), ensure_ascii=False, indent=2))
    else:
        print(f"run_id: {manifest.run_id}")
        print(f"status: {manifest.status.value}")
        print(f"work_dir: {manifest.work_dir}")
        for result in manifest.step_results:
            suffix = f" [{result.error_code}]" if result.error_code else ""
            print(f"  {result.step_name}: {result.status.value}{suffix} {result.message}")
            for artifact in result.produced:
                print(f"    - {artifact.kind.value}: {artifact.path}")
        if manifest.error:
            print(f"error: {manifest.error}", file=sys.stderr)
    return 0 if manifest.status == PipelineStatus.COMPLETED else 1


def cmd_processors(args: argparse.Namespace) -> int:
    processors = build_default_registry().describe()
    if args.json:
        print(json.dumps({"processors": processors}, ensure_ascii=False, indent=2))
        return 0
    for item in processors:
        print(f"{item['name']:<20} {item['domain']:<18} {item['description']}")
    return 0


def cmd_process(args: argparse.Namespace) -> int:
    try:
        manifest = HarnessRunner().run_post_process(
            input_path=args.file,
            steps=args.step,
            work_dir=args.work_dir or _default_work_dir(),
            run_id=args.run_id,
        )
    except (UnknownProcessorError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 2
    return _emit(manifest, args.json)


def cmd_run(args: argparse.Namespace) -> int:
    try:
        manifest = HarnessRunner().run_download_and_process(
            url=args.url,
            steps=args.step,
            work_dir=args.work_dir or _default_work_dir(),
            quality=args.quality,
            audio_only=args.audio,
            download_subtitles=args.subs,
            run_id=args.run_id,
        )
    except (UnknownProcessorError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 2
    return _emit(manifest, args.json)


def cmd_status(args: argparse.Namespace) -> int:
    try:
        manifest = load_run(args.work_dir, args.run_id)
    except (FileNotFoundError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 2
    return _emit(manifest, args.json)


def cmd_mcp(_args: argparse.Namespace) -> int:
    return serve_stdio()


def _add_run_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--step",
        action="append",
        type=parse_step,
        default=[],
        help="后处理步骤 name[:k=v,...]，可重复，按顺序执行",
    )
    parser.add_argument("--work-dir", help="运行根目录（默认 <数据目录>/harness）")
    parser.add_argument("--run-id", help="运行 ID；复用同一 ID 会跳过已完成步骤")
    parser.add_argument("--json", action="store_true", help="输出 manifest JSON")


def register_harness_parser(sub: Any) -> None:
    harness = sub.add_parser("harness", help="下载与后处理流水线（CLI / MCP）")
    harness_sub = harness.add_subparsers(dest="harness_command", required=True)

    processors = harness_sub.add_parser("processors", help="列出可用后处理器")
    processors.add_argument("--json", action="store_true")
    processors.set_defaults(func=cmd_processors)

    process = harness_sub.add_parser("process", help="对本地媒体文件执行后处理")
    process.add_argument("file", help="本地媒体文件")
    _add_run_options(process)
    process.set_defaults(func=cmd_process)

    run = harness_sub.add_parser("run", help="下载 URL 后执行后处理")
    run.add_argument("url", help="视频 URL")
    run.add_argument("--quality", help="画质：best / 1080p / 720p 等")
    run.add_argument("--audio", action="store_true", help="仅音频")
    run.add_argument("--subs", action="store_true", help="下载字幕")
    _add_run_options(run)
    run.set_defaults(func=cmd_run)

    status = harness_sub.add_parser("status", help="查看运行状态")
    status.add_argument("run_id")
    status.add_argument("--work-dir", required=True)
    status.add_argument("--json", action="store_true")
    status.set_defaults(func=cmd_status)

    mcp = harness_sub.add_parser("mcp", help="以 MCP stdio 服务运行")
    mcp.set_defaults(func=cmd_mcp)
