"""Offline cutover verifier for staged deploy/spicygov/federation.se2.json and dd-5kt6 live edges."""

from copy import deepcopy
from datetime import date
import json
from pathlib import Path
import re

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.combined_view import CombinedView
from ddk.documents import CodedError
from ddk.federation import _canonical_profile, _https, build_federation
from ddk.federation_websites import check_websites
from ddk.graph_index import validate_when_clause
from ddk.platform import LocalFilesystemStorageAdapter
from ddk.publication import (
    ExternalParquetObjectSpec,
    ExternalTableSpec,
    RemoteDestination,
    build_external_generation_bundle,
)

ROOT = Path(__file__).parents[1]
LIVE_PROFILE_PATH = ROOT / "deploy/spicygov/federation.json"
SE2_PROFILE_PATH = ROOT / "deploy/spicygov/federation.se2.json"

V1_FORBIDDEN_TOKENS = (
    "source_identifier",
    "source_system",
    "entity_kind",
    "organization-crosswalk",
    "government-unit-codes",
)

EXPECTED_DD5KT6_RELATIONSHIP_IDS = frozenset({
    "urn:ddk:viewer:spicygov:dad-cd119-house-district-members",
    "urn:ddk:viewer:spicygov:dad-cd118-house-district-members",
    "urn:ddk:viewer:spicygov:refspec-cfr-part-authorities-usc-oracle-sections",
    "urn:ddk:viewer:spicygov:refspec-law-code-sections-usc-oracle-sections",
    "urn:ddk:viewer:spicygov:refspec-usc-section-moves-usc-oracle-sections",
    "urn:ddk:viewer:spicygov:refspec-laws-spicygov-laws",
    "urn:ddk:viewer:spicygov:spicygov-fec-legal-matters-fec-committees",
    "urn:ddk:viewer:spicygov:spicygov-sec-filings-dera-form345-issuer",
    "urn:ddk:viewer:spicygov:spicygov-sec-insider-trades-dera-form345-issuer",
    "urn:ddk:viewer:spicygov:spicygov-openstates-organizations-state",
    "urn:ddk:viewer:spicygov:spicygov-epa-tri-facilities-state",
})

REMOVED_GAO_NAME_JOIN_ID = "urn:ddk:viewer:spicygov:spicygov-gao-recommendations-agency-registry-name"
RETIRED_SE2_CROSSWALK_DERIVED_ID = "urn:ddk:federation:derived:4f213e0f1c6487bf"
EXPECTED_AGENCY_STATS_DERIVED_ID = "urn:ddk:federation:derived:bbef71a2ec85ec69"

EXPECTED_SE2_REL_SCHEMES = {
    "urn:ddk:viewer:spicygov:agency-id": "regulations_gov_agency",
    "urn:ddk:viewer:spicygov:committee-id": "fec_committee",
    "urn:ddk:viewer:spicygov:registrant-id": "sam",
    "urn:ddk:viewer:spicygov:member-id": "bioguide",
    "urn:ddk:viewer:spicygov:bill-sponsor": "bioguide",
    "urn:ddk:viewer:spicygov:dad-purcell-court-entities": "courtlistener_court",
    "urn:ddk:viewer:spicygov:dad-990-recipient-entities": "ein",
    "urn:ddk:viewer:spicygov:spicyentities-organization-crosswalk-agency-name": "regulations_gov_agency",
    "urn:ddk:viewer:spicygov:spicygov-gleif-lei-entities-organization": "lei",
    "urn:ddk:viewer:spicygov:spicygov-sec-dera-form345-owners-issuer": "sec",
    "urn:ddk:viewer:spicygov:spicygov-sec-dera-ncen-funds-registrant": "sec",
    "urn:ddk:viewer:spicygov:spicygov-pudl-ex21-subsidiaries-parent-company": "sec",
    "urn:ddk:viewer:spicygov:spicyentities-government-unit-codes-county": "county_fips_2022",
}

IMPORT_SCHEMES = {
    "amendments": "bioguide",
    "congress_bills": "bioguide",
    "court_courts": "courtlistener_court",
    "dockets": "regulations_gov_agency",
    "fec_committees": "fec_committee",
    "members": "bioguide",
    "sam_entities": "sam",
    "sam_exclusion_observations": "sam",
    "usaspending_recipients": "sam",
}

SE2_IDENTIFIERS_SCHEMA = {
    "entity_id": "string",
    "scheme": "string",
    "identifier_value": "string",
    "public_status": "string",
    "current_entity_id": "string",
    "visibility_rank": "integer",
}


def _load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _logical_type_for_when(value) -> str:
    if type(value) is bool:
        return "boolean"
    if type(value) is int:
        return "integer"
    return "string"


def _arrow_type(kind: str):
    if kind == "integer":
        return pa.int64()
    if kind == "boolean":
        return pa.bool_()
    if kind == "date":
        return pa.date32()
    return pa.string()


def _sample_value(kind: str):
    if kind == "integer":
        return 1
    if kind == "boolean":
        return False
    if kind == "date":
        return date(2026, 1, 1)
    return "x"


def _build_real_catalog(
    tmp_path: Path,
    store: LocalFilesystemStorageAdapter,
    *,
    name: str,
    catalog_id: str,
    datasets: dict[str, dict[str, str]],
    relationships: list[dict],
    identities: list[dict] = (),
    imports: dict[str, dict] | None,
    peer_catalogs: dict[str, Path],
) -> tuple[str, str, Path]:
    from hashlib import sha256

    out_dir = tmp_path / "catalogs" / name
    base_url = f"https://{name}.example"
    tables = []
    for alias, cols in sorted(datasets.items()):
        sorted_cols = dict(sorted(cols.items()))
        arrs = {c: pa.array([_sample_value(k)], type=_arrow_type(k)) for c, k in sorted_cols.items()}
        buf = pa.BufferOutputStream()
        pq.write_table(pa.table(arrs), buf)
        data = buf.getvalue().to_pybytes()
        key = f"{name}/{alias}.parquet"
        store.put_bytes(key, data)
        props = []
        for c, k in sorted_cols.items():
            prop: dict = {
                "name": c,
                "logicalType": k,
                "physicalType": "int64" if k == "integer" else "date32" if k == "date" else k,
                "required": True,
            }
            if name in ("spicygov", "spicyregs") and alias == "agency-stats" and c == "agency_code":
                prop["customProperties"] = [
                    {"vendor": "ddk", "property": "concept", "value": "urn:ddk:regulatory:concept:agency-code"},
                    {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
                ]
            props.append(prop)
        contract = {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "status": "active",
            "id": f"urn:test:{name}:{alias}",
            "name": alias,
            "version": "1.0.0",
            "schema": [{
                "name": alias,
                "physicalName": alias,
                "physicalType": "table",
                "properties": props,
            }],
        }
        tables.append(ExternalTableSpec(
            table_name=alias,
            contract=contract,
            members=(ExternalParquetObjectSpec(
                table_name=alias,
                remote_key=key,
                sha256=sha256(data).hexdigest(),
                size=len(data),
                rows=1,
            ),),
            source_mode="pinned",
        ))
    bundle = build_external_generation_bundle(
        tables=tables,
        destination=RemoteDestination(
            owned_prefix=f"s3://bucket/{name}",
            release_prefix=f"{name}/releases",
            pointer_key=f"{name}/current.json",
            properties={"public_base_url": base_url},
        ),
        catalog_id=catalog_id,
        output_dir=out_dir,
        storage=store,
        relationships=relationships,
        identities=identities,
        imports=imports,
        peer_catalogs=peer_catalogs or None,
        synthesize_iceberg=False,
    )
    pointer = json.loads(bundle.plan.pointer_bytes)
    manifest = json.loads(bundle.plan.manifest_bytes)
    cat_key = next(
        item["remote_key"]
        for item in manifest["catalog_artifacts"]
        if item["name"] == "catalog.ddk.json"
    )
    assert pointer["release_id"]
    return bundle.lock_sha256, f"{base_url}/{cat_key}", out_dir


def _build_synthetic_six_catalog_peers(
    tmp_path: Path,
    profile: dict,
    *,
    se2_identifier_alias: str = "identifiers",
) -> tuple[dict, dict[str, Path]]:
    schemas: dict[str, dict[str, dict[str, str]]] = {name: {} for name in profile["catalogs"]}

    def ensure_col(cat: str, ds: str, col: str, kind: str = "string") -> None:
        existing = schemas[cat].setdefault(ds, {}).get(col)
        if existing is None:
            schemas[cat][ds][col] = kind
        else:
            assert existing == kind, f"Type conflict for {cat}:{ds}.{col}: {existing} vs {kind}"

    for alias in (
        "entities",
        "entity-resolution-state",
        "entity-successions",
        "edges",
        "rollups",
        "cycle-quarantine",
    ):
        schemas["spicyentities"][alias] = {"entity_id": "string"}
    schemas["spicyentities"][se2_identifier_alias] = dict(SE2_IDENTIFIERS_SCHEMA)

    for rel in profile["relationships"]:
        left, right = rel["source"], rel["target"]
        types = ["integer" if f in ("title", "usc_title") else "string" for f in left["fields"]]
        for side in (left, right):
            for field, kind in zip(side["fields"], types):
                if side["dataset"] == "cfr-parts" and field == "cfr_title":
                    kind = "integer"
                elif side["dataset"] in ("federal-register-documents", "state-program-approvals") and field == "publication_date":
                    kind = "date"
                ensure_col(side["catalog"], side["dataset"], field, kind)
            for col in side.get("select", ()):
                ensure_col(side["catalog"], side["dataset"], col)
            if "when" in side:
                when = side["when"]
                clauses = when["all"] if set(when) == {"all"} else [when]
                for clause in clauses:
                    ensure_col(
                        side["catalog"],
                        side["dataset"],
                        clause["field"],
                        _logical_type_for_when(clause["equals"]),
                    )

    for anchor in profile.get("derivedAnchors", ()):
        ensure_col(anchor["catalog"], anchor["dataset"], anchor["field"])
    for pick in profile["picks"]["openingCharts"]:
        for col in pick["columns"]:
            ensure_col(pick["catalog"], pick["dataset"], col)
        if "only" in pick:
            ensure_col(pick["catalog"], pick["dataset"], pick["only"]["column"])
    for pick in profile["picks"]["tablesToOpen"]:
        schemas[pick["catalog"]].setdefault(pick["dataset"], {"id": "string"})
    for pick in profile["picks"]["everySubject"]:
        ensure_col(pick["catalog"], pick["dataset"], pick["column"])
    for question in profile["picks"]["questions"]:
        for step in question["steps"]:
            ensure_col(step["catalog"], step["dataset"], step["column"])
            for col, held in step.get("row", {}).items():
                ensure_col(step["catalog"], step["dataset"], col, "integer" if isinstance(held, int) else "string")
    for pick in profile["picks"]["rowsToFollow"]:
        for col in pick["row"]:
            ensure_col(pick["catalog"], pick["dataset"], col)
    for gi in profile.get("graphIndex", ()):
        for edge in gi["edgeTypes"]:
            for side in ("source", "target"):
                when = edge[side + "When"]
                node = gi["nodeTables"][edge[side + "Node"]]
                if when and not node["external"]:
                    clauses = when["all"] if set(when) == {"all"} else [when]
                    for clause in clauses:
                        ensure_col(gi["catalog"], node["dataset"], clause["field"], _logical_type_for_when(clause["equals"]))
        for node in gi["nodeTables"]:
            if not node["external"]:
                for col in [*node["key"], *([node["label"]] if "label" in node else [])]:
                    schemas[gi["catalog"]].setdefault(node["dataset"], {}).setdefault(col, "string")
    for search in profile.get("rowSearch", ()):
        for tbl in search["tables"]:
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
                kind = "integer" if col == "visibility_rank" else "string"
                schemas[search["catalog"]].setdefault(tbl["dataset"], {}).setdefault(col, kind)
    for ek in profile.get("exactKeyIndex", ()):
        for tbl in ek["tables"]:
            for col in (
                *tbl.get("payloadFields", ()),
                *(f for lk in tbl["lookupIndexes"] for f in lk["fields"]),
                *([tbl["statusField"]] if tbl.get("statusField") else []),
                *([tbl["successorField"]] if tbl.get("successorField") else []),
                *(tbl.get("suggestFilters") or {}).keys(),
            ):
                kind = "integer" if col == "visibility_rank" else "string"
                schemas[ek["catalog"]].setdefault(tbl["dataset"], {}).setdefault(col, kind)
    for view_def in profile["combinedViews"]:
        view = CombinedView(view_def)
        for cat, inputs in view.inputs.items():
            for ds, cols in inputs.items():
                for col in cols:
                    if isinstance(col, tuple):
                        ensure_col(cat, col[0], col[1])
                    else:
                        ensure_col(cat, ds, col)
    for feed in profile["feeds"]:
        for tbl in feed["tables"]:
            schemas[feed["catalog"]].setdefault(tbl["dataset"], {"id": "string"})

    extra_rels_by_owner: dict[str, list[dict]] = {name: [] for name in profile["catalogs"]}
    extra_peers_by_owner: dict[str, set[str]] = {name: set() for name in profile["catalogs"]}

    def add_import_rel(owner: str, peer: str, rel_id: str, src_ds: str, src_col: str, dst_ds: str, dst_col: str, dst_when=None):
        ensure_col(owner, src_ds, src_col)
        ensure_col(peer, dst_ds, dst_col)
        target: dict = {"catalog": peer, "dataset": dst_ds, "paths": [[{"field": dst_col}]]}
        if dst_when is not None:
            ensure_col(peer, dst_ds, dst_when["field"], _logical_type_for_when(dst_when["equals"]))
            target["when"] = dst_when
        extra_rels_by_owner[owner].append({
            "id": rel_id,
            "match": "equal",
            "cardinality": "unknown",
            "nulls": "skip",
            "scope": "version_pair",
            "resolution": "unresolved_allowed",
            "meaning": "test federated link",
            "source": {"dataset": src_ds, "paths": [[{"field": src_col}]]},
            "target": target,
        })
        extra_peers_by_owner[owner].add(peer)

    # For negative control ("entity-identifiers" alias mismatch), emit the matching dataset in the
    # synthetic peer catalog only if it exists, otherwise keep the target referencing "identifiers"
    # so federation compilation fails closed on the real catalog alias mismatch.
    for owner, peers_map in profile["federatedImports"].items():
        for peer, iris in peers_map.items():
            for iri in iris:
                if iri.endswith(":agency-registry-organizations:slug:spicyentities:identifiers"):
                    if se2_identifier_alias == "identifiers":
                        add_import_rel(owner, peer, iri, "agency-registry-organizations", "slug",
                                       "identifiers", "identifier_value",
                                       {"field": "scheme", "equals": "federal_agencies"})
                elif iri.endswith(":to:spicyentities:identifiers:identifier_value"):
                    if se2_identifier_alias == "identifiers":
                        src_table, src_col = iri.split("urn:spicy-regs:rel:")[1].split(":")[:2]
                        add_import_rel(owner, peer, iri, src_table.replace("_", "-"), src_col,
                                       "identifiers", "identifier_value",
                                       {"field": "scheme", "equals": IMPORT_SCHEMES[src_table]})
                elif owner == "eavs-clc" and peer == "spicyentities":
                    if se2_identifier_alias == "identifiers":
                        src_ds = (
                            "irs-990-election-grants-2021-2025"
                            if "election-grants" in iri
                            else "irs-990-funder-filings-summary"
                        )
                        add_import_rel(owner, peer, iri, src_ds, "funder_ein",
                                       "identifiers", "identifier_value",
                                       {"field": "scheme", "equals": "ein"})
                elif owner == "eavs-clc" and peer == "spicygov":
                    eavs_spicygov_map = {
                        "urn:eavs-clc:relationship:irs-990-election-grants-2021-2025-to-spicygov-irs-eo-bmf-funder-ein":
                            ("irs-990-election-grants-2021-2025", "funder_ein", "irs-eo-bmf", "ein"),
                        "urn:eavs-clc:relationship:irs-990-funder-filings-summary-to-spicygov-irs-eo-bmf-funder-ein":
                            ("irs-990-funder-filings-summary", "funder_ein", "irs-eo-bmf", "ein"),
                        "urn:eavs-clc:relationship:purcell-litigation-cases-to-spicygov-scdb-cases-source-case-id":
                            ("purcell-litigation-cases", "source_case_id", "scdb-cases", "case_id"),
                        "urn:eavs-clc:relationship:dim-state-to-spicygov-openstates-people-state-abbr":
                            ("dim-state", "State_Abbr", "openstates-people", "state_code"),
                    }
                    src_ds, src_col, dst_ds, dst_col = eavs_spicygov_map[iri]
                    add_import_rel(owner, peer, iri, src_ds, src_col, dst_ds, dst_col)
                elif owner == "eavs-clc" and peer == "refspec":
                    eavs_refspec_map = {
                        "urn:eavs-clc:relationship:bridge-county-2020-2022-to-refspec-county-succession-county-fips-2020":
                            ("bridge-county-2020-2022", "county_fips_2020", "county-succession", "county_fips"),
                        "urn:eavs-clc:relationship:courtlistener-purcell-citations-to-refspec-courtlistener-courts-court-id":
                            ("courtlistener-purcell-citations", "court_id", "courtlistener-courts", "court_id"),
                    }
                    src_ds, src_col, dst_ds, dst_col = eavs_refspec_map[iri]
                    add_import_rel(owner, peer, iri, src_ds, src_col, dst_ds, dst_col)
                elif ":to:congressional-tech:" in iri:
                    parts = iri.split("urn:spicy-regs:rel:")[1].split(":")
                    add_import_rel(owner, peer, iri, parts[0].replace("_", "-"), parts[1],
                                   parts[4].replace("_", "-"), parts[5])
                else:
                    # refspec -> spicygov/spicyregs/congressional-tech example hops
                    if peer == "congressional-tech":
                        add_import_rel(owner, peer, iri, "agency-anchors", "anchor", "organizations", "org_id")
                    else:
                        add_import_rel(owner, peer, iri, "agency-projection", "source_value", "agency-stats", "agency_code")

    for rel_id, src_ds, src_col, dst_ds, dst_col in (
        ("urn:refspec:rel:agency-projection:fr_resource:local:agency-registry-organizations",
         "agency-projection", "fr_resource", "agency-registry-organizations", "resource_iri"),
        ("urn:refspec:rel:agency-registry-organizations:resource_iri:local:agency-anchors",
         "agency-registry-organizations", "resource_iri", "agency-anchors", "resource_iri"),
    ):
        ensure_col("refspec", src_ds, src_col)
        ensure_col("refspec", dst_ds, dst_col)
        extra_rels_by_owner["refspec"].append({
            "id": rel_id,
            "match": "equal",
            "cardinality": "unknown",
            "nulls": "skip",
            "scope": "same_release",
            "resolution": "unresolved_allowed",
            "meaning": "test local link",
            "source": {"dataset": src_ds, "paths": [[{"field": src_col}]]},
            "target": {"dataset": dst_ds, "paths": [[{"field": dst_col}]]},
        })

    # Acyclic build order matching federatedImports DAG; keep deriveJoins=True and full 6-hop example.path.
    build_order = ("congressional-tech", "spicyentities", "spicyregs", "spicygov", "refspec", "eavs-clc")
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    test_profile = deepcopy(profile)
    test_profile.pop("feeds", None)
    assert test_profile["deriveJoins"] is True
    assert len(test_profile["example"]["path"]) == 6

    peers: dict[str, Path] = {}
    peer_locks: dict[str, str] = {}
    for name in build_order:
        peer_refs = {p: peers[p] for p in sorted(extra_peers_by_owner[name])}
        peer_imports = (
            {
                p: {
                    "id": test_profile["catalogs"][p]["id"],
                    "audience": "public",
                    "lockSha256": peer_locks[p],
                }
                for p in sorted(extra_peers_by_owner[name])
            }
            if extra_peers_by_owner[name]
            else None
        )
        cat_identities = (
            [{
                "dataset": "agency-stats",
                "kind": "key",
                "scope": "dataset_version",
                "fields": [{"path": [{"field": "agency_code"}], "virtual": False, "physicalType": "string"}],
                "meaning": "agency code key",
            }]
            if name in ("spicygov", "spicyregs")
            else ()
        )
        lock_sha, cat_url, out_dir = _build_real_catalog(
            tmp_path,
            store,
            name=name,
            catalog_id=test_profile["catalogs"][name]["id"],
            datasets=schemas[name],
            relationships=extra_rels_by_owner[name],
            identities=cat_identities,
            imports=peer_imports,
            peer_catalogs=peer_refs,
        )
        test_profile["catalogs"][name]["lockSha256"] = lock_sha
        test_profile["catalogs"][name]["url"] = cat_url
        peers[name] = out_dir
        peer_locks[name] = lock_sha
    return test_profile, peers


def test_live_profile_preserves_v1_spicyentities_and_adds_verified_dd5kt6_edges():
    live = _load(LIVE_PROFILE_PATH)
    rel_ids = [r["id"] for r in live["relationships"]]
    assert len(rel_ids) == len(set(rel_ids)), "Duplicate relationship IDs in federation.json"
    assert EXPECTED_DD5KT6_RELATIONSHIP_IDS <= set(rel_ids)
    assert REMOVED_GAO_NAME_JOIN_ID not in rel_ids
    assert live["catalogs"]["spicyentities"]["id"] == "urn:spicyentities:catalog:public"
    assert live["picks"]["tablesToOpen"][4]["dataset"] == "organization-crosswalk"
    v1_se_rels = [
        r for r in live["relationships"]
        if r["source"]["catalog"] == "spicyentities" or r["target"]["catalog"] == "spicyentities"
    ]
    assert len(v1_se_rels) == 13
    assert len(live["federatedImports"]["refspec"]["spicyentities"]) == 1
    assert len(live["federatedImports"]["spicygov"]["spicyentities"]) == 9
    assert len(live["federatedImports"]["eavs-clc"]["spicygov"]) == 4
    assert len(live["federatedImports"]["eavs-clc"]["spicyentities"]) == 2


def test_se2_profile_migrates_all_23_surfaces_with_exact_parity():
    live = _load(LIVE_PROFILE_PATH)
    se2 = _load(SE2_PROFILE_PATH)

    _canonical_profile(_https(se2["id"]), se2, se2["catalogs"])
    check_websites(se2["websites"], se2["catalogs"])
    assert [CombinedView(v).name for v in se2["combinedViews"]] == ["fcc-filings"]
    assert se2["catalogs"]["spicyentities"]["id"] == "urn:spicyentities:public-v0:catalog"
    assert se2["catalogs"]["spicyentities"]["current"] == "https://data.spicygov.ai/spicyentities-v2/current.json"

    stripped = deepcopy(se2)
    for rel in stripped["relationships"]:
        rel["id"] = "urn:stripped"
    # Entities v2 legitimately exposes entity_kind on the `entities` table; v1-only tokens are
    # banned across all relationship/import/pick/example/catalog surfaces and non-entities offers.
    for offer_key in ("rowSearch", "exactKeyIndex", "graphIndex"):
        stripped.pop(offer_key, None)
    raw_stripped = json.dumps(stripped)
    for token in V1_FORBIDDEN_TOKENS:
        assert token not in raw_stripped, f"Stale v1 token {token!r} left in federation.se2.json"
    # The elections graph has its own unrelated source_system key.
    offers = [entry for key in ("rowSearch", "exactKeyIndex", "graphIndex") for entry in se2[key]]
    for token in ("source_identifier", "organization-crosswalk", "government-unit-codes"):
        assert token not in json.dumps(offers)
    assert "source_system" not in json.dumps([e for e in offers if e["catalog"] != "eavs-clc"])

    se2_rels = {
        r["id"]: r for r in se2["relationships"]
        if r["source"]["catalog"] == "spicyentities" or r["target"]["catalog"] == "spicyentities"
    }
    assert set(se2_rels) == set(EXPECTED_SE2_REL_SCHEMES)
    for rel_id, expected_scheme in EXPECTED_SE2_REL_SCHEMES.items():
        rel = se2_rels[rel_id]
        side = rel["source"] if rel["source"]["catalog"] == "spicyentities" else rel["target"]
        assert side["dataset"] == "identifiers"
        assert side["fields"] == ["identifier_value"]
        assert side["when"] == {"field": "scheme", "equals": expected_scheme}
        validate_when_clause(side["when"], code="CATALOG-FEDERATION")

    se2_without_eavs_urns = deepcopy(se2)
    se2_without_eavs_urns["federatedImports"]["eavs-clc"]["spicyentities"] = []
    assert "entity-identifiers" not in json.dumps(se2_without_eavs_urns)
    assert '"dataset": "entity-identifiers"' not in json.dumps(se2)
    assert se2["federatedImports"]["refspec"]["spicyentities"] == [
        "urn:refspec:rel:agency-registry-organizations:slug:spicyentities:identifiers"
    ]
    gov_se2_imports = se2["federatedImports"]["spicygov"]["spicyentities"]
    assert len(gov_se2_imports) == 9
    assert all(u.endswith(":to:spicyentities:identifiers:identifier_value") for u in gov_se2_imports)
    assert se2["federatedImports"]["eavs-clc"] == live["federatedImports"]["eavs-clc"]

    assert se2["picks"]["tablesToOpen"][4]["dataset"] == "entities"
    assert "organization crosswalk" not in se2["example"]["description"]
    assert "entities and entity identifiers" in se2["example"]["description"]
    assert se2["example"]["path"][0] == {"id": "urn:ddk:viewer:spicygov:agency-id", "direction": "reverse"}
    assert RETIRED_SE2_CROSSWALK_DERIVED_ID not in json.dumps(se2)
    assert REMOVED_GAO_NAME_JOIN_ID not in {r["id"] for r in se2["relationships"]}
    assert len(se2["derivedConcepts"]) == 35
    assert se2["derivedConcepts"] == live["derivedConcepts"]

    for key in live:
        if key in ("catalogs", "relationships", "federatedImports", "example", "picks", "rowSearch", "exactKeyIndex", "graphIndex"):
            continue
        assert se2[key] == live[key], f"Unexpected drift on {key}"
    for key in ("rowSearch", "exactKeyIndex", "graphIndex"):
        published = {entry["catalog"]: entry for entry in live[key]}
        staged = {entry["catalog"]: entry for entry in se2[key]}
        assert sorted(published) == sorted(live["catalogs"])
        # All 6/6 catalogs are present in SE2 rowSearch, exactKeyIndex, and graphIndex (refspec restored!).
        assert sorted(staged) == sorted(published)
        for name, entry in published.items():
            if name in ("spicyentities", "spicygov", "refspec"):
                continue
            assert staged[name] == entry
        assert staged["spicyentities"] != published["spicyentities"]
        assert all(g.get("conduitNodeTables") for g in se2["graphIndex"])
    # SE2 spicygov graphIndex retains rulemaking/CBO spines and drops v1 entity-identifiers stubs.
    sg_staged = next(g for g in se2["graphIndex"] if g["catalog"] == "spicygov")
    sg_nodes = {n["dataset"] for n in sg_staged["nodeTables"]}
    assert {"federal-register-documents", "fr-docket-links", "oira-reviews", "rulemaking-lifecycles", "state-program-approvals", "cbo-cost-estimates"} <= sg_nodes
    assert all(
        not (n.get("catalog") == "spicyentities" and n["key"] == ["source_identifier"])
        for n in sg_staged["nodeTables"]
    )
    # SE2 refspec graphIndex links to SE2 identifiers (never retired organization-crosswalk) with visibility_rank==0.
    rs_staged = next(g for g in se2["graphIndex"] if g["catalog"] == "refspec")
    assert any(
        n.get("catalog") == "spicyentities" and n["dataset"] == "identifiers"
        for n in rs_staged["nodeTables"]
    )
    assert all(
        not (n.get("catalog") == "spicyentities" and n["dataset"] == "organization-crosswalk")
        for n in rs_staged["nodeTables"]
    )
    assert rs_staged["edgeTypes"][0]["targetWhen"] == {
        "all": [
            {"field": "scheme", "equals": "federal_agencies"},
            {"field": "visibility_rank", "equals": 0},
        ]
    }
    assert sorted(se2["catalogs"]) == sorted(live["catalogs"])
    for cat_name, spec in se2["catalogs"].items():
        assert re.fullmatch(r"[0-9a-f]{64}", spec["lockSha256"]), f"Invalid lockSha256 for {cat_name}"
    assert se2["catalogs"]["spicyentities"]["id"] == "urn:spicyentities:public-v0:catalog"
    # Live non-SE2 relationships stay preserved; SE2 adds 7 rulemaking/CBO spine relationships.
    live_non_se_ids = {r["id"] for r in live["relationships"] if r["id"] not in EXPECTED_SE2_REL_SCHEMES}
    se2_non_se_ids = {r["id"] for r in se2["relationships"] if r["id"] not in EXPECTED_SE2_REL_SCHEMES}
    assert live_non_se_ids <= se2_non_se_ids
    assert se2_non_se_ids - live_non_se_ids == {
        "urn:ddk:viewer:spicygov:spicygov-federal-register-documents-federal-register",
        "urn:ddk:viewer:spicygov:spicygov-fr-docket-links-dockets",
        "urn:ddk:viewer:spicygov:spicygov-fr-docket-links-federal-register",
        "urn:ddk:viewer:spicygov:spicygov-oira-reviews-regulatory-agenda-items",
        "urn:ddk:viewer:spicygov:spicygov-rulemaking-lifecycles-agency-stats",
        "urn:ddk:viewer:spicygov:spicygov-state-program-approvals-federal-register",
        "urn:ddk:viewer:spicygov:spicygov-cbo-cost-estimates-congress-bills",
    }
    assert se2["picks"]["lead"] == live["picks"]["lead"]
    assert se2["picks"]["openingCharts"] == live["picks"]["openingCharts"]
    assert se2["picks"]["questions"] == live["picks"]["questions"]
    assert se2["picks"]["rowsToFollow"] == live["picks"]["rowsToFollow"]
    assert se2["picks"]["everySubject"] == live["picks"]["everySubject"]
    assert se2["picks"]["tablesToOpen"][:4] == live["picks"]["tablesToOpen"][:4]
    assert se2["picks"]["tablesToOpen"][5:] == live["picks"]["tablesToOpen"][5:]


def test_se2_profile_compiles_offline_and_rejects_identifiers_alias_mismatch(tmp_path):
    se2 = _load(SE2_PROFILE_PATH)
    ok_profile, ok_peers = _build_synthetic_six_catalog_peers(tmp_path / "ok", se2, se2_identifier_alias="identifiers")
    files = build_federation(ok_profile, ok_peers, strict_byte_sizes=True)
    fed_doc = json.loads(next(v for k, v in files.items() if k.endswith("/federation.json")))
    graph_doc = json.loads(next(v for k, v in files.items() if k.endswith("/record-graph.json")))
    assert fed_doc["catalogs"]["spicyentities"]["id"] == "urn:spicyentities:public-v0:catalog"
    assert fed_doc["example"]["path"] == se2["example"]["path"]
    assert len(fed_doc["example"]["path"]) == 6
    edge_ids = {e["id"] for e in graph_doc["edges"]}
    assert EXPECTED_AGENCY_STATS_DERIVED_ID in edge_ids
    assert RETIRED_SE2_CROSSWALK_DERIVED_ID not in edge_ids
    assert "urn:ddk:viewer:spicygov:spicygov-federal-register-documents-federal-register" not in edge_ids
    assert "urn:ddk:viewer:spicygov:spicygov-state-program-approvals-federal-register" not in edge_ids
    assert len(graph_doc["edges"]) >= len(se2["relationships"]) + 7

    # Planted negative control: dropping graphIndexOnly on Date32 vs Utf8 FR join must fail closed.
    bad_fr = deepcopy(ok_profile)
    for rel in bad_fr["relationships"]:
        if rel["id"] == "urn:ddk:viewer:spicygov:spicygov-federal-register-documents-federal-register":
            rel.pop("graphIndexOnly", None)
    with pytest.raises(CodedError, match="Unresolved or undisclosed federation keys"):
        build_federation(bad_fr, ok_peers, strict_byte_sizes=True)

    bad_profile, bad_peers = _build_synthetic_six_catalog_peers(tmp_path / "bad", se2, se2_identifier_alias="entity-identifiers")
    with pytest.raises(CodedError, match="Missing or unusable federated imports|Unresolved or undisclosed"):
        build_federation(bad_profile, bad_peers, strict_byte_sizes=True)
