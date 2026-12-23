"""后处理器注册表：每个处理器声明名称、领域与参数，按名称查表执行。"""
from __future__ import annotations

import filecmp
import json
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Optional, Protocol

from src.harness.models import (
    Artifact,
    ArtifactKind,
    PostProcessDomain,
    RunManifest,
    StepResult,
    StepStatus,
    write_text_atomic,
)
from src.sidecar.bin_paths import (
    resolve_ffmpeg_path,
    resolve_ffprobe_path,
    resolve_media_toolchain,
)

PROJECT_ROOT = Path(__file__).resolve().parents[2]
FFMPEG_TIMEOUT_SEC = 1800
WHISPER_TIMEOUT_SEC = 7200
TRANSCRIPT_EXCERPT_CHARS = 2000

AUDIO_CODECS: Mapping[str, tuple[str, bool]] = {
    "mp3": ("libmp3lame", True),
    "m4a": ("aac", True),
    "aac": ("aac", True),
    "opus": ("libopus", True),
    "ogg": ("libvorbis", True),
    "flac": ("flac", False),
    "wav": ("pcm_s16le", False),
}

VIDEO_SUFFIXES = {".mp4", ".mkv", ".webm", ".mov", ".avi", ".flv", ".m4v", ".ts"}
AUDIO_SUFFIXES = {".mp3", ".m4a", ".aac", ".opus", ".ogg", ".flac", ".wav", ".weba"}
SUBTITLE_SUFFIXES = {".srt", ".vtt", ".ass", ".ssa", ".lrc"}
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}


def classify_path(path: str | Path) -> ArtifactKind:
    suffix = Path(path).suffix.lower()
    if suffix in AUDIO_SUFFIXES:
        return ArtifactKind.AUDIO
    if suffix in SUBTITLE_SUFFIXES:
        return ArtifactKind.SUBTITLE
    if suffix in IMAGE_SUFFIXES:
        return ArtifactKind.THUMBNAIL
    return ArtifactKind.VIDEO


@dataclass(frozen=True)
class MediaTools:
    ffmpeg: Optional[str]
    ffprobe: Optional[str]

    @classmethod
    def resolve(cls) -> "MediaTools":
        toolchain = resolve_media_toolchain(project_root=PROJECT_ROOT)
        if toolchain is not None:
            return cls(ffmpeg=str(toolchain.ffmpeg), ffprobe=str(toolchain.ffprobe))
        ffmpeg = resolve_ffmpeg_path(project_root=PROJECT_ROOT)
        ffprobe = resolve_ffprobe_path(project_root=PROJECT_ROOT)
        return cls(
            ffmpeg=str(ffmpeg) if ffmpeg else None,
            ffprobe=str(ffprobe) if ffprobe else None,
        )


@dataclass(frozen=True)
class StepContext:
    step_name: str
    params: Mapping[str, Any]
    manifest: RunManifest
    tools: MediaTools

    @property
    def work_dir(self) -> Path:
        return Path(self.manifest.work_dir)

    def artifacts(self, *kinds: ArtifactKind) -> list[Artifact]:
        return [a for a in self.manifest.all_artifacts() if not kinds or a.kind in kinds]


class StepFailure(Exception):
    """处理器内部失败；runner 转为 FAILED StepResult。"""

    def __init__(self, error_code: str, message: str):
        super().__init__(message)
        self.error_code = error_code
        self.message = message


class Processor(Protocol):
    name: str
    domain: PostProcessDomain
    description: str
    params_schema: Mapping[str, Any]

    def run(self, ctx: StepContext) -> StepResult: ...


@dataclass(frozen=True)
class FunctionProcessor:
    name: str
    domain: PostProcessDomain
    description: str
    handler: Callable[[StepContext], tuple[tuple[Artifact, ...], str]]
    params_schema: Mapping[str, Any] = field(default_factory=dict)

    def run(self, ctx: StepContext) -> StepResult:
        try:
            produced, message = self.handler(ctx)
        except StepFailure as failure:
            return self._result(StepStatus.FAILED, (), failure.message, failure.error_code)
        except subprocess.TimeoutExpired as exc:
            return self._result(StepStatus.FAILED, (), f"外部工具超时：{exc.cmd[0]}", "TOOL_TIMEOUT")
        except OSError as exc:
            return self._result(StepStatus.FAILED, (), str(exc), "IO_ERROR")
        return self._result(StepStatus.COMPLETED, produced, message, None)

    def _result(
        self,
        status: StepStatus,
        produced: tuple[Artifact, ...],
        message: str,
        error_code: Optional[str],
    ) -> StepResult:
        return StepResult(
            step_name=self.name,
            domain=self.domain,
            status=status,
            produced=produced,
            message=message,
            error_code=error_code,
        )


class UnknownProcessorError(ValueError):
    pass


class ProcessorRegistry:
    def __init__(self, processors: Iterable[Processor] = ()):
        self._processors: dict[str, Processor] = {}
        for processor in processors:
            self.register(processor)

    def register(self, processor: Processor) -> None:
        if processor.name in self._processors:
            raise ValueError(f"处理器重复注册：{processor.name}")
        self._processors[processor.name] = processor

    def get(self, name: str) -> Processor:
        processor = self._processors.get(name)
        if processor is None:
            known = ", ".join(sorted(self._processors))
            raise UnknownProcessorError(f"未知处理器：{name}（可用：{known}）")
        return processor

    def names(self) -> list[str]:
        return list(self._processors)

    def describe(self) -> list[dict[str, Any]]:
        return [
            {
                "name": p.name,
                "domain": p.domain.value,
                "description": p.description,
                "params": dict(p.params_schema),
            }
            for p in self._processors.values()
        ]


def _param_float(ctx: StepContext, key: str, default: Optional[float]) -> Optional[float]:
    raw = ctx.params.get(key, default)
    if raw is None:
        return None
    try:
        return float(raw)
    except (TypeError, ValueError):
        raise StepFailure("INVALID_PARAMS", f"参数 {key} 需要数字，收到 {raw!r}")


def _param_bool(ctx: StepContext, key: str, default: bool) -> bool:
    raw = ctx.params.get(key, default)
    if isinstance(raw, str):
        return raw.strip().lower() in {"1", "true", "yes", "on"}
    return bool(raw)


def _input_media(ctx: StepContext, *kinds: ArtifactKind) -> Path:
    explicit = ctx.params.get("input")
    if explicit:
        path = Path(str(explicit)).expanduser()
    else:
        candidates = ctx.artifacts(*kinds)
        if not candidates:
            wanted = "/".join(kind.value for kind in kinds)
            raise StepFailure("NO_INPUT", f"清单中没有可用的 {wanted} 产物")
        path = Path(candidates[0].path)
    if not path.is_file():
        raise StepFailure("INPUT_NOT_FOUND", f"输入文件不存在：{path}")
    return path


def _require_tool(path: Optional[str], name: str) -> str:
    if not path:
        raise StepFailure(
            "TOOL_NOT_INSTALLED",
            f"未找到 {name}：请安装 FFmpeg（macOS: brew install ffmpeg）或设置 DOWNANY_BIN_DIR",
        )
    return path


def _run_tool(cmd: list[str], timeout: int = FFMPEG_TIMEOUT_SEC) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-800:]
        raise StepFailure("TOOL_FAILED", f"{Path(cmd[0]).name} 退出码 {proc.returncode}：{tail}")
    return proc


def _require_output(path: Path) -> None:
    if not path.is_file() or path.stat().st_size <= 0:
        raise StepFailure("OUTPUT_MISSING", f"工具未生成输出文件：{path}")


def _number_token(value: float) -> str:
    return f"{value:g}".replace(".", "p")


def probe_media(ctx: StepContext) -> tuple[tuple[Artifact, ...], str]:
    ffprobe = _require_tool(ctx.tools.ffprobe, "ffprobe")
    source = _input_media(ctx, ArtifactKind.VIDEO, ArtifactKind.AUDIO)
    proc = _run_tool(
        [ffprobe, "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", str(source)]
    )
    try:
        probe = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError as exc:
        raise StepFailure("TOOL_FAILED", f"ffprobe 输出不是 JSON：{exc}")
    out = ctx.work_dir / "probe.json"
    write_text_atomic(out, json.dumps(probe, ensure_ascii=False, indent=2))
    fmt = probe.get("format") or {}
    streams = [
        {
            "index": s.get("index"),
            "codec_type": s.get("codec_type"),
            "codec_name": s.get("codec_name"),
            "width": s.get("width"),
            "height": s.get("height"),
            "sample_rate": s.get("sample_rate"),
            "channels": s.get("channels"),
        }
        for s in probe.get("streams") or ()
    ]
    duration = float(fmt.get("duration") or 0.0)
    metadata = {
        "source": str(source),
        "duration_sec": duration,
        "format_name": fmt.get("format_name"),
        "size_bytes": int(fmt.get("size") or 0),
        "bit_rate": int(fmt.get("bit_rate") or 0),
        "streams": streams,
    }
    artifact = Artifact(ArtifactKind.MANIFEST, str(out), ctx.step_name, metadata)
    return (artifact,), f"时长 {duration:.2f}s，{len(streams)} 条流"


def extract_audio(ctx: StepContext) -> tuple[tuple[Artifact, ...], str]:
    ffmpeg = _require_tool(ctx.tools.ffmpeg, "ffmpeg")
    source = _input_media(ctx, ArtifactKind.VIDEO)
    fmt = str(ctx.params.get("format") or "mp3").lower()
    if fmt not in AUDIO_CODECS:
        raise StepFailure("INVALID_PARAMS", f"不支持的音频格式 {fmt}（可用：{', '.join(AUDIO_CODECS)}）")
    bitrate = str(ctx.params.get("bitrate") or "192k")
    codec, uses_bitrate = AUDIO_CODECS[fmt]
    out = ctx.work_dir / f"audio.{fmt}"
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(source), "-vn", "-c:a", codec]
    if uses_bitrate:
        cmd += ["-b:a", bitrate]
    cmd.append(str(out))
    _run_tool(cmd)
    _require_output(out)
    metadata = {"format": fmt, "codec": codec, "bitrate": bitrate if uses_bitrate else None, "source": str(source)}
    return (Artifact(ArtifactKind.AUDIO, str(out), ctx.step_name, metadata),), f"已提取音频 {out.name}"


def clip_video(ctx: StepContext) -> tuple[tuple[Artifact, ...], str]:
    ffmpeg = _require_tool(ctx.tools.ffmpeg, "ffmpeg")
    source = _input_media(ctx, ArtifactKind.VIDEO)
    start = _param_float(ctx, "start_sec", 0.0) or 0.0
    duration = _param_float(ctx, "duration_sec", None)
    if duration is None or duration <= 0 or start < 0:
        raise StepFailure("INVALID_PARAMS", "clip_video 需要 start_sec >= 0 且 duration_sec > 0")
    reencode = _param_bool(ctx, "reencode", False)
    suffix = source.suffix or ".mp4"
    out = ctx.work_dir / f"clip_{_number_token(start)}s_{_number_token(duration)}s{suffix}"
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-ss", f"{start:g}", "-i", str(source), "-t", f"{duration:g}"]
    cmd += ["-c:v", "libx264", "-c:a", "aac"] if reencode else ["-c", "copy"]
    cmd.append(str(out))
    _run_tool(cmd)
    _require_output(out)
    metadata = {"start_sec": start, "duration_sec": duration, "reencode": reencode, "source": str(source)}
    return (Artifact(ArtifactKind.VIDEO, str(out), ctx.step_name, metadata),), f"已剪辑 {out.name}"


def extract_keyframes(ctx: StepContext) -> tuple[tuple[Artifact, ...], str]:
    ffmpeg = _require_tool(ctx.tools.ffmpeg, "ffmpeg")
    source = _input_media(ctx, ArtifactKind.VIDEO)
    interval = _param_float(ctx, "interval_sec", 2.0) or 0.0
    max_frames = int(_param_float(ctx, "max_frames", 10) or 0)
    if interval <= 0 or max_frames <= 0:
        raise StepFailure("INVALID_PARAMS", "extract_keyframes 需要 interval_sec > 0 且 max_frames > 0")
    out_dir = ctx.work_dir / f"keyframes_{_number_token(interval)}s"
    out_dir.mkdir(parents=True, exist_ok=True)
    for stale in out_dir.glob("frame_*.jpg"):
        stale.unlink()
    _run_tool(
        [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(source),
            "-vf", f"fps=1/{interval:g}", "-frames:v", str(max_frames), "-q:v", "3",
            str(out_dir / "frame_%03d.jpg"),
        ]
    )
    frames = sorted(out_dir.glob("frame_*.jpg"))
    if not frames:
        raise StepFailure("OUTPUT_MISSING", f"未抽取到关键帧：{out_dir}")
    produced = tuple(
        Artifact(
            ArtifactKind.KEYFRAME,
            str(frame),
            ctx.step_name,
            {"index": i, "timestamp_sec": round(i * interval, 3), "source": str(source)},
        )
        for i, frame in enumerate(frames)
    )
    return produced, f"已抽取 {len(frames)} 张关键帧"


def transcribe_whisper(ctx: StepContext) -> tuple[tuple[Artifact, ...], str]:
    whisper = shutil.which("whisper")
    whisper_cli = None if whisper else shutil.which("whisper-cli")
    if not whisper and not whisper_cli:
        raise StepFailure(
            "TOOL_NOT_INSTALLED",
            "未找到 whisper / whisper-cli：安装 OpenAI Whisper（pip install -U openai-whisper）"
            "或 whisper.cpp（brew install whisper-cpp）后重试",
        )
    source = _input_media(ctx, ArtifactKind.AUDIO, ArtifactKind.VIDEO)
    language = str(ctx.params.get("language") or "").strip()
    out_dir = ctx.work_dir / "transcript"
    out_dir.mkdir(parents=True, exist_ok=True)
    if whisper:
        model = str(ctx.params.get("model") or "base")
        cmd = [whisper, str(source), "--model", model, "--output_dir", str(out_dir), "--output_format", "all"]
        if language:
            cmd += ["--language", language]
        _run_tool(cmd, timeout=WHISPER_TIMEOUT_SEC)
        stem = out_dir / source.stem
    else:
        model_path = str(ctx.params.get("model") or "").strip()
        if not model_path or not Path(model_path).expanduser().is_file():
            raise StepFailure(
                "MODEL_NOT_FOUND",
                "whisper-cli 需要 model=<ggml 模型文件路径>（如 ggml-base.bin）",
            )
        ffmpeg = _require_tool(ctx.tools.ffmpeg, "ffmpeg")
        wav = out_dir / "input_16k.wav"
        _run_tool([ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(source), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(wav)])
        stem = out_dir / source.stem
        cmd = [whisper_cli, "-m", str(Path(model_path).expanduser()), "-f", str(wav), "-otxt", "-osrt", "-ovtt", "-of", str(stem)]
        if language:
            cmd += ["-l", language]
        _run_tool(cmd, timeout=WHISPER_TIMEOUT_SEC)
    produced: list[Artifact] = []
    transcript = stem.with_suffix(".txt")
    if transcript.is_file():
        produced.append(Artifact(ArtifactKind.TRANSCRIPT, str(transcript), ctx.step_name, {"language": language or None}))
    for ext in (".srt", ".vtt"):
        subtitle = stem.with_suffix(ext)
        if subtitle.is_file():
            produced.append(Artifact(ArtifactKind.SUBTITLE, str(subtitle), ctx.step_name, {"format": ext[1:]}))
    if not produced:
        raise StepFailure("OUTPUT_MISSING", f"转写未生成 txt/srt/vtt：{out_dir}")
    return tuple(produced), f"已转写 {len(produced)} 个文件"


def summarize_content(ctx: StepContext) -> tuple[tuple[Artifact, ...], str]:
    manifest = ctx.manifest
    artifacts = ctx.artifacts()
    lines = ["# 内容摘要简报", "", f"- 运行 ID：`{manifest.run_id}`"]
    if manifest.source_url:
        lines.append(f"- 来源：{manifest.source_url}")
    for source in manifest.source_artifacts:
        lines.append(f"- 源文件（{source.kind.value}）：`{source.path}`")

    probes = [a for a in artifacts if a.kind == ArtifactKind.MANIFEST and "streams" in a.metadata]
    if probes:
        meta = probes[-1].metadata
        lines += ["", "## 媒体信息", "", f"- 时长：{float(meta.get('duration_sec') or 0):.2f} 秒", f"- 容器：{meta.get('format_name')}"]
        for stream in meta.get("streams") or ():
            if stream.get("codec_type") == "video":
                lines.append(f"- 视频流：{stream.get('codec_name')} {stream.get('width')}x{stream.get('height')}")
            elif stream.get("codec_type") == "audio":
                lines.append(f"- 音频流：{stream.get('codec_name')} {stream.get('sample_rate')}Hz {stream.get('channels')}ch")

    transcripts = [a for a in artifacts if a.kind == ArtifactKind.TRANSCRIPT and a.exists()]
    lines += ["", "## 转写摘录", ""]
    if transcripts:
        text = Path(transcripts[-1].path).read_text(encoding="utf-8", errors="replace").strip()
        excerpt = text[:TRANSCRIPT_EXCERPT_CHARS]
        lines.append(excerpt + ("…" if len(text) > len(excerpt) else ""))
    else:
        lines.append("（无转写；可先运行 transcribe_whisper）")

    keyframes = [a for a in artifacts if a.kind == ArtifactKind.KEYFRAME]
    lines += ["", "## 关键帧", ""]
    if keyframes:
        lines += [f"- {a.metadata.get('timestamp_sec', '?')}s：`{a.path}`" for a in keyframes]
    else:
        lines.append("（无关键帧；可先运行 extract_keyframes）")

    lines += ["", "## 产物清单", ""]
    lines += [f"- {a.kind.value}（{a.producer}）：`{a.path}`" for a in artifacts]
    out = ctx.work_dir / "summary.md"
    write_text_atomic(out, "\n".join(lines) + "\n")
    metadata = {
        "has_probe": bool(probes),
        "has_transcript": bool(transcripts),
        "keyframe_count": len(keyframes),
        "artifact_count": len(artifacts),
    }
    return (Artifact(ArtifactKind.SUMMARY, str(out), ctx.step_name, metadata),), "已生成 summary.md"


def _unique_destination(directory: Path, source: Path) -> tuple[Path, bool]:
    """返回 (目标路径, 是否已存在同内容文件)；不覆盖已有不同文件，冲突时追加数字后缀。"""
    candidate = directory / source.name
    counter = 1
    while candidate.exists():
        if candidate.is_file() and filecmp.cmp(candidate, source, shallow=False):
            return candidate, True
        candidate = directory / f"{source.stem}-{counter}{source.suffix}"
        counter += 1
    return candidate, False


def organize_output(ctx: StepContext) -> tuple[tuple[Artifact, ...], str]:
    target_raw = ctx.params.get("target_dir")
    target = Path(str(target_raw)).expanduser() if target_raw else ctx.work_dir / "organized"
    target.mkdir(parents=True, exist_ok=True)
    resolved_target = target.resolve()
    entries: list[dict[str, Any]] = []
    for artifact in ctx.artifacts():
        source = Path(artifact.path)
        if not source.is_file() or resolved_target in source.resolve().parents:
            continue
        kind_dir = target / artifact.kind.value
        kind_dir.mkdir(parents=True, exist_ok=True)
        destination, reused = _unique_destination(kind_dir, source)
        if not reused:
            shutil.copy2(source, destination)
        entries.append(
            {
                "kind": artifact.kind.value,
                "producer": artifact.producer,
                "source": str(source),
                "path": str(destination),
                "size_bytes": destination.stat().st_size,
            }
        )
    index = target / "index.json"
    payload = {"run_id": ctx.manifest.run_id, "source_url": ctx.manifest.source_url, "files": entries}
    write_text_atomic(index, json.dumps(payload, ensure_ascii=False, indent=2))
    produced = (
        Artifact(ArtifactKind.ARCHIVE, str(target), ctx.step_name, {"file_count": len(entries)}),
        Artifact(ArtifactKind.MANIFEST, str(index), ctx.step_name, {"file_count": len(entries)}),
    )
    return produced, f"已整理 {len(entries)} 个文件到 {target}"


def build_default_registry() -> ProcessorRegistry:
    input_param = {"input": "可选，覆盖输入文件路径；默认取清单中首个匹配产物"}
    return ProcessorRegistry(
        [
            FunctionProcessor(
                "probe_media", PostProcessDomain.MEDIA_OPS,
                "ffprobe 读取时长与流信息，写出 probe.json", probe_media, input_param,
            ),
            FunctionProcessor(
                "extract_audio", PostProcessDomain.MEDIA_OPS,
                "ffmpeg 从视频提取音轨", extract_audio,
                {**input_param, "format": "mp3|m4a|aac|opus|ogg|flac|wav，默认 mp3", "bitrate": "默认 192k"},
            ),
            FunctionProcessor(
                "clip_video", PostProcessDomain.MEDIA_OPS,
                "ffmpeg 按起点与时长剪辑片段", clip_video,
                {**input_param, "start_sec": "默认 0", "duration_sec": "必填，> 0", "reencode": "默认 false（流复制）"},
            ),
            FunctionProcessor(
                "extract_keyframes", PostProcessDomain.AI_SUMMARY,
                "ffmpeg 按固定间隔抽取关键帧 JPEG", extract_keyframes,
                {**input_param, "interval_sec": "默认 2", "max_frames": "默认 10"},
            ),
            FunctionProcessor(
                "transcribe_whisper", PostProcessDomain.ASR_SUBTITLES,
                "调用本机 whisper / whisper-cli 生成转写与字幕", transcribe_whisper,
                {**input_param, "model": "whisper 模型名（默认 base）或 whisper-cli 的 ggml 模型路径", "language": "可选语言代码"},
            ),
            FunctionProcessor(
                "summarize_content", PostProcessDomain.AI_SUMMARY,
                "汇总元数据、探测、转写与关键帧，生成 summary.md 简报", summarize_content,
            ),
            FunctionProcessor(
                "organize_output", PostProcessDomain.ORGANIZE_DELIVER,
                "按类型复制产物到目标目录（不覆盖）并写 index.json", organize_output,
                {"target_dir": "默认 <run 目录>/organized"},
            ),
        ]
    )
