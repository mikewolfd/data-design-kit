"""Catalog references to key index files: strict shape, bound columns and no withheld values."""

import json
from pathlib import Path
import shutil

import pytest

from ddk.catalog import assemble_catalog
from ddk.catalog_access import CatalogError
from ddk.publication import KEY_INDEXES_EXT, LOOKUP_KEYS_EXT, RemoteDestination, build_external_generation_bundle

BASE = "https://data.example.org"
ROOT = Path(__file__).resolve().parents[1]


def entry(dataset="court_opinions", columns=("opinion_id",), **changes):
    return {"dataset": dataset, "columns": list(columns), "url": f"{BASE}/key-indexes/v1/{'b' * 64}.parquet",
            "sha256": "b" * 64, "byteSize": 36915213, "rows": 5, "unique": True, **changes}


def indexes(*entries):
    return {"schemaVersion": 1, "indexes": list(entries)}


def _withheld_product_policy(extensions):
    ext_keys = sorted(extensions) if extensions else []
    return {
        "identifiers": [
            "urn:test:courts",
            "urn:test:project",
            "urn:ddk:authority:courts",
            "urn:ddk:product:courts",
            "urn:ddk:dataset:court-opinions",
            "urn:test:contract",
        ],
        "aliases": ["court-opinions", "court_opinions"],
        "definitionFields": {
            "urn:ddk:dataset:court-opinions": [
                [{"field": "opinion_id"}],
                [{"field": "cluster_id"}],
                [{"field": "filed"}],
                [{"field": "product"}],
            ],
        },
        **(
            {
                "projectExtensions": [
                    {
                        "project": {"id": "urn:test:project", "version": "1.0.0"},
                        "extensions": ext_keys,
                    }
                ]
            }
            if ext_keys
            else {}
        ),
    }


def build(output, value=None, *, audience="public", extensions=None, route="descriptor", withhold_product_alias=False, **table):
    columns = [("opinion_id", "string", "VARCHAR"), ("cluster_id", "string", "VARCHAR"),
               ("filed", "date", "DATE"), ("notes", "string", "VARCHAR"),
               ("product", "string", "VARCHAR"), ("panel", "array", "VARCHAR[]")]
    contract = {
        "apiVersion": "v3.2.0", "kind": "DataContract", "id": "urn:test:contract", "version": "1.0.0",
        "status": "active", "name": "opinions", "schema": [{
            "name": "court_opinions", "logicalType": "object",
            "properties": [{"name": n, "logicalType": kind, "physicalType": physical, "required": False,
                            **({"items": {"logicalType": "string"}} if kind == "array" else {})}
                           for n, kind, physical in columns]}],
    }
    members = [{"remote_key": f"part-{i}.parquet", "url": f"{BASE}/part-{i}.parquet",
                "sha256": str(i) * 64, "size": 100, "rows": rows, "partition_values": {"part": str(i)}} for i, rows in enumerate((2, 3))]
    descriptor = {
        "dataset": "courts", "catalog_id": "urn:test:courts", "project_id": "urn:test:project", "version": "1.0.0",
        "base_url": BASE, "observed_at": "2026-12-19T00:00:00Z",
        "tables": [{"table_name": "court_opinions", "contract": contract, "members": members,
                    "partition_keys": ["part"], "withheld_columns": ["notes"], **table}],
    }
    extensions = {**(extensions or {}), **({KEY_INDEXES_EXT: value} if value is not None else {})}
    if extensions and route == "descriptor":
        descriptor["extensions"] = extensions
    policy = _withheld_product_policy(extensions) if withhold_product_alias else None
    return build_external_generation_bundle(
        destination=RemoteDestination(owned_prefix="s3://bucket/courts", properties={"public_base_url": BASE}),
        descriptor=descriptor, output_dir=output, audience=audience, verify_schema_parity=False,
        disclosure_policy=policy,
        extensions=extensions if route == "override" else None)


@pytest.mark.parametrize("audience", ["local", "public"])
def test_release_names_each_index_by_dataset_alias_and_ordered_columns(tmp_path, audience):
    composite = entry("urn:ddk:dataset:court-opinions", ("cluster_id", "filed"), unique=False)
    bundle = build(tmp_path / "out", indexes(entry(), composite), audience=audience)
    catalog = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_bytes())
    assert catalog["extensions"][KEY_INDEXES_EXT] == {"schemaVersion": 1, "indexes": [
        {"dataset": "court-opinions", "columns": ["opinion_id"], "url": f"{BASE}/key-indexes/v1/{'b' * 64}.parquet",
         "sha256": "b" * 64, "byteSize": 36915213, "rows": 5, "unique": True},
        {"dataset": "court-opinions", "columns": ["cluster_id", "filed"],
         "url": f"{BASE}/key-indexes/v1/{'b' * 64}.parquet",
         "sha256": "b" * 64, "byteSize": 36915213, "rows": 5, "unique": False},
    ]}


def test_release_without_indexes_keeps_the_same_bytes(tmp_path):
    plain, empty = build(tmp_path / "plain"), build(tmp_path / "empty", indexes())
    files = sorted(p.relative_to(plain.catalog_dir) for p in plain.catalog_dir.rglob("*") if p.is_file())
    assert files == sorted(p.relative_to(empty.catalog_dir) for p in empty.catalog_dir.rglob("*") if p.is_file())
    for name in files:
        data = (plain.catalog_dir / name).read_bytes()
        assert data == (empty.catalog_dir / name).read_bytes() and b"key-indexes" not in data
    assert plain.plan.pointer_bytes == empty.plan.pointer_bytes
    named = build(tmp_path / "named", indexes(entry()))
    assert named.release_id != plain.release_id


# Every way an entry can be refused: (value, audience, changes to the table, what the message says).
REFUSALS = {
    # The shape of the extension and of an entry.
    "null": (None,), "list": ([],), "bare list": ([entry()],),
    "no version": ({"indexes": [entry()]},), "version 2": ({"schemaVersion": 2, "indexes": [entry()]},),
    "boolean version": ({"schemaVersion": True, "indexes": [entry()]},),
    "extra top field": ({**indexes(entry()), "note": "extra"},),
    "indexes not a list": ({"schemaVersion": 1, "indexes": {"0": entry()}},),
    "entry not an object": (indexes("court_opinions"),),
    "missing field": (indexes({k: v for k, v in entry().items() if k != "rows"}),),
    "extra field": (indexes(entry(format="v1")),),
    "blank dataset": (indexes(entry(dataset=" ")),), "dataset not text": (indexes(entry(dataset=["court_opinions"])),),
    "no columns": (indexes(entry(columns=())),), "nine columns": (indexes(entry(columns=[f"c{i}" for i in range(9)])),),
    "repeated column": (indexes(entry(columns=("opinion_id", "opinion_id"))),),
    "columns not a list": (indexes({**entry(), "columns": "opinion_id"}),),
    "column not text": (indexes(entry(columns=([],))),),
    "prefixed digest": (indexes(entry(sha256="sha256:" + "b" * 64)),), "upper digest": (indexes(entry(sha256="B" * 64)),),
    "digest not text": (indexes(entry(sha256=7)),),
    "zero size": (indexes(entry(byteSize=0)),), "boolean size": (indexes(entry(byteSize=True)),),
    "text size": (indexes(entry(byteSize="36915213")),),
    "negative rows": (indexes(entry(rows=-1)),), "float rows": (indexes(entry(rows=5.0)),),
    "unique not boolean": (indexes(entry(unique=1)),),
    # The URL and optional integrity pins.
    "bad footer digest": (indexes(entry(footerSha256="bad")),),
    "upper footer digest": (indexes(entry(footerSha256="A" * 64)),),
    "empty etag": (indexes(entry(etag="")),),
    "blank etag": (indexes(entry(etag="   ")),),
    "padded etag": (indexes(entry(etag=' "v1" ')),),
    "weak etag": (indexes(entry(etag='W/"v1"')),),
    "lower weak etag": (indexes(entry(etag='w/"v1"')),),
    "http": (indexes(entry(url=f"http://data.example.org/{'b' * 64}.parquet")),),
    "other scheme": (indexes(entry(url="s3://bucket/index.parquet")),), "no host": (indexes(entry(url="https:///x.parquet")),),
    "loopback": (indexes(entry(url="https://localhost/index.parquet")),),
    "private address": (indexes(entry(url="https://10.0.0.1/index.parquet")),),
    "credentials": (indexes(entry(url="https://user:secret@data.example.org/index.parquet")),),
    "credentials in the path": (indexes(entry(url="https://data.example.org/https://user:secret@x/index.parquet")),),
    "query": (indexes(entry(url="https://data.example.org/index.parquet?token=1")),),
    "fragment": (indexes(entry(url="https://data.example.org/index.parquet#x")),),
    "outer space": (indexes(entry(url=" https://data.example.org/index.parquet")),),
    "broken address": (indexes(entry(url="https://[::1/index.parquet")),),
    "url not text": (indexes(entry(url=None)),),
    "local path": (indexes(entry(url=f"{BASE}/home/index.parquet")), "public", {}, "private storage path"),
    # The dataset, its columns and its pinned files.
    "unknown dataset": (indexes(entry("unknown")), "public", {}, "undisclosed dataset"),
    "unknown column": (indexes(entry(columns=("missing",))), "public", {}, "withheld column"),
    "withheld column": (indexes(entry(columns=("cluster_id", "notes"))), "public", {}, "withheld column 'notes'"),
    "withheld from a local release": (indexes(entry(columns=("notes",))), "local", {}, "withheld column 'notes'"),
    "list column": (indexes(entry(columns=("panel",))), "public", {}, "scalar columns"),
    "other row count": (indexes(entry(rows=4)), "public", {}, "rows this release pins"),
    "mutable dataset": (indexes(entry()), "public", {"source_mode": "live_external"}, "rows this release pins"),
    "repeated index": (indexes(entry(), entry("court-opinions", sha256="c" * 64)), "public", {}, "repeats an index"),
    # Found only when the public view is assembled: an explicit disclosure policy withholds the product alias.
    "private name": (indexes(entry(columns=("product",))), "public", {"withhold_product_alias": True}, "assembly failed"),
}


@pytest.mark.parametrize("route", ["descriptor", "override"])
@pytest.mark.parametrize("name", REFUSALS)
def test_every_refusal_of_an_index_has_one_code_and_names_the_extension(tmp_path, name, route):
    value, audience, table, message = *REFUSALS[name], *("public", {}, "")[len(REFUSALS[name]) - 1:]
    with pytest.raises(CatalogError, match=message) as refused:
        build(tmp_path / "out", audience=audience, route=route, extensions={KEY_INDEXES_EXT: value}, **table)
    assert refused.value.code == "CATALOG-KEY-INDEX"
    assert KEY_INDEXES_EXT in str(refused.value)
    assert build(tmp_path / "without", audience=audience, **table)  # The rest of the release was never at fault.


def test_column_order_distinguishes_two_indexes(tmp_path):
    pair = indexes(entry(columns=("opinion_id", "cluster_id")), entry(columns=("cluster_id", "opinion_id")))
    assert build(tmp_path / "pair", pair)


def test_other_refusals_keep_their_codes(tmp_path):
    lookup = {LOOKUP_KEYS_EXT: [{"dataset": "court_opinions", "fields": ["notes"]}]}
    with pytest.raises(CatalogError) as refused:
        build(tmp_path / "lookup", indexes(entry()), extensions=lookup)
    assert refused.value.code == "CATALOG-DISCLOSURE"
    with pytest.raises(CatalogError) as refused:
        build(
            tmp_path / "product",
            extensions={LOOKUP_KEYS_EXT: [{"dataset": "court_opinions", "fields": ["product"]}]},
            withhold_product_alias=True,
        )
    assert refused.value.code == "CATALOG-PUBLICATION"
    with pytest.raises(CatalogError) as refused:
        build(tmp_path / "members", indexes(entry()), members=[])
    assert refused.value.code == "CATALOG-PUBLICATION"


@pytest.fixture
def private(tmp_path):
    """A private project with indexes, and a disclosure that can omit chosen fields or references."""
    root = tmp_path / "commerce"
    shutil.copytree(ROOT / "examples/commerce", root)
    project, metadata = root / "project.ddk.json", root / "catalog/metadata.example.json"

    def project_public(value, fields, *, references=True, locations=True):
        doc = json.loads(project.read_bytes())
        doc["extensions"] = {KEY_INDEXES_EXT: value}
        project.write_text(json.dumps(doc))
        local = assemble_catalog(project, metadata=metadata, metadata_adapter="example").catalog
        assert local["extensions"][KEY_INDEXES_EXT] == value
        ids = {local["id"], local["project"]["id"], *(d["definition"]["contractId"] for d in local["datasets"]),
               *(row["id"] for section in ("datasets", "products", "relationships", "versions", "representations",
                                           "recipes") for row in local[section])}
        revenue = next(d["id"] for d in local["datasets"] if d["alias"] == "daily-revenue")
        policy = tmp_path / "policy.json"
        policy.write_text(json.dumps({
            "identifiers": sorted(ids), "aliases": ["daily-revenue"],
            "nativeReferences": [v["id"] for v in local["versions"]] if references else [],
            "locations": [r["location"] for r in local["representations"] if "location" in r] if locations else [],
            "projectExtensions": [{"project": local["project"], "extensions": [KEY_INDEXES_EXT]}],
            "definitionFields": {revenue: [[{"field": name}] for name in fields]},
        }))
        return assemble_catalog(project, metadata=metadata, metadata_adapter="example", disclosure_policy=policy)
    return project_public


def test_public_projection_drops_an_index_that_reveals_withheld_values(private):
    day = entry("daily-revenue", ("order_day",), url=f"{BASE}/day.parquet")
    pair = entry("daily-revenue", ("order_day", "amount_cents"), url=f"{BASE}/pair.parquet", unique=False)
    view = private(indexes(day, pair), ["order_day"])
    assert view.catalog["extensions"][KEY_INDEXES_EXT] == indexes(day)
    published = json.dumps(view.catalog) + "".join(data.decode() for data in view.artifacts.values())
    assert "day.parquet" in published and "pair.parquet" not in published
    # The withheld column was the only reason: granting it keeps both, in the authored order.
    assert private(indexes(day, pair), ["order_day", "amount_cents"]).catalog["extensions"][KEY_INDEXES_EXT] \
        == indexes(day, pair)


@pytest.mark.parametrize("withheld", ["references", "locations"])
def test_public_projection_drops_an_index_when_the_data_files_are_withheld(private, withheld):
    view = private(indexes(entry("daily-revenue", ("order_day",))), ["order_day"], **{withheld: False})
    assert KEY_INDEXES_EXT not in json.dumps(view.catalog)


def test_public_projection_refuses_a_malformed_index(private):
    broken = indexes(entry("daily-revenue", ("order_day",), note="extra"))
    view = private(broken, ["order_day"])
    assert view.report["decision"] == "failed" and not view.artifacts
    assert "CATALOG-KEY-INDEX" in {item["code"] for check in view.report["checks"] for item in check["diagnostics"]}


def test_optional_footer_sha256_etag_and_none_member_rows_refusal(tmp_path):
    pinned_entry = entry(footerSha256="f" * 64, etag='"v1"')
    bundle = build(tmp_path / "pinned", indexes(pinned_entry))
    catalog = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_bytes())
    assert catalog["extensions"][KEY_INDEXES_EXT]["indexes"][0]["footerSha256"] == "f" * 64
    assert catalog["extensions"][KEY_INDEXES_EXT]["indexes"][0]["etag"] == '"v1"'

    # A table whose member rows are None (e.g. live or uncounted member) triggers CATALOG-KEY-INDEX cleanly.
    from ddk.publication import ExternalParquetObjectSpec, ExternalTableSpec

    live_members = [
        {"remote_key": "part-0.parquet", "url": f"{BASE}/part-0.parquet", "sha256": "0" * 64, "size": 100, "rows": None}
    ]
    with pytest.raises(CatalogError) as live_refused:
        build(tmp_path / "live-none-rows", indexes(entry(rows=1)), members=live_members, source_mode="live_external")
    assert live_refused.value.code == "CATALOG-KEY-INDEX"

    pinned_member = ExternalParquetObjectSpec(
        table_name="court_opinions", remote_key="part-0.parquet", sha256="0" * 64, size=100, rows=1, url=f"{BASE}/part-0.parquet",
    )
    pinned_table = ExternalTableSpec(
        table_name="court_opinions",
        contract={
            "apiVersion": "v3.2.0", "kind": "DataContract", "id": "urn:test:contract", "version": "1.0.0",
            "status": "active", "name": "opinions", "schema": [{
                "name": "court_opinions", "logicalType": "object",
                "properties": [{"name": "opinion_id", "logicalType": "string", "physicalType": "VARCHAR", "required": False}],
            }],
        },
        members=(pinned_member,),
    )
    object.__setattr__(pinned_member, "rows", None)
    with pytest.raises(CatalogError) as pinned_refused:
        build_external_generation_bundle(
            tables=[pinned_table],
            destination=RemoteDestination(owned_prefix="s3://bucket/courts", properties={"public_base_url": BASE}),
            output_dir=tmp_path / "pinned-none-rows",
            audience="public",
            verify_schema_parity=False,
            extensions={KEY_INDEXES_EXT: indexes(entry(rows=1))},
        )
    assert pinned_refused.value.code == "CATALOG-KEY-INDEX"


