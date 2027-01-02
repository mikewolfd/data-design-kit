#!/usr/bin/env python3
"""Pack all-titles vectors into balanced `FSTSHD01` Worker shard binaries.

Dependency tier: Python 3.12+ stdlib + NumPy only (zero MLX, zero network).
Modes:
  - osq2b-from-ivf: reads compact `FSNVIVF1` (`manifest.json` + `centroids.bin` +
    `clusterShards` files like `clusters_00.bin`), preserves global `doc_ids` and
    exact `osq_2b` codes/scales/biases, and writes FastScan-transposed shards.
  - everett-4221 / everett-4321: fits centered PCA (no lambda^{1/2}, mu_tilde=0)
    on an FP16/FP32 `(N, D)` `.npy` matrix and quantizes `4 x 64d` (or `4 x D/4`)
    bands with exact Lloyd-Max Gaussian codebooks matching `vpack_core`.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
from pathlib import Path
import struct
import sys
from typing import Any
import zlib

import numpy as np

MAGIC = b"FSTSHD01"
HEADER_STRUCT = struct.Struct("<8sIIIIII32sIIII16s")
HEADER_BYTES = 96
FORMAT_VERSION = 1

CODEC_OSQ2B = 1
CODEC_EVERETT_4221 = 2
CODEC_EVERETT_4321 = 3

CODEC_NAMES: dict[int, str] = {
    CODEC_OSQ2B: "osq_2b_fastscan",
    CODEC_EVERETT_4221: "everett_pca_4221",
    CODEC_EVERETT_4321: "everett_pca_4321",
}

DEFAULT_NUM_SHARDS = 16
MAX_NUM_SHARDS = 32
DEFAULT_MAX_GZIP_BYTES = 9_500_000
DEFAULT_FWHT_SEED = 2026
HEX64_RE_CHARS = frozenset("0123456789abcdef")
EVERETT_SENTINEL_BIAS_F16 = np.float16(16.0)
OSQ2B_SENTINEL_BIAS_F16 = np.float16(16.0)

# Exact symmetric standard-normal N(0, 1) Lloyd-Max codebooks matching vpack_core::nvme_ivf_codecs.
_NTQ_POS_CENTROIDS: dict[int, tuple[float, ...]] = {
    1: (0.79788456,),
    2: (0.45278003, 1.51041761),
    3: (0.24509418, 0.75600528, 1.34390928, 2.15194570),
    4: (
        0.12839500,
        0.38804800,
        0.65675900,
        0.94234100,
        1.25623100,
        1.61804700,
        2.06901800,
        2.73259000,
    ),
}
_NTQ_POS_EDGES: dict[int, tuple[float, ...]] = {
    1: (),
    2: (0.98159882,),
    3: (0.50054973, 1.04995728, 1.74792749),
    4: (
        0.25822150,
        0.52240350,
        0.79955000,
        1.09928600,
        1.43713900,
        1.84353250,
        2.40080400,
    ),
}


def _sym_table(pos_vals: tuple[float, ...], *, include_zero: bool = False) -> np.ndarray:
    items = (*(-v for v in reversed(pos_vals)), 0.0, *pos_vals) if include_zero else (*(-v for v in reversed(pos_vals)), *pos_vals)
    arr = np.asarray(items, dtype=np.float32)
    arr.setflags(write=False)
    return arr


NTQ_CODEBOOKS: dict[int, np.ndarray] = {b: _sym_table(v) for b, v in _NTQ_POS_CENTROIDS.items()}
NTQ_EDGES: dict[int, np.ndarray] = {b: _sym_table(v, include_zero=True) for b, v in _NTQ_POS_EDGES.items()}


def crc32_ieee(*parts: bytes) -> int:
    """Standard IEEE 802.3 CRC-32 across byte parts (matches TS `crc32Ieee`)."""
    crc = 0
    for part in parts:
        crc = zlib.crc32(part, crc)
    return crc & 0xFFFFFFFF


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(256 * 1024):
            h.update(chunk)
    return h.hexdigest()


def _pad_meta_json(meta: dict[str, Any]) -> bytes:
    raw = json.dumps(meta, sort_keys=True, separators=(",", ":")).encode("utf-8")
    pad = (-len(raw)) % 4
    return raw + (b" " * pad)


def pack_shard_binary(
    *,
    codec_id: int,
    shard_id: int,
    num_shards: int,
    num_rows: int,
    dim: int,
    release_digest: bytes,
    meta: dict[str, Any],
    doc_ids: np.ndarray,
    payload: bytes,
) -> bytes:
    """Serialize one validated `FSTSHD01` binary shard with 96-byte header + IEEE CRC-32."""
    if codec_id not in CODEC_NAMES:
        raise ValueError(f"Unsupported codec_id: {codec_id}")
    if not (1 <= num_shards <= MAX_NUM_SHARDS):
        raise ValueError(f"num_shards must be in [1, {MAX_NUM_SHARDS}], got {num_shards}")
    if not (0 <= shard_id < num_shards):
        raise ValueError(f"shard_id {shard_id} out of range [0, {num_shards})")
    if dim <= 0 or dim % 4 != 0:
        raise ValueError(f"dim must be > 0 and divisible by 4, got {dim}")
    if len(release_digest) != 32:
        raise ValueError(f"release_digest must be 32 raw bytes, got {len(release_digest)}")
    if meta.get("audienceScope") != "public":
        raise ValueError("Refusing to pack non-public shard (audienceScope must be 'public')")

    ids = np.ascontiguousarray(doc_ids, dtype="<u4")
    if ids.ndim != 1 or ids.shape[0] != num_rows:
        raise ValueError(f"doc_ids shape {ids.shape} != ({num_rows},)")

    meta_bytes = _pad_meta_json(meta)
    doc_ids_bytes = ids.tobytes()
    header_prefix = HEADER_STRUCT.pack(
        MAGIC,
        FORMAT_VERSION,
        codec_id,
        shard_id,
        num_shards,
        num_rows,
        dim,
        release_digest,
        len(payload),
        len(doc_ids_bytes),
        len(meta_bytes),
        0,
        b"\x00" * 16,
    )[:76]
    crc = crc32_ieee(header_prefix, meta_bytes, doc_ids_bytes, payload)
    header = HEADER_STRUCT.pack(
        MAGIC,
        FORMAT_VERSION,
        codec_id,
        shard_id,
        num_shards,
        num_rows,
        dim,
        release_digest,
        len(payload),
        len(doc_ids_bytes),
        len(meta_bytes),
        crc,
        b"\x00" * 16,
    )
    return header + meta_bytes + doc_ids_bytes + payload


def parse_shard_binary(raw: bytes) -> dict[str, Any]:
    """Fail-closed parser verifying an `FSTSHD01` shard (mirrors TS `parseTitlesShardBinary`)."""
    if len(raw) < HEADER_BYTES:
        raise ValueError(f"Truncated FSTSHD01 shard ({len(raw)} < {HEADER_BYTES})")
    (
        magic,
        version,
        codec_id,
        shard_id,
        num_shards,
        num_rows,
        dim,
        digest,
        payload_bytes,
        doc_ids_bytes,
        meta_bytes_len,
        stored_crc,
        reserved,
    ) = HEADER_STRUCT.unpack_from(raw, 0)
    if magic != MAGIC:
        raise ValueError(f"Invalid magic: {magic!r}")
    if version != FORMAT_VERSION:
        raise ValueError(f"Unsupported version: {version}")
    if codec_id not in CODEC_NAMES:
        raise ValueError(f"Unsupported codec_id: {codec_id}")
    if reserved != b"\x00" * 16:
        raise ValueError("Non-zero reserved header bytes")
    if not (1 <= num_shards <= MAX_NUM_SHARDS) or shard_id >= num_shards:
        raise ValueError(f"Invalid shard topology ({shard_id}/{num_shards})")
    if doc_ids_bytes != num_rows * 4:
        raise ValueError(f"docIdsBytes {doc_ids_bytes} != {num_rows * 4}")
    expected_total = HEADER_BYTES + meta_bytes_len + doc_ids_bytes + payload_bytes
    if len(raw) != expected_total:
        raise ValueError(f"Length mismatch: got {len(raw)}, expected {expected_total}")
    computed_crc = crc32_ieee(raw[:76], raw[HEADER_BYTES:])
    if computed_crc != stored_crc:
        raise ValueError(f"CRC-32 mismatch: stored 0x{stored_crc:08x}, computed 0x{computed_crc:08x}")
    meta_end = HEADER_BYTES + meta_bytes_len
    doc_end = meta_end + doc_ids_bytes
    meta = json.loads(raw[HEADER_BYTES:meta_end].decode("utf-8"))
    if meta.get("audienceScope") != "public":
        raise ValueError("Non-public audienceScope refused")
    return {
        "codecId": codec_id,
        "codec": CODEC_NAMES[codec_id],
        "shardId": shard_id,
        "numShards": num_shards,
        "numRows": num_rows,
        "dim": dim,
        "releaseDigestHex": digest.hex(),
        "meta": meta,
        "docIds": np.frombuffer(raw[meta_end:doc_end], dtype="<u4").copy(),
        "payload": raw[doc_end:],
    }


def _parse_sectioned_container_bytes(raw: bytes, expected_magic: bytes) -> dict[str, Any]:
    if len(raw) < 16:
        raise ValueError(f"Truncated container ({len(raw)} B)")
    if raw[:8] != expected_magic:
        raise ValueError(f"Invalid container magic: expected {expected_magic!r}, got {raw[:8]!r}")
    hdr_len = int(struct.unpack_from("<Q", raw, 8)[0])
    if 16 + hdr_len > len(raw):
        raise ValueError(f"Corrupt header length {hdr_len} (size={len(raw)})")
    header = json.loads(raw[16 : 16 + hdr_len].decode("utf-8"))
    if not isinstance(header, dict) or not isinstance(header.get("sections"), dict):
        raise ValueError("Missing sections map in sectioned container header")
    return header


def unpack_compact_osq2b_rows(packed_rows: np.ndarray, dim: int) -> np.ndarray:
    """Invert `title_semantic_plane._rows` compact 2-bit nibble layout -> `[N, dim]` in `{0..3}`."""
    n = int(packed_rows.shape[0])
    expected_cols = dim // 4
    if packed_rows.ndim != 2 or int(packed_rows.shape[1]) != expected_cols:
        raise ValueError(f"Expected packed OSQ rows of shape [N, {expected_cols}], got {packed_rows.shape}")
    if n == 0:
        return np.empty((0, dim), dtype=np.uint8)
    blocks = packed_rows.reshape(n * (dim // 32), 8)
    pairs = np.empty((blocks.shape[0], 16), dtype=np.uint8)
    pairs[:, 0::2] = blocks & np.uint8(0x0F)
    pairs[:, 1::2] = blocks >> np.uint8(4)
    q = np.empty((blocks.shape[0], 32), dtype=np.uint8)
    q[:, :16] = pairs & np.uint8(3)
    q[:, 16:] = (pairs >> np.uint8(2)) & np.uint8(3)
    return q.reshape(n, dim)


def pack_osq2b_fastscan_blocks(codes_u8: np.ndarray) -> np.ndarray:
    """Pack `[N, D]` 2-bit codes in `{0..3}` into `[ceil(N/32), D//4, 32]` FastScan blocks."""
    c = np.asarray(codes_u8, dtype=np.uint8)
    n, d = int(c.shape[0]), int(c.shape[1])
    if d <= 0 or d % 4 != 0:
        raise ValueError(f"osq_2b FastScan requires dim > 0 divisible by 4, got {d}")
    if n == 0:
        return np.empty((0, d // 4, 32), dtype=np.uint8)
    n_blocks = (n + 31) // 32
    pad_n = n_blocks * 32
    if pad_n > n:
        padded = np.zeros((pad_n, d), dtype=np.uint8)
        padded[:n] = c & np.uint8(3)
    else:
        padded = c & np.uint8(3)
    nibs = padded[:, 0::2] | (padded[:, 1::2] << np.uint8(2))
    b_rows = nibs[:, 0::2] | (nibs[:, 1::2] << np.uint8(4))
    return np.ascontiguousarray(b_rows.reshape(n_blocks, 32, d // 4).transpose(0, 2, 1), dtype=np.uint8)


def pack_everett_band_codes(indices: np.ndarray, bits: int) -> np.ndarray:
    """LSB-first zero-padding bit-packer matching `vpack_core::codecs::nvme_ivf_codecs::dot_ntq_band`."""
    idx = np.asarray(indices, dtype=np.uint8)
    n, w = int(idx.shape[0]), int(idx.shape[1])
    out_bytes = (w * bits) // 8
    if n == 0:
        return np.empty((0, out_bytes), dtype=np.uint8)
    if bits == 1:
        return np.ascontiguousarray(np.packbits(idx & np.uint8(1), axis=1, bitorder="little"), dtype=np.uint8)
    if bits == 2:
        c = (idx & np.uint8(3)).reshape(n, w // 4, 4)
        return np.ascontiguousarray(
            c[:, :, 0] | (c[:, :, 1] << np.uint8(2)) | (c[:, :, 2] << np.uint8(4)) | (c[:, :, 3] << np.uint8(6)),
            dtype=np.uint8,
        )
    if bits == 3:
        c = (idx & np.uint8(7)).astype(np.uint32).reshape(n, w // 8, 8)
        u24 = (
            c[:, :, 0]
            | (c[:, :, 1] << np.uint32(3))
            | (c[:, :, 2] << np.uint32(6))
            | (c[:, :, 3] << np.uint32(9))
            | (c[:, :, 4] << np.uint32(12))
            | (c[:, :, 5] << np.uint32(15))
            | (c[:, :, 6] << np.uint32(18))
            | (c[:, :, 7] << np.uint32(21))
        )
        out = np.empty((n, w // 8, 3), dtype=np.uint8)
        out[:, :, 0] = (u24 & np.uint32(0xFF)).astype(np.uint8)
        out[:, :, 1] = ((u24 >> np.uint32(8)) & np.uint32(0xFF)).astype(np.uint8)
        out[:, :, 2] = ((u24 >> np.uint32(16)) & np.uint32(0xFF)).astype(np.uint8)
        return np.ascontiguousarray(out.reshape(n, out_bytes), dtype=np.uint8)
    if bits == 4:
        c = (idx & np.uint8(0x0F)).reshape(n, w // 2, 2)
        return np.ascontiguousarray(c[:, :, 0] | (c[:, :, 1] << np.uint8(4)), dtype=np.uint8)
    raise ValueError(f"Unsupported Everett band bits: {bits}")


def _balanced_slices(total: int, num_shards: int) -> list[tuple[int, int]]:
    base, rem = divmod(total, num_shards)
    spans: list[tuple[int, int]] = []
    start = 0
    for i in range(num_shards):
        count = base + (1 if i < rem else 0)
        spans.append((start, start + count))
        start += count
    return spans


def _verify_and_write_shards(
    *,
    out_dir: Path,
    shard_blobs: list[tuple[int, int, bytes]],
    codec_id: int,
    num_shards: int,
    total_rows: int,
    dim: int,
    release_digest_hex: str,
    max_gzip_bytes: int,
    extra_manifest: dict[str, Any],
) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)
    shard_entries: list[dict[str, Any]] = []
    for shard_id, num_rows, blob in shard_blobs:
        gz_bytes = len(gzip.compress(blob, compresslevel=9, mtime=0))
        if gz_bytes > max_gzip_bytes:
            raise ValueError(
                f"Shard {shard_id} gzip -9 size {gz_bytes} B exceeds max_gzip_bytes {max_gzip_bytes} B"
            )
        filename = f"shard_{shard_id:02d}.bin"
        dest = out_dir / filename
        dest.write_bytes(blob)
        shard_entries.append(
            {
                "shardId": shard_id,
                "file": filename,
                "numRows": num_rows,
                "rawBytes": len(blob),
                "gzipBytes": gz_bytes,
                "sha256": hashlib.sha256(blob).hexdigest(),
            }
        )

    manifest = {
        "schema": "fast-search/titles-shards-manifest",
        "version": FORMAT_VERSION,
        "codec": CODEC_NAMES[codec_id],
        "codecId": codec_id,
        "numShards": num_shards,
        "totalRows": total_rows,
        "dim": dim,
        "releaseDigest": release_digest_hex,
        "audienceScope": "public",
        "maxGzipBytes": max_gzip_bytes,
        "shards": shard_entries,
        **extra_manifest,
    }
    (out_dir / "shards_manifest.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return manifest


def _load_compact_ivf_osq2b(ivf_dir: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict[str, Any]]:
    manifest_path = ivf_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("magic") != "FSNVIVF1" or str(manifest.get("schemaVersion")) != "1":
        raise ValueError("Invalid FSNVIVF1 manifest.json")
    if manifest.get("audienceScope", "public") != "public":
        raise ValueError("Refusing non-public FSNVIVF1 manifest")
    dim = int(manifest["dim"])
    if dim <= 0 or dim % 32 != 0:
        raise ValueError(f"Compact OSQ-2b IVF requires dim > 0 divisible by 32, got {dim}")
    nlist = int(manifest["nlist"])
    total_docs = int(manifest["numDocs"])

    centroids_path = ivf_dir / "centroids.bin"
    cent_meta = manifest["files"]["centroids.bin"]
    if centroids_path.stat().st_size != int(cent_meta["size"]) or _sha256_file(centroids_path) != cent_meta["sha256"]:
        raise ValueError("centroids.bin size or SHA-256 mismatch")
    cent_raw = centroids_path.read_bytes()
    sections = _parse_sectioned_container_bytes(cent_raw, b"FSNVIVF1")["sections"]
    sizes_sec = sections["list_sizes_u32"]
    if int(sizes_sec["nbytes"]) != nlist * 4:
        raise ValueError("Invalid list_sizes_u32 section size")
    sizes = np.frombuffer(cent_raw, dtype="<u4", count=nlist, offset=int(sizes_sec["offset"]))
    if int(sizes.sum()) != total_docs:
        raise ValueError(f"sum(list_sizes_u32)={int(sizes.sum())} != numDocs={total_docs}")

    cluster_shards = manifest.get("clusterShards")
    if not isinstance(cluster_shards, list) or not cluster_shards:
        raise ValueError("manifest.json must contain compact clusterShards entries")

    row_stride = dim // 4 + 4
    all_codes = np.empty((total_docs, dim), dtype=np.uint8)
    all_sb = np.empty((total_docs, 4), dtype=np.uint8)
    all_doc_ids = np.empty((total_docs,), dtype="<u4")
    cursor = 0
    for cs in cluster_shards:
        key = str(cs["key"])
        if "/" in key or "\\" in key or key in (".", ".."):
            raise ValueError(f"Unsafe clusterShard key: {key}")
        cpath = ivf_dir / key
        if cpath.stat().st_size != int(cs["size"]) or _sha256_file(cpath) != cs["sha256"]:
            raise ValueError(f"Cluster shard {key} size or SHA-256 mismatch")
        first = int(cs["clusterStart"])
        end = int(cs["clusterEnd"])
        expected_bytes = int(sizes[first:end].sum()) * (row_stride + 4)
        if int(cs["size"]) != expected_bytes:
            raise ValueError(f"Cluster shard {key} size {cs['size']} != expected compact bytes {expected_bytes}")
        with cpath.open("rb") as inp:
            for cid in range(first, end):
                n = int(sizes[cid])
                if n == 0:
                    continue
                rows_buf = inp.read(n * row_stride)
                ids_buf = inp.read(n * 4)
                if len(rows_buf) != n * row_stride or len(ids_buf) != n * 4:
                    raise ValueError(f"Truncated cluster {cid} in {key}")
                rows_u8 = np.frombuffer(rows_buf, dtype=np.uint8).reshape(n, row_stride)
                ids = np.frombuffer(ids_buf, dtype="<u4")
                all_codes[cursor : cursor + n] = unpack_compact_osq2b_rows(rows_u8[:, : dim // 4], dim)
                all_sb[cursor : cursor + n] = rows_u8[:, dim // 4 :]
                all_doc_ids[cursor : cursor + n] = ids
                cursor += n
    if cursor != total_docs:
        raise ValueError(f"Decoded {cursor} rows != numDocs {total_docs}")

    digest_hex = manifest.get("releaseDigest")
    if not isinstance(digest_hex, str) or len(digest_hex) != 64:
        digest_hex = hashlib.sha256(
            f"osq2b:{cent_meta['sha256']}:{manifest['files']['clusters.bin']['sha256']}".encode("utf-8")
        ).hexdigest()
    meta_base = {
        "audienceScope": "public",
        "cluster_count": nlist,
        "fwhtSeed": int(manifest.get("fwhtSeed", DEFAULT_FWHT_SEED)),
        "qConst": 0.5,
    }
    return all_codes, all_sb, all_doc_ids, {"dim": dim, "releaseDigest": digest_hex, "meta": meta_base}


def _validate_release_digest(raw: str | None) -> str | None:
    if raw is None:
        return None
    val = raw.strip().lower()
    if len(val) != 64 or any(ch not in HEX64_RE_CHARS for ch in val):
        raise ValueError("--release-digest must be a 64-character hex SHA-256 string")
    return val


def pack_osq2b_from_ivf(
    *,
    ivf_dir: Path,
    out_dir: Path,
    num_shards: int,
    max_gzip_bytes: int,
    partition: str,
    release_digest_override: str | None = None,
) -> dict[str, Any]:
    """Partition compact `FSNVIVF1` `osq_2b` cluster rows into `num_shards` `FSTSHD01` files."""
    codes, sb, doc_ids, info = _load_compact_ivf_osq2b(ivf_dir)
    total = int(doc_ids.shape[0])
    dim = int(info["dim"])
    if np.any(doc_ids > 0x7FFFFFFF):
        raise ValueError("OSQ-2b FastScan docIds must fit non-negative signed i32 (<= 0x7fffffff)")
    digest_hex = release_digest_override or str(info["releaseDigest"])
    digest_bytes = bytes.fromhex(digest_hex)

    if partition == "round-robin":
        index_groups = [np.arange(s, total, num_shards) for s in range(num_shards)]
    else:
        index_groups = [np.arange(a, b) for a, b in _balanced_slices(total, num_shards)]

    blobs: list[tuple[int, int, bytes]] = []
    for shard_id, idxs in enumerate(index_groups):
        n_rows = int(idxs.shape[0])
        blk = pack_osq2b_fastscan_blocks(codes[idxs])
        sb_slice = np.ascontiguousarray(sb[idxs], dtype=np.uint8)
        payload = blk.tobytes() + sb_slice.tobytes()
        blob = pack_shard_binary(
            codec_id=CODEC_OSQ2B,
            shard_id=shard_id,
            num_shards=num_shards,
            num_rows=n_rows,
            dim=dim,
            release_digest=digest_bytes,
            meta=info["meta"],
            doc_ids=doc_ids[idxs],
            payload=payload,
        )
        blobs.append((shard_id, n_rows, blob))

    return _verify_and_write_shards(
        out_dir=out_dir,
        shard_blobs=blobs,
        codec_id=CODEC_OSQ2B,
        num_shards=num_shards,
        total_rows=total,
        dim=dim,
        release_digest_hex=digest_hex,
        max_gzip_bytes=max_gzip_bytes,
        extra_manifest={"partition": partition, "fwhtSeed": info["meta"]["fwhtSeed"]},
    )


def _fit_centered_pca_basis(x_unit: np.ndarray, *, max_samples: int = 65_536) -> np.ndarray:
    """Fit orthonormal centered PCA eigenvectors (`[D, D]`) without `lambda^{1/2}` scaling."""
    n, d = x_unit.shape
    if n > max_samples:
        step = max(1, n // max_samples)
        sample = x_unit[::step][:max_samples].astype(np.float64)
    else:
        sample = x_unit.astype(np.float64)
    mean = sample.mean(axis=0, keepdims=True)
    centered = sample - mean
    cov = (centered.T @ centered) / max(1, sample.shape[0] - 1)
    eigvals, eigvecs = np.linalg.eigh(cov)
    order = np.argsort(eigvals)[::-1]
    basis = np.ascontiguousarray(eigvecs[:, order], dtype=np.float32)
    return basis


def _encode_everett_rows(
    x_unit: np.ndarray,
    basis_f32: np.ndarray,
    band_dims: tuple[int, ...],
    band_bits: tuple[int, ...],
    zero_mask: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Quantize unit vectors rotated by centered PCA basis (`mu_tilde=0`, no `lambda^{1/2}`)."""
    n, d = x_unit.shape
    n_bands = len(band_dims)
    code_bytes_per_doc = sum((w * b) // 8 for w, b in zip(band_dims, band_bits))
    if n == 0:
        return (
            np.empty((0, code_bytes_per_doc), dtype=np.uint8),
            np.empty((0, n_bands + 1), dtype=np.float16),
        )
    r_rot = np.ascontiguousarray(x_unit @ basis_f32, dtype=np.float32)
    if np.any(zero_mask):
        r_rot[zero_mask] = np.float32(0.0)
    r_sq = np.sum(r_rot.astype(np.float64) ** 2, axis=1)

    codes = np.empty((n, code_bytes_per_doc), dtype=np.uint8)
    meta = np.empty((n, n_bands + 1), dtype=np.float16)

    col = 0
    coff = 0
    for bi, (w, bits) in enumerate(zip(band_dims, band_bits)):
        cnb = (w * bits) // 8
        xb = r_rot[:, col : col + w].astype(np.float64)
        xb_sq = np.sum(xb * xb, axis=1)
        sig = np.maximum(np.sqrt(xb_sq / float(w)), 1e-12)
        xn = (xb / sig[:, None]).astype(np.float32)
        q_idx = np.searchsorted(NTQ_EDGES[bits], xn).astype(np.uint8)
        u64 = NTQ_CODEBOOKS[bits][q_idx].astype(np.float64)
        u_sq = np.sum(u64 * u64, axis=1)
        dot_xu = np.sum(xb * u64, axis=1)
        s_mmse = np.where(u_sq > 1e-12, dot_xu / np.maximum(u_sq, 1e-12), 0.0)
        min_dot = np.maximum(1e-6 * np.sqrt(np.maximum(xb_sq * u_sq, 0.0)), 1e-12)
        s_raw = np.where(
            (xb_sq > 1e-12) & (dot_xu > min_dot),
            np.minimum(xb_sq / np.maximum(dot_xu, 1e-12), 65504.0),
            np.clip(s_mmse, 0.0, 65504.0),
        )
        meta[:, bi] = s_raw.astype(np.float16)
        codes[:, coff : coff + cnb] = pack_everett_band_codes(q_idx, bits)
        col += w
        coff += cnb

    # mu_tilde = 0 -> dot_mu_rhat = 0; q_const = 0.5 cancels bias = -0.5 for unit vectors.
    bias = np.clip(-0.5 * r_sq, -65504.0, 4.0).astype(np.float16)
    meta[:, n_bands] = bias
    if np.any(zero_mask):
        codes[zero_mask] = np.uint8(0)
        meta[zero_mask, :n_bands] = np.float16(0.0)
        meta[zero_mask, n_bands] = EVERETT_SENTINEL_BIAS_F16
    return codes, meta


def pack_everett_from_vectors(
    *,
    vectors_path: Path,
    doc_ids_path: Path | None,
    out_dir: Path,
    codec_id: int,
    num_shards: int,
    max_gzip_bytes: int,
    partition: str,
    release_digest_override: str | None = None,
) -> dict[str, Any]:
    """Fit centered PCA (`mu_tilde=0`, no `lambda^{1/2}`) and pack `(4,2,2,1)` or `(4,3,2,1)` shards."""
    raw_vecs = np.load(vectors_path, mmap_mode="r")
    if raw_vecs.ndim != 2 or raw_vecs.dtype.kind != "f":
        raise ValueError(f"Expected 2D float matrix in {vectors_path}, got shape={raw_vecs.shape}, dtype={raw_vecs.dtype}")
    total, dim = int(raw_vecs.shape[0]), int(raw_vecs.shape[1])
    if dim <= 0 or dim % 256 != 0:
        raise ValueError(f"4-band Everett-PCA requires dim > 0 divisible by 256, got {dim}")
    x = np.asarray(raw_vecs, dtype=np.float32)
    if not bool(np.all(np.isfinite(x))):
        raise ValueError("Input vectors contain non-finite values")
    norms = np.linalg.norm(x.astype(np.float64), axis=1)
    zero_mask = norms <= 1e-12
    x_unit = np.where(zero_mask[:, None], np.float32(0.0), x / np.where(zero_mask, 1.0, norms)[:, None].astype(np.float32))

    if doc_ids_path is not None:
        doc_ids = np.ascontiguousarray(np.load(doc_ids_path), dtype="<u4")
        if doc_ids.ndim != 1 or doc_ids.shape[0] != total:
            raise ValueError(f"doc_ids shape {doc_ids.shape} != ({total},)")
    else:
        doc_ids = np.arange(total, dtype="<u4")

    band_bits = (4, 2, 2, 1) if codec_id == CODEC_EVERETT_4221 else (4, 3, 2, 1)
    band_dims = (dim // 4,) * 4
    basis = _fit_centered_pca_basis(x_unit)
    # Round to FP16 before embedding and encoding so on-shard FP16 decode matches offline encoding identically.
    basis_f16 = np.ascontiguousarray(basis, dtype="<f2")
    basis_f16_bytes = basis_f16.tobytes()
    basis_f32_eff = basis_f16.astype(np.float32)
    basis_sha = hashlib.sha256(basis_f16_bytes).hexdigest()

    out_dir.mkdir(parents=True, exist_ok=True)
    basis_path = out_dir / "pca_basis.npy"
    np.save(basis_path, basis_f32_eff)
    digest_hex = release_digest_override or hashlib.sha256(
        f"{CODEC_NAMES[codec_id]}:{total}:{dim}:{basis_sha}:{_sha256_file(vectors_path)}".encode("utf-8")
    ).hexdigest()
    digest_bytes = bytes.fromhex(digest_hex)

    codes, meta_f16 = _encode_everett_rows(x_unit, basis_f32_eff, band_dims, band_bits, zero_mask)
    if partition == "round-robin":
        index_groups = [np.arange(s, total, num_shards) for s in range(num_shards)]
    else:
        index_groups = [np.arange(a, b) for a, b in _balanced_slices(total, num_shards)]

    shard_meta = {
        "audienceScope": "public",
        "bands": [{"width": w, "bits": b} for w, b in zip(band_dims, band_bits)],
        "mu": 0,
        "qConst": 0.5,
        "pcaBasisOffset": 0,
        "pcaBasisF16Bytes": len(basis_f16_bytes),
        "pcaBasisSha256": basis_sha,
    }
    blobs: list[tuple[int, int, bytes]] = []
    for shard_id, idxs in enumerate(index_groups):
        n_rows = int(idxs.shape[0])
        payload = (
            basis_f16_bytes
            + np.ascontiguousarray(codes[idxs], dtype=np.uint8).tobytes()
            + np.ascontiguousarray(meta_f16[idxs], dtype="<f2").tobytes()
        )
        blob = pack_shard_binary(
            codec_id=codec_id,
            shard_id=shard_id,
            num_shards=num_shards,
            num_rows=n_rows,
            dim=dim,
            release_digest=digest_bytes,
            meta=shard_meta,
            doc_ids=doc_ids[idxs],
            payload=payload,
        )
        blobs.append((shard_id, n_rows, blob))

    return _verify_and_write_shards(
        out_dir=out_dir,
        shard_blobs=blobs,
        codec_id=codec_id,
        num_shards=num_shards,
        total_rows=total,
        dim=dim,
        release_digest_hex=digest_hex,
        max_gzip_bytes=max_gzip_bytes,
        extra_manifest={
            "partition": partition,
            "pcaBasisFile": "pca_basis.npy",
            "pcaBasisF16Bytes": len(basis_f16_bytes),
            "pcaBasisSha256": basis_sha,
            "muTilde": 0,
        },
    )


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Pack all-titles vectors into FSTSHD01 shards.")
    parser.add_argument(
        "--mode",
        required=True,
        choices=("osq2b-from-ivf", "everett-4221", "everett-4321"),
    )
    parser.add_argument("--ivf-dir", type=Path, help="Compact FSNVIVF1 directory (osq2b-from-ivf)")
    parser.add_argument("--vectors", type=Path, help="FP16/FP32 (N, D) .npy matrix (everett-*)")
    parser.add_argument("--doc-ids", type=Path, help="Optional uint32 (N,) .npy global doc IDs")
    parser.add_argument("--out-dir", type=Path, required=True, help="Output shard directory")
    parser.add_argument("--num-shards", type=int, default=DEFAULT_NUM_SHARDS)
    parser.add_argument("--max-gzip-bytes", type=int, default=DEFAULT_MAX_GZIP_BYTES)
    parser.add_argument("--mu-tilde", type=float, default=0.0, help="Must be 0 for Everett modes")
    parser.add_argument(
        "--release-digest",
        type=str,
        default=None,
        help="Optional 64-hex SHA-256 releaseDigest pin (overrides derived digest)",
    )
    parser.add_argument(
        "--partition",
        choices=("balanced", "round-robin"),
        default="balanced",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_arg_parser().parse_args(argv)
    if not (1 <= args.num_shards <= MAX_NUM_SHARDS):
        print(f"error: --num-shards must be in [1, {MAX_NUM_SHARDS}]", file=sys.stderr)
        return 1
    if args.max_gzip_bytes <= HEADER_BYTES:
        print("error: --max-gzip-bytes must exceed 96 bytes", file=sys.stderr)
        return 1
    if not math.isfinite(args.mu_tilde) or args.mu_tilde != 0.0:
        print("error: --mu-tilde must be 0", file=sys.stderr)
        return 1

    try:
        release_digest_override = _validate_release_digest(args.release_digest)
        if args.mode == "osq2b-from-ivf":
            if args.ivf_dir is None:
                raise ValueError("--ivf-dir is required for osq2b-from-ivf")
            manifest = pack_osq2b_from_ivf(
                ivf_dir=args.ivf_dir,
                out_dir=args.out_dir,
                num_shards=args.num_shards,
                max_gzip_bytes=args.max_gzip_bytes,
                partition=args.partition,
                release_digest_override=release_digest_override,
            )
        else:
            if args.vectors is None:
                raise ValueError("--vectors is required for everett-* modes")
            codec_id = CODEC_EVERETT_4221 if args.mode == "everett-4221" else CODEC_EVERETT_4321
            manifest = pack_everett_from_vectors(
                vectors_path=args.vectors,
                doc_ids_path=args.doc_ids,
                out_dir=args.out_dir,
                codec_id=codec_id,
                num_shards=args.num_shards,
                max_gzip_bytes=args.max_gzip_bytes,
                partition=args.partition,
                release_digest_override=release_digest_override,
            )
    except Exception as exc:  # noqa: BLE001
        print(f"pack_titles_16shards error: {exc}", file=sys.stderr)
        return 1

    print(
        json.dumps(
            {
                "ok": True,
                "codec": manifest["codec"],
                "numShards": manifest["numShards"],
                "totalRows": manifest["totalRows"],
                "maxGzipBytesObserved": max(s["gzipBytes"] for s in manifest["shards"]),
                "releaseDigest": manifest["releaseDigest"],
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
