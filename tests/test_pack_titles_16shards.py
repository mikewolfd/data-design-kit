"""Unit and negative-control tests for scripts/pack_titles_16shards.py."""

from __future__ import annotations

import gzip
import hashlib
import importlib.util
import json
from pathlib import Path
import struct
import sys

import numpy as np
import pytest

SCRIPT_PATH = Path(__file__).parents[1] / "scripts" / "pack_titles_16shards.py"
_SPEC = importlib.util.spec_from_file_location("pack_titles_16shards", SCRIPT_PATH)
assert _SPEC and _SPEC.loader
PACKER = importlib.util.module_from_spec(_SPEC)
sys.modules["pack_titles_16shards"] = PACKER
_SPEC.loader.exec_module(PACKER)


def _write_synthetic_compact_ivf(ivf_dir: Path, *, total_docs: int = 160, dim: int = 256, scope: str = "public") -> tuple[np.ndarray, np.ndarray]:
    """Build a synthetic compact FSNVIVF1 directory matching title_semantic_plane._compact_osq."""
    ivf_dir.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(7)
    nlist = 4
    sizes = np.array([total_docs // nlist] * nlist, dtype="<u4")
    sizes[-1] += total_docs - int(sizes.sum())

    # Build centroids.bin sectioned container header.
    sizes_bytes = sizes.tobytes()
    header_json = json.dumps({"sections": {"list_sizes_u32": {"offset": 0, "nbytes": len(sizes_bytes)}}}).encode("utf-8")
    pad = (64 - ((16 + len(header_json)) % 64)) % 64
    data_offset = 16 + len(header_json) + pad
    header_json = json.dumps({"sections": {"list_sizes_u32": {"offset": data_offset, "nbytes": len(sizes_bytes)}}}).encode("utf-8")
    # Recompute exact padding if digit count changed.
    pad = (64 - ((16 + len(header_json)) % 64)) % 64
    data_offset = 16 + len(header_json) + pad
    if json.loads(header_json.decode("utf-8"))["sections"]["list_sizes_u32"]["offset"] != data_offset:
        header_json = json.dumps({"sections": {"list_sizes_u32": {"offset": data_offset, "nbytes": len(sizes_bytes)}}}).encode("utf-8")
        pad = (64 - ((16 + len(header_json)) % 64)) % 64
    cent_bytes = b"FSNVIVF1" + struct.pack("<Q", len(header_json)) + header_json + (b"\x00" * pad) + sizes_bytes
    (ivf_dir / "centroids.bin").write_bytes(cent_bytes)

    doc_ids = np.arange(1000, 1000 + total_docs, dtype="<u4")
    codes_orig = rng.integers(0, 4, size=(total_docs, dim), dtype=np.uint8)
    sb_orig = np.zeros((total_docs, 2), dtype="<f2")
    sb_orig[:, 0] = np.float16(0.25)
    sb_orig[:, 1] = np.float16(-0.5)
    sb_orig[0, 1] = np.float16(16.0)  # zero-norm sentinel

    q = codes_orig.reshape(-1, 32)
    pairs = q[:, :16] | (q[:, 16:] << np.uint8(2))
    packed = (pairs[:, ::2] | (pairs[:, 1::2] << np.uint8(4))).reshape(total_docs, dim // 4)
    rows = np.column_stack((packed, sb_orig.view(np.uint8)))

    buf = bytearray()
    cursor = 0
    for n in sizes:
        n_int = int(n)
        buf.extend(rows[cursor : cursor + n_int].tobytes())
        buf.extend(doc_ids[cursor : cursor + n_int].tobytes())
        cursor += n_int
    cluster_path = ivf_dir / "clusters_00.bin"
    cluster_path.write_bytes(bytes(buf))
    cluster_sha = hashlib.sha256(buf).hexdigest()

    manifest = {
        "magic": "FSNVIVF1",
        "schemaVersion": "1",
        "audienceScope": scope,
        "dim": dim,
        "nlist": nlist,
        "numDocs": total_docs,
        "fwhtSeed": 42,
        "files": {
            "centroids.bin": {"size": len(cent_bytes), "sha256": hashlib.sha256(cent_bytes).hexdigest()},
            "clusters.bin": {"size": len(buf), "sha256": cluster_sha},
        },
        "clusterShards": [
            {
                "key": "clusters_00.bin",
                "clusterStart": 0,
                "clusterEnd": nlist,
                "size": len(buf),
                "sha256": cluster_sha,
            }
        ],
    }
    (ivf_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return codes_orig, doc_ids


def test_osq2b_from_ivf_packs_16_balanced_shards_preserving_ids_and_fastscan_codes(tmp_path: Path) -> None:
    ivf_dir = tmp_path / "ivf"
    out_dir = tmp_path / "out"
    codes_orig, doc_ids_orig = _write_synthetic_compact_ivf(ivf_dir, total_docs=160, dim=256)

    rc = PACKER.main(["--mode", "osq2b-from-ivf", "--ivf-dir", str(ivf_dir), "--out-dir", str(out_dir)])
    assert rc == 0

    manifest = json.loads((out_dir / "shards_manifest.json").read_text(encoding="utf-8"))
    assert manifest["numShards"] == 16
    assert manifest["totalRows"] == 160
    assert manifest["codec"] == "osq_2b_fastscan"
    assert PACKER.DEFAULT_FWHT_SEED == 2026
    assert len(manifest["shards"]) == 16

    # Verify --release-digest override pins exact 64-hex digest.
    pinned_digest = "c" * 64
    pinned_dir = tmp_path / "out_pinned"
    assert (
        PACKER.main(
            [
                "--mode",
                "osq2b-from-ivf",
                "--ivf-dir",
                str(ivf_dir),
                "--out-dir",
                str(pinned_dir),
                "--release-digest",
                pinned_digest,
            ]
        )
        == 0
    )
    pinned_manifest = json.loads((pinned_dir / "shards_manifest.json").read_text(encoding="utf-8"))
    assert pinned_manifest["releaseDigest"] == pinned_digest
    assert PACKER.parse_shard_binary((pinned_dir / "shard_00.bin").read_bytes())["releaseDigestHex"] == pinned_digest

    recovered_ids: list[int] = []
    recovered_codes: list[np.ndarray] = []
    for entry in manifest["shards"]:
        blob = (out_dir / entry["file"]).read_bytes()
        assert hashlib.sha256(blob).hexdigest() == entry["sha256"]
        assert len(gzip.compress(blob, compresslevel=9, mtime=0)) == entry["gzipBytes"]
        parsed = PACKER.parse_shard_binary(blob)
        assert parsed["numRows"] == 10
        recovered_ids.extend(parsed["docIds"].tolist())
        n_rows = parsed["numRows"]
        m_pairs = 256 // 4
        blk_bytes = ((n_rows + 31) // 32) * m_pairs * 32
        blk = np.frombuffer(parsed["payload"][:blk_bytes], dtype=np.uint8).reshape(-1, m_pairs, 32)
        rows = blk.transpose(0, 2, 1).reshape(-1, m_pairs)[:n_rows]
        lo = rows & np.uint8(0x0F)
        hi = rows >> np.uint8(4)
        unpacked = np.empty((n_rows, 256), dtype=np.uint8)
        unpacked[:, 0::4] = lo & np.uint8(3)
        unpacked[:, 1::4] = (lo >> np.uint8(2)) & np.uint8(3)
        unpacked[:, 2::4] = hi & np.uint8(3)
        unpacked[:, 3::4] = (hi >> np.uint8(2)) & np.uint8(3)
        recovered_codes.append(unpacked)
        if entry["shardId"] == 0:
            sb0 = np.frombuffer(parsed["payload"][blk_bytes : blk_bytes + 4], dtype="<f2")
            assert float(sb0[1]) == 16.0  # zero-norm sentinel preserved

    assert recovered_ids == doc_ids_orig.tolist()
    assert np.array_equal(np.vstack(recovered_codes), codes_orig)


@pytest.mark.parametrize("mode,expected_codec,bits", [
    ("everett-4221", "everett_pca_4221", (4, 2, 2, 1)),
    ("everett-4321", "everett_pca_4321", (4, 3, 2, 1)),
])
def test_everett_modes_pack_centered_pca_shards_with_zero_mu_and_crc_integrity(
    tmp_path: Path,
    mode: str,
    expected_codec: str,
    bits: tuple[int, int, int, int],
) -> None:
    rng = np.random.default_rng(13)
    vecs = rng.normal(size=(96, 256)).astype(np.float32)
    vecs[5] = 0.0  # zero-norm row triggers +16.0 sentinel
    doc_ids = np.arange(500, 596, dtype="<u4")
    vec_path = tmp_path / "vecs.npy"
    ids_path = tmp_path / "ids.npy"
    out_dir = tmp_path / f"out_{mode}"
    np.save(vec_path, vecs)
    np.save(ids_path, doc_ids)

    rc = PACKER.main(
        [
            "--mode",
            mode,
            "--vectors",
            str(vec_path),
            "--doc-ids",
            str(ids_path),
            "--out-dir",
            str(out_dir),
            "--num-shards",
            "16",
            "--mu-tilde",
            "0",
        ]
    )
    assert rc == 0

    manifest = json.loads((out_dir / "shards_manifest.json").read_text(encoding="utf-8"))
    assert manifest["codec"] == expected_codec
    assert manifest["muTilde"] == 0
    assert (out_dir / "pca_basis.npy").is_file()
    basis = np.load(out_dir / "pca_basis.npy")
    # Orthonormal PCA eigenvectors quantized to FP16 for exact on-shard decode (no lambda^{1/2} scaling).
    assert np.allclose(basis.T @ basis, np.eye(256), atol=1e-2)
    svals = np.linalg.svd(basis, compute_uv=False)
    assert np.allclose(svals, 1.0, atol=1e-2)

    code_bytes = sum((64 * b) // 8 for b in bits)
    meta_bytes = 5 * 2
    basis_f16_bytes = 256 * 256 * 2
    seen_ids: list[int] = []
    for entry in manifest["shards"]:
        blob = (out_dir / entry["file"]).read_bytes()
        parsed = PACKER.parse_shard_binary(blob)
        assert parsed["meta"]["mu"] == 0
        assert parsed["meta"]["pcaBasisOffset"] == 0
        assert parsed["meta"]["pcaBasisF16Bytes"] == basis_f16_bytes
        assert hashlib.sha256(parsed["payload"][:basis_f16_bytes]).hexdigest() == parsed["meta"]["pcaBasisSha256"]
        assert [b["bits"] for b in parsed["meta"]["bands"]] == list(bits)
        assert len(parsed["payload"]) == basis_f16_bytes + parsed["numRows"] * (code_bytes + meta_bytes)
        seen_ids.extend(parsed["docIds"].tolist())
        if entry["shardId"] == 0:
            # Row 5 lives in shard 0 (rows 0..5).
            meta_arr = np.frombuffer(
                parsed["payload"][basis_f16_bytes + parsed["numRows"] * code_bytes :],
                dtype="<f2",
            ).reshape(parsed["numRows"], 5)
            assert float(meta_arr[5, 4]) == 16.0
    assert seen_ids == doc_ids.tolist()


def test_negative_controls_fail_closed(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    ivf_dir = tmp_path / "ivf_ok"
    _write_synthetic_compact_ivf(ivf_dir, total_docs=32, dim=256)

    # gzip budget exceeded -> exit 1
    assert (
        PACKER.main(
            [
                "--mode",
                "osq2b-from-ivf",
                "--ivf-dir",
                str(ivf_dir),
                "--out-dir",
                str(tmp_path / "out_tiny"),
                "--max-gzip-bytes",
                "200",
            ]
        )
        == 1
    )

    # non-public manifest refused -> exit 1
    priv_dir = tmp_path / "ivf_priv"
    _write_synthetic_compact_ivf(priv_dir, total_docs=32, dim=256, scope="enclave_private")
    assert (
        PACKER.main(["--mode", "osq2b-from-ivf", "--ivf-dir", str(priv_dir), "--out-dir", str(tmp_path / "out_priv")])
        == 1
    )

    # non-finite input vector refused -> exit 1
    bad_vecs = np.ones((16, 256), dtype=np.float32)
    bad_vecs[0, 0] = np.nan
    bad_path = tmp_path / "bad.npy"
    np.save(bad_path, bad_vecs)
    assert (
        PACKER.main(["--mode", "everett-4221", "--vectors", str(bad_path), "--out-dir", str(tmp_path / "out_bad")])
        == 1
    )

    # mu_tilde != 0 refused -> exit 1 with valid (NaN-free) vectors file and explicit stderr reason.
    good_vecs = np.ones((16, 256), dtype=np.float32)
    good_path = tmp_path / "good.npy"
    np.save(good_path, good_vecs)
    capsys.readouterr()
    assert (
        PACKER.main(
            [
                "--mode",
                "everett-4221",
                "--vectors",
                str(good_path),
                "--out-dir",
                str(tmp_path / "out_mu"),
                "--mu-tilde",
                "1.0",
            ]
        )
        == 1
    )
    assert "mu-tilde" in capsys.readouterr().err

    # invalid --release-digest refused -> exit 1
    assert (
        PACKER.main(
            [
                "--mode",
                "osq2b-from-ivf",
                "--ivf-dir",
                str(ivf_dir),
                "--out-dir",
                str(tmp_path / "out_bad_digest"),
                "--release-digest",
                "not-hex",
            ]
        )
        == 1
    )

    # CRC corruption caught by parser
    out_dir = tmp_path / "out_crc"
    assert PACKER.main(["--mode", "osq2b-from-ivf", "--ivf-dir", str(ivf_dir), "--out-dir", str(out_dir)]) == 0
    raw = bytearray((out_dir / "shard_00.bin").read_bytes())
    raw[-1] ^= 0xFF
    with pytest.raises(ValueError, match="CRC-32 mismatch"):
        PACKER.parse_shard_binary(bytes(raw))
