"""Verify PEP 639 license metadata, LICENSE, and NOTICE bytes in the built wheel."""

from __future__ import annotations

import shutil
import subprocess
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_built_wheel_declares_apache_and_includes_license_and_notice(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None, "uv binary required to verify wheel license metadata"
    out_dir = tmp_path / "dist"
    subprocess.run(
        [uv, "build", "--wheel", "--out-dir", str(out_dir), str(ROOT)],
        check=True,
        capture_output=True,
        text=True,
    )
    wheels = list(out_dir.glob("data_design_kit-*.whl"))
    assert len(wheels) == 1
    with zipfile.ZipFile(wheels[0]) as zf:
        metadata_names = [n for n in zf.namelist() if n.endswith(".dist-info/METADATA")]
        assert len(metadata_names) == 1
        metadata = zf.read(metadata_names[0]).decode("utf-8")
        assert "License-Expression: Apache-2.0\n" in metadata
        assert "License-File: LICENSE\n" in metadata
        assert "License-File: NOTICE\n" in metadata
        for fname in ("LICENSE", "NOTICE"):
            entries = [n for n in zf.namelist() if n.endswith(f".dist-info/licenses/{fname}")]
            assert len(entries) == 1, f"Missing {fname} in wheel"
            assert zf.read(entries[0]) == (ROOT / fname).read_bytes()
        notice_text = (ROOT / "NOTICE").read_text(encoding="utf-8")
        assert "Michael F. Deeb and TealWolf Consulting LLC" in notice_text


def test_external_generation_forwards_publisher_discovery_extension(tmp_path: Path) -> None:
    import hashlib
    import pyarrow as pa
    import pyarrow.parquet as pq
    from ddk import publication as dp
    from ddk.catalog_delivery import load_catalog_artifacts
    from ddk.documents import json_dumps

    pq_path = tmp_path / "sample.parquet"
    pq.write_table(pa.table({"id": ["a"]}), pq_path)
    contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:odcs:sample",
        "name": "Sample",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "id": "sample",
                "name": "sample",
                "logicalType": "object",
                "dataGranularityDescription": "One row.",
                "properties": [{"name": "id", "logicalType": "string", "physicalType": "string", "required": True}],
            }
        ],
    }
    source_sha = hashlib.sha256((json_dumps(contract) + "\n").encode("utf-8")).hexdigest()
    spec = dp.ExternalTableSpec(
        "sample",
        contract,
        (dp.ExternalParquetObjectSpec("sample", "data/sample.parquet", hashlib.sha256(pq_path.read_bytes()).hexdigest(), pq_path.stat().st_size, 1, url="https://example.test/data/sample.parquet"),),
        row_meaning="One row.",
    )
    disc = {
        "schemaVersion": 1,
        "records": [
            {
                "target": {
                    "kind": "dataset",
                    "datasetId": "urn:ddk:dataset:sample",
                    "definition": {
                        "contractId": "urn:test:odcs:sample",
                        "version": "1.0.0",
                        "object": "sample",
                        "sourceSha256": source_sha,
                    },
                },
                "terms": [{"label": "U.S. federal government work (17 U.S.C. § 105)", "scope": "data"}],
            }
        ],
    }
    bundle = dp.build_external_generation_bundle(
        dataset="sample",
        catalog_id="urn:test:catalog:sample",
        project_id="urn:test:project:sample",
        authority="urn:test",
        tables=[spec],
        destination=dp.RemoteDestination(
            owned_prefix="s3://bucket",
            release_prefix="sample/releases",
            pointer_key="sample/current.json",
            properties={"public_base_url": "https://example.test", "bucket": "bucket"},
        ),
        output_dir=tmp_path / "catalog",
        bundle_dir=tmp_path / "bundle",
        observed_at="2026-12-17T00:00:00Z",
        local_parquet_paths={"data/sample.parquet": pq_path},
        extensions={dp.PUBLISHER_DISCOVERY_EXT: disc},
        synthesize_iceberg=False,
    )
    loaded = load_catalog_artifacts(bundle.catalog_dir, expected_lock_sha256=bundle.lock_sha256, audience="public")
    assert loaded.report["decision"] == "passed"
    proj_exts = loaded.catalog["extensions"]["urn:ddk:catalog:assembly"]["projectExtensions"]
    emitted = [r["extensions"][dp.PUBLISHER_DISCOVERY_EXT] for r in proj_exts if dp.PUBLISHER_DISCOVERY_EXT in r["extensions"]]
    assert len(emitted) == 1
    assert emitted[0]["records"][0]["terms"][0]["scope"] == "data"
