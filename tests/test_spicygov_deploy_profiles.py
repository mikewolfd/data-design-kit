"""Offline fail-closed verification and planted negative controls for deploy/spicygov/*.json."""

from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
from typing import Any

import pytest

from ddk.federation_offers import (
    resolve_exact_key_index,
    resolve_graph_index,
    resolve_row_search,
)
from ddk.index_hygiene import check_index_hygiene

DEPLOY_DIR = Path(__file__).parents[1] / "deploy/spicygov"
LIVE_PATH = DEPLOY_DIR / "federation.json"
SE2_PATH = DEPLOY_DIR / "federation.se2.json"
EXPECTED_CATALOGS = [
    "congressional-tech",
    "eavs-clc",
    "refspec",
    "spicyentities",
    "spicygov",
    "spicyregs",
]
HILL_TABLES = frozenset({
    "members",
    "congress-bills",
    "committees",
    "roll-call-votes",
    "house-communications",
    "bill-cosponsors",
    "bill-committees",
    "laws",
    "committee-reports",
})
EXPECTED_EXCLUDED_SUPER: dict[str, set[str]] = {
    "spicygov": {"sam-exclusion-observations", "epa-tri-facilities", "lobbying-filings"},
    "eavs-clc": {"verified-voting-2024", "timeseries", "dim-vcu-jurisdiction"},
    "refspec": {"usc-section-names"},
    "congressional-tech": {"witnesses", "bills", "videos"},
    "spicyregs": {"state-comments", "fcc-filings"},
}


def _load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _synthetic_schemas_from_profile(profile: dict[str, Any]) -> dict[str, dict[str, dict[str, str]]]:
    """Derive synthetic schema declarations from a profile so privacy/type/blocked guards trigger deterministically."""
    schemas: dict[str, dict[str, dict[str, str]]] = {}
    for entry in profile.get("rowSearch", ()):
        cat = entry["catalog"]
        for tbl in entry["tables"]:
            ds_schema = schemas.setdefault(cat, {}).setdefault(tbl["dataset"], {})
            for col in (
                tbl["title"],
                *tbl.get("text", ()),
                *tbl.get("identifiers", ()),
                *([tbl["group_by"]] if "group_by" in tbl else []),
                *([tbl["date"]] if "date" in tbl else []),
                *([tbl["link"]] if "link" in tbl else []),
                *tbl.get("facets", ()),
                *tbl.get("metadataFields", ()),
                *(tbl.get("suggestFilters") or {}).keys(),
            ):
                ds_schema[col] = "integer" if col == "visibility_rank" else "string"
    for entry in profile.get("exactKeyIndex", ()):
        cat = entry["catalog"]
        for tbl in entry["tables"]:
            ds_schema = schemas.setdefault(cat, {}).setdefault(tbl["dataset"], {})
            for col in (
                *tbl.get("payloadFields", ()),
                *(f for lk in tbl["lookupIndexes"] for f in lk["fields"]),
                *([tbl["statusField"]] if tbl.get("statusField") else []),
                *([tbl["successorField"]] if tbl.get("successorField") else []),
                *(tbl.get("suggestFilters") or {}).keys(),
            ):
                ds_schema[col] = "integer" if col == "visibility_rank" else "string"
    for entry in profile.get("graphIndex", ()):
        cat = entry["catalog"]
        for node in entry["nodeTables"]:
            if node.get("external"):
                continue
            ds_schema = schemas.setdefault(cat, {}).setdefault(node["dataset"], {})
            for col in [*node["key"], *([node["label"]] if "label" in node else [])]:
                ds_schema[col] = "string"
            if cat == "spicygov" and node["dataset"] == "court-dockets":
                ds_schema["blocked"] = "boolean"
        for edge in entry["edgeTypes"]:
            for side in ("source", "target"):
                when = edge[side + "When"]
                node = entry["nodeTables"][edge[side + "Node"]]
                if when and not node["external"]:
                    clauses = when["all"] if set(when) == {"all"} else [when]
                    for cl in clauses:
                        schemas[cat][node["dataset"]][cl["field"]] = (
                            "boolean" if type(cl["equals"]) is bool
                            else "integer" if type(cl["equals"]) is int
                            else "string"
                        )
    return schemas


def test_all_deploy_profiles_pass_index_hygiene_with_zero_errors() -> None:
    files = sorted(DEPLOY_DIR.glob("*.json"))
    assert len(files) == 8
    for path in files:
        prof = _load(path)
        schemas = _synthetic_schemas_from_profile(prof)
        report = check_index_hygiene(prof, schemas=schemas, require_schemas=True)
        assert report.ok, f"{path.name} failed index hygiene: {[e.message for e in report.errors]}"


def test_se2_alias_hygiene_graph_coverage_and_derived_concepts() -> None:
    live = _load(LIVE_PATH)
    se2 = _load(SE2_PATH)

    # SE2 uses published 'identifiers' everywhere (retaining only the two opaque eavs-clc import URNs);
    # live v1 keeps 'entity-identifiers'.
    se2_check = deepcopy(se2)
    se2_check["federatedImports"]["eavs-clc"]["spicyentities"] = []
    assert "entity-identifiers" not in json.dumps(se2_check)
    assert '"dataset": "entity-identifiers"' not in json.dumps(se2)
    assert "entity-identifiers" in json.dumps(live)

    # 6/6 catalogs in graphIndex and 6/6 conduitNodeTables in both federation files.
    for label, prof in (("live", live), ("se2", se2)):
        assert sorted(g["catalog"] for g in prof["graphIndex"]) == EXPECTED_CATALOGS, label
        assert all(
            isinstance(g.get("conduitNodeTables"), list) and len(g["conduitNodeTables"]) > 0
            for g in prof["graphIndex"]
        ), label
        assert len(prof["derivedConcepts"]) == 35, label
        assert len(set(prof["derivedConcepts"])) == 35, label
        for rs in prof["rowSearch"]:
            assert len(rs["tables"]) <= 24, f"{label}/{rs['catalog']} exceeded 24 rowSearch tables"


def test_house_rule_xxiii_and_super_index_isolation() -> None:
    for label, path in (("live", LIVE_PATH), ("se2", SE2_PATH)):
        prof = _load(path)
        for rs in prof["rowSearch"]:
            datasets = {t["dataset"]: t for t in rs["tables"]}
            assert not any(ds.startswith(("fec-", "irs527-")) for ds in datasets), (
                f"Campaign finance leaked into {label}/{rs['catalog']} rowSearch"
            )
            if rs["catalog"] in EXPECTED_EXCLUDED_SUPER:
                for ds in EXPECTED_EXCLUDED_SUPER[rs["catalog"]]:
                    assert datasets[ds].get("excludeFromSuperIndex") is True, (
                        f"{label}/{rs['catalog']}/{ds} missing excludeFromSuperIndex=true"
                    )
        # Zero direct campaign-finance edges to official Hill tables.
        for gi in prof["graphIndex"]:
            nodes = {n["nodeIndex"]: n["dataset"] for n in gi["nodeTables"]}
            for edge in gi["edgeTypes"]:
                src, dst = nodes[edge["sourceNode"]], nodes[edge["targetNode"]]
                assert not (
                    (src.startswith(("fec-", "irs527-")) and dst in HILL_TABLES)
                    or (dst.startswith(("fec-", "irs527-")) and src in HILL_TABLES)
                ), f"Rule XXIII graph edge violation in {label}: {src} -> {dst}"
        for rel in prof["relationships"]:
            src, dst = rel["source"]["dataset"], rel["target"]["dataset"]
            assert not (
                (src.startswith(("fec-", "irs527-")) and dst in HILL_TABLES)
                or (dst.startswith(("fec-", "irs527-")) and src in HILL_TABLES)
            ), f"Rule XXIII relationship violation in {label}: {src} -> {dst}"


def test_rulemaking_cbo_scdb_crs_and_se2_visibility_enrollment() -> None:
    live = _load(LIVE_PATH)
    se2 = _load(SE2_PATH)

    # CRS dedup, Unified Agenda dedup, dockets ingest-date fix, Rule XXIII member identifiers.
    for prof in (live, se2):
        sg_rs = {t["dataset"]: t for t in next(r for r in prof["rowSearch"] if r["catalog"] == "spicygov")["tables"]}
        assert sg_rs["crs-reports"]["group_by"] == "report_id"
        assert sg_rs["unified-agenda"]["group_by"] == "rin"
        assert "date" not in sg_rs["dockets"]
        assert "fec_ids" not in sg_rs["members"].get("identifiers", ())
        assert {"cbo-cost-estimates", "cbo-estimate-cards", "scdb-cases"} <= set(sg_rs)

        sg_ek = {t["dataset"]: t for t in next(r for r in prof["exactKeyIndex"] if r["catalog"] == "spicygov")["tables"]}
        assert any(lk["name"] == "by_rin" for lk in sg_ek["dockets"]["lookupIndexes"])
        assert any(lk["name"] == "by_rin" for lk in sg_ek["federal-register"]["lookupIndexes"])
        assert any(lk["name"] == "by_cfr_ref" for lk in sg_ek["rule-targets"]["lookupIndexes"])
        assert any(lk["name"] == "by_title_and_part" for lk in sg_ek["federal-register-cfr-references"]["lookupIndexes"])

        rs_ek = {t["dataset"]: t for t in next(r for r in prof["exactKeyIndex"] if r["catalog"] == "refspec")["tables"]}
        moves_names = {lk["name"] for lk in rs_ek["usc-section-moves"]["lookupIndexes"]}
        assert {"by_former_title_and_section", "by_current_title_and_section"} <= moves_names
        assert {"omb-control-numbers", "executive-orders", "cfr-parts"} <= set(rs_ek)

        ec_ek = {t["dataset"]: t for t in next(r for r in prof["exactKeyIndex"] if r["catalog"] == "eavs-clc")["tables"]}
        assert {"dim-vcu-jurisdiction", "verified-voting-dre-audit-2024-state", "transparency-scorecard-state", "mart-1-turnout-residual-votes", "mart-5-tech-audits-certification"} <= set(ec_ek)

    # SE2-only promotions on current pins (oira-reviews & oira-meetings deferred from live 1c306c21 pending PK).
    live_sg_rs = {t["dataset"]: t for t in next(r for r in live["rowSearch"] if r["catalog"] == "spicygov")["tables"]}
    assert not ({"oira-reviews", "oira-meetings"} & set(live_sg_rs))
    se2_sg_rs = {t["dataset"]: t for t in next(r for r in se2["rowSearch"] if r["catalog"] == "spicygov")["tables"]}
    assert {"oira-reviews", "oira-meetings"} <= set(se2_sg_rs)
    for rid in (
        "urn:ddk:viewer:spicygov:spicygov-federal-register-documents-federal-register",
        "urn:ddk:viewer:spicygov:spicygov-state-program-approvals-federal-register",
    ):
        rel = next(r for r in se2["relationships"] if r["id"] == rid)
        assert rel.get("graphIndexOnly") is True, f"{rid} must set graphIndexOnly=true (Date32 vs Utf8)"
    se2_rs_rs = {t["dataset"]: t for t in next(r for r in se2["rowSearch"] if r["catalog"] == "refspec")["tables"]}
    assert {"naics", "psc", "courtlistener-courts"} <= set(se2_rs_rs)
    for ds in ("naics", "psc", "courtlistener-courts"):
        assert se2_rs_rs[ds]["excludeFromSuperIndex"] is True

    # SE2 spicyentities total visibility_rank == 0 across rowSearch, exactKeyIndex, and graphIndex.
    se_rs = next(r for r in se2["rowSearch"] if r["catalog"] == "spicyentities")["tables"][0]
    assert se_rs["suggestFilters"] == {"visibility_rank": ["0"]}
    assert se_rs["identifiers"] == ["entity_id"]
    assert "entity_subtype" in se_rs["text"]
    assert "public_aliases" not in se_rs["text"]

    se_ek = {t["dataset"]: t for t in next(r for r in se2["exactKeyIndex"] if r["catalog"] == "spicyentities")["tables"]}
    assert set(se_ek) == {"identifiers", "entity-successions", "rollups"}
    assert se_ek["identifiers"]["suggestFilters"] == {"visibility_rank": ["0"]}
    assert se_ek["entity-successions"]["suggestFilters"] == {"visibility_rank": ["0"]}

    se_gi = next(g for g in se2["graphIndex"] if g["catalog"] == "spicyentities")
    assert all(e["sourceWhen"] == {"field": "visibility_rank", "equals": 0} for e in se_gi["edgeTypes"])


def test_planted_negative_controls_fail_closed() -> None:
    se2 = _load(SE2_PATH)
    schemas = _synthetic_schemas_from_profile(se2)

    # 1. Dropping refspec graphIndex fails graph_index_coverage.
    bad_graph = deepcopy(se2)
    bad_graph["graphIndex"] = [g for g in bad_graph["graphIndex"] if g["catalog"] != "refspec"]
    assert any(e.rule == "graph_index_coverage" for e in check_index_hygiene(bad_graph, schemas=schemas).errors)

    # 2. Reintroducing entity-identifiers alias in SE2 exactKeyIndex fails dataset_alias.
    bad_alias = deepcopy(se2)
    next(e for e in bad_alias["exactKeyIndex"] if e["catalog"] == "spicyentities")["tables"][0]["dataset"] = "entity-identifiers"
    assert any(e.rule == "dataset_alias" for e in check_index_hygiene(bad_alias, schemas=schemas, require_schemas=True).errors)

    # 3. Adding fec-committees to rowSearch without excludeFromSuperIndex fails rule_xxiii_super_index.
    bad_fec = deepcopy(se2)
    sg_rs = next(r for r in bad_fec["rowSearch"] if r["catalog"] == "spicygov")
    sg_rs["tables"].append({"dataset": "fec-committees", "title": "name", "text": ["committee_id"]})
    schemas_fec = _synthetic_schemas_from_profile(bad_fec)
    assert any(e.rule == "rule_xxiii_super_index" for e in check_index_hygiene(bad_fec, schemas=schemas_fec).errors)

    # 4. Reintroducing modify_date, notations_json, source_release, or bare integer cfr_part fails closed.
    bad_noise = deepcopy(se2)
    sg_dockets = next(t for r in bad_noise["rowSearch"] if r["catalog"] == "spicygov" for t in r["tables"] if t["dataset"] == "dockets")
    sg_dockets["date"] = "modify_date"
    rs_atlas = next(t for r in bad_noise["rowSearch"] if r["catalog"] == "refspec" for t in r["tables"] if t["dataset"] == "atlas-concepts")
    rs_atlas["text"].append("notations_json")
    rs_atlas["facets"].append("source_release")
    rs_cfr = next(t for r in bad_noise["rowSearch"] if r["catalog"] == "refspec" for t in r["tables"] if t["dataset"] == "cfr-parts")
    rs_cfr["text"].append("cfr_part")
    bad_rules = {e.rule for e in check_index_hygiene(bad_noise, schemas=_synthetic_schemas_from_profile(bad_noise)).errors}
    assert {"ingest_date_masquerade", "raw_json_text", "noise_facet", "bare_integer_column"} <= bad_rules

    # 5. Dropping blocked=FALSE guard on spicygov/court-dockets fails unfiltered_blocked_table.
    bad_blocked = deepcopy(se2)
    sg_gi = next(g for g in bad_blocked["graphIndex"] if g["catalog"] == "spicygov")
    cd_nodes = {n["nodeIndex"] for n in sg_gi["nodeTables"] if n["dataset"] == "court-dockets"}
    for edge in sg_gi["edgeTypes"]:
        if edge["sourceNode"] in cd_nodes:
            edge["sourceWhen"] = None
    assert any(e.rule == "unfiltered_blocked_table" for e in check_index_hygiene(bad_blocked, schemas=schemas).errors)

    # 6. Dropping visibility_rank==0 guard on SE2 identifiers exactKeyIndex or graphIndex fails cross-plane check.
    bad_vis = deepcopy(se2)
    next(e for e in bad_vis["exactKeyIndex"] if e["catalog"] == "spicyentities")["tables"][0].pop("suggestFilters")
    next(g for g in bad_vis["graphIndex"] if g["catalog"] == "spicyentities")["edgeTypes"][0]["sourceWhen"] = None
    vis_errs = [e for e in check_index_hygiene(bad_vis, schemas=schemas).errors if e.rule == "visibility_rank_cross_plane"]
    assert len(vis_errs) >= 2

    # 7. Offer resolvers stay clean on both federation profiles.
    for prof in (_load(LIVE_PATH), se2):
        sc = _synthetic_schemas_from_profile(prof)
        tbls = {(c, d): ({"alias": d}, dict.fromkeys(cols)) for c, ds_map in sc.items() for d, cols in ds_map.items()}
        assert resolve_row_search(prof["rowSearch"], tbls)[1] == []
        assert resolve_exact_key_index(prof["exactKeyIndex"], tbls)[1] == []
        assert resolve_graph_index(prof["graphIndex"], tbls)[1] == []


def test_wave1c_kwb7_schema_hazard_fixes_across_profiles() -> None:
    profile_names = ("federation.json", "federation.se2.json", "spicygov-index-profile.json")
    for name in profile_names:
        prof = _load(DEPLOY_DIR / name)
        sg_rs = {t["dataset"]: t for t in next(r for r in prof["rowSearch"] if r["catalog"] == "spicygov")["tables"]}
        sg_ek = {t["dataset"]: t for t in next(r for r in prof["exactKeyIndex"] if r["catalog"] == "spicygov")["tables"]}

        if "cbo-ten-year-budget" in sg_rs:
            tbl = sg_rs["cbo-ten-year-budget"]
            assert tbl["date"] == "vintage", name
            assert tbl["group_by"] == "variable", name
            assert tbl["excludeFromSuperIndex"] is True, name
            assert "publication_id" not in tbl["text"], name
            assert "publication_id" not in tbl.get("identifiers", ()), name
            assert "publication_id" in tbl["metadataFields"], name
            assert "cbo-ten-year-budget" in sg_ek, name

        cost = sg_rs["cbo-cost-estimates"]
        assert cost["date"] == "pub_date", name
        for bad_col in ("restatements", "report_citations", "bill_number", "publication_id"):
            assert bad_col not in cost["text"], f"{name}: {bad_col}"
            assert bad_col not in cost.get("identifiers", ()), f"{name}: {bad_col}"
        assert "publication_id" in cost["metadataFields"], name
        assert "cbo-cost-estimates" in sg_ek, name
        assert any(lk["name"] == "by_publication_id" for lk in sg_ek["cbo-cost-estimates"]["lookupIndexes"]), name

        cards = sg_rs["cbo-estimate-cards"]
        for bad_col in ("reported_measures", "windows", "answers", "flags", "publication_id"):
            assert bad_col not in cards["text"], f"{name}: {bad_col}"
            assert bad_col not in cards.get("identifiers", ()), f"{name}: {bad_col}"
        assert "publication_id" in cards["metadataFields"], name

        scdb = sg_rs["scdb-cases"]
        assert "law_minor" not in scdb["text"], name

        crs = sg_rs["crs-reports"]
        assert crs["group_by"] == "report_id", name
        assert "topics" not in crs["text"], name

    mart_datasets = {
        "mart-2-mail-rejection-lost-votes",
        "mart-3-list-maintenance-policy",
        "mart-4-polling-access-voter-exp",
    }
    excluded_micro_grain = {"verified-voting-2024", "timeseries", "dim-vcu-jurisdiction"}
    for name in ("eavs-clc-index-profile.json", "federation.json", "federation.se2.json"):
        prof = _load(DEPLOY_DIR / name)
        ec_rs = {t["dataset"]: t for t in next(r for r in prof["rowSearch"] if r["catalog"] == "eavs-clc")["tables"]}
        ec_ek = {t["dataset"]: t for t in next(r for r in prof["exactKeyIndex"] if r["catalog"] == "eavs-clc")["tables"]}
        assert mart_datasets.isdisjoint(ec_rs), f"{name}: mart-2..4 leaked into eavs-clc rowSearch"
        assert mart_datasets <= set(ec_ek), f"{name}: mart-2..4 missing from eavs-clc exactKeyIndex"
        for ds in excluded_micro_grain:
            assert ds in ec_rs, f"{name}: missing {ds} in eavs-clc rowSearch"
            assert ec_rs[ds].get("excludeFromSuperIndex") is True, f"{name}: {ds} must excludeFromSuperIndex"
