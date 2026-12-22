"""Property checks for no-overwrite output publication (INV-2)."""

from __future__ import annotations

import hashlib
import itertools
from pathlib import Path

import pytest

from src.core.output_commit import publish_no_replace


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.mark.parametrize(
    "existing,attempt",
    list(
        itertools.product(
            (b"", b"a", b"existing-bytes-" + bytes(range(32)), b"\x00\xff" * 64),
            (b"new", b"replacement-payload", b"\x01\x02\x03", b""),
        )
    ),
)
def test_publish_no_replace_never_mutates_existing_target_bytes(
    tmp_path: Path, existing: bytes, attempt: bytes
):
    """INV-2: second publish must fail and leave the first artifact intact."""
    target = tmp_path / "clip.mp4"
    first_hidden = tmp_path / ".clip.mp4.downany-0123456789abcdef0123456789abcdef.tmp"
    first_hidden.write_bytes(existing)
    publish_no_replace(first_hidden, target)
    before = _sha256(target)

    second_hidden = tmp_path / ".clip.mp4.downany-fedcba9876543210fedcba9876543210.tmp"
    second_hidden.write_bytes(attempt)
    with pytest.raises(FileExistsError):
        publish_no_replace(second_hidden, target)

    assert target.exists()
    assert _sha256(target) == before
    assert target.read_bytes() == existing
    assert second_hidden.exists()


@pytest.mark.parametrize(
    "leaf",
    (
        "plain.mp4",
        "中文标题.mp4",
        "a b.mp4",
        "Title [id].mp4",
    ),
)
def test_first_publish_is_idempotent_on_content(tmp_path: Path, leaf: str):
    target = tmp_path / leaf
    hidden = tmp_path / f".{leaf}.downany-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.tmp"
    payload = b"payload-for-" + leaf.encode("utf-8", errors="surrogateescape")
    hidden.write_bytes(payload)
    publish_no_replace(hidden, target)
    assert target.read_bytes() == payload
    assert not hidden.exists()
