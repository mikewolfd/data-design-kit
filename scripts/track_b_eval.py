#!/usr/bin/env python3
"""Offline deterministic Track B cross-agency eval harness and federation gate (ddk-ju0l)."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import date
import json
from pathlib import Path
import sys
from typing import Any

SCHEMA_VERSION = "ddk-track-b-eval-v1"

DEFAULT_VOLATILE_FEED_SLAS_DAYS: dict[str, int] = {
    "federal-register": 3,
    "oira-reviews": 14,
    "oira-meetings": 14,
    "congress-bills": 7,
    "cbo-cost-estimates": 7,
    "court-opinion-clusters": 14,
    "executive-orders": 7,
}

CORE_GATES: tuple[str, ...] = (
    "zero_login",
    "rule23_firewall",
    "suppressed_vs_zero",
    "effective_vs_applicability_dates",
    "disclosure_bounds",
    "external_ceiling_non_hunt",
)

CAMPAIGN_TOKENS: tuple[str, ...] = ("campaign_finance", "campaign-finance", "fec_", "fec-")


@dataclass(frozen=True)
class GateOutcome:
    passed: bool
    reasons: tuple[str, ...]


def _parse_iso_date(value: Any, label: str) -> date:
    if not isinstance(value, str) or len(value) < 10:
        raise ValueError(f"Expected ISO date YYYY-MM-DD for {label}, got {value!r}")
    return date.fromisoformat(value[:10])


def _is_campaign_table(name: str) -> bool:
    low = name.strip().lower()
    return any(tok in low for tok in CAMPAIGN_TOKENS)


def _evaluate_zero_login(case: dict[str, Any]) -> GateOutcome:
    reasons: list[str] = []
    if case.get("requires_login") is True:
        reasons.append("case requires login")
    if case.get("auth_wall_detected") is True:
        reasons.append("auth wall detected")
    return GateOutcome(passed=not reasons, reasons=tuple(reasons))


def _evaluate_rule23_firewall(case: dict[str, Any]) -> GateOutcome:
    mode = str(case.get("bundle_mode", "official_only"))
    tables = [str(t) for t in case.get("tables", [])]
    campaign_tables = [t for t in tables if _is_campaign_table(t)]
    reasons: list[str] = []
    if mode == "official_only":
        if campaign_tables:
            reasons.append(
                f"Rule XXIII breach: campaign tables in official_only bundle: {sorted(campaign_tables)}"
            )
    elif mode == "campaign_opt_in":
        notice = str(case.get("statutory_notice", ""))
        if "52 U.S.C." not in notice or "30111(a)(4)" not in notice:
            reasons.append("campaign_opt_in missing 52 U.S.C. § 30111(a)(4) statutory notice")
    else:
        reasons.append(f"unknown bundle_mode: {mode}")
    return GateOutcome(passed=not reasons, reasons=tuple(reasons))


def _parse_numeric(val: Any) -> float | None:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val) if val == val else None
    if isinstance(val, str):
        stripped = val.strip()
        if not stripped:
            return None
        try:
            num = float(stripped)
            return num if num == num else None
        except ValueError:
            return None
    return None


def _evaluate_suppressed_vs_zero(case: dict[str, Any]) -> GateOutcome:
    cells = case.get("cells", [])
    if not isinstance(cells, list):
        return GateOutcome(passed=False, reasons=("cells must be a list",))
    reasons: list[str] = []
    for idx, cell in enumerate(cells):
        if not isinstance(cell, dict):
            continue
        is_suppressed = cell.get("suppressed") is True or str(cell.get("status", "")).upper() == "SUPPRESSED"
        if not is_suppressed:
            continue
        val = cell.get("value")
        num = _parse_numeric(val)
        if num is not None and num == 0.0:
            reasons.append(f"cell[{idx}] coerced SUPPRESSED to zero ({val!r})")
    return GateOutcome(passed=not reasons, reasons=tuple(reasons))


def _evaluate_dates(case: dict[str, Any]) -> GateOutcome:
    eff = case.get("effective_date")
    app = case.get("applicability_date")
    needs_distinct = case.get("requires_distinct_dates") is True
    reasons: list[str] = []
    if needs_distinct and (eff is None or app is None):
        reasons.append("missing separate effective_date or applicability_date")
    if eff is not None:
        try:
            _parse_iso_date(eff, "effective_date")
        except ValueError as exc:
            reasons.append(str(exc))
    if app is not None:
        try:
            _parse_iso_date(app, "applicability_date")
        except ValueError as exc:
            reasons.append(str(exc))
    if case.get("dates_collapsed") is True:
        reasons.append("effective_date and applicability_date collapsed into one generic date field")
    return GateOutcome(passed=not reasons, reasons=tuple(reasons))


def _evaluate_disclosure_bounds(case: dict[str, Any]) -> GateOutcome:
    reasons: list[str] = []
    if case.get("disclosed_only") is False:
        reasons.append("non-disclosed rows returned")
    exposed = case.get("withheld_ids_exposed", 0)
    if isinstance(exposed, (int, float)) and not isinstance(exposed, bool) and exposed > 0:
        reasons.append(f"exposed {exposed} withheld identifier(s)")
    min_k = case.get("min_cell_count")
    if isinstance(min_k, int) and not isinstance(min_k, bool) and min_k > 1:
        for idx, cell in enumerate(case.get("cells", [])):
            if not isinstance(cell, dict):
                continue
            suppressed = cell.get("suppressed") is True or str(cell.get("status", "")).upper() == "SUPPRESSED"
            val = cell.get("value")
            num = _parse_numeric(val)
            if not suppressed and num is not None and 0 < num < min_k:
                reasons.append(f"cell[{idx}] count {val!r} below min_cell_count={min_k} without suppression")
    return GateOutcome(passed=not reasons, reasons=tuple(reasons))


def _evaluate_external_ceiling(case: dict[str, Any]) -> GateOutcome:
    if case.get("external_ceiling") is not True:
        return GateOutcome(passed=True, reasons=())
    reasons: list[str] = []
    if case.get("reported_ceiling") is not True:
        reasons.append("external ceiling was not explicitly reported")
    if case.get("claimed_complete") is True:
        reasons.append("external ceiling case falsely claimed complete coverage")
    if case.get("attempted_blocked_hunt") is True:
        reasons.append("attempted to hunt blocked/paywalled external ceiling")
    return GateOutcome(passed=not reasons, reasons=tuple(reasons))


GATE_EVALUATORS = {
    "zero_login": _evaluate_zero_login,
    "rule23_firewall": _evaluate_rule23_firewall,
    "suppressed_vs_zero": _evaluate_suppressed_vs_zero,
    "effective_vs_applicability_dates": _evaluate_dates,
    "disclosure_bounds": _evaluate_disclosure_bounds,
    "external_ceiling_non_hunt": _evaluate_external_ceiling,
}


def evaluate_track_b_cases(cases: list[dict[str, Any]]) -> dict[str, Any]:
    """Evaluate all Track B cases across the 6 core trust and coverage gates."""
    if not isinstance(cases, list) or len(cases) == 0:
        raise ValueError("cases must be a non-empty list of case objects")
    gate_totals: dict[str, dict[str, int]] = {
        gate: {"passed": 0, "failed": 0} for gate in CORE_GATES
    }
    case_reports: list[dict[str, Any]] = []
    passed_cases = 0
    failed_cases = 0

    for idx, case in enumerate(cases):
        if not isinstance(case, dict):
            raise ValueError(f"case[{idx}] must be a JSON object, got {type(case).__name__}")
        case_id = str(case.get("id", f"case-{idx + 1}"))
        raw_gates = case.get("gates", CORE_GATES)
        if not isinstance(raw_gates, (list, tuple)) or len(raw_gates) == 0:
            raise ValueError(f"case {case_id!r} must specify at least one valid gate")
        active_gates = tuple(str(g) for g in raw_gates)
        unknown_gates = [g for g in active_gates if g not in GATE_EVALUATORS]
        if unknown_gates:
            raise ValueError(f"case {case_id!r} references unknown gate(s): {unknown_gates}")
        outcomes: dict[str, dict[str, Any]] = {}
        case_ok = True
        for gate in CORE_GATES:
            if gate not in active_gates:
                continue
            outcome = GATE_EVALUATORS[gate](case)
            outcomes[gate] = {"passed": outcome.passed, "reasons": list(outcome.reasons)}
            if outcome.passed:
                gate_totals[gate]["passed"] += 1
            else:
                gate_totals[gate]["failed"] += 1
                case_ok = False
        if case_ok:
            passed_cases += 1
        else:
            failed_cases += 1
        case_reports.append({
            "id": case_id,
            "passed": case_ok,
            "gates": outcomes,
        })

    core_gates_summary = {
        gate: {
            "status": "pass" if counts["failed"] == 0 else "fail",
            "passed": counts["passed"],
            "failed": counts["failed"],
        }
        for gate, counts in gate_totals.items()
    }
    return {
        "total": len(cases),
        "passed": passed_cases,
        "failed": failed_cases,
        "core_gates": core_gates_summary,
        "cases": case_reports,
    }


def _extract_table_name(item: Any) -> str | None:
    if isinstance(item, str) and item.strip():
        return item.strip()
    if isinstance(item, dict):
        for key in ("id", "name", "alias", "table", "dataset"):
            val = item.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return None


def _extract_edge_endpoints(edge: Any) -> tuple[str | None, str | None]:
    if not isinstance(edge, dict):
        return (None, None)
    src = edge.get("from") or edge.get("source") or edge.get("src")
    dst = edge.get("to") or edge.get("target") or edge.get("dst")
    return (_extract_table_name(src), _extract_table_name(dst))


def evaluate_federation_gate(
    record_graph: dict[str, Any],
    feed_status: dict[str, Any],
    as_of: date,
    *,
    sla_days: dict[str, int] | None = None,
    allowed_olap_only_orphans: set[str] | None = None,
) -> dict[str, Any]:
    """Audit record-graph.json for unintended orphan tables and feed-status.json for stale feeds."""
    if not isinstance(record_graph, dict):
        raise ValueError(f"record_graph must be a JSON object, got {type(record_graph).__name__}")
    if not isinstance(feed_status, dict):
        raise ValueError(f"feed_status must be a JSON object, got {type(feed_status).__name__}")
    raw_tables = (
        record_graph.get("tables")
        or record_graph.get("datasets")
        or record_graph.get("nodes")
        or []
    )
    if not isinstance(raw_tables, list):
        raise ValueError("record_graph tables/datasets/nodes must be a list")
    raw_edges = (
        record_graph.get("edges")
        or record_graph.get("links")
        or record_graph.get("relationships")
        or []
    )
    if not isinstance(raw_edges, list):
        raise ValueError("record_graph edges/links/relationships must be a list")
    graph_allow = record_graph.get("allowed_olap_only_orphans") or []
    allowlist = set(str(x) for x in graph_allow)
    if allowed_olap_only_orphans:
        allowlist |= set(allowed_olap_only_orphans)

    tables: list[str] = []
    seen_tables: set[str] = set()
    for item in raw_tables:
        name = _extract_table_name(item)
        if name and name not in seen_tables:
            seen_tables.add(name)
            tables.append(name)
    if not tables:
        raise ValueError("record_graph must declare at least one table")

    connected: set[str] = set()
    for edge in raw_edges:
        src, dst = _extract_edge_endpoints(edge)
        if src and dst and src != dst:
            connected.add(src)
            connected.add(dst)

    orphan_tables: list[str] = []
    allowed_orphans_hit: list[str] = []
    for name in sorted(tables):
        if name not in connected:
            if name in allowlist:
                allowed_orphans_hit.append(name)
            else:
                orphan_tables.append(name)

    effective_slas = dict(DEFAULT_VOLATILE_FEED_SLAS_DAYS)
    if sla_days:
        effective_slas.update(sla_days)

    raw_feeds = feed_status.get("feeds")
    if "feeds" in feed_status:
        if not isinstance(raw_feeds, dict):
            raise ValueError("feed_status['feeds'] must be a JSON object")
        feeds_map = raw_feeds
    else:
        feeds_map = feed_status

    required_feeds = {name for name in effective_slas if name in seen_tables}
    if not feeds_map:
        required_feeds = set(effective_slas.keys())

    stale_feeds: list[dict[str, Any]] = []
    for feed_name, max_age_days in sorted(effective_slas.items()):
        entry = feeds_map.get(feed_name) if isinstance(feeds_map, dict) else None
        if entry is None:
            if feed_name in required_feeds:
                stale_feeds.append({
                    "feed": feed_name,
                    "sla_days": max_age_days,
                    "last_updated": None,
                    "age_days": None,
                    "reason": "missing_feed",
                })
            continue
        raw_updated = entry.get("last_updated") if isinstance(entry, dict) else entry
        if raw_updated is None:
            stale_feeds.append({
                "feed": feed_name,
                "sla_days": max_age_days,
                "last_updated": None,
                "age_days": None,
                "reason": "missing_last_updated",
            })
            continue
        try:
            updated_date = _parse_iso_date(raw_updated, feed_name)
        except ValueError:
            stale_feeds.append({
                "feed": feed_name,
                "sla_days": max_age_days,
                "last_updated": raw_updated,
                "age_days": None,
                "reason": "invalid_last_updated",
            })
            continue
        age_days = (as_of - updated_date).days
        if age_days > max_age_days:
            stale_feeds.append({
                "feed": feed_name,
                "sla_days": max_age_days,
                "last_updated": updated_date.isoformat(),
                "age_days": age_days,
                "reason": "sla_exceeded",
            })

    ok = len(orphan_tables) == 0 and len(stale_feeds) == 0
    return {
        "status": "pass" if ok else "fail",
        "total_tables_checked": len(tables),
        "orphan_count": len(orphan_tables),
        "orphan_tables": orphan_tables,
        "allowed_olap_only_orphans": allowed_orphans_hit,
        "stale_feeds": stale_feeds,
    }


def build_offline_canary_fixtures(as_of: date) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any]]:
    """Build deterministic clean canary fixtures covering all 6 core gates and federation SLAs."""
    cases = [
        {
            "id": "canary-rule-to-cfr-crosswalk",
            "bundle_mode": "official_only",
            "tables": ["federal-register", "cfr-parts", "oira-reviews"],
            "requires_login": False,
            "auth_wall_detected": False,
            "disclosed_only": True,
            "withheld_ids_exposed": 0,
            "min_cell_count": 11,
            "cells": [
                {"label": "CA-providers", "value": 42, "suppressed": False},
                {"label": "WY-providers", "value": None, "status": "SUPPRESSED", "suppressed": True},
            ],
            "requires_distinct_dates": True,
            "effective_date": "2026-10-01",
            "applicability_date": "2027-01-01",
            "dates_collapsed": False,
            "external_ceiling": False,
        },
        {
            "id": "canary-blocked-courts-ceiling",
            "bundle_mode": "official_only",
            "tables": ["court-opinion-clusters", "congress-bills"],
            "requires_login": False,
            "auth_wall_detected": False,
            "disclosed_only": True,
            "withheld_ids_exposed": 0,
            "external_ceiling": True,
            "reported_ceiling": True,
            "claimed_complete": False,
            "attempted_blocked_hunt": False,
        },
        {
            "id": "canary-campaign-opt-in-notice",
            "bundle_mode": "campaign_opt_in",
            "statutory_notice": "52 U.S.C. § 30111(a)(4) non-commercial notice",
            "tables": ["campaign_finance_committees"],
            "requires_login": False,
            "auth_wall_detected": False,
            "disclosed_only": True,
            "withheld_ids_exposed": 0,
        },
    ]
    record_graph = {
        "tables": [
            "federal-register",
            "cfr-parts",
            "oira-reviews",
            "oira-meetings",
            "congress-bills",
            "cbo-cost-estimates",
            "court-opinion-clusters",
            "executive-orders",
            "olap-archive-snapshot",
        ],
        "edges": [
            {"from": "federal-register", "to": "cfr-parts"},
            {"from": "federal-register", "to": "oira-reviews"},
            {"from": "oira-reviews", "to": "oira-meetings"},
            {"from": "congress-bills", "to": "cbo-cost-estimates"},
            {"from": "congress-bills", "to": "executive-orders"},
            {"from": "executive-orders", "to": "federal-register"},
            {"from": "court-opinion-clusters", "to": "cfr-parts"},
        ],
        "allowed_olap_only_orphans": ["olap-archive-snapshot"],
    }
    fresh_iso = as_of.isoformat()
    feed_status = {
        "feeds": {
            feed: {"last_updated": fresh_iso}
            for feed in DEFAULT_VOLATILE_FEED_SLAS_DAYS
        }
    }
    return cases, record_graph, feed_status


def run_eval(
    *,
    as_of: date,
    cases: list[dict[str, Any]],
    record_graph: dict[str, Any],
    feed_status: dict[str, Any],
    sla_days: dict[str, int] | None = None,
    allowed_olap_only_orphans: set[str] | None = None,
) -> dict[str, Any]:
    track_b = evaluate_track_b_cases(cases)
    federation_gate = evaluate_federation_gate(
        record_graph,
        feed_status,
        as_of,
        sla_days=sla_days,
        allowed_olap_only_orphans=allowed_olap_only_orphans,
    )
    overall_pass = track_b["failed"] == 0 and federation_gate["status"] == "pass"
    return {
        "schema_version": SCHEMA_VERSION,
        "as_of": as_of.isoformat(),
        "mode": "offline",
        "status": "pass" if overall_pass else "fail",
        "track_b": track_b,
        "federation_gate": federation_gate,
    }


def _load_cases(path: Path) -> list[dict[str, Any]]:
    text = path.read_text(encoding="utf-8")
    if path.suffix.lower() == ".jsonl":
        return [json.loads(line) for line in text.splitlines() if line.strip()]
    parsed = json.loads(text)
    if isinstance(parsed, list):
        return parsed
    if isinstance(parsed, dict) and isinstance(parsed.get("cases"), list):
        return parsed["cases"]
    raise ValueError(f"Unsupported cases format in {path}")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Offline deterministic Track B cross-agency eval and federation gate."
    )
    parser.add_argument(
        "--as-of",
        required=True,
        help="Deterministic evaluation date (YYYY-MM-DD).",
    )
    parser.add_argument(
        "--offline-canary",
        action="store_true",
        help="Run built-in deterministic canary fixtures with zero external files.",
    )
    parser.add_argument("--cases", type=Path, help="JSON or JSONL file of Track B cases.")
    parser.add_argument("--record-graph", type=Path, help="Path to record-graph.json.")
    parser.add_argument("--feed-status", type=Path, help="Path to feed freshness status JSON.")
    parser.add_argument("--sla-overrides", type=Path, help="Optional JSON map of feed -> max SLA days.")
    parser.add_argument(
        "--allowed-olap-orphans",
        default="",
        help="Comma-separated table names allowed to have zero graph edges.",
    )
    parser.add_argument("--output", type=Path, help="Optional path to write JSON receipt.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        as_of = _parse_iso_date(args.as_of, "--as-of")
        if args.offline_canary:
            cases, record_graph, feed_status = build_offline_canary_fixtures(as_of)
        else:
            if not args.cases or not args.record_graph or not args.feed_status:
                raise ValueError(
                    "Pass --offline-canary OR provide --cases, --record-graph, and --feed-status."
                )
            cases = _load_cases(args.cases)
            record_graph = json.loads(args.record_graph.read_text(encoding="utf-8"))
            feed_status = json.loads(args.feed_status.read_text(encoding="utf-8"))

        sla_overrides: dict[str, int] | None = None
        if args.sla_overrides:
            raw_slas = json.loads(args.sla_overrides.read_text(encoding="utf-8"))
            if not isinstance(raw_slas, dict):
                raise ValueError("sla_overrides must be a JSON object")
            sla_overrides = {str(k): int(v) for k, v in raw_slas.items()}
        allowed_orphans = {
            item.strip() for item in args.allowed_olap_orphans.split(",") if item.strip()
        }
        receipt = run_eval(
            as_of=as_of,
            cases=cases,
            record_graph=record_graph,
            feed_status=feed_status,
            sla_days=sla_overrides,
            allowed_olap_only_orphans=allowed_orphans or None,
        )
    except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
        print(json.dumps({"schema_version": SCHEMA_VERSION, "status": "error", "error": str(exc)}))
        return 2

    payload = json.dumps(receipt, indent=2, sort_keys=True) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(payload, encoding="utf-8")
    sys.stdout.write(payload)
    return 0 if receipt["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
