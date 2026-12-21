"""Unit and integration tests for opt-in cross-catalog join derivation (ddk-62fv)."""

from hashlib import sha256
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.federation import build_federation
from ddk.federation_derive import derive_cross_catalog_joins, derived_edge_id, parse_derivation_config
from ddk.federation_publish import publish_federation
from ddk.federation_refresh import (
    refresh_federation as _refresh_federation,
    refresh_published_federation as _refresh_published_federation,
)
from ddk.indexed_join import resolve_joins
from ddk.platform import LocalFilesystemStorageAdapter, R2S3StorageAdapter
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
CONCEPT_A_ALT = "urn:test:concept:agency-code-alt"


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
            identities=[{"dataset": "agencies", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "code"}]}]}],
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

    # Reject invalid derivedConcepts (including leading/trailing whitespace).
    for bad in ("urn:x", [123], [""], ["   "], [" urn:x"], ["urn:x "], None):
        with pytest.raises(ValueError, match="derivedConcepts"):
            parse_derivation_config({"deriveJoins": True, "derivedConcepts": bad})

    # Reject invalid derivedAnchors.
    for bad in (
        "alpha",
        [{}],
        [{"catalog": "alpha"}],
        [{"catalog": " alpha", "dataset": "agencies"}],
        [{"catalog": "alpha", "dataset": "agencies", "extra": "x"}],
    ):
        with pytest.raises(ValueError, match="derivedAnchors"):
            parse_derivation_config({"deriveJoins": True, "derivedAnchors": bad})

    # Reject invalid excludeDerived entries, whitespace, and malformed pairs.
    for bad in (
        "urn:x",
        [""],
        ["  "],
        [" urn:x"],
        [123],
        [{"catalog": "alpha"}],
        [{"catalog": "alpha", "dataset": "agencies", "extra": "x"}],
        [{"catalog": "alpha", "dataset": ""}],
        [{"catalog": "alpha", "dataset": "agencies "}],
        [{"catalog": "alpha", "dataset": "agencies", "field": ""}],
        [{"catalog": "alpha", "dataset": "agencies", "field": 42}],
        [{"source": {"catalog": "alpha", "dataset": "agencies"}, "target": {"catalog": "beta", "dataset": "filings", "field": "agency_code"}}],
        [{"source": {"catalog": "alpha", "dataset": "agencies", "field": "code"}, "target": {"catalog": "alpha", "dataset": "agencies", "field": "code"}}],
    ):
        with pytest.raises(ValueError, match="excludeDerived"):
            parse_derivation_config({"deriveJoins": True, "excludeDerived": bad})

    # Fail-closed validation against unknown catalog / dataset / field in excludeDerived & derivedAnchors.
    with pytest.raises(ValueError, match="Unknown catalog"):
        derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [{"catalog": "nope", "dataset": "agencies"}]})
    with pytest.raises(ValueError, match="Unknown dataset"):
        derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [{"catalog": "alpha", "dataset": "typo"}]})
    with pytest.raises(ValueError, match="Unknown field"):
        derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [{"catalog": "alpha", "dataset": "agencies", "field": "typo"}]})
    with pytest.raises(ValueError, match="Unknown field"):
        derive_cross_catalog_joins(
            catalogs,
            index,
            [],
            [],
            {
                "deriveJoins": True,
                "excludeDerived": [{
                    "source": {"catalog": "alpha", "dataset": "agencies", "field": "code"},
                    "target": {"catalog": "beta", "dataset": "filings", "field": "missing_col"},
                }],
            },
        )
    with pytest.raises(ValueError, match="not an indexed public dataset"):
        derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "derivedAnchors": [{"catalog": "alpha", "dataset": "typo"}]})


def test_derivation_strict_rules_anchors_when_suppression_virtual_scope_and_optouts():
    catalogs = {
        "alpha": _make_catalog(
            identities=[
                # Single-column non-virtual dataset_version PK anchor on agencies.code
                {"dataset": "agencies", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "code"}], "virtual": False}]},
                # Composite PK MUST NOT qualify
                {
                    "dataset": "comp_pk",
                    "kind": "key",
                    "scope": "dataset_version",
                    "fields": [{"path": [{"field": "pid"}]}, {"path": [{"field": "seq"}]}],
                },
                # Non-key identity MUST NOT qualify
                {"dataset": "non_key", "kind": "natural", "scope": "dataset_version", "fields": [{"path": [{"field": "pid"}]}]},
                # Virtual single-column key MUST NOT qualify (P1-1)
                {"dataset": "virt_pk", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "pid"}], "virtual": True}]},
                # Release-scoped key MUST NOT qualify (P1-1)
                {"dataset": "rel_pk", "kind": "key", "scope": "release", "fields": [{"path": [{"field": "pid"}], "virtual": False}]},
            ],
            concepts=[
                {
                    "concept": CONCEPT_A,
                    "conceptKind": "identifier",
                    "exactMatch": ["urn:test:concept:alias-agency"],
                    "fields": [
                        {"dataset": "agencies", "path": [{"field": "code"}]},
                        {"dataset": "extra", "path": [{"field": "code"}]},
                        {"dataset": "agencies", "path": [{"field": "nested"}, {"field": "code"}]},
                        {"dataset": "agencies", "path": [{"field": "secret_code"}]},
                        {"catalog": "beta", "dataset": "filings", "path": [{"field": "agency_code"}]},
                    ],
                },
                {
                    "concept": CONCEPT_B,
                    "conceptKind": "identifier",
                    "fields": [
                        {"dataset": "comp_pk", "path": [{"field": "pid"}]},
                        {"dataset": "non_key", "path": [{"field": "pid"}]},
                        {"dataset": "virt_pk", "path": [{"field": "pid"}]},
                        {"dataset": "rel_pk", "path": [{"field": "pid"}]},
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
                {"dataset": "org_anchor", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "org_code"}], "virtual": False}]},
                # Secondary volatile PK table (to test derivedAnchors pinning)
                {"dataset": "volatile_pk", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "org_code"}], "virtual": False}]},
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
                # CONCEPT_B has identifier in beta too, so only alpha's virtual/release/composite PK rejection prevents derivation!
                {
                    "concept": CONCEPT_B,
                    "conceptKind": "identifier",
                    "fields": [{"dataset": "filings", "path": [{"field": "person_id"}]}],
                },
                {
                    "concept": "urn:test:concept:alias-agency",
                    "conceptKind": "identifier",
                    "fields": [{"dataset": "filings", "path": [{"field": "agency_code"}]}],
                },
                {
                    "concept": "urn:test:concept:typed-mismatch",
                    "conceptKind": "identifier",
                    "fields": [{"dataset": "filings", "path": [{"field": "num_code"}]}],
                },
            ],
        ),
        "gamma": _make_catalog(
            identities=[],
            concepts=[
                {
                    "concept": CONCEPT_A,
                    "conceptKind": "identifier",
                    "fields": [
                        {"dataset": "events", "path": [{"field": "ag_a"}]},
                        {"dataset": "events", "path": [{"field": "ag_b"}]},
                    ],
                },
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
        ("alpha", "virt_pk"): (_node("alpha", "virt_pk"), {"pid": "string"}),
        ("alpha", "rel_pk"): (_node("alpha", "rel_pk"), {"pid": "string"}),
        ("beta", "org_anchor"): (_node("beta", "org_anchor"), {"org_code": "string"}),
        ("beta", "volatile_pk"): (_node("beta", "volatile_pk"), {"org_code": "string"}),
        ("beta", "filings"): (
            _node("beta", "filings"),
            {"agency_code": "string", "person_id": "string", "num_code": "integer"},
        ),
        ("gamma", "events"): (_node("gamma", "events"), {"ag_a": "string", "ag_b": "string", "pid": "string"}),
    }

    derived = derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True})
    pairs = [(concept, left, right) for _eid, concept, left, right in derived]

    # CONCEPT_B has 0 derived edges because virtual=True, scope='release', composite PK, and non-key all fail anchor checks!
    assert pairs == [
        (CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "org_anchor", "org_code")),
        (CONCEPT_A, ("alpha", "agencies", "code"), ("gamma", "events", "ag_a")),
        (CONCEPT_A, ("alpha", "agencies", "code"), ("gamma", "events", "ag_b")),
        (CONCEPT_A, ("beta", "org_anchor", "org_code"), ("gamma", "events", "ag_a")),
        (CONCEPT_A, ("beta", "org_anchor", "org_code"), ("gamma", "events", "ag_b")),
    ]

    expected_id = derived_edge_id(
        CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "org_anchor", "org_code")
    )
    assert derived[0][0] == expected_id

    # Precedence (P0-C): BOTH unconditional AND `when`-guarded existing cross-catalog edges suppress derived joins!
    existing_nodes = [_node("beta", "org_anchor"), _node("alpha", "agencies")]
    for existing_edges in (
        [{
            "id": "urn:manual:agencies",
            "origin": "federation",
            "nulls": "skip",
            "source": {"node": 0, "fields": ["org_code"]},
            "target": {"node": 1, "fields": ["code"]},
        }],
        [{
            "id": "urn:manual:when",
            "origin": "federation",
            "nulls": "skip",
            "source": {"node": 0, "fields": ["org_code"], "when": {"field": "org_code", "equals": "EPA"}},
            "target": {"node": 1, "fields": ["code"]},
        }],
    ):
        derived_with_manual = derive_cross_catalog_joins(
            catalogs, index, existing_nodes, existing_edges, {"deriveJoins": True}
        )
        assert all(eid != expected_id for eid, *_ in derived_with_manual)
        assert len(derived_with_manual) == 4

    # Opt-outs: by edge ID, concept IRI, {catalog, dataset}, {catalog, dataset, field}, and unordered pair.
    assert len(derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [expected_id]})) == 4
    assert derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [CONCEPT_A]}) == []
    assert len(derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [{"catalog": "gamma", "dataset": "events"}]})) == 1
    assert len(derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [{"catalog": "gamma", "dataset": "events", "field": "ag_a"}]})) == 3
    by_pair = derive_cross_catalog_joins(
        catalogs,
        index,
        [],
        [],
        {
            "deriveJoins": True,
            "excludeDerived": [{
                "source": {"catalog": "beta", "dataset": "org_anchor", "field": "org_code"},
                "target": {"catalog": "alpha", "dataset": "agencies", "field": "code"},
            }],
        },
    )
    assert len(by_pair) == 4 and all(eid != expected_id for eid, *_ in by_pair)

    # derivedAnchors pins only alpha.agencies as an anchor (beta.org_anchor demoted to non-anchor -> alpha x all(beta), beta x gamma = 0).
    pinned_anchors = derive_cross_catalog_joins(
        catalogs,
        index,
        [],
        [],
        {"deriveJoins": True, "derivedAnchors": [{"catalog": "alpha", "dataset": "agencies", "field": "code"}]},
    )
    assert [(l, r) for _e, _c, l, r in pinned_anchors] == [
        (("alpha", "agencies", "code"), ("beta", "filings", "agency_code")),
        (("alpha", "agencies", "code"), ("beta", "org_anchor", "org_code")),
        (("alpha", "agencies", "code"), ("gamma", "events", "ag_a")),
        (("alpha", "agencies", "code"), ("gamma", "events", "ag_b")),
    ]


def test_multi_concept_same_pair_exclusion_never_resurrects_second_concept():
    """P0-B: Excluding edge_1 by ID or pair suppresses concept_2 on the same column pair."""
    catalogs = {
        "alpha": _make_catalog(
            identities=[{"dataset": "agencies", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "code"}], "virtual": False}]}],
            concepts=[
                {"concept": CONCEPT_A, "conceptKind": "identifier", "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}]},
                {"concept": CONCEPT_A_ALT, "conceptKind": "identifier", "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}]},
            ],
        ),
        "beta": _make_catalog(
            concepts=[
                {"concept": CONCEPT_A, "conceptKind": "identifier", "fields": [{"dataset": "filings", "path": [{"field": "agency_code"}]}]},
                {"concept": CONCEPT_A_ALT, "conceptKind": "identifier", "fields": [{"dataset": "filings", "path": [{"field": "agency_code"}]}]},
            ],
        ),
    }
    index = {
        ("alpha", "agencies"): (_node("alpha", "agencies"), {"code": "string"}),
        ("beta", "filings"): (_node("beta", "filings"), {"agency_code": "string"}),
    }
    first_id = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "filings", "agency_code"))
    # Excluding first_id MUST NOT allow CONCEPT_A_ALT to emit on the same pair.
    assert derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [first_id]}) == []
    # Excluding by pair MUST suppress both concepts.
    assert derive_cross_catalog_joins(
        catalogs,
        index,
        [],
        [],
        {
            "deriveJoins": True,
            "excludeDerived": [{
                "source": {"catalog": "alpha", "dataset": "agencies", "field": "code"},
                "target": {"catalog": "beta", "dataset": "filings", "field": "agency_code"},
            }],
        },
    ) == []
    # Excluding CONCEPT_A by concept IRI still allows CONCEPT_A_ALT to derive.
    alt_only = derive_cross_catalog_joins(catalogs, index, [], [], {"deriveJoins": True, "excludeDerived": [CONCEPT_A]})
    assert len(alt_only) == 1 and alt_only[0][1] == CONCEPT_A_ALT


def _build_two_catalog_store(
    tmp_path,
    *,
    rows_a,
    rows_b,
    rows_empty=None,
    rows_blank=None,
    rows_type_mismatch=None,
    dual_concept_on_empty=False,
    live_empty=False,
    store=None,
    subdir="run1",
):
    """Build two real public catalogs with single-column PK anchors and identifier concepts."""
    store = store or LocalFilesystemStorageAdapter(tmp_path / "store")
    work = tmp_path / subdir
    members, peers = {}, {}

    def publish_cat(name, tables_spec, concepts, identities, *, override_logical_types=None, live_tables=()):
        peers[name] = work / name
        table_specs = []
        for tbl_name, cols, rows in tables_spec:
            raw = pa.BufferOutputStream()
            pq.write_table(pa.table(rows), raw)
            data = raw.getvalue().to_pybytes()
            key = f"{name}/{subdir}_{tbl_name}.parquet"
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
                        {"name": col, "logicalType": ltype, "physicalType": "int64" if ltype == "integer" else ltype, "required": True}
                        for col, ltype in cols
                    ],
                }],
            }
            is_live = tbl_name in live_tables
            pins = {} if is_live else {
                "sha256": sha256(data).hexdigest(),
                "size": len(data),
                "rows": len(next(iter(rows.values()))),
            }
            file_spec = ExternalParquetObjectSpec(table_name=tbl_name, remote_key=key, **pins)
            table_specs.append(
                ExternalTableSpec(
                    table_name=tbl_name,
                    contract=contract,
                    members=(file_spec,),
                    source_mode="live_external" if is_live else "pinned",
                )
            )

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
        cat_path = peers[name] / "catalog.ddk.json"
        cat_doc = json.loads(cat_path.read_bytes())
        cat_doc["concepts"] = concepts
        cat_doc["identities"] = identities
        if override_logical_types:
            defs = cat_doc.get("extensions", {}).get("urn:ddk:catalog:assembly", {}).get("datasetDefinitions", {})
            for tbl_name, field_types in override_logical_types.items():
                for prop in defs.get(tbl_name, {}).get("properties", ()):
                    if prop.get("name") in field_types:
                        prop["logicalType"] = field_types[prop["name"]]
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

    alpha_concepts = [{
        "concept": CONCEPT_A,
        "definition": "agency-code",
        "conceptKind": "identifier",
        "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}],
    }]
    if dual_concept_on_empty:
        alpha_concepts.append({
            "concept": CONCEPT_A_ALT,
            "definition": "agency-code-alt",
            "conceptKind": "identifier",
            "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}],
        })

    publish_cat(
        "alpha",
        [("agencies", [("code", "string")], rows_a)],
        concepts=alpha_concepts,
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
    alt_fields = []
    if rows_empty is not None:
        beta_tables.append(("disjoint", [("agency_code", "string")], rows_empty))
        beta_fields.append({"dataset": "disjoint", "path": [{"field": "agency_code"}]})
        if dual_concept_on_empty:
            alt_fields.append({"dataset": "disjoint", "path": [{"field": "agency_code"}]})
    if rows_blank is not None:
        beta_tables.append(("blanks", [("agency_code", "string")], rows_blank))
        beta_fields.append({"dataset": "blanks", "path": [{"field": "agency_code"}]})
    override_logical_types = None
    if rows_type_mismatch is not None:
        # Physically written as int64 in Parquet, but catalog metadata declares logicalType="string"!
        beta_tables.append(("phys-int", [("agency_code", "integer")], rows_type_mismatch))
        beta_fields.append({"dataset": "phys-int", "path": [{"field": "agency_code"}]})
        override_logical_types = {"phys-int": {"agency_code": "string"}}

    beta_concepts = [{
        "concept": CONCEPT_A,
        "definition": "agency-code",
        "conceptKind": "identifier",
        "fields": beta_fields,
    }]
    if alt_fields:
        beta_concepts.append({
            "concept": CONCEPT_A_ALT,
            "definition": "agency-code-alt",
            "conceptKind": "identifier",
            "fields": alt_fields,
        })

    publish_cat(
        "beta",
        beta_tables,
        concepts=beta_concepts,
        identities=[],
        override_logical_types=override_logical_types,
        live_tables=("disjoint",) if live_empty else (),
    )
    return members, peers, store


def test_probe_and_refresh_prune_zero_overlap_blanks_type_mismatch_and_skip_unchanged(tmp_path):
    pytest.importorskip("duckdb")
    members, peers, store = _build_two_catalog_store(
        tmp_path,
        rows_a={"code": ["EPA", "FDA", "SEC", "", "   "]},
        rows_b={"agency_code": ["EPA", "FDA", "DOJ", "DOD", ""]},
        rows_empty={"agency_code": ["ZZZ", "YYY"]},
        rows_blank={"agency_code": ["", "   "]},
        rows_type_mismatch={"agency_code": [1, 2, 3]},
        dual_concept_on_empty=True,
    )

    def fetch(url):
        assert url.startswith(BASE)
        return store.get_bytes(url.removeprefix(BASE))

    base_profile = {
        "id": BASE + "federation/",
        "title": "Derive test federation",
        "catalogs": members,
    }
    publish_federation(base_profile, peers, storage=store, expected_pointer=ExpectedPointer.absent(), read_public=fetch)

    derived_profile = {**base_profile, "deriveJoins": True}
    with serve(fetch) as public_files:
        receipt = _refresh_federation(
            derived_profile, tmp_path / "refresh-out", fetch=fetch, storage=store, public_files=public_files
        )

    keep_id = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "filings", "agency_code"))
    drop_disjoint = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "disjoint", "agency_code"))
    drop_blank = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "blanks", "agency_code"))
    drop_mismatch = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "phys-int", "agency_code"))

    assert receipt["status"] == "published"
    assert receipt["joins"] == 1
    assert receipt["records"]["bidirectional"] == [keep_id]
    # Blank "" and "   " excluded from key counts on derived edges: alpha has 3 non-blank, beta has 4 non-blank, 2 shared!
    assert receipt["records"]["links"][keep_id] == {
        "sourceKeys": 3,
        "targetKeys": 4,
        "sharedKeys": 2,
        "sourceOverlap": 0.666667,
        "targetOverlap": 0.5,
        "maxSourceRowsPerKey": 1,
        "maxTargetRowsPerKey": 1,
    }
    # Disjoint (dual-concept!), blank-only, and physical int-vs-string mismatch are all cleanly dropped (and dual-concept never resurrects!).
    assert set(receipt["records"]["droppedDerived"]) == {drop_disjoint, drop_blank, drop_mismatch}
    assert receipt["records"]["droppedDerived"][drop_disjoint]["reason"] == "zero_overlap"
    assert receipt["records"]["droppedDerived"][drop_blank]["reason"] == "zero_overlap"
    assert receipt["records"]["droppedDerived"][drop_blank]["sharedKeys"] == 0
    assert receipt["records"]["droppedDerived"][drop_mismatch] == {
        "reason": "type_mismatch",
        "concept": CONCEPT_A,
    }

    out = tmp_path / "refresh-out"
    pointer = json.loads((out / "current.json").read_bytes())
    manifest = json.loads((out / pointer["federation"]["url"].removeprefix(base_profile["id"])).read_bytes())
    graph = json.loads((out / manifest["graph"]["url"].removeprefix(base_profile["id"])).read_bytes())
    ont_idx = json.loads((out / manifest["ontology"]["url"].removeprefix(base_profile["id"])).read_bytes())

    assert [e["id"] for e in graph["edges"]] == [keep_id]
    assert [l["void:linkPredicate"]["@id"] for l in manifest["@included"]] == [keep_id]
    assert ont_idx["viewerLinks"][0]["id"] == keep_id
    assert ont_idx["viewerLinks"][0]["origin"] == "derived"
    assert ont_idx["viewerLinks"][0]["concept"] == CONCEPT_A
    assert ont_idx["viewerLinks"][0]["source"]["fields"] == ["code"]

    # P1-3: Unchanged no-op rerun MUST skip probing completely (ZERO .parquet reads!).
    def no_parquet(url):
        assert not url.endswith(".parquet"), f"Unexpected Parquet read on unchanged refresh: {url}"
        return fetch(url)

    # Published profile.json must retain ONLY the reviewed policy (never ephemeral probe-dropped excludeDerived).
    prof_ref = manifest["profile"]
    published_prof = json.loads((out / prof_ref["url"].removeprefix(base_profile["id"])).read_bytes())
    assert published_prof["deriveJoins"] is True
    assert "excludeDerived" not in published_prof

    with serve(no_parquet) as public_files:
        second = _refresh_federation(
            derived_profile, tmp_path / "refresh-again", fetch=no_parquet, storage=store, public_files=public_files
        )
    assert second["status"] == "unchanged"
    assert second["records"] is None
    assert second["joins"] == 1

    # ddk-ccmp: refresh_published_federation(URL) after probe-dropped edges MUST also return unchanged with ZERO Parquet reads!
    with serve(no_parquet) as public_files:
        second_pub = _refresh_published_federation(
            URL, tmp_path / "refresh-pub-again", fetch=no_parquet, storage=store, public_files=public_files
        )
    assert second_pub["status"] == "unchanged"
    assert second_pub["records"] is None
    assert second_pub["joins"] == 1

    # P1-3: Pre-probe fast-fail monotonicity rejects already-missing derived join BEFORE any Parquet read!
    with serve(no_parquet) as public_files:
        with pytest.raises(ValueError, match="Removed or changed joins need review"):
            _refresh_federation(
                {**derived_profile, "excludeDerived": [keep_id]},
                tmp_path / "blocked-drop",
                fetch=no_parquet,
                storage=store,
                public_files=public_files,
            )

    # When a member catalog publishes a NEW release where `disjoint` now overlaps, refresh_published_federation
    # DOES re-probe and admits it automatically (proving probe-dropped edges were NOT frozen into profile.json!).
    members2, _peers2, _ = _build_two_catalog_store(
        tmp_path,
        rows_a={"code": ["EPA", "FDA", "SEC"]},
        rows_b={"agency_code": ["EPA", "FDA", "DOJ"]},
        rows_empty={"agency_code": ["EPA", "YYY"]},
        store=store,
        subdir="run2",
    )
    with serve(fetch) as public_files:
        updated = _refresh_published_federation(
            URL,
            tmp_path / "refresh-v2",
            fetch=fetch,
            storage=store,
            public_files=public_files,
        )
    assert updated["status"] == "published"
    assert updated["joins"] == 2
    assert set(updated["records"]["bidirectional"]) == {keep_id, drop_disjoint}

    # Immediate rerun after admitting the new derived edge is again unchanged with ZERO Parquet reads.
    with serve(no_parquet) as public_files:
        steady_v2 = _refresh_published_federation(
            URL,
            tmp_path / "refresh-v2-again",
            fetch=no_parquet,
            storage=store,
            public_files=public_files,
        )
    assert steady_v2["status"] == "unchanged"
    assert steady_v2["records"] is None
    assert steady_v2["joins"] == 2

    # Reviewed removal via allow_removed_joins works cleanly.
    with serve(fetch) as public_files:
        reviewed = _refresh_federation(
            {**derived_profile, "catalogs": members2, "excludeDerived": [drop_disjoint]},
            tmp_path / "reviewed-drop",
            fetch=fetch,
            storage=store,
            public_files=public_files,
            allow_removed_joins={drop_disjoint},
        )
    assert reviewed["status"] == "published"
    assert reviewed["removedJoins"] == [drop_disjoint]
    assert reviewed["joins"] == 1


def test_refresh_reprobes_live_external_zero_overlap_derived_edge_when_bytes_update(tmp_path):
    """ddk-xvb7: deriveJoins=True refresh must re-probe dropped derived edges when a node is live_external."""
    pytest.importorskip("duckdb")
    members, peers, store = _build_two_catalog_store(
        tmp_path,
        rows_a={"code": ["EPA", "FDA"]},
        rows_b={"agency_code": ["EPA", "DOJ"]},
        rows_empty={"agency_code": ["ZZZ", "YYY"]},
        live_empty=True,
    )

    def fetch(url):
        assert url.startswith(BASE)
        return store.get_bytes(url.removeprefix(BASE))

    base_profile = {"id": BASE + "federation/", "title": "Live Derive Fed", "catalogs": members}
    publish_federation(base_profile, peers, storage=store, expected_pointer=ExpectedPointer.absent(), read_public=fetch)

    derived_profile = {**base_profile, "deriveJoins": True}
    keep_id = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "filings", "agency_code"))
    drop_disjoint = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "disjoint", "agency_code"))

    # First refresh probes both edges and drops `disjoint` due to zero overlap.
    with serve(fetch) as public_files:
        first = _refresh_federation(
            derived_profile, tmp_path / "refresh-live-1", fetch=fetch, storage=store, public_files=public_files
        )
    assert first["status"] == "published"
    assert first["joins"] == 1
    assert set(first["records"]["droppedDerived"]) == {drop_disjoint}
    assert first["records"]["droppedDerived"][drop_disjoint]["reason"] == "zero_overlap"

    # Re-refreshing before bytes change still probes the live_external edge and stays unchanged.
    parquet_hits = []

    def tracking_fetch(url):
        if url.endswith(".parquet"):
            parquet_hits.append(url)
        return fetch(url)

    with serve(tracking_fetch) as public_files:
        steady = _refresh_published_federation(
            URL, tmp_path / "refresh-live-steady", fetch=tracking_fetch, storage=store, public_files=public_files
        )
    assert steady["status"] == "unchanged"
    assert steady["joins"] == 1
    assert steady["records"] is not None
    assert any(url.endswith("beta/run1_disjoint.parquet") for url in parquet_hits)

    # Update ONLY the live_external Parquet bytes at the existing URL (catalog release pins stay identical!).
    raw = pa.BufferOutputStream()
    pq.write_table(pa.table({"agency_code": ["EPA", "YYY"]}), raw)
    store.put_bytes("beta/run1_disjoint.parquet", raw.getvalue().to_pybytes())

    with serve(fetch) as public_files:
        updated = _refresh_published_federation(
            URL, tmp_path / "refresh-live-2", fetch=fetch, storage=store, public_files=public_files
        )
    assert updated["status"] == "published"
    assert updated["joins"] == 2
    assert set(updated["records"]["bidirectional"]) == {keep_id, drop_disjoint}


def test_indexed_join_explicit_derived_relationship_and_publish_head_cache_control(tmp_path):
    """P2-13 + P2-14: explicit derived relationship in indexed_join, head skip on publish, immutable CacheControl."""
    members, peers, store = _build_two_catalog_store(
        tmp_path,
        rows_a={"code": ["EPA", "FDA"]},
        rows_b={"agency_code": ["EPA", "DOJ"]},
    )
    profile = {"id": BASE + "federation/", "title": "Idx Fed", "catalogs": members, "deriveJoins": True}
    derived_id = derived_edge_id(CONCEPT_A, ("alpha", "agencies", "code"), ("beta", "filings", "agency_code"))

    # Explicit relationship resolves derived edge; --all (relationship=None) keeps only origin=='federation' (none here).
    resolved = resolve_joins(profile, peers, relationship=derived_id)
    assert len(resolved) == 1 and resolved[0].join["id"] == derived_id
    with pytest.raises(ValueError, match="No matching public scalar equality relationship"):
        resolve_joins(profile, peers, relationship=None)

    # _publish_files skips redundant put_bytes on already-present objects/ keys while still verifying readback.
    puts = []
    orig_put = store.put_bytes

    def tracking_put(key, data, **kwargs):
        puts.append(key)
        return orig_put(key, data, **kwargs)

    store.put_bytes = tracking_put
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))
    publish_federation(profile, peers, storage=store, expected_pointer=ExpectedPointer.absent(), read_public=fetch)
    first_puts = list(puts)
    assert any("/objects/" in k for k in first_puts)

    # Republishing with a changed title reuses unchanged objects/ (record-graph.json, ontology shards) without re-PUTting them.
    puts.clear()
    prior_key = "federation/current.json"
    prior_bytes = store.get_bytes(prior_key)
    expected = ExpectedPointer.present(
        store.head_object(prior_key)["etag"], sha256(prior_bytes).hexdigest(), len(prior_bytes)
    )
    publish_federation(
        {**profile, "title": "Idx Fed Renamed"},
        peers,
        storage=store,
        expected_pointer=expected,
        read_public=fetch,
    )
    assert not any(k.endswith("/record-graph.json") or "/ontology-" in k for k in puts)

    # R2S3StorageAdapter sets immutable CacheControl on objects/ and no-store on current.json.
    captured_kwargs = []

    class FakeS3Client:
        def put_object(self, **kwargs):
            captured_kwargs.append(kwargs)
            return {"ETag": '"etag1"'}

    r2 = R2S3StorageAdapter(bucket="b", endpoint_url="https://r2.example.org", access_key_id="k", secret_access_key="s")
    r2._client = FakeS3Client()
    r2.put_bytes("ddk-catalogs/federation/objects/abc/ontology-index.json", b"{}", content_type="application/json")
    r2.put_bytes("ddk-catalogs/federation/current.json", b"{}", content_type="application/json")
    assert captured_kwargs[0]["CacheControl"] == "public, max-age=31536000, immutable"
    assert captured_kwargs[1]["CacheControl"] == "no-store"


def test_spicygov_profile_keeps_geography_vintages_and_guarded_district_separate():
    profile = json.loads((Path(__file__).parents[1] / "deploy/spicygov/federation.json").read_bytes())
    eavs, gov = "eavs-clc", "spicygov"
    catalogs = {name: _make_catalog() for name in (eavs, gov)}
    index = {}

    def declare(owner, dataset, field, concept, *, key=False):
        _, grants = index.setdefault((owner, dataset), (_node(owner, dataset), {}))
        grants[field] = "string"
        path = [{"field": field}]
        catalogs[owner]["concepts"].append({
            "conceptKind": "identifier",
            "concept": "urn:ddk:geography:concept:" + concept,
            "fields": [{"dataset": dataset, "path": path}],
        })
        if key:
            catalogs[owner]["identities"].append({
                "dataset": dataset, "kind": "key", "scope": "dataset_version", "fields": [{"path": path}],
            })

    # The profile requires all named anchor fields to be disclosed, including the non-geography ones.
    for anchor in profile["derivedAnchors"]:
        owner, dataset = anchor["catalog"], anchor["dataset"]
        if owner in catalogs:
            index.setdefault((owner, dataset), (_node(owner, dataset), {}))[1][anchor["field"]] = "string"

    for year in (2020, 2022):
        declare(eavs, f"dim-county-{year}", f"county_fips_{year}", f"county-fips-{year}", key=True)
    declare(eavs, "dim-state", "State_Abbr", "state-abbr", key=True)
    declare(eavs, "dim-state", "state_fips", "state-fips", key=True)
    declare(gov, "bill-cosponsors", "state", "state-abbr")
    county = "census-acs-county-observations"
    declare(gov, county, "state_code", "state-fips")
    declare(gov, county, "county_geoid", "county-fips-2022")
    district = "census-acs-congressional-district-observations"
    declare(eavs, "dim-cd-118", "cd_geoid_118", "cd-118", key=True)
    declare(eavs, "dim-cd-119", "cd_geoid_119", "cd-119", key=True)
    declare(gov, district, "district_geoid", "cd-119")
    assert not any(r[side]["dataset"] == county and r[side]["fields"] == ["county_geoid"]
                   for r in profile["relationships"] for side in ("source", "target"))
    (rule,) = [r for r in profile["relationships"] if r["target"]["dataset"] == district]
    assert rule["target"]["when"] == {"field": "congress_session_code", "equals": "19"}
    nodes = [index[(rule[s]["catalog"], rule[s]["dataset"])][0] for s in ("source", "target")]
    edge = {"source": {**rule["source"], "node": 0}, "target": {**rule["target"], "node": 1}}
    derived = derive_cross_catalog_joins(catalogs, index, nodes, [edge], profile)
    assert {(left, right) for _, _, left, right in derived} == {
        ((eavs, "dim-state", "State_Abbr"), (gov, "bill-cosponsors", "state")),
        ((eavs, "dim-state", "state_fips"), (gov, county, "state_code")),
        ((eavs, "dim-county-2022", "county_fips_2022"), (gov, county, "county_geoid")),
    }
    unguarded = derive_cross_catalog_joins(catalogs, index, nodes, [], profile)
    assert {(left, right) for _, _, left, right in unguarded if right[1] == district} == {
        ((eavs, "dim-cd-119", "cd_geoid_119"), (gov, district, "district_geoid")),
    }
