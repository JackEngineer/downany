"""Harness 数据模型：产物、步骤规格与结果、运行清单（可 JSON 往返）。"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from pathlib import Path
from typing import Any, Mapping, Optional


class ArtifactKind(str, Enum):
    VIDEO = "video"
    AUDIO = "audio"
    SUBTITLE = "subtitle"
    THUMBNAIL = "thumbnail"
    TRANSCRIPT = "transcript"
    SUMMARY = "summary"
    KEYFRAME = "keyframe"
    MANIFEST = "manifest"
    ARCHIVE = "archive"


class PostProcessDomain(str, Enum):
    MEDIA_OPS = "media_ops"
    ASR_SUBTITLES = "asr_subtitles"
    AI_SUMMARY = "ai_summary"
    ORGANIZE_DELIVER = "organize_deliver"


class StepStatus(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    COMPLETED = "completed"
    SKIPPED = "skipped"
    FAILED = "failed"


class PipelineStatus(str, Enum):
    PENDING = "pending"
    DOWNLOADING = "downloading"
    POST_PROCESSING = "post_processing"
    COMPLETED = "completed"
    FAILED = "failed"


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


@dataclass(frozen=True)
class Artifact:
    kind: ArtifactKind
    path: str
    producer: str = "source"
    metadata: Mapping[str, Any] = field(default_factory=dict)

    def exists(self) -> bool:
        return Path(self.path).exists()

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind.value,
            "path": self.path,
            "producer": self.producer,
            "metadata": dict(self.metadata),
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "Artifact":
        return cls(
            kind=ArtifactKind(data["kind"]),
            path=str(data["path"]),
            producer=str(data.get("producer") or "source"),
            metadata=dict(data.get("metadata") or {}),
        )


@dataclass(frozen=True)
class StepSpec:
    name: str
    params: Mapping[str, Any] = field(default_factory=dict)
    idempotency_key: Optional[str] = None

    @property
    def effective_key(self) -> str:
        """未显式给出时，以参数的稳定 JSON 哈希作为幂等键。"""
        if self.idempotency_key:
            return self.idempotency_key
        canonical = json.dumps(dict(self.params), sort_keys=True, ensure_ascii=False, default=str)
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "params": dict(self.params),
            "idempotency_key": self.effective_key,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "StepSpec":
        name = str(data.get("name") or "").strip()
        if not name:
            raise ValueError("step 缺少 name")
        params = data.get("params") or {}
        if not isinstance(params, Mapping):
            raise ValueError(f"step {name} 的 params 必须是对象")
        key = data.get("idempotency_key")
        return cls(name=name, params=dict(params), idempotency_key=str(key) if key else None)


@dataclass(frozen=True)
class StepResult:
    step_name: str
    domain: PostProcessDomain
    status: StepStatus
    produced: tuple[Artifact, ...] = ()
    message: str = ""
    error_code: Optional[str] = None
    duration_ms: int = 0
    idempotency_key: str = ""

    def produced_files_exist(self) -> bool:
        return all(artifact.exists() for artifact in self.produced)

    def to_dict(self) -> dict[str, Any]:
        return {
            "step_name": self.step_name,
            "domain": self.domain.value,
            "status": self.status.value,
            "produced": [artifact.to_dict() for artifact in self.produced],
            "message": self.message,
            "error_code": self.error_code,
            "duration_ms": self.duration_ms,
            "idempotency_key": self.idempotency_key,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "StepResult":
        return cls(
            step_name=str(data["step_name"]),
            domain=PostProcessDomain(data["domain"]),
            status=StepStatus(data["status"]),
            produced=tuple(Artifact.from_dict(item) for item in data.get("produced") or ()),
            message=str(data.get("message") or ""),
            error_code=data.get("error_code"),
            duration_ms=int(data.get("duration_ms") or 0),
            idempotency_key=str(data.get("idempotency_key") or ""),
        )


@dataclass
class RunManifest:
    run_id: str
    source_url: Optional[str]
    status: PipelineStatus
    work_dir: str
    source_artifacts: list[Artifact] = field(default_factory=list)
    step_results: list[StepResult] = field(default_factory=list)
    error: Optional[str] = None
    created_at: str = field(default_factory=utc_now_iso)
    updated_at: str = field(default_factory=utc_now_iso)

    def all_artifacts(self) -> list[Artifact]:
        artifacts = list(self.source_artifacts)
        for result in self.step_results:
            artifacts.extend(result.produced)
        return artifacts

    def to_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "source_url": self.source_url,
            "status": self.status.value,
            "work_dir": self.work_dir,
            "source_artifacts": [artifact.to_dict() for artifact in self.source_artifacts],
            "step_results": [result.to_dict() for result in self.step_results],
            "error": self.error,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "RunManifest":
        return cls(
            run_id=str(data["run_id"]),
            source_url=data.get("source_url"),
            status=PipelineStatus(data["status"]),
            work_dir=str(data["work_dir"]),
            source_artifacts=[Artifact.from_dict(item) for item in data.get("source_artifacts") or ()],
            step_results=[StepResult.from_dict(item) for item in data.get("step_results") or ()],
            error=data.get("error"),
            created_at=str(data.get("created_at") or utc_now_iso()),
            updated_at=str(data.get("updated_at") or utc_now_iso()),
        )

    def save_atomic(self, path: str | Path) -> None:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        self.updated_at = utc_now_iso()
        payload = json.dumps(self.to_dict(), ensure_ascii=False, indent=2)
        write_text_atomic(target, payload)

    @classmethod
    def load(cls, path: str | Path) -> "RunManifest":
        with open(path, "r", encoding="utf-8") as handle:
            return cls.from_dict(json.load(handle))


def write_text_atomic(target: Path, text: str) -> None:
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, target)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:
            pass
        raise
