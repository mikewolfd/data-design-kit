"""Unit tests and planted negative controls for scripts/track_b_eval.py (ddk-ju0l)."""

from __future__ import annotations

from datetime import date
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "track_b_eval.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("track_b_eval", SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_offline_canary_cli_passes_and_emits_v1_receipt() -> None:
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), "--offline-canary", "--as-of", "2027-01-01"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout
    receipt = json.loads(proc.stdout)
    assert receipt["schema_version"] == "ddk-track-b-eval-v1"
    assert receipt["status"] == "pass"
    assert receipt["as_of"] == "2027-01-01"
    assert receipt["track_b"]["failed"] == 0
    assert receipt["track_b"]["passed"] == 3
    for gate in (
        "zero_login",
        "rule23_firewall",
        "suppressed_vs_zero",
        "effective_vs_applicability_dates",
        "disclosure_bounds",
        "external_ceiling_non_hunt",
    ):
        assert receipt["track_b"]["core_gates"][gate]["status"] == "pass"
    assert receipt["federation_gate"]["status"] == "pass"
    assert receipt["federation_gate"]["orphan_count"] == 0
    assert receipt["federation_gate"]["allowed_olap_only_orphans"] == ["olap-archive-snapshot"]
    assert receipt["federation_gate"]["stale_feeds"] == []


def test_planted_negative_controls_catch_every_failure_mode() -> None:
    mod = _load_module()
    as_of = date(2027, 1, 1)
    cases, record_graph, feed_status = mod.build_offline_canary_fixtures(as_of)

    # 1. Orphan table detected
    bad_graph = {
        "tables": [*record_graph["tables"], "eavs-clc-orphan-table"],
        "edges": record_graph["edges"],
        "allowed_olap_only_orphans": record_graph["allowed_olap_only_orphans"],
    }
    fed_orphan = mod.evaluate_federation_gate(bad_graph, feed_status, as_of)
    assert fed_orphan["status"] == "fail"
    assert fed_orphan["orphan_count"] == 1
    assert fed_orphan["orphan_tables"] == ["eavs-clc-orphan-table"]

    # 2. Stale oira-meetings (>14d SLA) detected
    bad_feeds = {"feeds": {**feed_status["feeds"], "oira-meetings": {"last_updated": "2024-12-01"}}}
    fed_stale = mod.evaluate_federation_gate(record_graph, bad_feeds, as_of)
    assert fed_stale["status"] == "fail"
    assert len(fed_stale["stale_feeds"]) == 1
    assert fed_stale["stale_feeds"][0]["feed"] == "oira-meetings"
    assert fed_stale["stale_feeds"][0]["reason"] == "sla_exceeded"

    # 3. Rule XXIII campaign table in default official_only bundle
    bad_rule23 = [{**cases[0], "tables": ["federal-register", "campaign_finance_donors"]}]
    res_rule23 = mod.evaluate_track_b_cases(bad_rule23)
    assert res_rule23["failed"] == 1
    assert res_rule23["core_gates"]["rule23_firewall"]["status"] == "fail"

    # 4. SUPPRESSED coerced to 0
    bad_suppressed = [
        {**cases[0], "cells": [{"label": "WY", "value": 0, "status": "SUPPRESSED", "suppressed": True}]}
    ]
    res_sup = mod.evaluate_track_b_cases(bad_suppressed)
    assert res_sup["failed"] == 1
    assert res_sup["core_gates"]["suppressed_vs_zero"]["status"] == "fail"

    # 5. Low cell below min_cell_count=11 without suppression
    bad_k11 = [{**cases[0], "cells": [{"label": "small", "value": 4, "suppressed": False}]}]
    res_k11 = mod.evaluate_track_b_cases(bad_k11)
    assert res_k11["failed"] == 1
    assert res_k11["core_gates"]["disclosure_bounds"]["status"] == "fail"

    # 6. Collapsed effective vs applicability dates & login gate & un-reported ceiling
    bad_dates = [{**cases[0], "dates_collapsed": True, "requires_login": True}]
    res_dates = mod.evaluate_track_b_cases(bad_dates)
    assert res_dates["core_gates"]["effective_vs_applicability_dates"]["status"] == "fail"
    assert res_dates["core_gates"]["zero_login"]["status"] == "fail"

    bad_ceiling = [{**cases[1], "reported_ceiling": False, "claimed_complete": True}]
    res_ceiling = mod.evaluate_track_b_cases(bad_ceiling)
    assert res_ceiling["core_gates"]["external_ceiling_non_hunt"]["status"] == "fail"


def test_cli_exits_nonzero_on_failure_and_has_no_c7_private_leaks(tmp_path: Path) -> None:
    cases_path = tmp_path / "cases.jsonl"
    cases_path.write_text(
        json.dumps({"id": "bad", "bundle_mode": "official_only", "tables": ["campaign_finance_x"]}) + "\n",
        encoding="utf-8",
    )
    graph_path = tmp_path / "graph.json"
    graph_path.write_text(json.dumps({"tables": ["lonely"], "edges": []}), encoding="utf-8")
    feeds_path = tmp_path / "feeds.json"
    feeds_path.write_text(
        json.dumps({"feeds": {"oira-meetings": {"last_updated": "2024-01-01"}}}),
        encoding="utf-8",
    )
    out_path = tmp_path / "receipt.json"
    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            "--as-of",
            "2027-01-01",
            "--cases",
            str(cases_path),
            "--record-graph",
            str(graph_path),
            "--feed-status",
            str(feeds_path),
            "--output",
            str(out_path),
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert proc.returncode == 1
    written = json.loads(out_path.read_text(encoding="utf-8"))
    assert written["status"] == "fail"
    assert written["federation_gate"]["orphan_tables"] == ["lonely"]

    # C7 check on script source itself
    private_re = re.compile(
        r"(?:/Users|/home)/(?!alice\b|runner\b|anonymous\b)[a-z][\w.-]*/|X-Amz-Signature=[0-9a-f]{16}|\bAKIA[0-9A-Z]{16}\b"
    )
    source_text = SCRIPT.read_text(encoding="utf-8")
    assert not private_re.search(source_text), "C7 leak found in track_b_eval.py"


def test_fail_closed_missing_feeds_empty_gates_numeric_strings_and_cli_exit2(tmp_path: Path) -> None:
    mod = _load_module()
    as_of = date(2027, 1, 1)
    cases, record_graph, _ = mod.build_offline_canary_fixtures(as_of)

    # 1. Missing SLA feeds fail closed with reason='missing_feed'
    empty_feeds = mod.evaluate_federation_gate(record_graph, {"feeds": {}}, as_of)
    assert empty_feeds["status"] == "fail"
    assert len(empty_feeds["stale_feeds"]) == len(mod.DEFAULT_VOLATILE_FEED_SLAS_DAYS)
    assert all(item["reason"] == "missing_feed" for item in empty_feeds["stale_feeds"])

    # 2. Empty cases, empty gates, unknown gate names, empty tables raise ValueError
    for bad_call in (
        lambda: mod.evaluate_track_b_cases([]),
        lambda: mod.evaluate_track_b_cases([{**cases[0], "gates": []}]),
        lambda: mod.evaluate_track_b_cases([{**cases[0], "gates": ["typo_gate"]}]),
        lambda: mod.evaluate_federation_gate({"tables": [], "edges": []}, {"feeds": {}}, as_of),
    ):
        try:
            bad_call()
        except ValueError:
            pass
        else:
            raise AssertionError("Expected ValueError for fail-closed invalid input")

    # 3. String/float numeric coercion & campaign_opt_in missing statutory notice & withheld_ids_exposed
    bad_variants = [
        {
            **cases[0],
            "cells": [{"label": "WY", "value": " 0.0 ", "status": "SUPPRESSED", "suppressed": True}],
        },
        {
            **cases[0],
            "cells": [{"label": "tiny", "value": "3.0", "suppressed": False}],
            "withheld_ids_exposed": 2,
        },
        {
            **cases[2],
            "statutory_notice": "generic disclaimer without citation",
        },
    ]
    res = mod.evaluate_track_b_cases(bad_variants)
    assert res["failed"] == 3
    assert res["core_gates"]["suppressed_vs_zero"]["status"] == "fail"
    assert res["core_gates"]["disclosure_bounds"]["status"] == "fail"
    assert res["core_gates"]["rule23_firewall"]["status"] == "fail"

    # 4. Non-dict JSON root exits cleanly with code 2 and structured error JSON
    cases_path = tmp_path / "cases.json"
    cases_path.write_text(json.dumps([cases[0]]), encoding="utf-8")
    graph_path = tmp_path / "graph_array.json"
    graph_path.write_text(json.dumps(["not", "an", "object"]), encoding="utf-8")
    feeds_path = tmp_path / "feeds.json"
    feeds_path.write_text(json.dumps({"feeds": {}}), encoding="utf-8")
    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            "--as-of",
            "2027-01-01",
            "--cases",
            str(cases_path),
            "--record-graph",
            str(graph_path),
            "--feed-status",
            str(feeds_path),
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert proc.returncode == 2
    err = json.loads(proc.stdout)
    assert err["status"] == "error"
    assert err["schema_version"] == "ddk-track-b-eval-v1"
