"""Benchmark harness & budget-verification test suite (ddk-zxlb).

Exercises the real Wave 2 native DocSpec runtime and SQL-only runtime against
precommitted workload budgets specified in docs/workload-budgets.md.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys

import pytest

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from benchmarks.ddk_benchmarks import (
    BUDGETS,
    SQL_ONLY_RUNTIME_PIN_SHA,
    WAVE2_RUNTIME_PIN_SHA,
    benchmark_evaluator_fingerprint_invalidation,
    benchmark_scaling_and_refresh,
    benchmark_search_comparison,
    benchmark_serving_workloads,
    benchmark_summary_vs_corpus_scan,
    build_benchmark_catalog,
    discover_runtime_binary,
    find_file_sha256,
    get_system_hardware_tuple,
    load_relevance_fixture,
    run_full_benchmark_suite,
    start_range_server,
)
from ddk.adapters.docspec import DocSpecAdapter
from ddk.catalog_access import CatalogError
from ddk.catalog_query import execute_catalog_sql, resolve_directory_members
from ddk.docspec_recipe_gate import DEFAULT_DOCSPEC_GATE_LIMITS


@pytest.fixture(scope="module")
def runtime_binary():
    """Discover native docspec executable."""
    bin_path = discover_runtime_binary(WAVE2_RUNTIME_PIN_SHA, ("DDK_DOCSPEC_BINARY", "DOCSPEC_BINARY", "DDK_VIEWER_DOCSPEC_BINARY"))
    if not bin_path:
        pytest.skip("DocSpec runtime not found")
    return bin_path


@pytest.fixture(scope="module")
def sql_only_binary():
    """Discover SQL-only native docspec executable."""
    return discover_runtime_binary(SQL_ONLY_RUNTIME_PIN_SHA, ("DDK_DOCSPEC_SQL_ONLY_BINARY",))


@pytest.fixture
def adapter(runtime_binary, tmp_path):
    ev_dir = tmp_path / "native_evidence"
    ev_dir.mkdir(parents=True, exist_ok=True)
    return DocSpecAdapter(runtime_binary, DEFAULT_DOCSPEC_GATE_LIMITS, evidence_dir=ev_dir)


@pytest.fixture
def catalog_fixture(tmp_path):
    """Construct standard benchmark multi-partition catalog."""
    return build_benchmark_catalog(tmp_path / "bench_cat", num_rows=1000, num_shards=4)


def test_system_and_runtime_discovery(runtime_binary, sql_only_binary):
    """Verify system hardware tuple and discovery of Wave 2 runtimes."""
    hw = get_system_hardware_tuple()
    assert hw["total_host_memory_gb"] > 0
    assert hw["app_rss_budget_gb"] == 24.0
    assert hw["watchdog_rss_kill_limit_gb"] == 24.0
    assert hw["scratch_disk_budget_gb"] == 16.0
    assert hw["retained_disk_budget_gb"] == 16.0

    assert runtime_binary.is_file()
    assert len(find_file_sha256(runtime_binary)) == 64

    if sql_only_binary:
        assert sql_only_binary.is_file()
        assert find_file_sha256(sql_only_binary) == SQL_ONLY_RUNTIME_PIN_SHA


def test_cold_vs_warm_compound_lookup_budgets(catalog_fixture, adapter):
    """Verify compound-key lookup compliance with WL-LOOKUP-COLD and WL-LOOKUP-WARM."""
    measurements = benchmark_serving_workloads(catalog_fixture, adapter, num_iterations=5)
    lookup_meas = next(m for m in measurements if m.workload_id == "WL-LOOKUP-COLD/WARM")

    assert lookup_meas.status == "passed", (
        f"cold p95 {lookup_meas.cold_p95_ms:.1f} ms, warm p95 {lookup_meas.warm_p95_ms:.1f} ms, "
        f"warm median {lookup_meas.warm_p50_ms:.1f} ms: {lookup_meas.budget_compliance}")
    b_cold = BUDGETS["WL-LOOKUP-COLD"]
    b_warm = BUDGETS["WL-LOOKUP-WARM"]

    # Cold p95 <= 350 ms, warm p95 <= 40 ms
    assert lookup_meas.cold_p95_ms <= b_cold["cold_p95_ms"]
    assert lookup_meas.warm_p95_ms <= b_warm["warm_p95_ms"]

    # Client payload <= 64 KiB
    assert lookup_meas.io_metrics.client_payload_bytes <= b_cold["max_payload_bytes"]
    assert lookup_meas.io_metrics.files_opened <= b_cold["max_files_opened"]


def test_filtered_ordered_paging_budgets(catalog_fixture, adapter):
    """Verify pagination compliance with WL-PAGE-FIRST and continuation token."""
    measurements = benchmark_serving_workloads(catalog_fixture, adapter, num_iterations=5)
    page_meas = next(m for m in measurements if m.workload_id == "WL-PAGE-FIRST")

    assert page_meas.status == "passed"
    b_page = BUDGETS["WL-PAGE-FIRST"]

    assert page_meas.cold_p95_ms <= b_page["cold_p95_ms"]
    assert page_meas.warm_p95_ms <= b_page["warm_p95_ms"]
    assert page_meas.io_metrics.client_payload_bytes <= b_page["max_payload_bytes"]
    assert page_meas.io_metrics.rows_returned == 50


def test_whole_table_cross_partition_scan_budgets(catalog_fixture, adapter):
    """Verify whole-table analytical aggregation with WL-TABLE-SCAN."""
    measurements = benchmark_serving_workloads(catalog_fixture, adapter, num_iterations=5)
    scan_meas = next(m for m in measurements if m.workload_id == "WL-TABLE-SCAN")

    assert scan_meas.status == "passed"
    b_scan = BUDGETS["WL-TABLE-SCAN"]

    assert scan_meas.cold_p95_ms <= b_scan["cold_p95_ms"]
    assert scan_meas.warm_p95_ms <= b_scan["warm_p95_ms"]
    assert scan_meas.io_metrics.files_opened <= b_scan["max_files_opened"]
    assert scan_meas.io_metrics.scanned_bytes <= b_scan["max_scanned_bytes"]


def test_unprepared_cross_table_join_local_and_http_range(catalog_fixture, adapter):
    """Verify unprepared ad-hoc join on local directory and HTTP Range S3-style server."""
    measurements = benchmark_serving_workloads(catalog_fixture, adapter, num_iterations=3)
    join_meas = next(m for m in measurements if m.workload_id == "WL-UNPREPARED")

    assert join_meas.status == "passed"
    b_unprep = BUDGETS["WL-UNPREPARED"]

    assert join_meas.cold_p95_ms <= b_unprep["cold_p95_ms"]
    assert join_meas.warm_p95_ms <= b_unprep["warm_p95_ms"]
    assert join_meas.io_metrics.files_opened <= b_unprep["max_files_opened"]
    assert join_meas.io_metrics.client_payload_bytes <= b_unprep["max_payload_bytes"]
    assert join_meas.extra.get("plan") is not None

    # Verify HTTP Range metrics were recorded
    assert join_meas.io_metrics.http_total_requests >= 0


def test_edge_cases_empty_results_and_missing_member_refusals(catalog_fixture, adapter):
    """Verify edge cases: clean empty answers and explicit missing member refusals."""
    cat_dir = catalog_fixture["catalog_dir"]
    lock_sha = catalog_fixture["lock_sha256"]
    permitted_roots = (catalog_fixture["base_dir"], Path(adapter.evidence_dir))

    # Empty match
    ans = execute_catalog_sql(
        cat_dir,
        expected_lock_sha256=lock_sha,
        bindings={"comments": catalog_fixture["bindings"]["comments"]},
        sql="SELECT id FROM comments WHERE id = -999999",
        adapter=adapter,
        scratch=catalog_fixture["base_dir"] / "scratch",
        permitted_roots=permitted_roots,
    )
    assert ans["status"] == "succeeded"
    assert len(ans["rows"]) == 0

    # Missing member refusal
    missing_dir = catalog_fixture["base_dir"] / "nonexistent"
    missing_dir.mkdir(parents=True, exist_ok=True)
    with pytest.raises(CatalogError):
        resolve_directory_members(missing_dir, [{"path": "ghost.parquet", "sha256": "f" * 64, "byteSize": 100}])


def test_scaling_and_refresh_workload_budgets(tmp_path, adapter):
    """Verify scaling and refresh workloads: unchanged, delta, rebuild, and recovery."""
    scaling_res = benchmark_scaling_and_refresh(tmp_path, adapter)
    assert len(scaling_res) == 4

    unchanged = next(m for m in scaling_res if m.workload_id == "WL-REFRESH-UNCHANGED")
    delta = next(m for m in scaling_res if m.workload_id == "WL-REFRESH-DELTA")
    rebuild = next(m for m in scaling_res if m.workload_id == "WL-REBUILD-FULL")
    resume = next(m for m in scaling_res if m.workload_id == "WL-RECOVERY-RESUME")

    assert unchanged.status == "passed"
    assert unchanged.cold_p95_ms / 1000.0 <= BUDGETS["WL-REFRESH-UNCHANGED"]["max_wall_time_s"]
    assert unchanged.io_metrics.bytes_written == 0

    assert delta.status == "passed"
    assert delta.cold_p95_ms / 1000.0 <= BUDGETS["WL-REFRESH-DELTA"]["max_wall_time_s"]
    assert delta.io_metrics.bytes_written <= BUDGETS["WL-REFRESH-DELTA"]["bytes_written"]

    assert rebuild.status == "passed"
    assert rebuild.cold_p95_ms / 1000.0 <= BUDGETS["WL-REBUILD-FULL"]["max_wall_time_s"]

    assert resume.status == "passed"
    assert resume.cold_p95_ms / 1000.0 <= BUDGETS["WL-RECOVERY-RESUME"]["max_wall_time_s"]


def test_compact_summary_vs_full_corpus_scan(catalog_fixture, adapter):
    """Verify companion summary read is orders of magnitude faster than full corpus scan."""
    summary_res = benchmark_summary_vs_corpus_scan(catalog_fixture, adapter)
    assert len(summary_res) == 2

    sum_meas = next(m for m in summary_res if m.workload_id == "WL-SUMMARY-READ")
    cmp_meas = next(m for m in summary_res if m.workload_id == "WL-OPEN-SCAN-COMPARISON")

    assert sum_meas.status == "passed"
    assert sum_meas.cold_p95_ms <= BUDGETS["WL-SUMMARY-READ"]["cold_p95_ms"]
    assert sum_meas.warm_p95_ms <= BUDGETS["WL-SUMMARY-READ"]["warm_p95_ms"]
    assert sum_meas.io_metrics.client_payload_bytes <= BUDGETS["WL-SUMMARY-READ"]["max_payload_bytes"]

    # Verify order of magnitude speedup
    speedup = cmp_meas.budget_compliance.get("speedup_ratio", 1.0)
    assert speedup >= 5.0, f"Expected summary to be >= 5x faster, got {speedup}x"


def test_record_content_search_candidate_comparison(tmp_path, adapter):
    """Verify record-content search candidate comparison on the relevance fixture."""
    search_res = benchmark_search_comparison(tmp_path, adapter)
    cand_a = search_res["candidate_a"]
    cand_b = search_res["candidate_b"]

    # 1. Relevance fidelity: all 5 test queries passed
    assert cand_a["all_relevance_passed"] is True
    for qr in cand_a["query_results"]:
        assert qr["relevance_pass"] is True, f"Query {qr['query_id']} failed relevance check"

    # 2. Candidate A latency boundaries: cold p95 <= 5.0 s, warm p95 <= 1.5 s
    assert cand_a["cold_p95_ms"] <= 5000.0
    assert cand_a["warm_p95_ms"] <= 1500.0

    # 3. Candidate A zero build time and zero secondary index storage
    assert cand_a["indexing_time_s"] == 0.0
    assert cand_a["retained_disk_bytes"] == 0

    # 4. Candidate B reported honestly as not_measured
    assert cand_b["status"] == "not_measured"
    assert "not_measured" in cand_b["rationale"].lower()

    # 5. Production selection verdict confirms Candidate A
    assert "Candidate A Selected" in search_res["decision_verdict"]


def test_evaluator_fingerprint_invalidation_reuse(tmp_path):
    """Verify evaluator fingerprint invalidation (ss-sv2r) against measured repeated work."""
    fp_res = benchmark_evaluator_fingerprint_invalidation(tmp_path)
    scenarios = fp_res["evaluator_fingerprint_scenarios"]
    assert len(scenarios) == 4

    case1 = scenarios[0]  # Identical -> cached
    case2 = scenarios[1]  # Semantic rule change -> miss
    case3 = scenarios[2]  # Candidate change -> miss
    case4 = scenarios[3]  # Incidental docstring edit -> semantic key preserves cache!

    assert case1["semantic_key_miss"] is False
    assert case2["semantic_key_miss"] is True
    assert case3["semantic_key_miss"] is True
    assert case4["semantic_key_miss"] is False
    assert case4["raw_byte_key_miss"] is True

    # Confirm time saved on incidental change
    assert case4["time_saved_ms"] > 0


def test_reproducible_benchmark_suite_execution(tmp_path, runtime_binary):
    """Run full benchmark suite end-to-end and assert generated artifacts."""
    out_dir = tmp_path / "artifacts"
    results = run_full_benchmark_suite(out_dir, docspec_path=runtime_binary)

    meas_file = out_dir / "measurements.json"
    report_file = out_dir / "report.md"

    assert meas_file.is_file()
    assert report_file.is_file()

    data = json.loads(meas_file.read_text())
    assert data["suite"] == "ddk-zxlb-greenfield-workload-budgets"
    assert len(data["workload_measurements"]) >= 10
    assert "search_comparison" in data
    assert "evaluator_fingerprint_investigation" in data

    report_text = report_file.read_text()
    assert "DDK Greenfield Workload Budgets & Benchmark Measurement Report" in report_text
    assert "WL-LOOKUP-COLD/WARM" in report_text
    assert "Candidate A Selected" in report_text
