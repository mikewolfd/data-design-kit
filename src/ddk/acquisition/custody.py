"""Workspace-resident content-addressed object custody and append-only checkpoint journals."""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from .contracts import (
    INLINE_WITNESS_MAX_BYTES,
    ContentObjectRef,
    canonical_json_bytes,
    sha256_hex,
)

_SAFE_SLUG_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _safe_component(value: str) -> str:
    """Return a filesystem-safe deterministic filename slug for *value*."""
    cleaned = _SAFE_SLUG_RE.sub("_", value).strip("._") or "source"
    digest = sha256_hex(value.encode("utf-8"))[:12]
    return f"{cleaned[:48]}-{digest}"


def _atomic_write(path: Path, data: bytes) -> int:
    """Atomically write *data* to *path* and return number of bytes written."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return len(data)


def _file_sha256(path: Path, chunk_size: int = 65536) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


class DocSpecWorkspaceCustody:
    """Content-addressed object store and checkpoint journal inside a DocSpec workspace."""

    def __init__(self, workspace: str | Path) -> None:
        self.workspace = Path(workspace).resolve()
        self.root = self.workspace / "acquisition_custody"
        self.blobs_dir = self.root / "blobs" / "sha256"
        self.state_dir = self.root / "state"
        self.checkpoints_dir = self.root / "checkpoints"
        self.partials_dir = self.root / "partials"
        self.inputs_dir = self.root / "declared_inputs"

    def blob_path(self, digest: str) -> Path:
        """Return canonical content-addressed blob path for SHA-256 *digest*."""
        if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
            raise ValueError(f"Invalid SHA-256 digest: {digest!r}")
        return self.blobs_dir / digest[:2] / digest

    def has_blob(self, digest: str, expected_size: int | None = None) -> bool:
        """Return True if *digest* exists in custody and passes byte integrity verification."""
        path = self.blob_path(digest)
        if not path.is_file():
            return False
        try:
            st = path.stat()
        except OSError:
            return False
        if expected_size is not None and st.st_size != expected_size:
            return False
        return _file_sha256(path) == digest

    def store_bytes(
        self,
        data: bytes,
        *,
        media_type: str | None = None,
        externalized: bool = False,
    ) -> tuple[ContentObjectRef, int]:
        """Store *data* idempotently in content-addressed custody; returns (ref, bytes_written)."""
        digest = sha256_hex(data)
        path = self.blob_path(digest)
        object_key = str(path.relative_to(self.workspace))
        ref = ContentObjectRef(
            sha256=digest,
            byte_size=len(data),
            object_key=object_key,
            media_type=media_type,
            externalized=externalized,
        )
        if path.is_file():
            try:
                st = path.stat()
                if st.st_size == len(data) and _file_sha256(path) == digest:
                    return ref, 0
            except OSError:
                pass
        written = _atomic_write(path, data)
        return ref, written

    def read_bytes(self, ref_or_sha: ContentObjectRef | str) -> bytes | None:
        """Read and verify content bytes from custody, returning None if missing."""
        digest = ref_or_sha.sha256 if isinstance(ref_or_sha, ContentObjectRef) else str(ref_or_sha)
        path = self.blob_path(digest)
        if not path.is_file():
            return None
        raw = path.read_bytes()
        if sha256_hex(raw) != digest:
            raise ValueError(f"Custody blob corruption detected for sha256={digest}")
        if isinstance(ref_or_sha, ContentObjectRef) and len(raw) != ref_or_sha.byte_size:
            raise ValueError(f"Custody blob size mismatch for sha256={digest}")
        return raw

    def store_witness(
        self,
        witness: Any,
        *,
        media_type: str = "application/json",
    ) -> tuple[Any | None, ContentObjectRef | None, int]:
        """Keep witnesses <= 64 KiB inline; externalize larger witnesses into custody blobs."""
        if witness is None:
            return None, None, 0
        encoded = canonical_json_bytes(witness)
        if len(encoded) <= INLINE_WITNESS_MAX_BYTES:
            return witness, None, 0
        ref, written = self.store_bytes(encoded, media_type=media_type, externalized=True)
        return None, ref, written

    def state_path(self, source_id: str) -> Path:
        """Return retained state snapshot path for *source_id*."""
        return self.state_dir / f"{_safe_component(source_id)}.json"

    def load_source_state(self, source_id: str) -> dict[str, Any] | None:
        """Load the latest retained state snapshot for *source_id*, or None if absent."""
        path = self.state_path(source_id)
        if not path.is_file():
            return None
        return json.loads(path.read_text(encoding="utf-8"))

    def save_source_state(self, source_id: str, state: Mapping[str, Any]) -> int:
        """Atomically persist retained source state snapshot and return bytes written."""
        payload = canonical_json_bytes(dict(state)) + b"\n"
        return _atomic_write(self.state_path(source_id), payload)

    def checkpoint_path(self, source_id: str) -> Path:
        """Return append-only JSONL checkpoint journal path for *source_id*."""
        return self.checkpoints_dir / f"{_safe_component(source_id)}.jsonl"

    def append_checkpoint(self, source_id: str, event: Mapping[str, Any]) -> int:
        """Append one checkpoint event to the JSONL journal and return bytes written."""
        path = self.checkpoint_path(source_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        line = canonical_json_bytes(dict(event)) + b"\n"
        with path.open("ab") as handle:
            handle.write(line)
            handle.flush()
            os.fsync(handle.fileno())
        return len(line)

    def load_checkpoints(self, source_id: str) -> list[dict[str, Any]]:
        """Read valid checkpoint entries for *source_id* (tolerating a torn tail line cleanly)."""
        path = self.checkpoint_path(source_id)
        if not path.is_file():
            return []
        entries: list[dict[str, Any]] = []
        raw = path.read_bytes()
        for line in raw.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            try:
                decoded = json.loads(stripped.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                # Interrupted tail write: ignore trailing partial line safely.
                continue
            if isinstance(decoded, dict):
                entries.append(decoded)
        return entries

    def clear_checkpoints(self, source_id: str) -> None:
        """Remove active checkpoint journal for *source_id* once superseded cleanly."""
        path = self.checkpoint_path(source_id)
        path.unlink(missing_ok=True)

    def _partial_paths(self, partial_key: str) -> tuple[Path, Path]:
        slug = _safe_component(partial_key)
        return self.partials_dir / f"{slug}.part", self.partials_dir / f"{slug}.meta.json"

    def load_partial_bytes(self, partial_key: str) -> tuple[bytes, dict[str, Any]] | None:
        """Load verified partial download buffer and metadata for Byte-Range resume."""
        part_path, meta_path = self._partial_paths(partial_key)
        if not part_path.is_file() or not meta_path.is_file():
            return None
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        data = part_path.read_bytes()
        expected_sha = meta.get("partial_sha256")
        expected_len = meta.get("partial_bytes")
        if expected_len is not None and len(data) != int(expected_len):
            return None
        if expected_sha is not None and sha256_hex(data) != expected_sha:
            return None
        return data, meta

    def save_partial_bytes(
        self,
        partial_key: str,
        data: bytes,
        *,
        etag: str | None = None,
        last_modified: str | None = None,
        total_bytes: int | None = None,
        root_attempt_id: str | None = None,
    ) -> int:
        """Persist a verified partial download buffer for subsequent HTTP Range resumption."""
        part_path, meta_path = self._partial_paths(partial_key)
        meta = {
            "partial_bytes": len(data),
            "partial_sha256": sha256_hex(data),
            "etag": etag,
            "last_modified": last_modified,
            "total_bytes": total_bytes,
            "root_attempt_id": root_attempt_id,
        }
        written = _atomic_write(part_path, data)
        written += _atomic_write(meta_path, canonical_json_bytes(meta) + b"\n")
        return written

    def clear_partial_bytes(self, partial_key: str) -> None:
        """Delete temporary partial download buffer once full object enters blob custody."""
        part_path, meta_path = self._partial_paths(partial_key)
        part_path.unlink(missing_ok=True)
        meta_path.unlink(missing_ok=True)

    def write_declared_parquet(self, name: str, data: bytes) -> tuple[Path, int]:
        """Write a materialized Parquet declared-input table if bytes differ from existing file."""
        target = self.inputs_dir / f"{_safe_component(name)}.parquet"
        digest = sha256_hex(data)
        if target.is_file():
            existing = target.read_bytes()
            if len(existing) == len(data) and sha256_hex(existing) == digest:
                return target, 0
        written = _atomic_write(target, data)
        return target, written


__all__ = ["DocSpecWorkspaceCustody"]
