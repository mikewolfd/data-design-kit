"""Unit and integration tests for opt-in cross-catalog join derivation (ddk-62fv)."""

from hashlib import sha256
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.federation import _graph, build_federation
from ddk.federation_derive import derive_cross_catalog_joins, derived_edge_id, parse_derivation_config
from ddk.federation_publish import publish_federation
from ddk.federation_refresh import refresh_federation as _refresh_federation
from ddk.platform import LocalFilesystemStorageAdapter
from ddk.publication import (
    ExpectedPointer,
    ExternalParquetObjectSpec,
    ExternalTableSpec,
    RemoteDestination,
    build_external_generation_bundle,
)
from range_fixture import serve

BASE = "https://data.example.org/"
URL = BASE + "federation/current.json"
CONCEPT_A = "urn:test:concept:agency-code"
CONCEPT_B = "urn:test:concept:person-id"


def _make_catalog(
    *,
    concepts=(),
    identities=(),
    relationships=(),
    imports=None,
):
    return {
        "concepts": list(concepts),
        "identities": list(identities),
        "relationships": list(relationships),
        "imports": imports or {},
    }


def _node(cat, alias):
    return {"catalogId": cat, "alias": alias, "binding": {"datasetId": f"urn:ds:{cat}:{alias}"}}


def test_derivation_opt_in_default_and_config_validation():
    catalogs = {
        "alpha": _make_catalog(
            identities=[{"dataset": "agencies", "kind": "key", "fields": [{"path": [{"field": "code"}]}]}],
            concepts=[{
                "concept": CONCEPT_A,
                "conceptKind": "identifier",
                "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}],
            }],
        ),
        "beta": _make_catalog(
            concepts=[{
                "concept": CONCEPT_A,
                "conceptKind": "identifier",
                "fields": [{"dataset": "filings", "path": [{"field": "agency_code"}]}],
            }],
        ),
    }
    index = {
        ("alpha", "agencies"): (_node("alpha", "agencies"), {"code": "string"}),
        ("beta", "filings"): (_node("beta", "filings"), {"agency_code": "string"}),
    }

    # Omitted or False -> zero derived joins.
    assert derive_cross_catalog_joins(catalogs, index, [], [], {}) == []
    assert derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": False}) == []

    # Reject non-bool deriveJoins (including int 1 / string "true").
    for bad in (1, 0, "true", None, []):
        with pytest.raises(ValueError, match="deriveJoins"):
            parse_derivation_config({"deriveJoins": bad})

    # Reject invalid derivedConcepts.
    for bad in ("urn:x", [123], [""], ["   "], None):
        with pytest.raises(ValueError, match="derivedConcepts"):
            parse_derivation_config({"deriveJoins": True, "derivedConcepts": bad})

    # Reject invalid excludeDerived entries and unknown keys.
    for bad in (
        "urn:x",
        [""],
        ["  "],
        [123],
        [{"catalog": "alpha"}],
        [{"catalog": "alpha", "dataset": "agencies", "extra": "x"}],
        [{"catalog": "alpha", "dataset": ""}],
        [{"catalog": "alpha", "dataset": "agencies", "field": ""}],
        [{"catalog": "alpha", "dataset": "agencies", "field": 42}],
    ):
        with pytest.raises(ValueError, match="excludeDerived"):
            parse_derivation_config({"deriveJoins": True, "excludeDerived": bad})


def test_derivation_strict_rules_anchors_types_exact_match_and_precedence():
    catalogs = {
        "alpha": _make_catalog(
            identities=[
                # Single-column PK anchor on agencies.code
                {"dataset": "agencies", "kind": "key", "fields": [{"path": [{"field": "code"}]}]},
                # Composite PK MUST NOT qualify as anchor
                {
                    "dataset": "comp_pk",
                    "kind": "key",
                    "fields": [{"path": [{"field": "pid"}]}, {"path": [{"field": "seq"}]}],
                },
                # Non-key identity MUST NOT qualify
                {"dataset": "non_key", "kind": "natural", "fields": [{"path": [{"field": "pid"}]}]},
            ],
            concepts=[
                {
                    "concept": CONCEPT_A,
                    "conceptKind": "identifier",
                    "exactMatch": ["urn:test:concept:alias-agency"],
                    "fields": [
                        {"dataset": "agencies", "path": [{"field": "code"}]},
                        {"dataset": "extra", "path": [{"field": "code"}]},
                        # Nested path MUST be ignored
                        {"dataset": "agencies", "path": [{"field": "nested"}, {"field": "code"}]},
                        # Undisclosed field MUST be ignored
                        {"dataset": "agencies", "path": [{"field": "secret_code"}]},
                        # Cross-catalog field reference MUST be ignored
                        {"catalog": "beta", "dataset": "filings", "path": [{"field": "agency_code"}]},
                    ],
                },
                {
                    "concept": CONCEPT_B,
                    "conceptKind": "identifier",
                    "fields": [
                        {"dataset": "comp_pk", "path": [{"field": "pid"}]},
                        {"dataset": "non_key", "path": [{"field": "pid"}]},
                    ],
                },
                {
                    "concept": "urn:test:concept:typed-mismatch",
                    "conceptKind": "identifier",
                    "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}],
                },
            ],
        ),
        "beta": _make_catalog(
            identities=[
                {"dataset": "org_anchor", "kind": "key", "fields": [{"path": [{"field": "org_code"}]}]},
            ],
            concepts=[
                {
                    "concept": CONCEPT_A,
                    "conceptKind": "identifier",
                    "fields": [
                        {"dataset": "org_anchor", "path": [{"field": "org_code"}]},
                        {"dataset": "filings", "path": [{"field": "agency_code"}]},
                    ],
                },
                # Attribute concept MUST NOT be promoted by alpha's identifier declaration
                {
                    "concept": CONCEPT_B,
                    "conceptKind": "attribute",
                    "fields": [{"dataset": "filings", "path": [{"field": "person_id"}]}],
                },
                # exactMatch URI MUST NEVER match CONCEPT_A
                {
                    "concept": "urn:test:concept:alias-agency",
                    "conceptKind": "identifier",
                    "fields": [{"dataset": "filings", "path": [{"field": "agency_code"}]}],
                },
                # Different logicalType (integer vs string) MUST NOT match
                {
                    "concept": "urn:test:concept:typed-mismatch",
                    "conceptKind": "identifier",
                    "fields": [{"dataset": "filings", "path": [{"field": "num_code"}]}],
                },
            ],
        ),
        "gamma": _make_catalog(
            identities=[],  # No PK anchors
            concepts=[
                {
                    "concept": CONCEPT_A,
                    "conceptKind": "identifier",
                    "fields": [
                        {"dataset": "events", "path": [{"field": "ag_a"}]},
                        {"dataset": "events", "path": [{"field": "ag_b"}]},
                    ],
                },
                # Untyped concept (missing conceptKind) MUST NOT match
                {
                    "concept": CONCEPT_B,
                    "fields": [{"dataset": "events", "path": [{"field": "pid"}]}],
                },
            ],
        ),
    }
    index = {
        ("alpha", "agencies"): (_node("alpha", "agencies"), {"code": "string"}),
        ("alpha", "extra"): (_node("alpha", "extra"), {"code": "string"}),
        ("alpha", "comp_pk"): (_node("alpha", "comp_pk"), {"pid": "string", "seq": "integer"}),
        ("alpha", "non_key"): (_node("alpha", "non_key"), {"pid": "string"}),
        ("beta", "org_anchor"): (_node("beta", "org_anchor"), {"org_code": "string"}),
        ("beta", "filings"): (
            _node("beta", "filings"),
            {"agency_code": "string", "person_id": "string", "num_code": "integer"},
        ),
        ("gamma", "events"): (_node("gamma", "events"), {"ag_a": "string", "ag_b": "string", "pid": "string"}),
    }

    derived = derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True})
    pairs = [(concept, left, right) for _eid, concept, left, right in derived]

    # alpha x beta: BOTH have PK anchors -> anchor-to-anchor ONLY (not extra x filings, etc.)
    # alpha x gamma: only alpha has PK anchor -> a1 x all2 (agencies.code x events.{ag_a, ag_b})
    # beta x gamma: only beta has PK anchor -> a1 x all2 (org_anchor.org_code x events.{ag_a, ag_b})
    # CONCEPT_B: composite PK + non-key + attribute/untyped -> 0 edges
    # typed-mismatch: string vs integer -> 0 edges
    # alias-agency: exactMatch ignored -> 0 edges
    assert pairs == [
        (CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "org_anchor", "org_code")),
        (CONCEPT_A, ("alpha", "agencies", "code"), ("gamma", "events", "ag_a")),
        (CONCEPT_A, ("alpha", "agencies", "code"), ("gamma", "events", "ag_b")),
        (CONCEPT_A, ("beta", "org_anchor", "org_code"), ("gamma", "events", "ag_a")),
        (CONCEPT_A, ("beta", "org_anchor", "org_code"), ("gamma", "events", "ag_b")),
    ]

    # Deterministic edge ID matches compact canonical JSON sha256[:16].
    expected_id = derived_edge_id(
        CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "org_anchor", "org_code")
    )
    assert derived[0][0] == expected_id
    assert expected_id.startswith("urn:ddk:federation:derived:")
    assert len(expected_id.removeprefix("urn:ddk:federation:derived:")) == 16

    # Precedence: an existing unconditional cross-catalog edge (even in reverse order) suppresses derived edge.
    existing_nodes = [_node("beta", "org_anchor"), _node("alpha", "agencies")]
    existing_edges = [{
        "id": "urn:manual:agencies",
        "origin": "federation",
        "nulls": "skip",
        "source": {"node": 0, "fields": ["org_code"]},
        "target": {"node": 1, "fields": ["code"]},
    }]
    derived_with_manual = derive_cross_catalog_joins(
        catalogs, index, existing_nodes, existing_edges, {"deriveJoins": True}
    )
    assert all(eid != expected_id for eid, *_ in derived_with_manual)
    assert len(derived_with_manual) == 4

    # An existing edge WITH a `when` clause does NOT suppress an unconditional derived edge.
    existing_when = [{
        "id": "urn:manual:when",
        "origin": "federation",
        "nulls": "skip",
        "source": {"node": 0, "fields": ["org_code"], "when": {"field": "org_code", "equals": "EPA"}},
        "target": {"node": 1, "fields": ["code"]},
    }]
    derived_with_when = derive_cross_catalog_joins(
        catalogs, index, existing_nodes, existing_when, {"deriveJoins": True}
    )
    assert any(eid == expected_id for eid, *_ in derived_with_when)

    # Opt-outs: by edge ID, by concept IRI, by {catalog, dataset}, and by {catalog, dataset, field}.
    by_id = derive_cross_catalog_joins(
        catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [expected_id]}
    )
    assert len(by_id) == 4 and all(eid != expected_id for eid, *_ in by_id)

    by_concept = derive_cross_catalog_joins(
        catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [CONCEPT_A]}
    )
    assert by_concept == []

    by_dataset = derive_cross_catalog_joins(
        catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [{"catalog": "gamma", "dataset": "events"}]}
    )
    assert len(by_dataset) == 1 and by_dataset[0][0] == expected_id

    by_field = derive_cross_catalog_joins(
        catalogs,
        index,
        [],
        [],
        {"deriveJoins": True, "excludeDerived": [{"catalog": "gamma", "dataset": "events", "field": "ag_a"}]},
    )
    assert len(by_field) == 3
    assert all(("gamma", "events", "ag_a") not in (l, r) for _e, _c, l, r in by_field)

    # Allowlist: derivedConcepts restricts to listed concepts only.
    assert derive_cross_catalog_joins(
        catalogs, index, [], [], {"deriveJoins": True, "derivedConcepts": ["urn:other:concept"]}
    ) == []
    assert len(
        derive_cross_catalog_joins(
            catalogs, index, [], [], {"deriveJoins": True, "derivedConcepts": [CONCEPT_A]}
        )
    ) == 5


def _build_two_catalog_store(tmp_path, *, rows_a, rows_b, rows_empty=None):
    """Build two real public catalogs with single-column PK anchors and identifier concepts."""
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    members, peers = {}, {}

    def publish_cat(name, tables_spec, concepts, identities):
        peers[name] = tmp_path / name
        table_specs = []
        for tbl_name, cols, rows in tables_spec:
            raw = pa.BufferOutputStream()
            pq.write_table(pa.table(rows), raw)
            data = raw.getvalue().to_pybytes()
            key = f"{name}/{tbl_name}.parquet"
            store.put_bytes(key, data)
            contract = {
                "apiVersion": "v3.2.0",
                "kind": "DataContract",
                "status": "active",
                "id": f"urn:test:{name}:{tbl_name}",
                "name": tbl_name,
                "version": "1.0.0",
                "schema": [{
                    "name": tbl_name,
                    "physicalName": tbl_name,
                    "physicalType": "table",
                    "properties": [
                        {"name": col, "logicalType": ltype, "physicalType": ltype, "required": True}
                        for col, ltype in cols
                    ],
                }],
            }
            file_spec = ExternalParquetObjectSpec(
                table_name=tbl_name,
                remote_key=key,
                sha256=sha256(data).hexdigest(),
                size=len(data),
                rows=len(next(iter(rows.values()))),
            )
            table_specs.append(ExternalTableSpec(table_name=tbl_name, contract=contract, members=(file_spec,)))

        bundle = build_external_generation_bundle(
            tables=table_specs,
            destination=RemoteDestination(
                owned_prefix="s3://bucket/" + name,
                release_prefix=name + "/releases",
                pointer_key=name + "/current.json",
                properties={"public_base_url": BASE.rstrip("/")},
            ),
            catalog_id="urn:test:catalog:" + name,
            output_dir=peers[name],
            storage=store,
        )
        # Attach concepts and identities onto catalog.ddk.json and update lock/manifest digests.
        cat_path = peers[name] / "catalog.ddk.json"
        cat_doc = json.loads(cat_path.read_bytes())
        cat_doc["concepts"] = concepts
        cat_doc["identities"] = identities
        cat_bytes = (json.dumps(cat_doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
        cat_path.write_bytes(cat_bytes)
        cat_sha = sha256(cat_bytes).hexdigest()

        lock_path = peers[name] / "catalog.lock.json"
        lock_doc = json.loads(lock_path.read_bytes())
        for row in lock_doc["extensions"]["urn:ddk:catalog:output-set"]:
            if row["path"] == "catalog.ddk.json":
                row["sha256"] = cat_sha
        lock_bytes = (json.dumps(lock_doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
        lock_path.write_bytes(lock_bytes)
        lock_sha = sha256(lock_bytes).hexdigest()

        manifest = json.loads(bundle.plan.manifest_bytes)
        for item in manifest["catalog_artifacts"]:
            if item["name"] == "catalog.ddk.json":
                item["sha256"] = cat_sha
                item["size"] = len(cat_bytes)
            elif item["name"] == "catalog.lock.json":
                item["sha256"] = lock_sha
                item["size"] = len(lock_bytes)
        manifest_bytes = (json.dumps(manifest, sort_keys=True, separators=(",", ":")) + "\n").encode()
        manifest_sha = sha256(manifest_bytes).hexdigest()

        pointer = json.loads(bundle.plan.pointer_bytes)
        pointer["release_manifest"]["sha256"] = manifest_sha
        pointer["release_manifest"]["size"] = len(manifest_bytes)
        pointer_bytes = (json.dumps(pointer, sort_keys=True, separators=(",", ":")) + "\n").encode()

        store.put_bytes(name + "/current.json", pointer_bytes)
        store.put_bytes(pointer["release_manifest"]["remote_key"], manifest_bytes)
        for item in manifest["catalog_artifacts"]:
            if item["name"].startswith("iceberg/"):
                continue
            store.put_bytes(item["remote_key"], Path(peers[name], item["name"]).read_bytes())
            if item["name"] == "catalog.ddk.json":
                members[name] = {
                    "id": "urn:test:catalog:" + name,
                    "title": name.title(),
                    "url": BASE + item["remote_key"],
                    "lockSha256": lock_sha,
                    "current": BASE + name + "/current.json",
                }

    publish_cat(
        "alpha",
        [("agencies", [("code", "string")], rows_a)],
        concepts=[{
            "concept": CONCEPT_A,
            "definition": "agency-code",
            "conceptKind": "identifier",
            "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}],
        }],
        identities=[{
            "dataset": "agencies",
            "kind": "key",
            "scope": "dataset_version",
            "meaning": "Primary key",
            "fields": [{"path": [{"field": "code"}], "virtual": False, "physicalType": "string"}],
        }],
    )

    beta_tables = [("filings", [("agency_code", "string")], rows_b)]
    beta_fields = [{"dataset": "filings", "path": [{"field": "agency_code"}]}]
    if rows_empty is not None:
        beta_tables.append(("disjoint", [("agency_code", "string")], rows_empty))
        beta_fields.append({"dataset": "disjoint", "path": [{"field": "agency_code"}]})

    publish_cat(
        "beta",
        beta_tables,
        concepts=[{
            "concept": CONCEPT_A,
            "definition": "agency-code",
            "conceptKind": "identifier",
            "fields": beta_fields,
        }],
        identities=[],
    )
    return members, peers, store


def test_probe_and_refresh_prune_zero_overlap_derived_edges_and_keep_overlapping(tmp_path):
    pytest.importorskip("duckdb")
    members, peers, store = _build_two_catalog_store(
        tmp_path,
        rows_a={"code": ["EPA", "FDA", "SEC"]},
        rows_b={"agency_code": ["EPA", "FDA", "DOJ", "DOD"]},
        rows_empty={"agency_code": ["ZZZ", "YYY"]},
    )

    def fetch(url):
        assert url.startswith(BASE)
        return store.get_bytes(url.removeprefix(BASE))

    # First publish baseline federation WITHOUT deriveJoins.
    base_profile = {
        "id": BASE + "federation/",
        "title": "Derive test federation",
        "catalogs": members,
    }
    publish_federation(base_profile, peers, storage=store, expected_pointer=ExpectedPointer.absent(), read_public=fetch)

    # Now refresh WITH deriveJoins=True: filings overlaps (2/3, 2/4), disjoint has 0 overlap.
    derived_profile = {**base_profile, "deriveJoins": True}
    with serve(fetch) as public_files:
        receipt = _refresh_federation(
            derived_profile, tmp_path / "refresh-out", fetch=fetch, storage=store, public_files=public_files
        )

    keep_id = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "filings", "agency_code"))
    drop_id = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "disjoint", "agency_code"))

    assert receipt["status"] == "published"
    assert receipt["joins"] == 1
    assert receipt["records"]["bidirectional"] == [keep_id]
    assert receipt["records"]["links"][keep_id] == {
        "sourceKeys": 3,
        "targetKeys": 4,
        "sharedKeys": 2,
        "sourceOverlap": 0.666667,
        "targetOverlap": 0.5,
        "maxSourceRowsPerKey": 1,
        "maxTargetRowsPerKey": 1,
    }
    assert receipt["records"]["droppedDerived"] == {
        drop_id: {
            "reason": "zero_overlap",
            "concept": CONCEPT_A,
            "sourceKeys": 3,
            "targetKeys": 2,
            "sharedKeys": 0,
            "sourceOverlap": 0.0,
            "targetOverlap": 0.0,
            "maxSourceRowsPerKey": 1,
            "maxTargetRowsPerKey": 1,
        }
    }

    # Verify dropped derived edge is completely absent from staged & published graph, VoID, and ontology.
    out = tmp_path / "refresh-out"
    pointer = json.loads((out / "current.json").read_bytes())
    manifest = json.loads((out / pointer["federation"]["url"].removeprefix(base_profile["id"])).read_bytes())
    graph = json.loads((out / manifest["graph"]["url"].removeprefix(base_profile["id"])).read_bytes())
    ont_idx = json.loads((out / manifest["ontology"]["url"].removeprefix(base_profile["id"])).read_bytes())

    assert [e["id"] for e in graph["edges"]] == [keep_id]
    assert graph["edges"][0]["origin"] == "derived"
    assert graph["edges"][0]["concept"] == CONCEPT_A
    assert [l["void:linkPredicate"]["@id"] for l in manifest["@included"]] == [keep_id]
    assert [l["id"] for l in ont_idx.get("viewerLinks", [])] == [keep_id]

    # Re-running refresh with the same profile recognizes unchanged after zero-overlap pruning!
    with serve(fetch) as public_files:
        second = _refresh_federation(
            derived_profile, tmp_path / "refresh-again", fetch=fetch, storage=store, public_files=public_files
        )
    assert second["status"] == "unchanged"
    assert second["joins"] == 1
    assert drop_id in second["records"]["droppedDerived"]

    # Monotonicity still blocks unreviewed removal of a previously published derived join!
    with serve(fetch) as public_files:
        with pytest.raises(ValueError, match="Removed or changed joins need review"):
            _refresh_federation(
                {**derived_profile, "excludeDerived": [keep_id]},
                tmp_path / "blocked-drop",
                fetch=fetch,
                storage=store,
                public_files=public_files,
            )

    # Reviewing the derived join removal via allow_removed_joins succeeds cleanly.
    with serve(fetch) as public_files:
        reviewed = _refresh_federation(
            {**derived_profile, "excludeDerived": [keep_id]},
            tmp_path / "reviewed-drop",
            fetch=fetch,
            storage=store,
            public_files=public_files,
            allow_removed_joins={keep_id},
        )
    assert reviewed["status"] == "published"
    assert reviewed["removedJoins"] == [keep_id]
    assert reviewed["joins"] == 0
