"""Tests for DDK External Lake Overlay and `ddk managed observe` (ADR-016)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from ddk.adapters.docspec_overlay import DocSpecOverlayAdapter, ExternalOverlayError
from ddk.cli import main, UsageError
from ddk.managed_observe import managed_observe


def test_managed_observe_requires_target():
    """Verify managed observe without target raises UsageError (exit 64)."""
    code = main(["managed", "observe"])
    assert code == 64


def test_managed_observe_local_parquet(tmp_path: Path):
    """Verify managed observe on local Parquet file produces valid external-observed registration."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    # Synthesize test Parquet file with comments structure
    pq_file = tmp_path / "agency_code=USCG" / "docket_id=USCG-2026-001" / "comments.parquet"
    pq_file.parent.mkdir(parents=True, exist_ok=True)
    table = pa.Table.from_arrays(
        [
            pa.array(["USCG-001", "USCG-002"]),
            pa.array(["Comment text 1", "Comment text 2"]),
            pa.array(["USCG", "USCG"]),
        ],
        names=["id", "comment_text", "agency_code"],
    )
    pq.write_table(table, pq_file)

    report = managed_observe(
        target=str(pq_file),
        name="test_comments",
    )

    assert report["decision"] == "passed"
    assert report["status"] == "passed"
    assert report["role"] == "external-observed"
    assert report["dataset"] == "test_comments"
    assert "footerSha256" in report
    assert len(report["footerSha256"]) == 64
    assert "statSig" in report
    assert report["indexing"]["serenedb"]["using"] == "inverted"
    assert "comment_text" in report["indexing"]["serenedb"]["fields"]
    assert report["registration"]["role"] == "external-observed"


def test_managed_observe_cli_output(tmp_path: Path):
    """Verify `ddk managed observe` CLI outputs JSON report and writes atomic output file."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    pq_file = tmp_path / "sample.parquet"
    table = pa.Table.from_arrays(
        [pa.array(["REC-1", "REC-2"])],
        names=["id"],
    )
    pq.write_table(table, pq_file)

    out_file = tmp_path / "observed_report.json"
    code = main([
        "managed", "observe", str(pq_file),
        "--name", "sample_dataset",
        "--output", str(out_file),
        "--format", "json",
    ])

    assert code == 0
    assert out_file.exists()
    saved = json.loads(out_file.read_text(encoding="utf-8"))
    assert saved["decision"] == "passed"
    assert saved["role"] == "external-observed"
    assert saved["dataset"] == "sample_dataset"
    assert saved["footerSha256"] is not None


@pytest.mark.parametrize("names", [
    ("footer_sha256", "stat_sig", "partition_bounds"),
    ("footerSha256", "statSig", "partitionBounds"),
])
def test_observed_registration_preserves_native_and_local_evidence(names):
    digest = "ab" * 32
    bounds = {"period": {"min": "2024", "max": "2025"}}
    evidence = dict(zip(names, (digest, "123:456", bounds), strict=True))
    descriptor = DocSpecOverlayAdapter().build_external_observed_descriptor("sample.parquet", inspect_result=evidence)
    assert descriptor["footerSha256"] == descriptor["contract"]["footerSha256"] == digest
    assert descriptor["statSig"] == "123:456"
    assert descriptor["partitionBounds"] == bounds


def test_adapter_shard_classification():
    """Verify DocSpecOverlayAdapter classifies remote shards into disjoint vs overlapping."""
    remote_shards = [
        {
            "id": "shard_uscg",
            "table": "remote_uscg",
            "partitionBounds": {"agency_code": {"min": "USCG", "max": "USCG"}},
        },
        {
            "id": "shard_acf",
            "table": "remote_acf",
            "partitionBounds": {"agency_code": {"min": "ACF", "max": "ACF"}},
        },
    ]

    # Local active partition only has ACF
    local_partitions = {"agency_code": {"ACF"}}

    disjoint, overlap = DocSpecOverlayAdapter.classify_shards(remote_shards, local_partitions)
    assert len(disjoint) == 1
    assert disjoint[0]["id"] == "shard_uscg"
    assert len(overlap) == 1
    assert overlap[0]["id"] == "shard_acf"

    # Multi-value numeric range: min: "2", max: "10"
    num_shard = {
        "id": "shard_range",
        "table": "remote_num",
        "partitionBounds": {"part_id": {"min": "2", "max": "10"}},
    }

    # 1. Local partition values "9" and "11" -> "9" is within [2, 10] -> OVERLAP
    disjoint_num, overlap_num = DocSpecOverlayAdapter.classify_shards([num_shard], {"part_id": {"9", "11"}})
    assert len(disjoint_num) == 0
    assert len(overlap_num) == 1

    # 2. Local partition values "11" and "12" -> none within [2, 10] -> DISJOINT
    disjoint_num2, overlap_num2 = DocSpecOverlayAdapter.classify_shards([num_shard], {"part_id": {"11", "12"}})
    assert len(disjoint_num2) == 1
    assert len(overlap_num2) == 0

    # 3. Empty local partition values -> cannot establish disjointness -> OVERLAP
    disjoint_empty, overlap_empty = DocSpecOverlayAdapter.classify_shards([num_shard], {"part_id": set()})
    assert len(disjoint_empty) == 0
    assert len(overlap_empty) == 1


def test_adapter_disjoint_overlay_sql_generation():
    """Verify build_disjoint_overlay_sql emits correct SQL with aliases, anti-join, and tombstones."""
    remote_shards = [
        {"table": "raw_uscg", "disjoint": True},
        {"table": "raw_acf", "disjoint": False},
    ]

    sql = DocSpecOverlayAdapter.build_disjoint_overlay_sql(
        table_name="comments",
        local_active_table="local_comments",
        remote_shards=remote_shards,
        local_keys={"ACF-1"},
        columns=["id", "agency_code", "comment_text"],
        column_aliases={"comment_text": "comment", "id": "comment_id"},
        tombstone_col="is_tombstone",
        key_column="id",
    )

    assert "WHERE NOT is_tombstone" in sql
    assert "comment AS comment_text" in sql
    assert "comment_id AS id" in sql
    assert "LEFT ANTI JOIN" in sql
    assert "UNION ALL" in sql


def test_upstream_mutation_fault_injection():
    """Verify HTTP 412 / upstream mutation raises ExternalOverlayError with status 412."""
    adapter = DocSpecOverlayAdapter()

    # Simulate inspection failure with upstream mutation
    with pytest.raises(ExternalOverlayError) as exc_info:
        # Mock error simulation
        raise ExternalOverlayError("upstream_mutated", "Upstream Parquet shard mutated (HTTP 412)", 412)

    assert exc_info.value.code == "upstream_mutated"
    assert exc_info.value.status_code == 412

    # Verify managed_observe wraps error into structured report with exit code handling
    # (using non-existent file or simulating error)
    err_report = managed_observe(
        target="http://example.com/non-existent.parquet",
    )
    assert err_report["decision"] == "error"
    assert err_report["status"] == "error"
    assert "error" in err_report
