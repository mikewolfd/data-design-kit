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


def _unpack_everett_indices(packed: np.ndarray, width: int, bits: int) -> np.ndarray:
    n = int(packed.shape[0])
    if bits == 1:
        return np.unpackbits(packed, axis=1, bitorder="little")
    if bits == 2:
        out = np.empty((n, width // 4, 4), dtype=np.uint8)
        for j in range(4):
            out[:, :, j] = (packed >> np.uint8(2 * j)) & np.uint8(3)
        return out.reshape(n, width)
    if bits == 3:
        p = packed.reshape(n, width // 8, 3).astype(np.uint32)
        u = p[:, :, 0] | (p[:, :, 1] << np.uint32(8)) | (p[:, :, 2] << np.uint32(16))
        out = np.empty((n, width // 8, 8), dtype=np.uint8)
        for j in range(8):
            out[:, :, j] = ((u >> np.uint32(3 * j)) & np.uint32(7)).astype(np.uint8)
        return out.reshape(n, width)
    if bits == 4:
        out = np.empty((n, width // 2, 2), dtype=np.uint8)
        out[:, :, 0] = packed & np.uint8(0x0F)
        out[:, :, 1] = packed >> np.uint8(4)
        return out.reshape(n, width)
    raise AssertionError(f"unexpected bits={bits}")


def test_everett_42_packs_centered_pca_fwht_with_mu_vector_and_accurate_cosine_scores(tmp_path: Path) -> None:
    rng = np.random.default_rng(2027)
    n, dim = 320, 256
    # Non-zero-mean anisotropic distribution with ||mu|| ~ 0.70.
    anchor_dir = np.zeros((dim,), dtype=np.float32)
    anchor_dir[:16] = 0.25  # unit norm
    # Give leading principal axes larger variance while keeping ||noise|| ~ 0.7 so ||mu|| ~ 0.70.
    scales = np.exp(-np.linspace(0.0, 2.5, dim)).astype(np.float32)
    scales /= np.linalg.norm(scales)
    raw = 0.75 * anchor_dir[None, :] + 0.72 * (rng.normal(size=(n, dim)).astype(np.float32) * scales[None, :])
    vecs = raw / np.linalg.norm(raw, axis=1, keepdims=True)
    # Keep row 5 as zero-norm sentinel; plant coherent neighbors around anchors.
    query_anchors = (10, 45, 90, 140, 200, 260)
    for qi in query_anchors:
        for off, alpha in ((1, 0.94), (2, 0.90), (3, 0.86), (4, 0.82)):
            noise = rng.normal(size=(dim,)).astype(np.float32)
            noise -= float(np.dot(noise, vecs[qi])) * vecs[qi]
            noise /= np.linalg.norm(noise)
            nb = alpha * vecs[qi] + np.sqrt(1.0 - alpha * alpha) * noise
            vecs[qi + off] = nb / np.linalg.norm(nb)
    vecs[5] = 0.0
    doc_ids = np.arange(1000, 1000 + n, dtype="<u4")

    vec_path = tmp_path / "vecs_42.npy"
    ids_path = tmp_path / "ids_42.npy"
    out_dir = tmp_path / "out_42"
    np.save(vec_path, vecs)
    np.save(ids_path, doc_ids)

    rc = PACKER.main(
        [
            "--mode",
            "everett-42",
            "--vectors",
            str(vec_path),
            "--doc-ids",
            str(ids_path),
            "--out-dir",
            str(out_dir),
            "--num-shards",
            "16",
        ]
    )
    assert rc == 0

    manifest = json.loads((out_dir / "shards_manifest.json").read_text(encoding="utf-8"))
    assert manifest["codec"] == "everett_pca"
    assert manifest["codecId"] == 4
    assert manifest["fwhtSeed"] == 2026
    assert manifest["bands"] == [{"width": 128, "bits": 4}, {"width": 128, "bits": 2}]
    assert manifest["muVectorFile"] == "mu_vector.npy"

    valid_mask = np.ones((n,), dtype=bool)
    valid_mask[5] = False
    expected_mu = vecs[valid_mask].astype(np.float64).mean(axis=0).astype(np.float32)
    mu_norm = float(np.linalg.norm(expected_mu))
    assert 0.55 <= mu_norm <= 0.90, f"expected strong non-zero mean, got ||mu||={mu_norm}"

    mu_saved = np.load(out_dir / "mu_vector.npy")
    assert np.allclose(mu_saved, expected_mu, atol=1e-6)
    basis_saved = np.load(out_dir / "pca_basis.npy")
    assert np.allclose(basis_saved.T @ basis_saved, np.eye(dim), atol=1e-2)

    # Check exact FP32 orthogonality before FP16 rounding.
    _, raw_pca = PACKER._fit_everett_pca_basis_centered(vecs, ~valid_mask)
    fused_f32 = PACKER._fuse_everett_pca_basis(raw_pca, (128, 128), fwht_seed=2026)
    assert float(np.max(np.abs(fused_f32.T @ fused_f32 - np.eye(dim, dtype=np.float32)))) <= 1e-5

    basis_f16_bytes = dim * dim * 2
    code_bytes_per_doc = (128 * 4) // 8 + (128 * 2) // 8  # 64 + 32 = 96
    meta_bytes_per_doc = 3 * 2  # 6

    all_ids: list[int] = []
    all_scores_parts: list[np.ndarray] = []
    all_true_parts: list[np.ndarray] = []
    queries = np.stack([vecs[qi] for qi in query_anchors], axis=0)
    mu_f32 = mu_saved.astype(np.float32)
    mu_norm_sq = float(np.sum(mu_f32.astype(np.float64) ** 2))
    q_consts = np.asarray(
        [np.float32(np.float32(float(np.dot(q.astype(np.float64), mu_f32.astype(np.float64)))) + np.float32(0.5 - 0.5 * mu_norm_sq)) for q in queries],
        dtype=np.float32,
    )

    for entry in manifest["shards"]:
        blob = (out_dir / entry["file"]).read_bytes()
        parsed = PACKER.parse_shard_binary(blob)
        assert parsed["codecId"] == 4
        assert parsed["codec"] == "everett_pca"
        assert "mu" not in parsed["meta"]
        assert parsed["meta"]["fwhtSeed"] == 2026
        assert parsed["meta"]["bands"] == [{"width": 128, "bits": 4}, {"width": 128, "bits": 2}]
        assert len(parsed["meta"]["muVector"]) == dim
        assert np.allclose(parsed["meta"]["muVector"], expected_mu, atol=1e-6)
        n_rows = parsed["numRows"]
        assert len(parsed["payload"]) == basis_f16_bytes + n_rows * (code_bytes_per_doc + meta_bytes_per_doc)
        all_ids.extend(parsed["docIds"].tolist())

        shard_basis = np.frombuffer(parsed["payload"][:basis_f16_bytes], dtype="<f2").reshape(dim, dim).astype(np.float32)
        codes_end = basis_f16_bytes + n_rows * code_bytes_per_doc
        codes = np.frombuffer(parsed["payload"][basis_f16_bytes:codes_end], dtype=np.uint8).reshape(n_rows, code_bytes_per_doc)
        meta_f16 = np.frombuffer(parsed["payload"][codes_end:], dtype="<f2").reshape(n_rows, 3)

        if entry["shardId"] == 0:
            assert float(meta_f16[5, 2]) == 16.0  # zero-norm sentinel

        q_rot = queries @ shard_basis
        u0 = PACKER.NTQ_CODEBOOKS[4][_unpack_everett_indices(codes[:, :64], 128, 4)]
        u1 = PACKER.NTQ_CODEBOOKS[2][_unpack_everett_indices(codes[:, 64:], 128, 2)]
        dot0 = (q_rot[:, :128] @ u0.T) * meta_f16[:, 0].astype(np.float32)[None, :]
        dot1 = (q_rot[:, 128:] @ u1.T) * meta_f16[:, 1].astype(np.float32)[None, :]
        bias = meta_f16[:, 2].astype(np.float32)
        scores = q_consts[:, None] + bias[None, :] + dot0 + dot1
        scores[:, bias > 8.0] = 0.0
        all_scores_parts.append(scores)
        doc_rows = parsed["docIds"] - 1000
        all_true_parts.append(queries @ vecs[doc_rows].T)

    assert all_ids == doc_ids.tolist()
    all_scores = np.hstack(all_scores_parts)
    all_true = np.hstack(all_true_parts)
    valid_cols = np.arange(n) != 5
    mae = float(np.mean(np.abs(all_scores[:, valid_cols] - all_true[:, valid_cols])))
    assert mae < 0.03, f"expected mean abs cosine error < 0.03, got {mae}"
    assert np.all(all_scores[:, 5] == 0.0)

    recalls = []
    for qi in range(len(query_anchors)):
        true_top10 = set(np.argsort(-all_true[qi])[:10].tolist())
        got_top10 = set(np.argsort(-all_scores[qi])[:10].tolist())
        recalls.append(len(true_top10 & got_top10) / 10.0)
    mean_r10 = float(np.mean(recalls))
    assert mean_r10 >= 0.90, f"expected mean R@10 >= 0.90, got {mean_r10}"

    # Verify custom bands (including width=64 fwht64x2 and 3-bit packing) and custom fwht_seed.
    custom_dir = tmp_path / "out_custom"
    assert (
        PACKER.main(
            [
                "--mode",
                "everett-42",
                "--vectors",
                str(vec_path),
                "--out-dir",
                str(custom_dir),
                "--num-shards",
                "1",
                "--band-dims",
                "64,64,128",
                "--band-bits",
                "4,3,2",
                "--fwht-seed",
                "99",
            ]
        )
        == 0
    )
    cparsed = PACKER.parse_shard_binary((custom_dir / "shard_00.bin").read_bytes())
    assert cparsed["meta"]["fwhtSeed"] == 99
    assert cparsed["meta"]["bands"] == [
        {"width": 64, "bits": 4},
        {"width": 64, "bits": 3},
        {"width": 128, "bits": 2},
    ]
    custom_cbytes = (64 * 4) // 8 + (64 * 3) // 8 + (128 * 2) // 8
    assert len(cparsed["payload"]) == basis_f16_bytes + n * (custom_cbytes + 4 * 2)


def test_everett_42_negative_controls_fail_closed(tmp_path: Path) -> None:
    dim = 256
    digest = b"\xaa" * 32
    basis_bytes = b"\x00" * (dim * dim * 2)
    doc_ids = np.array([1], dtype="<u4")

    # codecId=4 missing meta.bands fails closed in parse_shard_binary.
    no_bands_blob = PACKER.pack_shard_binary(
        codec_id=PACKER.CODEC_EVERETT_GENERAL,
        shard_id=0,
        num_shards=1,
        num_rows=1,
        dim=dim,
        release_digest=digest,
        meta={"audienceScope": "public", "muVector": [0.0] * dim},
        doc_ids=doc_ids,
        payload=basis_bytes,
    )
    with pytest.raises(ValueError, match="requires explicit meta.bands"):
        PACKER.parse_shard_binary(no_bands_blob)

    # Invalid muVector cases fail closed in parse_shard_binary.
    good_bands = [{"width": 128, "bits": 4}, {"width": 128, "bits": 2}]
    for bad_mu in (
        None,
        "bad",
        [0.0] * (dim - 1),
        [float("nan")] + [0.0] * (dim - 1),
        [float("inf")] + [0.0] * (dim - 1),
        [1e40] + [0.0] * (dim - 1),
        [True] + [0.0] * (dim - 1),
        ["0.1"] + [0.0] * (dim - 1),
    ):
        blob = PACKER.pack_shard_binary(
            codec_id=PACKER.CODEC_EVERETT_GENERAL,
            shard_id=0,
            num_shards=1,
            num_rows=1,
            dim=dim,
            release_digest=digest,
            meta={"audienceScope": "public", "bands": good_bands, "muVector": bad_mu},
            doc_ids=doc_ids,
            payload=basis_bytes + b"\x00" * (96 + 6),
        )
        with pytest.raises(ValueError, match="muVector"):
            PACKER.parse_shard_binary(blob)

    # CLI argument guards.
    vec_path = tmp_path / "v.npy"
    np.save(vec_path, np.ones((16, 256), dtype=np.float32))
    assert PACKER.main(["--mode", "everett-42", "--vectors", str(vec_path), "--out-dir", str(tmp_path / "o1"), "--band-dims", "128,128"]) == 1
    assert PACKER.main(["--mode", "everett-4221", "--vectors", str(vec_path), "--out-dir", str(tmp_path / "o2"), "--band-dims", "64,64,64,64", "--band-bits", "4,2,2,1"]) == 1
    assert PACKER.main(["--mode", "everett-42", "--vectors", str(vec_path), "--out-dir", str(tmp_path / "o3"), "--band-dims", "64,128", "--band-bits", "4,2"]) == 1
    assert PACKER.main(["--mode", "everett-42", "--vectors", str(vec_path), "--out-dir", str(tmp_path / "o4"), "--band-dims", "128,128", "--band-bits", "4,0"]) == 1
    assert PACKER.main(["--mode", "everett-42", "--vectors", str(vec_path), "--out-dir", str(tmp_path / "o5"), "--fwht-seed", "-1"]) == 1
    v128 = tmp_path / "v128.npy"
    np.save(v128, np.ones((16, 128), dtype=np.float32))
    assert PACKER.main(["--mode", "everett-42", "--vectors", str(v128), "--out-dir", str(tmp_path / "o6")]) == 1
