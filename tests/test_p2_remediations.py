from __future__ import annotations

import base64
import hashlib
import http.server
import json
import socketserver
import threading
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.catalog_access import CatalogError, is_binary_field, serve_catalog_browse, serve_catalog_read
from ddk.catalog_query import defined_column_kind
from ddk.publication import (
    LOOKUP_KEYS_EXT,
    RemoteDestination,
    build_external_generation_bundle,
)
from ddk.row_actions import (
    ParameterDeclaration,
    RowActionContext,
    RowActionDefinition,
    bind_row_action_parameters,
)
from ddk.serenedb_policy import SEARCH_SOURCE_MAP, resolve_effective_search_sources


def _write_parquet(path: Path, table: pa.Table) -> dict[str, Any]:
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path)
    raw = path.read_bytes()
    footer_len = int.from_bytes(raw[-8:-4], "little")
    footer_start = len(raw) - 8 - footer_len
    return {
        "size": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "footer_sha256": hashlib.sha256(raw[footer_start:-8]).hexdigest(),
        "rows": table.num_rows,
    }


def _odcs_contract(
    *,
    contract_id: str,
    table_name: str,
    columns: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": contract_id,
        "version": "1.0.0",
        "status": "active",
        "name": f"{table_name} contract",
        "schema": [
            {
                "name": table_name,
                "logicalType": "object",
                "properties": columns,
            }
        ],
    }


def test_ddk_s0qv_and_erdu_external_descriptor_extensions_carried_and_validated(tmp_path: Path):
    """ddk-s0qv + ddk-erdu: descriptor search:source-map & catalog:lookup-keys flow into top-level catalog.ddk.json extensions."""
    # catalog.schema.json pin (updated with ss-qojk endpointDiscriminator.all support).
    schema_path = Path(__file__).resolve().parents[1] / "schemas" / "0.1" / "catalog.schema.json"
    assert hashlib.sha256(schema_path.read_bytes()).hexdigest() == (
        "c44fafbd62b0e0d880c181c0b0b6a1fad719e475272eba9be5b6447a0bd69af7"
    )

    data_dir = tmp_path / "data"
    oira_path = data_dir / "oira_reviews.parquet"
    oira_table = pa.table(
        {
            "review_id": ["rev-1", "rev-2", "rev-3"],
            "rin": ["2060-AV01", "2060-AV01", "2060-AV02"],
            "docket_id": ["EPA-HQ-2026-0001", None, "EPA-HQ-2026-0002"],
            "title": ["Rule A first review", "Rule A second review", "Rule B review"],
        }
    )
    oira_stats = _write_parquet(oira_path, oira_table)

    detail_path = data_dir / "detail.parquet"
    key_hex = "6aec1123829dd0d4"
    detail_table = pa.table(
        {
            "link_key": pa.array([bytes.fromhex(key_hex)], type=pa.binary(8)),
            "archive_title": ["East Palestine Rail Hearing"],
        }
    )
    detail_stats = _write_parquet(detail_path, detail_table)

    oira_contract = _odcs_contract(
        contract_id="urn:ddk:contract:oira_reviews",
        table_name="oira_reviews",
        columns=[
            {"name": "review_id", "logicalType": "string", "physicalType": "VARCHAR", "required": True, "primaryKey": True},
            {"name": "rin", "logicalType": "string", "physicalType": "VARCHAR", "required": False},
            {"name": "docket_id", "logicalType": "string", "physicalType": "VARCHAR", "required": False},
            {"name": "title", "logicalType": "string", "physicalType": "VARCHAR", "required": False},
        ],
    )
    detail_contract = _odcs_contract(
        contract_id="urn:ddk:contract:detail",
        table_name="detail",
        columns=[
            {"name": "link_key", "logicalType": "string", "physicalType": "fixed[8]", "required": True, "primaryKey": True},
            {"name": "archive_title", "logicalType": "string", "physicalType": "VARCHAR", "required": False},
        ],
    )
    (tmp_path / "oira.odcs.json").write_text(json.dumps(oira_contract), encoding="utf-8")
    (tmp_path / "detail.odcs.json").write_text(json.dumps(detail_contract), encoding="utf-8")

    class _QuietHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(data_dir), **kwargs)

        def log_message(self, format, *args):  # noqa: A002
            pass

    class _ReuseTCPServer(socketserver.TCPServer):
        allow_reuse_address = True

    with _ReuseTCPServer(("127.0.0.1", 0), _QuietHandler) as httpd:
        port = httpd.server_address[1]
        server_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        server_thread.start()
        try:
            base_url = f"http://127.0.0.1:{port}"
            descriptor = {
                "dataset": "p2_demo",
                "catalog_id": "urn:ddk:catalog:p2_demo",
                "project_id": "urn:ddk:project:p2_demo",
                "version": "1.0.0",
                "base_url": base_url,
                "extensions": {
                    SEARCH_SOURCE_MAP: {
                        "archive-documents": {
                            "dataset": "detail",
                            "keyFields": ["link_key"],
                            "keyEncoding": "hex",
                            "allowSnippetFields": ["archive_title"],
                        }
                    },
                    LOOKUP_KEYS_EXT: [
                        {
                            "dataset": "oira_reviews",
                            "fields": ["rin"],
                            "cardinality": "one-to-many",
                            "meaning": "Repeating regulatory identifier across OIRA reviews",
                        },
                        {
                            "dataset": "oira_reviews",
                            "fields": ["docket_id"],
                            "cardinality": "partial",
                            "meaning": "Nullable link to Regulations.gov docket",
                        },
                    ],
                },
                "tables": [
                    {
                        "table_name": "oira_reviews",
                        "contract": str(tmp_path / "oira.odcs.json"),
                        "members": [
                            {
                                "remote_key": "oira_reviews.parquet",
                                "url": f"{base_url}/oira_reviews.parquet",
                                **oira_stats,
                            }
                        ],
                    },
                    {
                        "table_name": "detail",
                        "contract": str(tmp_path / "detail.odcs.json"),
                        "members": [
                            {
                                "remote_key": "detail.parquet",
                                "url": f"{base_url}/detail.parquet",
                                **detail_stats,
                            }
                        ],
                    },
                ],
            }

            dest = RemoteDestination(owned_prefix="s3://test-bucket/p2")
            bundle = build_external_generation_bundle(
                destination=dest,
                descriptor=descriptor,
                output_dir=tmp_path / "bundle",
                read_presets=[{"id": "latest", "dataset": "oira_reviews", "title": "Latest reviews", "limit": 5}],
                audience="local",
                verify_schema_parity=False,
                allow_insecure_http=True,
            )
            lock_sha = hashlib.sha256((bundle.catalog_dir / "catalog.lock.json").read_bytes()).hexdigest()
            catalog_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
            exts = catalog_doc["extensions"]

            # Both extensions land at top level of catalog.ddk.json alongside existing extensions.
            assert "urn:ddk:catalog:assembly" in exts
            assert SEARCH_SOURCE_MAP in exts
            assert exts[SEARCH_SOURCE_MAP]["archive-documents"]["dataset"] == "detail"
            assert exts[SEARCH_SOURCE_MAP]["archive-documents"]["keyFields"] == ["link_key"]
            assert exts[SEARCH_SOURCE_MAP]["archive-documents"]["keyEncoding"] == "hex"

            assert LOOKUP_KEYS_EXT in exts
            assert len(exts[LOOKUP_KEYS_EXT]) == 2
            assert exts[LOOKUP_KEYS_EXT][0]["dataset"] == "oira-reviews"
            assert exts[LOOKUP_KEYS_EXT][0]["fields"] == ["rin"]
            assert exts[LOOKUP_KEYS_EXT][0]["cardinality"] == "one-to-many"
            assert exts[LOOKUP_KEYS_EXT][1]["fields"] == ["docket_id"]
            assert exts[LOOKUP_KEYS_EXT][1]["cardinality"] == "partial"

            # Search source resolution picks up the catalog-declared map without any registration override.
            targets, explicit = resolve_effective_search_sources(catalog_doc, "local")
            assert explicit is True
            assert "archive-documents" in targets
            assert targets["archive-documents"]["dataset"] == "detail"
            assert targets["archive-documents"]["keyEncoding"] == "hex"

            # Repeating lookup key `rin` returns multiple rows via catalog_read; partial/null `docket_id` loads cleanly.
            oira_read = serve_catalog_read(
                bundle.catalog_dir,
                expected_lock_sha256=lock_sha,
                dataset="oira-reviews",
                filters=[{"column": "rin", "op": "eq", "value": "2060-AV01"}],
                limit=10,
                allow_insecure_http=True,
            )
            assert oira_read["status"] == "ok"
            assert len(oira_read["rows"]) == 2

            all_oira = serve_catalog_read(
                bundle.catalog_dir,
                expected_lock_sha256=lock_sha,
                dataset="oira-reviews",
                limit=10,
                allow_insecure_http=True,
            )
            assert len(all_oira["rows"]) == 3
            assert any(r["docket_id"] is None for r in all_oira["rows"])

            # ddk-kqw7: hex binary `link_key` reopens cleanly via catalog_read AND binds in row_actions.
            detail_read = serve_catalog_read(
                bundle.catalog_dir,
                expected_lock_sha256=lock_sha,
                dataset="detail",
                filters=[{"column": "link_key", "op": "eq", "value": key_hex}],
                limit=5,
                allow_insecure_http=True,
            )
            assert detail_read["status"] == "ok"
            assert len(detail_read["rows"]) == 1
            assert detail_read["rows"][0]["archive_title"] == "East Palestine Rail Hearing"

            ctx = RowActionContext(dataset_id="urn:ddk:dataset:detail", version_id="v1", representation_id="r1")
            action_def = RowActionDefinition(
                id="inspect-detail",
                label="Inspect detail",
                kind="inspect_row",
                context=ctx,
                parameters=(ParameterDeclaration(name="link_key", type="binary", required=True),),
            )
            bound = bind_row_action_parameters(action_def, {"link_key": key_hex}, ctx)
            assert bound["link_key"] == {
                "type": "binary",
                "encoding": "base64",
                "value": base64.b64encode(bytes.fromhex(key_hex)).decode("ascii"),
            }
            # Canonical base64 binary key also reopens via serve_catalog_read!
            detail_read_b64 = serve_catalog_read(
                bundle.catalog_dir,
                expected_lock_sha256=lock_sha,
                dataset="detail",
                filters=[{"column": "link_key", "op": "eq", "value": bound["link_key"]}],
                limit=5,
                allow_insecure_http=True,
            )
            assert detail_read_b64["status"] == "ok"
            assert len(detail_read_b64["rows"]) == 1
            assert detail_read_b64["rows"][0]["archive_title"] == "East Palestine Rail Hearing"

            browse = serve_catalog_browse(bundle.catalog_dir, expected_lock_sha256=lock_sha)
            assert browse["catalogId"] == "urn:ddk:catalog:p2_demo"
            assert {d["alias"] for d in browse["datasets"]} == {"oira-reviews", "detail"}

            # Omitting extensions omits both keys cleanly (no empty shells).
            descriptor_no_ext = {k: v for k, v in descriptor.items() if k != "extensions"}
            bundle_no_ext = build_external_generation_bundle(
                destination=dest,
                descriptor=descriptor_no_ext,
                output_dir=tmp_path / "bundle_no_ext",
                audience="local",
                verify_schema_parity=False,
                allow_insecure_http=True,
            )
            catalog_no_ext = json.loads((bundle_no_ext.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
            assert SEARCH_SOURCE_MAP not in catalog_no_ext["extensions"]
            assert LOOKUP_KEYS_EXT not in catalog_no_ext["extensions"]

            # Unknown lookup-key column is rejected cleanly.
            bad_descriptor = {
                **descriptor,
                "extensions": {
                    LOOKUP_KEYS_EXT: [
                        {"dataset": "oira_reviews", "fields": ["does_not_exist"], "cardinality": "one-to-many"}
                    ]
                },
            }
            with pytest.raises(CatalogError):
                build_external_generation_bundle(
                    destination=dest,
                    descriptor=bad_descriptor,
                    output_dir=tmp_path / "bundle_bad",
                    audience="local",
                    verify_schema_parity=False,
                    allow_insecure_http=True,
                )

            # W6 + W8: audience="public" carries disclosed extensions and refuses withheld fields.
            public_base = "https://data.example.org"
            pub_dest = RemoteDestination(
                owned_prefix="s3://test-bucket/p2",
                properties={"public_base_url": public_base},
            )
            public_descriptor = {
                **descriptor,
                "base_url": public_base,
                "tables": [
                    {
                        **descriptor["tables"][0],
                        "withheld_columns": ["title"],
                        "members": [{**descriptor["tables"][0]["members"][0], "url": f"{public_base}/oira_reviews.parquet"}],
                    },
                    {
                        **descriptor["tables"][1],
                        "members": [{**descriptor["tables"][1]["members"][0], "url": f"{public_base}/detail.parquet"}],
                    },
                ],
            }
            pub_bundle = build_external_generation_bundle(
                destination=pub_dest,
                descriptor=public_descriptor,
                output_dir=tmp_path / "bundle_public",
                audience="public",
                verify_schema_parity=False,
            )
            pub_catalog = json.loads((pub_bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
            assert pub_catalog["audience"] == "public"
            assert SEARCH_SOURCE_MAP in pub_catalog["extensions"]
            assert LOOKUP_KEYS_EXT in pub_catalog["extensions"]
            assert pub_catalog["extensions"][LOOKUP_KEYS_EXT][0]["fields"] == ["rin"]

            # Public bundle referencing a withheld column in lookup-keys or search map is refused.
            withheld_lookup_desc = {
                **public_descriptor,
                "extensions": {
                    LOOKUP_KEYS_EXT: [
                        {"dataset": "oira_reviews", "fields": ["title"], "cardinality": "one-to-many"}
                    ]
                },
            }
            with pytest.raises(CatalogError, match="withheld"):
                build_external_generation_bundle(
                    destination=pub_dest,
                    descriptor=withheld_lookup_desc,
                    output_dir=tmp_path / "bundle_public_bad_lk",
                    audience="public",
                    verify_schema_parity=False,
                )
            withheld_search_desc = {
                **public_descriptor,
                "extensions": {
                    SEARCH_SOURCE_MAP: {
                        "oira": {
                            "dataset": "oira_reviews",
                            "allowSnippetFields": ["title"],
                        }
                    }
                },
            }
            with pytest.raises(CatalogError, match="withheld"):
                build_external_generation_bundle(
                    destination=pub_dest,
                    descriptor=withheld_search_desc,
                    output_dir=tmp_path / "bundle_public_bad_search",
                    audience="public",
                    verify_schema_parity=False,
                )
        finally:
            httpd.shutdown()


def test_b1_variable_length_binary_hex_and_w1_numeric_parity(tmp_path: Path):
    """B1 + W1: variable-length binary hex reopen via row_action + strict integer filter parity in Python."""
    assert is_binary_field({"logicalType": "string", "physicalType": "fixed[8]"}) is True
    assert is_binary_field({"logicalType": "string", "physicalType": "BINARY"}) is True
    assert is_binary_field({"logicalType": "string", "physicalType": "binary[]"}) is False
    assert is_binary_field({"logicalType": "array", "physicalType": "binary[]"}) is False

    data_dir = tmp_path / "data"
    var_hex = "01020304deadbeef09"
    var_table = pa.table(
        {
            "var_key": pa.array([bytes.fromhex(var_hex)], type=pa.binary()),
            "event_id": pa.array([100031], type=pa.int64()),
            "title": ["Variable Binary Row"],
        }
    )
    var_stats = _write_parquet(data_dir / "varbin.parquet", var_table)
    var_contract = _odcs_contract(
        contract_id="urn:ddk:contract:varbin",
        table_name="varbin",
        columns=[
            {"name": "var_key", "logicalType": "string", "physicalType": "binary", "required": True, "primaryKey": True},
            {"name": "event_id", "logicalType": "integer", "physicalType": "BIGINT", "required": True},
            {"name": "title", "logicalType": "string", "physicalType": "VARCHAR", "required": False},
        ],
    )
    (tmp_path / "varbin.odcs.json").write_text(json.dumps(var_contract), encoding="utf-8")

    class _QuietHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(data_dir), **kwargs)

        def log_message(self, format, *args):  # noqa: A002
            pass

    class _ReuseTCPServer(socketserver.TCPServer):
        allow_reuse_address = True

    with _ReuseTCPServer(("127.0.0.1", 0), _QuietHandler) as httpd:
        port = httpd.server_address[1]
        server_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        server_thread.start()
        try:
            base_url = f"http://127.0.0.1:{port}"
            descriptor = {
                "dataset": "varbin_demo",
                "catalog_id": "urn:ddk:catalog:varbin_demo",
                "project_id": "urn:ddk:project:varbin_demo",
                "version": "1.0.0",
                "base_url": base_url,
                "tables": [
                    {
                        "table_name": "varbin",
                        "contract": str(tmp_path / "varbin.odcs.json"),
                        "members": [
                            {
                                "remote_key": "varbin.parquet",
                                "url": f"{base_url}/varbin.parquet",
                                **var_stats,
                            }
                        ],
                    }
                ],
            }
            bundle = build_external_generation_bundle(
                destination=RemoteDestination(owned_prefix="s3://test-bucket/varbin"),
                descriptor=descriptor,
                output_dir=tmp_path / "bundle",
                audience="local",
                verify_schema_parity=False,
                allow_insecure_http=True,
            )
            lock_sha = hashlib.sha256((bundle.catalog_dir / "catalog.lock.json").read_bytes()).hexdigest()

            # B1: bind hex key via row_actions -> canonical base64 exact binary -> reopens pa.binary() column!
            ctx = RowActionContext(dataset_id="urn:ddk:dataset:varbin", version_id="v1", representation_id="r1")
            action_def = RowActionDefinition(
                id="inspect-varbin",
                label="Inspect varbin",
                kind="inspect_row",
                context=ctx,
                parameters=(ParameterDeclaration(name="var_key", type="binary", required=True),),
            )
            bound = bind_row_action_parameters(action_def, {"var_key": var_hex}, ctx)
            res = serve_catalog_read(
                bundle.catalog_dir,
                expected_lock_sha256=lock_sha,
                dataset="varbin",
                filters=[{"column": "var_key", "op": "eq", "value": bound["var_key"]}],
                limit=5,
                allow_insecure_http=True,
            )
            assert res["status"] == "ok"
            assert len(res["rows"]) == 1
            assert res["rows"][0]["title"] == "Variable Binary Row"

            # W1: Integral decimal & exponent spellings match exact INT64 without crash.
            for val in (100031, 100031.0, "100031.0", "1.00031e5", {"$number": "100031.0"}):
                ok = serve_catalog_read(
                    bundle.catalog_dir,
                    expected_lock_sha256=lock_sha,
                    dataset="varbin",
                    filters=[{"column": "event_id", "op": "eq", "value": val}],
                    limit=5,
                    allow_insecure_http=True,
                )
                assert ok["status"] == "ok"
                assert len(ok["rows"]) == 1

            # W1: Fractional, empty, boolean, and non-numeric values fail cleanly with CatalogError (never truncate!).
            for bad in (100031.5, "100031.5", "9007199254740993.5", "", "   ", True, "not-a-number"):
                with pytest.raises(CatalogError) as exc_info:
                    serve_catalog_read(
                        bundle.catalog_dir,
                        expected_lock_sha256=lock_sha,
                        dataset="varbin",
                        filters=[{"column": "event_id", "op": "eq", "value": bad}],
                        limit=5,
                        allow_insecure_http=True,
                    )
                assert exc_info.value.code == "CATALOG-INVALID-FILTER"
        finally:
            httpd.shutdown()


def test_ddk_1yg9_python_defined_column_kind_matches_viewer():
    """Astra B3 / N1 parity: physical JSON and typed arrays classify consistently before logicalType."""
    assert defined_column_kind({"name": "meta", "logicalType": "string", "physicalType": "JSON"}) == "composite"
    assert defined_column_kind({"name": "meta", "logicalType": "string", "physicalType": "JSONB"}) == "composite"
    assert defined_column_kind({"name": "nums", "logicalType": "string", "physicalType": "INTEGER[]"}) == "scalar-list"
    assert defined_column_kind({"name": "tags", "logicalType": "string", "physicalType": "VARCHAR[]"}) == "scalar-list"
    assert defined_column_kind({"name": "objs", "logicalType": "string", "physicalType": "STRUCT(a INT)[]"}) == "composite"
    assert defined_column_kind({"name": "title", "logicalType": "string", "physicalType": "VARCHAR"}) == "scalar"


def test_ddk_p49f_restores_verified_score_and_page_links_and_omits_when_unverified():
    """ddk-p49f: Python adapter sends public search_fields and restores score/page links iff provenance matches."""
    from ddk.serenedb import SereneDbSearchAdapter

    catalog = {
        "audience": "public",
        "datasets": [{"id": "urn:ddk:dataset:detail", "alias": "detail"}],
        "identities": [
            {
                "dataset": "detail",
                "kind": "key",
                "fields": [{"path": [{"field": "link_key"}], "virtual": False}],
            }
        ],
        "extensions": {
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {
                    "detail": {
                        "properties": [
                            {"name": "link_key", "logicalType": "string", "physicalType": "fixed[8]"},
                            {"name": "title", "logicalType": "string", "physicalType": "VARCHAR"},
                        ]
                    }
                },
                "disclosedDefinitionPaths": {
                    "detail": [[{"field": "link_key"}], [{"field": "title"}]],
                },
            },
            SEARCH_SOURCE_MAP: {
                "archive-documents": {
                    "dataset": "detail",
                    "keyFields": ["link_key"],
                    "keyEncoding": "hex",
                    "allowSnippetFields": ["body"],
                    "allowPageOffsetColumns": ["page_offsets"],
                }
            },
        },
    }

    seen_bodies: list[dict] = []

    def make_transport(*, echo_scope=True, include_offset_col=True, offset_col="page_offsets"):
        def transport(_method, url, _headers, body, _timeout):
            if url.endswith("/v1/catalogs"):
                return 200, {}, json.dumps({
                    "configVersion": "a" * 64,
                    "filterFields": [],
                    "dateFields": [],
                    "facetLabels": {},
                    "preparedFields": {
                        "key": "member_key",
                        "title": "title",
                        "url": "source_url",
                        "text": ["body"],
                        "identifiers": "identifiers",
                        "date_default": None,
                        "pageOffsets": {"body": "page_offsets"},
                    },
                }).encode()
            req = json.loads(body.decode())
            seen_bodies.append(req)
            snip = {
                "text": "My name is Alan Shaw",
                "field": "body",
                "source_column": "body",
                "spans": [{"start": 11, "end": 20}],
                "page": 33,
                "page_end": 34,
                "page_url": "/page?id=archive-documents%3A6aec1123829dd0d4&field=body&page=33",
                "page_end_url": "/page?id=archive-documents%3A6aec1123829dd0d4&field=body&page=34",
                "url": "https://example.gov/hearing.pdf#page=33",
            }
            if include_offset_col:
                snip["page_offset_column"] = offset_col
            resp_req = {"query": req["query"]}
            if echo_scope:
                resp_req["search_fields"] = req["search_fields"]
            return 200, {}, json.dumps({
                "configVersion": "a" * 64,
                "request": resp_req,
                "results": [{
                    "id": "archive-documents:6aec1123829dd0d4",
                    "source_id": "archive-documents",
                    "member_key": "6aec1123829dd0d4",
                    "title": "East Palestine Hearing",
                    "source_url": "https://example.gov/hearing.pdf",
                    "score": "0.3333",
                    "passage": {"start_char": 100, "end_char": 200},
                    "passage_url": "/passage?id=archive-documents%3A6aec1123829dd0d4&field=body&start=100&end=200",
                    "snippet": snip,
                }],
                "hasMore": False,
                "pageLimitReached": False,
            }).encode()
        return transport

    # 1. Verified provenance restores score, page, page_end, page_url, passage_url (while keeping undisclosed source_url/snippet.url omitted).
    res = SereneDbSearchAdapter("https://search.example", http_transport=make_transport()).search(
        {"query": "Alan Shaw"}, catalog=catalog, audience="public",
    )
    assert seen_bodies[-1]["search_fields"] == {
        "text": ["body"], "include_title": True, "include_identifiers": False,
    }
    hit = res["results"][0]
    assert hit["score"] == "0.3333"
    assert hit["passage_url"].startswith("/passage?")
    assert hit["snippet"]["source_column"] == "body"
    assert hit["snippet"]["page"] == 33
    assert hit["snippet"]["page_end"] == 34
    assert hit["snippet"]["page_offset_column"] == "page_offsets"
    assert hit["snippet"]["page_url"].startswith("/page?")
    assert "url" not in hit["snippet"]  # source_url is NOT disclosed on detail
    assert "source_url" not in hit

    # 2. Missing search_fields echo or mismatched page_offset_column fails closed (omits score and page metadata).
    res_unverified = SereneDbSearchAdapter(
        "https://search.example",
        http_transport=make_transport(echo_scope=False, include_offset_col=False),
    ).search({"query": "Alan Shaw"}, catalog=catalog, audience="public")
    hit_u = res_unverified["results"][0]
    assert "score" not in hit_u
    assert "page" not in hit_u["snippet"]
    assert "page_url" not in hit_u["snippet"]

    res_wrong_col = SereneDbSearchAdapter(
        "https://search.example",
        http_transport=make_transport(echo_scope=True, include_offset_col=True, offset_col="secret_offsets"),
    ).search({"query": "Alan Shaw"}, catalog=catalog, audience="public")
    hit_w = res_wrong_col["results"][0]
    assert hit_w["score"] == "0.3333"
    assert "page" not in hit_w["snippet"]
    assert "page_url" not in hit_w["snippet"]


def test_round8_identifier_role_public_export_and_physical_precedence(tmp_path: Path):
    """ddk-1yg9 Sol 3, Sol 5 / Astra W4, and Sol 8 regression checks in Python."""
    from ddk.serenedb import SereneDbSearchAdapter
    from ddk.serenedb_compile import compile_serenedb_index_sql, serenedb_catalog_document

    # 1. Sol 3 / Astra B4: parent-only scalar catalog declaration over native identifiers refuses identifier search until `each` is granted.
    catalog = {
        "specVersion": "0.1",
        "kind": "catalog",
        "id": "urn:ddk:catalog:sol3",
        "version": "1.0.0",
        "audience": "public",
        "datasets": [{"id": "urn:ddk:dataset:docs", "alias": "docs"}],
        "extensions": {
            "urn:ddk:search:source-map": {
                "docs": {"dataset": "docs", "keyFields": ["id"], "keyEncoding": "raw"},
            },
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {
                    "docs": {
                        "name": "docs",
                        "properties": [
                            {"name": "id", "logicalType": "string", "primaryKey": True},
                            {"name": "body", "logicalType": "string"},
                            {"name": "identifiers", "logicalType": "array", "items": {"name": "item", "logicalType": "string"}},
                        ],
                    },
                },
                "disclosedDefinitionPaths": {
                    "docs": [[{"field": "id"}], [{"field": "body"}], [{"field": "identifiers"}]],
                },
            },
        },
    }

    def transport(_method, url, _headers, _body, _timeout):
        if url.endswith("/v1/catalogs"):
            return 200, {}, json.dumps({
                "configVersion": "b" * 64,
                "filterFields": [],
                "dateFields": [],
                "preparedFields": {
                    "key": "member_key",
                    "title": None,
                    "url": None,
                    "identifiers": "identifiers",
                    "text": ["body"],
                    "date_default": None,
                },
                "sources": [{"id": "docs", "label": "Docs"}],
            }).encode()
        return 200, {}, json.dumps({"configVersion": "b" * 64, "results": []}).encode()

    adapter = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    with pytest.raises(CatalogError, match="Identifier search field is not disclosed"):
        adapter.search({"query": "test", "identifier": "ID-1"}, catalog=catalog, audience="public")
    catalog["extensions"]["urn:ddk:catalog:assembly"]["disclosedDefinitionPaths"]["docs"].append(
        [{"field": "identifiers"}, {"each": True}]
    )
    ok_res = adapter.search({"query": "test", "identifier": "ID-1"}, catalog=catalog, audience="public")
    assert ok_res["results"] == []

    # Whole-column disclosed scalar identifiers column also survives without requiring `each`.
    catalog["extensions"]["urn:ddk:catalog:assembly"]["datasetDefinitions"]["docs"]["properties"][2] = {
        "name": "identifiers", "logicalType": "string",
    }
    catalog["extensions"]["urn:ddk:catalog:assembly"]["disclosedDefinitionPaths"]["docs"] = [
        [{"field": "id"}], [{"field": "body"}], [{"field": "identifiers"}],
    ]
    scalar_ok = adapter.search({"query": "test", "identifier": "ID-1"}, catalog=catalog, audience="public")
    assert scalar_ok["results"] == []

    # 2. Sol 5 / Astra W4: per-dataset DDL always binds literal source_id, non-searchable collisions don't block export,
    #    and verified_physical_schemas blocks a physical composite column declared scalar in the catalog.
    ddl = compile_serenedb_index_sql(
        "source/docs",
        {
            "name": "docs",
            "properties": [
                {"name": "id", "logicalType": "string", "primaryKey": True},
                {"name": "source_id", "logicalType": "string"},
                {"name": "body", "logicalType": "string"},
            ],
        },
        input_source={"parquet": "s3://bucket/docs/*.parquet"},
    )
    assert "'source--docs' AS \"source_id\"" in ddl["viewSql"]
    assert ddl["viewSql"].count('"source_id"') == 1

    export_cat = {
        "id": "urn:ddk:catalog:w4",
        "version": "1.0.0",
        "audience": "public",
        "datasets": [
            {"id": "urn:ddk:dataset:slash", "alias": "a/b"},
            {"id": "urn:ddk:dataset:dash", "alias": "a--b"},
        ],
        "extensions": {
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {
                    "a/b": {
                        "name": "ab",
                        "properties": [
                            {"name": "id", "logicalType": "string", "primaryKey": True},
                            {"name": "body", "logicalType": "string"},
                            {"name": "drifted", "logicalType": "string"},
                        ],
                    },
                    "a--b": {
                        "name": "ab_no_text",
                        "properties": [{"name": "id", "logicalType": "integer", "primaryKey": True}],
                    },
                },
                "disclosedDefinitionPaths": {
                    "a/b": [[{"field": "id"}], [{"field": "body"}], [{"field": "drifted"}]],
                    "a--b": [[{"field": "id"}]],
                },
            },
        },
    }
    doc = serenedb_catalog_document(
        export_cat,
        verified_physical_schemas={"a/b": {"id": "scalar", "body": "scalar", "drifted": "composite"}},
    )
    assert doc["physicalSchemaVerified"] is True
    assert [e["dataset"] for e in doc["datasets"]] == ["a/b"]
    assert '"drifted"' not in doc["datasets"][0]["ddl"]["viewSql"]
    assert '"drifted"' not in doc["corpus"]["sql"]


def test_publication_and_public_catalog_validate_source_url_field_and_at_key(tmp_path: Path):
    """External publication validates sourceUrlField and keyEncoding='at' and refuses withheld/unknown sourceUrlField."""
    import copy

    data_dir = tmp_path / "data"
    fr_table = pa.table({
        "document_number": ["2026-24227"],
        "publication_date": ["2026-11-30"],
        "body_url": ["https://www.federalregister.gov/documents/full_text/xml/2026/11/30/2026-24227.xml"],
        "body_text": ["classification and other compliance pathways"],
        "source_url": ["https://example.invalid/unused"],
    })
    fr_stats = _write_parquet(data_dir / "fr_bodies.parquet", fr_table)
    contract_path = tmp_path / "fr_bodies.odcs.json"
    contract_path.write_text(
        json.dumps(
            _odcs_contract(
                contract_id="urn:ddk:contract:fr-bodies",
                table_name="federal_register_document_bodies",
                columns=[
                    {"name": "document_number", "logicalType": "string", "required": True, "primaryKey": True, "primaryKeyPosition": 1},
                    {"name": "publication_date", "logicalType": "string", "required": True, "primaryKey": True, "primaryKeyPosition": 2},
                    {"name": "body_url", "logicalType": "string", "required": False},
                    {"name": "body_text", "logicalType": "string", "required": False},
                    {"name": "source_url", "logicalType": "string", "required": False},
                ],
            )
        ),
        encoding="utf-8",
    )
    public_base = "https://data.example.org"
    pub_dest = RemoteDestination(
        owned_prefix="s3://test-bucket/fr",
        properties={"public_base_url": public_base},
    )
    descriptor = {
        "dataset": "fr_demo",
        "catalog_id": "urn:ddk:catalog:fr_demo",
        "project_id": "urn:ddk:project:fr_demo",
        "version": "1.0.0",
        "base_url": public_base,
        "extensions": {
            SEARCH_SOURCE_MAP: {
                "federal_register_bodies": {
                    "dataset": "federal_register_document_bodies",
                    "keyFields": ["document_number", "publication_date"],
                    "keyEncoding": "at",
                    "sourceUrlField": " body_url ",
                    "snippetSourceFields": {"body": ["body_text"]},
                }
            }
        },
        "tables": [
            {
                "table_name": "federal_register_document_bodies",
                "contract": str(contract_path),
                "members": [
                    {
                        "remote_key": "fr_bodies.parquet",
                        "url": f"{public_base}/fr_bodies.parquet",
                        **fr_stats,
                    }
                ],
            }
        ],
    }
    bundle = build_external_generation_bundle(
        destination=pub_dest,
        descriptor=descriptor,
        output_dir=tmp_path / "bundle_ok",
        audience="public",
        verify_schema_parity=False,
    )
    cat_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    entry = cat_doc["extensions"][SEARCH_SOURCE_MAP]["federal_register_bodies"]
    assert entry["keyEncoding"] == "at"
    assert entry["sourceUrlField"] == "body_url"

    # Unknown sourceUrlField is rejected during publication.
    bad_desc = copy.deepcopy(descriptor)
    bad_desc["extensions"][SEARCH_SOURCE_MAP]["federal_register_bodies"]["sourceUrlField"] = "missing_url"
    with pytest.raises(CatalogError, match="unknown field 'missing_url'"):
        build_external_generation_bundle(
            destination=pub_dest,
            descriptor=bad_desc,
            output_dir=tmp_path / "bundle_bad",
            audience="public",
            verify_schema_parity=False,
        )

    # Withheld sourceUrlField is rejected in public publication.
    withheld_desc = copy.deepcopy(descriptor)
    withheld_desc["tables"][0]["withheld_columns"] = ["body_url"]
    with pytest.raises(CatalogError, match="withheld"):
        build_external_generation_bundle(
            destination=pub_dest,
            descriptor=withheld_desc,
            output_dir=tmp_path / "bundle_withheld",
            audience="public",
            verify_schema_parity=False,
        )

    # Projecting a local project into a public view via disclosure_policy preserves sourceUrlField
    # when disclosed and drops the search source fail-closed when sourceUrlField is withheld.
    import shutil
    from ddk.catalog import assemble_catalog

    commerce_root = tmp_path / "commerce_src"
    shutil.copytree(Path(__file__).resolve().parents[1] / "examples" / "commerce", commerce_root)
    proj_path = commerce_root / "project.ddk.json"
    proj_doc = json.loads(proj_path.read_text(encoding="utf-8"))
    proj_doc.setdefault("extensions", {})[SEARCH_SOURCE_MAP] = {
        "orders_search": {
            "dataset": "orders",
            "keyFields": ["order_id", "customer_id"],
            "keyEncoding": "at",
            "sourceUrlField": " order_day ",
        }
    }
    proj_path.write_text(json.dumps(proj_doc), encoding="utf-8")
    meta_path = commerce_root / "catalog" / "metadata.example.json"
    baseline = assemble_catalog(proj_path, metadata=meta_path, metadata_adapter="example")
    local_cat = baseline.catalog
    identifiers = {local_cat["id"], local_cat["project"]["id"]}
    for section in ("datasets", "products", "relationships", "versions", "representations", "recipes"):
        identifiers.update(row["id"] for row in local_cat.get(section, ()))
    identifiers.update(row["definition"]["contractId"] for row in local_cat["datasets"])
    orders_id = next(row["id"] for row in local_cat["datasets"] if row["alias"] == "orders")

    policy_disclosed = tmp_path / "policy_disclosed.json"
    policy_disclosed.write_text(json.dumps({
        "identifiers": sorted(identifiers),
        "descriptions": True,
        "aliases": ["orders"],
        "projectExtensions": [{"project": local_cat["project"], "extensions": [SEARCH_SOURCE_MAP]}],
        "definitionFields": {
            orders_id: [[{"field": "order_id"}], [{"field": "customer_id"}], [{"field": "order_day"}]],
        },
    }), encoding="utf-8")
    pub_ok = assemble_catalog(proj_path, metadata=meta_path, metadata_adapter="example", disclosure_policy=policy_disclosed)
    assert pub_ok.catalog is not None, pub_ok.report
    assert pub_ok.catalog["extensions"][SEARCH_SOURCE_MAP]["orders_search"]["sourceUrlField"] == "order_day"
    assert pub_ok.catalog["extensions"][SEARCH_SOURCE_MAP]["orders_search"]["keyEncoding"] == "at"

    policy_withheld = tmp_path / "policy_withheld.json"
    policy_withheld.write_text(json.dumps({
        "identifiers": sorted(identifiers),
        "descriptions": True,
        "aliases": ["orders"],
        "projectExtensions": [{"project": local_cat["project"], "extensions": [SEARCH_SOURCE_MAP]}],
        "definitionFields": {
            orders_id: [[{"field": "order_id"}], [{"field": "customer_id"}]],
        },
    }), encoding="utf-8")
    pub_dropped = assemble_catalog(proj_path, metadata=meta_path, metadata_adapter="example", disclosure_policy=policy_withheld)
    assert pub_dropped.catalog is not None, pub_dropped.report
    assert SEARCH_SOURCE_MAP not in pub_dropped.catalog.get("extensions", {})


def test_publication_and_public_catalog_validate_and_preserve_per_source_search_collection(tmp_path: Path):
    """External publication and public catalog projection preserve valid per-source searchCollection and reject reserved/invalid values."""
    import copy
    import shutil
    from ddk.catalog import assemble_catalog

    data_dir = tmp_path / "data"
    fcc_table = pa.table({
        "filing_id": ["ecfs-1"],
        "filing_text": ["broadband deployment comment"],
    })
    fcc_stats = _write_parquet(data_dir / "fcc_filings.parquet", fcc_table)
    contract_path = tmp_path / "fcc_filings.odcs.json"
    contract_path.write_text(
        json.dumps(
            _odcs_contract(
                contract_id="urn:ddk:contract:fcc-filings",
                table_name="fcc_filings",
                columns=[
                    {"name": "filing_id", "logicalType": "string", "required": True, "primaryKey": True, "primaryKeyPosition": 1},
                    {"name": "filing_text", "logicalType": "string", "required": False},
                ],
            )
        ),
        encoding="utf-8",
    )
    public_base = "https://data.example.org"
    pub_dest = RemoteDestination(
        owned_prefix="s3://test-bucket/sr",
        properties={"public_base_url": public_base},
    )
    descriptor = {
        "dataset": "sr_demo",
        "catalog_id": "urn:ddk:catalog:sr_demo",
        "project_id": "urn:ddk:project:sr_demo",
        "version": "1.0.0",
        "base_url": public_base,
        "extensions": {
            SEARCH_SOURCE_MAP: {
                "fcc_filings": {
                    "dataset": "fcc_filings",
                    "searchCollection": "fcc_filings",
                    "keyFields": ["filing_id"],
                    "keyEncoding": "raw",
                    "directTextFields": ["filing_text"],
                }
            }
        },
        "tables": [
            {
                "table_name": "fcc_filings",
                "contract": str(contract_path),
                "members": [
                    {
                        "remote_key": "fcc_filings.parquet",
                        "url": f"{public_base}/fcc_filings.parquet",
                        **fcc_stats,
                    }
                ],
            }
        ],
    }

    bundle = build_external_generation_bundle(
        destination=pub_dest,
        descriptor=descriptor,
        output_dir=tmp_path / "bundle_col_ok",
        audience="public",
        verify_schema_parity=False,
    )
    cat_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert cat_doc["extensions"][SEARCH_SOURCE_MAP]["fcc_filings"]["searchCollection"] == "fcc_filings"

    for bad_col in ("all", "default", "UPPER", "fcc_filings\n", ""):
        bad_desc = copy.deepcopy(descriptor)
        bad_desc["extensions"][SEARCH_SOURCE_MAP]["fcc_filings"]["searchCollection"] = bad_col
        with pytest.raises(CatalogError) as exc_bad:
            build_external_generation_bundle(
                destination=pub_dest,
                descriptor=bad_desc,
                output_dir=tmp_path / f"bundle_col_bad_{abs(hash(bad_col))}",
                audience="public",
                verify_schema_parity=False,
            )
        assert exc_bad.value.code == "CATALOG-PUBLICATION"

    # Public catalog projection (_sanitize_public_ext) preserves valid searchCollection
    # and drops entries carrying reserved/invalid searchCollection fail-closed.
    commerce_root = tmp_path / "commerce_col"
    shutil.copytree(Path(__file__).resolve().parents[1] / "examples" / "commerce", commerce_root)
    proj_path = commerce_root / "project.ddk.json"
    proj_doc = json.loads(proj_path.read_text(encoding="utf-8"))
    proj_doc.setdefault("extensions", {})[SEARCH_SOURCE_MAP] = {
        "orders_valid": {
            "dataset": "orders",
            "searchCollection": "orders_col",
            "keyFields": ["order_id", "customer_id"],
            "keyEncoding": "at",
        },
        "orders_reserved_all": {
            "dataset": "orders",
            "searchCollection": "all",
            "keyFields": ["order_id", "customer_id"],
        },
        "orders_reserved_default": {
            "dataset": "orders",
            "searchCollection": "default",
            "keyFields": ["order_id", "customer_id"],
        },
    }
    proj_path.write_text(json.dumps(proj_doc), encoding="utf-8")
    meta_path = commerce_root / "catalog" / "metadata.example.json"
    baseline = assemble_catalog(proj_path, metadata=meta_path, metadata_adapter="example")
    local_cat = baseline.catalog
    identifiers = {local_cat["id"], local_cat["project"]["id"]}
    for section in ("datasets", "products", "relationships", "versions", "representations", "recipes"):
        identifiers.update(row["id"] for row in local_cat.get(section, ()))
    identifiers.update(row["definition"]["contractId"] for row in local_cat["datasets"])
    orders_id = next(row["id"] for row in local_cat["datasets"] if row["alias"] == "orders")

    policy_path = tmp_path / "policy_col.json"
    policy_path.write_text(json.dumps({
        "identifiers": sorted(identifiers),
        "descriptions": True,
        "aliases": ["orders"],
        "projectExtensions": [{"project": local_cat["project"], "extensions": [SEARCH_SOURCE_MAP]}],
        "definitionFields": {
            orders_id: [[{"field": "order_id"}], [{"field": "customer_id"}]],
        },
    }), encoding="utf-8")
    pub = assemble_catalog(proj_path, metadata=meta_path, metadata_adapter="example", disclosure_policy=policy_path)
    assert pub.catalog is not None, pub.report
    pub_map = pub.catalog["extensions"][SEARCH_SOURCE_MAP]
    assert list(pub_map.keys()) == ["orders_valid"]
    assert pub_map["orders_valid"]["searchCollection"] == "orders_col"
