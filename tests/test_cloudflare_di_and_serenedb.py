"""Tests for Cloudflare-default Dependency Injection (DI) and SereneDB (spicyengine) search integration."""

from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from round_four_fixture import wire_metadata

from ddk.catalog import build_catalog
from ddk.catalog_access import CatalogError
from ddk.catalog_mcp import CatalogMcpServer
from ddk.documents import json_dumps, parse_json
from ddk.platform import (
    CloudflareR2DataCatalogAdapter,
    CloudflareR2StorageAdapter,
    DigitalOceanDropletSearchHostAdapter,
    IcebergCatalogPort,
    LocalFilesystemStorageAdapter,
    LocalSearchHostAdapter,
    ObjectStoragePort,
    R2S3StorageAdapter,
    SearchEnginePort,
    SearchHostPort,
    create_platform_container,
)
from ddk.publication import cloudflare_r2_destination
from ddk.serenedb import (
    SereneDbConfig,
    SereneDbSearchAdapter,
    compile_serenedb_dataset_manifest,
    compile_serenedb_index_sql,
    decode_member_key,
    normalize_serenedb_source_id,
)


def test_default_platform_container_is_cloudflare_and_supports_di_swaps(tmp_path):
    container = create_platform_container(account_id="acct123", bucket="civic-lake", warehouse="reg_catalog")
    assert container.provider == "cloudflare"
    assert container.search_host_provider == "digitalocean"
    assert isinstance(container.search_host, SearchHostPort)
    assert isinstance(container.search_host, DigitalOceanDropletSearchHostAdapter)
    assert isinstance(container.storage, ObjectStoragePort)
    assert isinstance(container.storage, CloudflareR2StorageAdapter)
    assert container.storage.base_url == "https://acct123.r2.cloudflarestorage.com/civic-lake"
    assert isinstance(container.iceberg_catalog, IcebergCatalogPort)
    assert isinstance(container.iceberg_catalog, CloudflareR2DataCatalogAdapter)
    assert container.iceberg_catalog.catalog_uri == "https://catalog.cloudflarestorage.com/acct123/reg_catalog"
    assert container.search_engine is None  # None until serenedb_url / DDK_SERENEDB_URL / DO API configured

    # DigitalOcean API v2 Droplet discovery auto-wires SereneDbSearchAdapter and builds atomic rollout plans
    def do_api_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        assert headers["Authorization"] == "Bearer dop_v1_secret999"
        if "tag_name=ddk-serenedb" in url:
            return 200, {}, json.dumps({
                "droplets": [{
                    "id": 44881122,
                    "name": "serenedb-nyc3-01",
                    "status": "active",
                    "size_slug": "s-4vcpu-8gb",
                    "region": {"slug": "nyc3"},
                    "tags": ["ddk-serenedb", "production"],
                    "networks": {
                        "v4": [
                            {"ip_address": "10.108.0.5", "type": "private"},
                            {"ip_address": "203.0.113.42", "type": "public"},
                        ]
                    },
                }]
            }).encode("utf-8")
        return 404, {}, b""

    do_container = create_platform_container(
        account_id="acct123",
        bucket="civic-lake",
        digitalocean_token="dop_v1_secret999",
        droplet_tag="ddk-serenedb",
        http_transport=do_api_transport,
    )
    assert do_container.search_host_provider == "digitalocean"
    host_info = do_container.search_host.describe_host()
    assert host_info["dropletId"] == "44881122"
    assert host_info["publicIpv4"] == "203.0.113.42"
    assert do_container.search_host.resolve_endpoint() == "https://203.0.113.42"
    assert isinstance(do_container.search_engine, SereneDbSearchAdapter)

    rollout = do_container.search_host.build_rollout_plan(
        {"datasets": [{"sourceId": "bills"}, {"sourceId": "votes"}]},
        lock_sha256="f" * 64,
        rebuild=True,
    )
    assert rollout["provider"] == "digitalocean"
    assert rollout["datasetCount"] == 2
    assert rollout["egressModel"] == "cloudflare-r2-zero-egress"
    assert any("spicyengine publish" in cmd and "--rebuild" in cmd for cmd in rollout["commands"])

    # Verify DO API errors scrub DIGITALOCEAN_TOKEN
    def failing_do_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        raise RuntimeError("socket reset for dop_v1_secret999")

    failing_do = DigitalOceanDropletSearchHostAdapter(api_token="dop_v1_secret999", http_transport=failing_do_transport)
    with pytest.raises(CatalogError) as do_exc:
        failing_do.describe_host()
    assert "dop_v1_secret999" not in str(do_exc.value)
    assert "[REDACTED]" in str(do_exc.value)

    # Local DI swap swaps both storage and search_host to local adapters
    local = create_platform_container(provider="local", local_root=tmp_path / "store")
    assert local.provider == "local"
    assert local.search_host_provider == "local"
    assert isinstance(local.search_host, LocalSearchHostAdapter)
    assert isinstance(local.storage, LocalFilesystemStorageAdapter)
    put_res = local.storage.put_bytes("releases/v1.bin", b"hello-ddk", if_none_match=True)
    assert local.storage.get_bytes("releases/v1.bin", byte_range=(0, 4), if_match=put_res["etag"]) == b"hello"
    with pytest.raises(CatalogError, match="ETag mismatch"):
        local.storage.get_bytes("releases/v1.bin", if_match='"stale"')


def test_cloudflare_r2_storage_and_iceberg_data_catalog_adapters():
    recorded: list[tuple[str, str, dict[str, str]]] = []
    sample_iceberg_meta = {
        "format-version": 2,
        "table-uuid": "9c12d441-03ef-469a-8a96-a0805ab2c417",
        "location": "s3://civic-lake/ns/comments",
        "last-sequence-number": 4,
        "last-updated-ms": 1730000000000,
        "last-column-id": 2,
        "current-schema-id": 0,
        "schemas": [
            {
                "type": "struct",
                "schema-id": 0,
                "fields": [
                    {"id": 1, "name": "comment_id", "required": True, "type": "string"},
                    {"id": 2, "name": "body_text", "required": False, "type": "string"},
                ],
            }
        ],
        "default-spec-id": 0,
        "partition-specs": [{"spec-id": 0, "fields": []}],
        "last-partition-id": 999,
        "default-sort-order-id": 0,
        "sort-orders": [{"order-id": 0, "fields": []}],
        "current-snapshot-id": 88123456789,
        "snapshots": [
            {
                "snapshot-id": 88123456789,
                "timestamp-ms": 1730000000000,
                "sequence-number": 4,
                "summary": {"operation": "append"},
                "manifest-list": "s3://civic-lake/ns/comments/metadata/snap-88123456789.avro",
                "schema-id": 0,
            }
        ],
    }

    def fake_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        recorded.append((method, url, dict(headers)))
        if "If-Match" in headers and headers["If-Match"] == '"old-etag"':
            return 412, {}, b""
        if url.endswith("/part-0.parquet"):
            return 206, {"etag": '"live-etag"'}, b"PAR1-RANGE"
        if url.endswith("/namespaces/regulatory/tables/comments"):
            payload = {
                "metadata-location": "s3://civic-lake/ns/comments/metadata/00004-abc.metadata.json",
                "metadata": sample_iceberg_meta,
            }
            return 200, {"content-type": "application/json"}, json_dumps(payload).encode("utf-8")
        return 404, {}, b""

    r2 = CloudflareR2StorageAdapter(bucket="civic-lake", account_id="acct99", http_transport=fake_transport)
    chunk = r2.get_bytes("tables/comments/part-0.parquet", byte_range=(0, 9), if_match='"live-etag"')
    assert chunk == b"PAR1-RANGE"
    assert recorded[-1][2]["Range"] == "bytes=0-9"

    with pytest.raises(CatalogError) as exc_info:
        r2.get_bytes("tables/comments/part-0.parquet", if_match='"old-etag"')
    assert exc_info.value.code == "CATALOG-UPSTREAM-MUTATED"

    ice_cat = CloudflareR2DataCatalogAdapter(
        account_id="acct99",
        warehouse="reg_catalog",
        bearer_token="secret-cf-cat-tok",
        http_transport=fake_transport,
    )
    snap = ice_cat.load_table_snapshot("regulatory", "comments")
    assert snap.snapshot_id == 88123456789
    assert snap.table_name == "regulatory.comments"
    assert snap.manifest_list.endswith("snap-88123456789.avro")
    assert recorded[-1][2]["Authorization"] == "Bearer secret-cf-cat-tok"

    dest = cloudflare_r2_destination("acct99", "civic-lake", "spicygov", public_base_url="https://data.spicygov.org")
    payload = dest.to_payload()
    assert payload["owned_prefix"] == "s3://civic-lake/spicygov"
    assert payload["release_prefix"] == "spicygov/releases"
    assert payload["pointer_key"] == "spicygov/current.json"
    assert payload["properties"]["endpoint"] == "https://acct99.r2.cloudflarestorage.com"
    assert payload["properties"]["provider"] == "cloudflare-r2"
    assert payload["secret_env"] == {"access_key_id": "R2_ACCESS_KEY_ID", "secret_access_key": "R2_SECRET_ACCESS_KEY"}


def test_serenedb_manifest_and_inverted_index_ddl_generation():
    odcs_schema = {
        "name": "federal_register_documents",
        "logicalType": "object",
        "properties": [
            {"name": "document_number", "logicalType": "string", "physicalType": "VARCHAR", "primaryKey": True, "primaryKeyPosition": 1},
            {"name": "publication_date", "logicalType": "date", "physicalType": "DATE", "primaryKey": True, "primaryKeyPosition": 2},
            {"name": "title", "logicalType": "string", "physicalType": "VARCHAR"},
            {"name": "body_text", "logicalType": "string", "physicalType": "VARCHAR"},
            {"name": "rins", "logicalType": "array", "physicalType": "VARCHAR[]"},
            {"name": "agency_codes", "logicalType": "array", "physicalType": "VARCHAR[]"},
            {"name": "source_url", "logicalType": "string", "physicalType": "VARCHAR"},
        ],
    }
    ds_entry = {"alias": "source/federal-register-documents", "title": "Federal Register Documents"}
    r2_input = {"parquet": "https://data.spicygov.org/source/federal-register-documents/*.parquet"}

    manifest = compile_serenedb_dataset_manifest(ds_entry, odcs_schema, input_source=r2_input)
    assert manifest == {
        "input": r2_input,
        "label": "Federal Register Documents",
        "fields": {
            "title": "title",
            "text": ["body_text"],
            "url": "source_url",
            "identifiers": "rins",
            "date_default": "publication_date",
        },
    }

    # Credentials in input URLs must be rejected matching spicyengine.indexing.dataset.manifest()
    with pytest.raises(CatalogError, match="credentials"):
        compile_serenedb_dataset_manifest(
            ds_entry,
            odcs_schema,
            input_source={"parquet": "https://user:pass@data.spicygov.org/a.parquet"},
        )

    ddl = compile_serenedb_index_sql("source/federal-register-documents", odcs_schema, input_source=r2_input)
    assert ddl["sourceId"] == "source--federal-register-documents"
    assert "CREATE OR REPLACE VIEW search_input AS" in ddl["viewSql"]
    assert "CAST(\"document_number\" AS VARCHAR) || ':' || CAST(\"publication_date\" AS VARCHAR)" in ddl["viewSql"]
    assert "USING inverted" in ddl["indexSql"]
    assert "INCLUDE (" in ddl["indexSql"]
    assert "optimize_top_k = 'bm25(1.2, 0.75)'" in ddl["indexSql"]

    decoded = decode_member_key("2026-16134:2026-08-07", [("document_number", "string"), ("publication_date", "date")])
    assert decoded == {"document_number": "2026-16134", "publication_date": "2026-08-07"}


def test_serenedb_droplet_auth_disclosure_redaction_409_refresh_and_outage_isolation(tmp_path):
    # Build a real mini DDK catalog with a public disclosure policy + --export serenedb
    proj_dir = tmp_path / "proj"
    proj_dir.mkdir()
    (proj_dir / "comments.odcs.json").write_text(json.dumps({
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:comments",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "id": "comments",
            "name": "comments",
            "logicalType": "object",
            "physicalType": "table",
            "properties": [
                {"name": "docket_id", "logicalType": "string", "physicalType": "VARCHAR", "primaryKey": True, "primaryKeyPosition": 1},
                {"name": "comment_id", "logicalType": "string", "physicalType": "VARCHAR", "primaryKey": True, "primaryKeyPosition": 2},
                {"name": "title", "logicalType": "string", "physicalType": "VARCHAR"},
                {"name": "comment_text", "logicalType": "string", "physicalType": "VARCHAR"},
                {"name": "submitter_email", "logicalType": "string", "physicalType": "VARCHAR"},
                {"name": "posted_date", "logicalType": "date", "physicalType": "DATE"},
            ],
        }],
    }), encoding="utf-8")
    (proj_dir / "product.odps.json").write_text(json.dumps({
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:product:comments",
        "version": "1.0.0",
        "status": "active",
        "name": "Comments Product",
        "domain": "regulatory",
        "description": {"purpose": "Public comments", "limitations": "Cohort subset"},
        "outputPorts": [{"name": "comments", "version": "1.0.0", "contractId": "urn:test:contract:comments"}],
    }), encoding="utf-8")
    (proj_dir / "project.ddk.json").write_text(json.dumps({
        "specVersion": "0.1",
        "kind": "project",
        "id": "urn:test:serenedb-proj",
        "version": "1.0.0",
        "artifacts": {
            "comments": {
                "kind": "dataset",
                "path": "comments.odcs.json",
                "object": "comments",
                "catalogId": "urn:test:dataset:comments",
                "role": "source_record",
                "origin": "publisher",
            },
            "prod": {"kind": "product", "path": "product.odps.json"},
        },
        "imports": {},
        "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "catalog": {
            "id": "urn:test:serenedb:catalog",
            "ports": [{"product": "prod", "direction": "output", "port": "comments", "version": "1.0.0", "dataset": "comments"}],
        },
    }), encoding="utf-8")

    out_dir = tmp_path / "cat"
    rep = build_catalog(proj_dir / "project.ddk.json", exports=("serenedb",), output=out_dir, permitted_roots=(proj_dir, out_dir))
    assert rep["decision"] == "passed", rep
    serene_export = json.loads((out_dir / "serenedb.search.json").read_text("utf-8"))
    assert len(serene_export["datasets"]) == 1
    assert serene_export["datasets"][0]["sourceId"] == normalize_serenedb_source_id("comments")

    # Simulate public disclosure withholding `submitter_email` + source-gaps metadata on catalog
    cat_doc = json.loads((out_dir / "catalog.ddk.json").read_text("utf-8"))
    cat_doc["audience"] = "public"
    cat_doc["extensions"]["urn:ddk:search:source-map"] = {"comments": {"dataset": "comments", "keyFields": ["docket_id", "comment_id"]}}
    cat_doc["extensions"]["urn:ddk:catalog:assembly"]["disclosedDefinitionPaths"] = {
        "comments": [
            [{"field": "docket_id"}],
            [{"field": "comment_id"}],
            [{"field": "title"}],
            [{"field": "comment_text"}],
            [{"field": "posted_date"}],
        ]
    }
    cat_doc["extensions"]["urn:ddk:source-gaps"] = {"status": "partial", "missingCount": 3}

    seen_calls: list[tuple[str, str, dict[str, str], Any]] = []
    first_search = {"stale_once": True}

    def droplet_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        parsed = json.loads(body.decode("utf-8")) if body else None
        seen_calls.append((method, url, dict(headers), parsed))
        if url.endswith("/v1/catalogs"):
            return 200, {}, json.dumps(wire_metadata({"configVersion": "2" * 64, "count": 2})).encode("utf-8")
        if url.endswith("/v1/search"):
            if first_search["stale_once"]:
                first_search["stale_once"] = False
                return 409, {}, json.dumps({"error": "stale configVersion"}).encode("utf-8")
            return 200, {}, json.dumps({
                "request": parsed,
                "configVersion": ("2" * 64),
                "hasMore": False,
                "pageLimitReached": False,
                "results": [
                    {
                        "id": "comments:ACF-2026-0595:ACF-2026-0595-0004",
                        "record": "/v1/record?id=comments%3AACF-2026-0595%3AACF-2026-0595-0004",
                        "source_id": "comments",
                        "member_key": "ACF-2026-0595:ACF-2026-0595-0004",
                        "title": "Head Start Staffing Comment",
                        "source_url": "https://www.regulations.gov/comment/ACF-2026-0595-0004",
                        "publication_date": "2026-08-10",
                        "score": "4.821",
                        "display_truncated": False,
                        "snippet": {"field": "submitter_email", "text": "alice@private.example", "highlights": [[0, 5]]},
                        "facets": {"docket_id": ["ACF-2026-0595"], "submitter_email": ["alice@private.example"]},
                        "dates": {"posted_date": "2026-08-10", "submitter_email": "alice@private.example"},
                    },
                    {
                        "id": "secret-internal:99",
                        "record": "/v1/record?id=secret-internal%3A99",
                        "source_id": "secret-internal",
                        "member_key": "99",
                        "title": "Undisclosed table row",
                        "source_url": "",
                        "publication_date": None,
                        "score": "1.0",
                        "display_truncated": False,
                        "snippet": {"field": "body", "text": "internal", "highlights": []},
                        "facets": {},
                        "dates": {},
                    },
                ],
            }).encode("utf-8")
        if url.endswith("/v1/facets"):
            return 200, {}, json.dumps({
                "field": parsed.get("field") if isinstance(parsed, dict) else "docket_id",
                "values": [{"value": "ACF-2026-0595", "count": 1}],
                "missingCount": 0,
                "hasMore": False,
                "configVersion": ("2" * 64),
            }).encode("utf-8")
        return 503, {}, b"droplet rebooting"

    cfg = SereneDbConfig(
        base_url="https://serenedb-do-droplet.example.org",
        bearer_token="SUPER_SECRET_DO_TOKEN",
        cf_access_client_id="CF_ID_SECRET",
        cf_access_client_secret="CF_SEC_SECRET",
        timeout_seconds=5.0,
    )
    adapter = SereneDbSearchAdapter(cfg, http_transport=droplet_transport)
    res = adapter.search({"query": "Head Start", "dataset": "comments"}, catalog=cat_doc, audience="public")

    # Verify auth headers forwarded cleanly & 409 triggered automatic /v1/catalogs refresh
    assert [c[1].split(".org")[1] for c in seen_calls] == ["/v1/catalogs", "/v1/search", "/v1/catalogs", "/v1/search"]
    sent_headers = seen_calls[-1][2]
    assert sent_headers["Authorization"] == "Bearer SUPER_SECRET_DO_TOKEN"
    assert sent_headers["CF-Access-Client-Id"] == "CF_ID_SECRET"
    assert sent_headers["CF-Access-Client-Secret"] == "CF_SEC_SECRET"

    # Foreign/undisclosed dataset dropped; withheld `submitter_email` redacted from snippet/facets/dates!
    assert len(res["results"]) == 1
    hit = res["results"][0]
    assert hit["locator"] == {
        "dataset": "comments",
        "primaryKey": {"docket_id": "ACF-2026-0595", "comment_id": "ACF-2026-0595-0004"},
        "versionId": None,
    }
    assert hit["snippet"]["redacted"] is True
    assert "alice@private.example" not in json.dumps(res)
    assert res["sourceGaps"] == {"status": "partial", "missingCount": 3}

    # Verify MCP server exposes `catalog_search` & `catalog_facets` when search_engine is injected
    mcp_srv = CatalogMcpServer(out_dir, permitted_roots=(out_dir,), search_engine=adapter)
    tool_names = [t["name"] for t in mcp_srv.list_tools()]
    assert "catalog_search" in tool_names
    assert "catalog_facets" in tool_names
    rpc_res = mcp_srv.handle_rpc({
        "jsonrpc": "2.0",
        "id": 7,
        "method": "tools/call",
        "params": {"name": "catalog_search", "arguments": {"query": "Head Start", "dataset": "comments"}},
    })
    assert "result" in rpc_res
    assert rpc_res["result"]["structuredContent"]["status"] == "succeeded"

    # Verify Droplet outage/timeout scrubs secrets and raises clean CATALOG-SEARCH-UNAVAILABLE
    def failing_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        raise TimeoutError("Timed out with token SUPER_SECRET_DO_TOKEN and CF_SEC_SECRET")

    down_adapter = SereneDbSearchAdapter(cfg, http_transport=failing_transport)
    with pytest.raises(CatalogError) as down_exc:
        down_adapter.search({"query": "test"})
    assert down_exc.value.code == "CATALOG-SEARCH-UNAVAILABLE"
    assert "SUPER_SECRET_DO_TOKEN" not in str(down_exc.value)
    assert "CF_SEC_SECRET" not in str(down_exc.value)
    assert "[REDACTED]" in str(down_exc.value)


def test_serenedb_corpus_sql_and_deployment_manifests(tmp_path):
    """serenedb.search.json includes multi-dataset corpus SQL & manifest while keeping datasets[] backwards compatible."""
    from ddk.serenedb import serenedb_catalog_document

    catalog = {
        "id": "urn:test:catalog:multi",
        "title": "Multi-dataset corpus",
        "version": "1.0.0",
        "audience": "public",
        "datasets": [
            {"alias": "source/bills", "id": "urn:test:ds:bills", "title": "Bills"},
            {"alias": "source/comments", "id": "urn:test:ds:comments", "title": "Comments"},
        ],
        "extensions": {
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {
                    "source/bills": {
                        "name": "bills",
                        "properties": [
                            {"name": "congress", "logicalType": "integer", "primaryKey": True, "primaryKeyPosition": 1},
                            {"name": "bill_id", "logicalType": "string", "primaryKey": True, "primaryKeyPosition": 2},
                            {"name": "title", "logicalType": "string"},
                            {"name": "summary", "logicalType": "string"},
                            {"name": "html_url", "logicalType": "string"},
                            {"name": "internal_reviewer_notes", "logicalType": "string"},
                        ],
                    },
                    "source/comments": {
                        "name": "comments",
                        "properties": [
                            {"name": "comment_id", "logicalType": "string", "primaryKey": True},
                            {"name": "title", "logicalType": "string"},
                            {"name": "body", "logicalType": "string"},
                            {"name": "docket_ids", "logicalType": "string", "physicalType": "VARCHAR[]"},
                            {"name": "internal_json", "logicalType": "string", "physicalType": "JSON"},
                            {"name": "internal_codes", "logicalType": "string", "physicalType": "INTEGER[]"},
                            {"name": "topics", "logicalType": "array", "items": {"name": "item", "logicalType": "string"}},
                            {"name": "posted_date", "logicalType": "date"},
                        ],
                    },
                },
                "disclosedDefinitionPaths": {
                    "source/bills": [
                        [{"field": "congress"}],
                        [{"field": "bill_id"}],
                        [{"field": "title"}],
                        [{"field": "summary"}],
                        [{"field": "html_url"}],
                    ],
                    "source/comments": [
                        [{"field": "comment_id"}],
                        [{"field": "title"}],
                        [{"field": "body"}],
                        [{"field": "docket_ids"}],
                        [{"field": "internal_json"}],
                        [{"field": "internal_codes"}],
                        [{"field": "topics"}],
                        [{"field": "topics"}, {"each": True}],
                        [{"field": "posted_date"}],
                    ],
                },
            }
        },
    }
    doc = serenedb_catalog_document(catalog, r2_base_url="https://acct.r2.cloudflarestorage.com/lake/prefix")
    assert [d["sourceId"] for d in doc["datasets"]] == ["source--bills", "source--comments"]
    corpus = doc["corpus"]
    assert corpus["parquetUri"] == "https://acct.r2.cloudflarestorage.com/lake/prefix/_serenedb/corpus.parquet"
    assert corpus["sources"] == ["source--bills", "source--comments"]
    comments = doc["datasets"][1]
    assert all('"topics"' in comments["ddl"][key] for key in ("viewSql", "indexSql"))
    assert "manifest" not in comments
    for name in ("docket_ids", "internal_json", "internal_codes"):
        assert name not in json.dumps(comments)
        assert f'"{name}"' not in corpus["sql"]
    assert corpus["sourceMap"]["source--comments"] == {
        "dataset": "source/comments", "keyFields": ["comment_id"], "keyEncoding": "raw", "snippetSourceFields": {"body": ["comment_id", "body"], "title": ["title"]},
    }
    ungranted = {**catalog, "extensions": {"urn:ddk:catalog:assembly": {
        "datasetDefinitions": catalog["extensions"]["urn:ddk:catalog:assembly"]["datasetDefinitions"],
    }}}
    assert serenedb_catalog_document(ungranted)["datasets"] == []
    assert corpus["manifest"]["input"] == {"parquet": corpus["parquetUri"]}
    assert corpus["manifest"]["fields"]["text"] == ["body"]
    assert "UNION ALL" in corpus["sql"]
    assert 'AS "source_id"' in corpus["sql"]
    assert 'AS "member_key"' in corpus["sql"]
    assert 'CAST("congress" AS VARCHAR) || \':\' || CAST("bill_id" AS VARCHAR)' in corpus["sql"]
    assert "internal_reviewer_notes" not in corpus["sql"]

    repo_root = Path(__file__).resolve().parents[1]
    cloud_init = (repo_root / "deploy" / "digitalocean" / "cloud-init.yaml").read_text(encoding="utf-8")
    assert "--host 127.0.0.1 --port 8090" in cloud_init
    assert "cloudflared-serenedb.service" in cloud_init
    assert "Caddyfile.example" in cloud_init

    wf_text = (repo_root / ".github" / "workflows" / "deploy-cloudflare-digitalocean.yml").read_text(encoding="utf-8")
    assert 'uv run ddk catalog "$PROJECT_PATH"' in wf_text
    assert "ddk catalog build" not in wf_text
    assert "--peer-catalog" in wf_text
    assert "CloudflareR2StorageAdapter" in wf_text
    # It puts one catalog in place of all of the site's, so both ways to start it must ask first.
    assert wf_text.count("      replace_site:\n") == 2
    assert wf_text.index("inputs.replace_site != 'replace the site'") < wf_text.index("actions/checkout")
    assert "serene_doc.get(\"corpus\", {}).get(\"manifest\")" in wf_text or 'serene_doc.get("corpus") or {}' in wf_text


def test_zero_developer_paths_in_ddk():
    """Ensure production source, deploy, and workflow files contain no hardcoded developer workstation paths."""
    repo_root = Path(__file__).resolve().parents[1]
    forbidden_tokens = ("/Use" + "rs/", "mike" + "wolfd")
    allowlist_file = (repo_root / "src" / "ddk" / "catalog.py").resolve()
    hits: list[str] = []
    for rel_dir in ("src", "viewer/src", "deploy", ".github"):
        base = repo_root / rel_dir
        if not base.exists():
            continue
        for p in sorted(base.rglob("*")):
            if "__pycache__" in p.parts:
                continue
            if not p.is_file() or p.suffix in {".png", ".jpg", ".ico", ".woff2", ".parquet", ".pyc", ".pyo"}:
                continue
            text = p.read_text(encoding="utf-8", errors="ignore")
            for idx, line in enumerate(text.splitlines(), 1):
                if any(tok in line for tok in forbidden_tokens):
                    if p.resolve() == allowlist_file and '"/private/tmp/"' in line:
                        continue
                    hits.append(f"{p.relative_to(repo_root)}:{idx}: {line.strip()}")
    assert hits == [], "Found hardcoded developer path(s):\n" + "\n".join(hits)


def test_serenedb_python_wire_parity_and_facet_disclosure():
    """Python SereneDbSearchAdapter enforces Viewer-equivalent wire protocol, facet restart, and withheld column refusal."""
    from ddk.serenedb import SereneDbConfig, SereneDbSearchAdapter

    cat_doc = {
        "id": "urn:test:cat:wire",
        "audience": "public",
        "datasets": [
            {"alias": "stations", "id": "urn:test:ds:stations", "title": "Stations"},
        ],
        "extensions": {
            "urn:ddk:search:source-map": {"archive-docs": {"dataset": "stations", "keyFields": ["code"]}},
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {
                    "stations": {
                        "name": "stations",
                        "properties": [
                            {"name": "code", "logicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
                            {"name": "title", "logicalType": "string"},
                            {"name": "secret_col", "logicalType": "string"},
                            {"name": "secret_date", "logicalType": "date"},
                        ],
                    }
                },
                "disclosedDefinitionPaths": {
                    "stations": [[{"field": "code"}], [{"field": "title"}]],
                },
            },
        },
    }

    assembly = cat_doc["extensions"]["urn:ddk:catalog:assembly"]
    assembly["datasetDefinitions"]["stations"]["properties"].append({"name": "published_on", "logicalType": "date"})
    assembly["disclosedDefinitionPaths"]["stations"].extend([
        [{"field": "published_on"}], [{"field": "code"}, {"each": True}], [{"field": "title"}, {"each": True}],
    ])
    seen: list[tuple[str, Any]] = []
    drift_once = {"flag": True}

    def transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        parsed = json.loads(body.decode("utf-8")) if body else None
        seen.append((url, parsed))
        if url.endswith("/v1/catalogs"):
            return 200, {}, json.dumps(wire_metadata({
                "configVersion": ("1" * 64) if drift_once["flag"] else ("2" * 64),
                "filterFields": [
                    {"name": "code", "column": "code", "requiresPrefix": False},
                    {"name": "alias_hidden", "column": "secret_col", "requiresPrefix": False},
                    {"name": "title", "column": "title", "requiresPrefix": False},
                ],
                "dateFields": [{"name": "hidden_date", "column": "secret_date"}, {"name": "publication_date", "column": "published_on"}],
                "preparedFields": {"date_default": "publication_date"},
                "facetLabels": {"code": {"A1": "Alpha", "LEAK": "Unused"}},
            })).encode("utf-8")
        if url.endswith("/v1/search"):
            return 200, {}, json.dumps({
                "configVersion": ("1" * 64),
                "hasMore": False,
                "results": [{
                    "id": "archive-docs:A1",
                    "source_id": "archive-docs",
                    "member_key": "A1",
                    "title": "Alpha",
                    "passage_url": "/passage?q=secret",
                    "page_url": "/page?q=secret",
                    "snippet": {"field": "secret_col", "text": "hidden", "highlights": []},
                }],
            }).encode("utf-8")
        if url.endswith("/v1/facets"):
            if "fields" in parsed:
                return 400, {}, json.dumps({"error": "field is required"}).encode("utf-8")
            if parsed["field"] == "title" and drift_once["flag"]:
                drift_once["flag"] = False
                return 200, {}, json.dumps({
                    "field": "title", "values": [], "missingCount": 0, "configVersion": ("2" * 64)
                }).encode("utf-8")
            if parsed["field"] == "title":
                return 200, {}, json.dumps({
                    "field": "title", "values": [], "missingCount": None, "countsUnavailable": True, "configVersion": parsed.get("configVersion")
                }).encode("utf-8")
            return 200, {}, json.dumps({
                "field": parsed["field"], "values": [{"value": "A1", "count": 4}], "missingCount": 1, "configVersion": parsed.get("configVersion")
            }).encode("utf-8")
        raise AssertionError(f"Unexpected URL {url}")

    adapter = SereneDbSearchAdapter(SereneDbConfig(base_url="https://serenedb.test.example.org"), http_transport=transport)
    adapter.catalogs()

    # Bounds and withheld predicate checks fire before calling SereneDB
    before = len(seen)
    with pytest.raises(CatalogError, match="between 1 and 50"):
        adapter.search({"limit": 80, "dataset": "stations"}, catalog=cat_doc, audience="public")
    with pytest.raises(CatalogError, match="1000"):
        adapter.search({"limit": 50, "page": 21, "dataset": "stations"}, catalog=cat_doc, audience="public")
    with pytest.raises(CatalogError, match="not disclosed"):
        adapter.search({"filters": {"alias_hidden": ["x"]}, "dataset": "stations"}, catalog=cat_doc, audience="public")
    with pytest.raises(CatalogError, match="not disclosed"):
        adapter.search({"date_field": "hidden_date", "dataset": "stations"}, catalog=cat_doc, audience="public")
    assert len(seen) == before

    # Search translates sort='newest' -> 'recency', scalar source_id, omits null identifier, strips passage_url
    s_res = adapter.search(
        {"dataset": "stations", "query": "alpha", "identifier": None, "sort": "newest"},
        catalog=cat_doc,
        audience="public",
    )
    search_call = next(payload for u, payload in seen if u.endswith("/v1/search"))
    assert search_call["source_id"] == "archive-docs"
    assert "source_id" not in search_call["filters"]
    assert "identifier" not in search_call
    assert search_call["sort"] == "recency"
    assert s_res["results"][0]["snippet"]["redacted"] is True
    assert "passage_url" not in s_res["results"][0]
    assert "page_url" not in s_res["results"][0]

    # Facets send nested wire shape, restart on mid-run configVersion drift, preserve countsUnavailable
    f_res = adapter.facets({"query": "alpha", "limit": 80}, catalog=cat_doc, audience="public")
    facet_wires = [payload for u, payload in seen if u.endswith("/v1/facets")]
    assert facet_wires[0]["limit"] == 50
    assert "request" in facet_wires[0] and facet_wires[0]["request"]["source_id"] == "archive-docs"
    assert len([w for w in facet_wires if w.get("field") == "code"]) >= 2
    assert "alias_hidden" not in f_res["facets"]
    assert f_res["missingCounts"]["title"] is None
    assert f_res["countsUnavailableByField"]["title"] is True
    assert f_res["facetLabels"]["code"] == {"A1": "Alpha"}


def _round_three_catalog():
    return {
        "audience": "public",
        "datasets": [{"alias": "docs", "id": "urn:review:docs"}, {"alias": "other", "id": "urn:review:other"}],
        "selections": [{"authority": "publisher", "purpose": "one", "release": "r1"},
                       {"authority": "publisher", "purpose": "two", "release": "r2"}],
        "releases": [{"id": "r1", "members": ["v1"]}, {"id": "r2", "members": ["v2"]}],
        "versions": [{"id": "v1", "dataset": "docs"}, {"id": "v2", "dataset": "docs"}],
        "extensions": {
            "urn:ddk:search:source-map": {
                "primary": {"dataset": "docs", "allowSnippetFields": ["body"]},
                "sibling": "docs",
            },
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {"docs": {"properties": [
                    {"name": "part", "logicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
                    {"name": "secret_part", "primaryKey": True, "primaryKeyPosition": 2},
                    *({"name": name, "logicalType": "string"} for name in ("label", "shown_date")),
                    *({"name": name, "logicalType": "array", "items": {"name": "item", "logicalType": "string"}}
                      for name in ("place", "hidden_alias")),
                    *({"name": name} for name in ("data", "items", "weights")),
                ]}},
                "disclosedDefinitionPaths": {"docs": [
                    *([{"field": name}] for name in ("part", "label", "place", "shown_date", "hidden_alias", "weights")),
                    *([{"field": name}, {"each": True}] for name in ("place", "hidden_alias", "weights")),
                    [{"field": "data"}, {"field": "public"}],
                    [{"field": "items"}, {"each": True}, {"field": "public"}],
                ]},
            },
        },
    }


def test_serenedb_public_record_and_hit_disclose_exact_paths_roles_and_complete_key():
    cat = _round_three_catalog()
    calls = []
    values = {
        "part": "p", "secret_part": "s",
        "weights": [0.25, {"private": "hidden"}],
        "data": {"public": "leaf", "private": "hidden"},
        "items": [{"public": "element", "private": "hidden"}],
    }
    raw = {
        "source_id": "primary", "id": "primary:p:s", "member_key": "p:s", "record": values,
        "title": "Label", "url": "/private", "source_url": "/private", "publication_date": "private",
    }

    def transport(method, url, headers, body, timeout):
        from urllib.parse import parse_qs, urlsplit

        path = urlsplit(url).path
        calls.append(path)
        if path == "/v1/catalogs":
            data = wire_metadata({
                "configVersion": ("a" * 64),
                "preparedFields": {"title": "label", "url": "secret_url", "text": ["body"], "date_default": "hidden_alias"},
                "filterFields": [{"name": "region", "column": "place"}, {"name": "hidden_alias", "column": "secret"}],
                "dateFields": [{"name": "visible", "column": "shown_date"}, {"name": "hidden_alias", "column": "secret"}],
            })
        elif path == "/v1/record":
            assert parse_qs(urlsplit(url).query)["configVersion"] == ["a" * 64]
            data = {**raw, "configVersion": ("a" * 64), "values": values}
        else:
            assert path == "/v1/search"
            data = {"configVersion": ("a" * 64), "results": [
                {**raw, "source_id": source,
                 "facets": {"region": ["safe"], "hidden_alias": "secret"},
                 "dates": {"visible": "safe", "hidden_alias": "secret"},
                 "passage_url": "/passage", "page_url": "/page",
                 "snippet": {"field": "body", "text": "passage", "url": "/doc", "page_url": "/page",
                             "page_end_url": "/page-end"}}
                for source in ("primary", "sibling")
            ]}
        return 200, {}, json.dumps(data).encode()

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    with pytest.raises(CatalogError, match="multiple"):
        client.facets({}, catalog=cat)
    assert calls == []
    hits = client.search({"dataset": "docs"}, catalog=cat)["results"]
    assert calls == ["/v1/catalogs", "/v1/search"]
    for hit in hits:
        assert hit["title"] == "Label"
        assert hit["facets"] == {"region": ["safe"]}
        assert hit["dates"] == {"visible": "safe"}
        assert hit["locator"] == {"dataset": "docs", "versionId": None}
        assert not {"id", "member_key", "record", "url", "source_url", "publication_date"} & hit.keys()
    assert [hit["source_id"] for hit in hits] == ["primary"]
    assert hits[0]["snippet"] == {"field": "body", "text": "passage"}
    assert not {"page_url", "passage_url"} & hits[0].keys()

    record = client.record("primary:p:s", catalog=cat)
    expected = {
        "data": {"public": "leaf"}, "items": [{"public": "element"}],
        "weights": [parse_json(b"0.25")],
    }
    assert record["values"] == expected
    assert "record" not in record
    assert record["title"] == "Label"
    assert not {"id", "member_key", "url", "source_url", "publication_date"} & record.keys()
    assert "primaryKey" not in record["locator"]

    cat["extensions"].pop("urn:ddk:catalog:assembly")
    zero = client.record("primary:p:s", catalog=cat)
    assert zero["values"] == {} and "id" not in zero
    cat["extensions"].pop("urn:ddk:search:source-map")
    with pytest.raises(CatalogError, match="not mapped"):
        client.search({"dataset": "docs"}, catalog=cat)


@pytest.mark.parametrize("method", ["search", "facets"])
def test_serenedb_rechecks_predicates_after_409_and_preloads_on_cold_request(method):
    catalogs = 0
    posts = 0

    def transport(http_method, url, headers, body, timeout):
        nonlocal catalogs, posts
        if http_method == "GET":
            catalogs += 1
            return 200, {}, json.dumps(wire_metadata({
                "configVersion": str(catalogs).zfill(64),
                "filterFields": [{"name": "region", "column": "place" if catalogs == 1 else "hidden",
                                  "expansionColumn": "hidden"}],
                "dateFields": [{"name": "default", "column": "hidden"}],
                "preparedFields": {"identifiers": "hidden", "date_default": "default"},
            })).encode()
        posts += 1
        return 409, {}, b'{"error":"stale"}'

    cat = _round_three_catalog()
    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    for predicate in ({"include_descendants": ["region"]}, {"date_from": "2026-01-01"},
                      {"date_to": "2026-01-01"}, {"identifier": "private-id"}):
        with pytest.raises(CatalogError, match="not disclosed"):
            getattr(client, method)({"dataset": "docs", **predicate}, catalog=cat)
    assert catalogs == 1 and posts == 0
    with pytest.raises(CatalogError, match="not disclosed"):
        getattr(client, method)({"dataset": "docs", "field": "region", "filters": {"region": ["R"]}}, catalog=cat)
    assert catalogs == 2 and posts == 1


def test_serenedb_date_facets_precede_filter_aliases_and_recompute_within_budget(monkeypatch):
    now = 0
    catalogs = 0
    calls = []
    monkeypatch.setattr("ddk.serenedb.time.monotonic", lambda: now)

    def transport(method, url, headers, body, timeout):
        nonlocal now, catalogs
        if url.endswith("/v1/catalogs"):
            calls.append(("catalogs", timeout))
            now += 1
            catalogs += 1
            data = wire_metadata({
                "configVersion": str(catalogs).zfill(64),
                "filterFields": [{"name": f"field-{i}", "column": "place"} for i in range(20)],
                "dateFields": [{"name": "field-0", "column": "shown_date" if catalogs == 1 else "private"}],
            })
        else:
            wire = json.loads(body)
            if "fields" in wire:
                calls.append(("batch", timeout))
                now += 0.1
                data = {
                    "configVersion": "2".zfill(64),
                    "facets": {f: {"values": [{"value": "R"}], "missingCount": 0, "hasMore": False} for f in wire["fields"]},
                }
            else:
                calls.append((wire["field"], timeout))
                now += 0.1
                data = {"configVersion": "2".zfill(64), "values": [{"value": "R"}]}
        return 200, {}, json.dumps(data).encode()

    client = SereneDbSearchAdapter(SereneDbConfig(base_url="https://search.example", timeout_seconds=8), http_transport=transport)
    cat = _round_three_catalog()
    with pytest.raises(CatalogError, match="not disclosed"):
        client.facets({"dataset": "docs", "field": "field-0"}, catalog=cat)
    assert [field for field, _ in calls] == ["catalogs", "field-0", "catalogs"]
    assert [timeout for _, timeout in calls] == pytest.approx([8, 7, 6.9])

    auto = client.facets({"dataset": "docs"}, catalog=cat)["facets"]
    assert list(auto) == [f"field-{i}" for i in range(1, 17)]
    assert auto["field-16"] == [{"value": "R"}]


def test_public_writer_omits_partial_native_key_and_citation_links():
    from round_four_fixture import ASSEMBLY, ID, SOURCE_MAP, WIRE_REVISION, native_hit, public_catalog

    catalog = public_catalog()
    definition = catalog["extensions"][ASSEMBLY]["datasetDefinitions"]["observations"]
    assert not catalog["identities"]
    assert [f["name"] for f in definition["properties"]] == ["id", "note"]
    assert all("primaryKey" not in field for field in definition["properties"])
    catalog["extensions"][SOURCE_MAP] = {"archive_": {"dataset": "observations", "keyFields": ["id", "station_code"], "directTextFields": ["note"]},
                                      "sibling": "observations", " archive": "observations"}
    native = native_hit()

    def transport(method, url, headers, body, timeout):
        if url.endswith("/v1/catalogs"):
            value = wire_metadata({"preparedFields": {"url": "source_url", "text": ["note"]}})
        elif url.endswith("/v1/search"):
            assert json.loads(body)["source_id"] == "archive_"
            value = {"results": [native, {**native, "source_id": "sibling"}]}
        else:
            value = {**native, "record": {"id": 12, "station_code": "private-station", "note": "Public note"}}
        return 200, {}, json.dumps({**value, "configVersion": WIRE_REVISION}).encode()

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    result = client.search({"dataset": "observations"}, catalog=catalog)["results"]
    assert len(result) == 1
    hit = result[0]
    assert hit["snippet"] == {
        "field": "note", "text": "Public note", "spans": [{"start": 0, "end": 6}],
    }
    forbidden = {"id", "member_key", "record", "source_url", "url", "page_url", "passage_url", "listed_on"}
    for item in (hit, client.record(ID, catalog=catalog)):
        assert item["locator"] == {"dataset": "observations", "versionId": None}
        assert not forbidden & item.keys()
    with pytest.raises(CatalogError) as error:
        client.search({"filters": {"source_id": ["archive"]}}, catalog=catalog)
    assert error.value.code == "CATALOG-DATASET-UNKNOWN"
    with pytest.raises(CatalogError, match="undisclosed dataset"):
        client.record("archive:12:private-station", catalog=catalog)


def test_serenedb_exact_wire_roles_and_key_precedence():
    from ddk.serenedb import decode_member_key

    cat = _round_three_catalog()
    asm = cat["extensions"]["urn:ddk:catalog:assembly"]
    asm["datasetDefinitions"]["docs"]["customProperties"] = [
        {"vendor": "ddk", "property": "rowIdentity", "value": ["label", "part"]},
    ]
    cat["extensions"]["urn:ddk:search:source-map"]["primary"]["keyFields"] = ["label", "part"]
    posts = []
    default_date = "shown_date"

    def transport(method, url, headers, body, timeout):
        if url.endswith("/v1/catalogs"):
            payload = wire_metadata({
                "filterFields": [{"name": "exposed", "column": "hidden_alias"},
                                 {"name": "hidden_alias", "column": "private", "expansionColumn": "private_expansion"}],
                "dateFields": [{"name": "released", "column": "shown_date"},
                               {"name": "shown_date", "column": "private_date"}],
                "preparedFields": {"date_default": default_date, "url": "label", "text": ["body"]},
            })
        else:
            posts.append(json.loads(body))
            payload = {"results": [{
                "source_id": "primary", "member_key": "label:part", "id": "primary:label:part",
                "source_url": "https://example.com/file.pdf", "passage_url": "/passage?id=primary%3Alabel%3Apart",
                "snippet": {"field": "body", "text": "visible", "url": "https://example.com/file.pdf#page=2&secret=1", "page": 2},
                "facets": {"exposed": ["yes"], "hidden_alias": ["private"]},
                "dates": {"released": "2026-01-01", "shown_date": "private"},
            }]}
        return 200, {}, json.dumps({**payload, "configVersion": ("a" * 64)}).encode()

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    for req in (
        {"filters": {"hidden_alias": ["private"]}}, {"missing_filters": ["hidden_alias"]},
        {"include_descendants": ["hidden_alias"]}, {"date_field": "shown_date"},
        {"sort": "newest"}, {"sort": "recency"}, {"filters": {"place": ["backing-only"]}},
    ):
        with pytest.raises(CatalogError, match="not disclosed"):
            client.search({"dataset": "docs", **req}, catalog=cat)
    with pytest.raises(CatalogError) as refusal:
        client.facets({"dataset": "docs", "field": "hidden_alias"}, catalog=cat)
    assert refusal.value.code == "CATALOG-SEARCH-ARGUMENTS"
    assert not posts
    hit = client.search({"dataset": "docs", "sort": "newest", "date_field": "released"}, catalog=cat)["results"][0]
    assert hit["locator"]["primaryKey"] == {"label": "label", "part": "part"}
    assert hit["facets"] == {"exposed": ["yes"]}
    assert hit["dates"] == {"released": "2026-01-01"}
    assert "passage_url" not in hit
    assert hit["snippet"] == {"field": "body", "text": "visible"}
    assert posts[0]["sort"] == "recency"
    assert decode_member_key("a:b:c", [("label", None), ("part", None)]) == {"member_key": "a:b:c"}
    assert decode_member_key("a", [("label", None), ("part", None)]) == {"member_key": "a"}


@pytest.mark.parametrize("operation", ["search", "facets", "record"])
def test_serenedb_unusable_metadata_is_never_admitted(operation):
    valid = wire_metadata()
    without_key = {key: value for key, value in valid["preparedFields"].items() if key != "key"}
    bodies = [b'{"configVersion":', b"[]", b"{}"] + [
        json.dumps(item).encode() for item in (
            {**valid, "configVersion": "A" * 64},
            {**valid, "configVersion": "a" * 63},
            {**valid, "filterFields": [{"name": "label"}]},
            {**valid, "filterFields": [1]},
            {k: v for k, v in valid.items() if k != "filterFields"},
            {**valid, "dateFields": None},
            {k: v for k, v in valid.items() if k != "preparedFields"},
            {**valid, "preparedFields": without_key},
            {**valid, "preparedFields": {**valid["preparedFields"], "key": "station_code"}},
            {**valid, "preparedFields": {**valid["preparedFields"], "date_default": "unknown_field"}},
            {**valid, "preparedFields": {**valid["preparedFields"], "url": 1}},
        )
    ]
    responses = iter(bodies)
    seen = []

    def transport(method, url, headers, body, timeout):
        seen.append(url)
        assert url.endswith("/v1/catalogs")
        return 200, {}, next(responses)

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    arg = "primary:p" if operation == "record" else {"dataset": "docs"}
    for _ in bodies:
        with pytest.raises(CatalogError) as error:
            getattr(client, operation)(arg, catalog=_round_three_catalog())
        assert error.value.code == "CATALOG-SEARCH-UNAVAILABLE"
    assert len(seen) == len(bodies)


@pytest.mark.parametrize("operation", ["search", "facets", "record"])
@pytest.mark.parametrize("status", [200, 409])
def test_serenedb_terminal_revision_conflict(operation, status):
    posts = []

    def transport(method, url, headers, body, timeout):
        if url.endswith("/v1/catalogs"):
            data = wire_metadata({"configVersion": ("a" * 64), "filterFields": [{"name": "region", "column": "place"}]})
            return 200, {}, json.dumps(data).encode()
        posts.append(url)
        return status, {}, json.dumps({"configVersion": "b" * 64}).encode()

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    arg = "primary:p" if operation == "record" else {"dataset": "docs", "field": "region"}
    with pytest.raises(CatalogError) as error:
        getattr(client, operation)(arg, catalog=_round_three_catalog())
    assert error.value.code == "CATALOG-SEARCH-CONFLICT"
    assert len(posts) == (1 if operation == "record" else 2)


def test_serenedb_caps_origin_read_before_json_parsing(monkeypatch):
    from ddk.serenedb import MAX_RESPONSE_BYTES

    class Response:
        status = 200
        headers = {}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def read(self, maximum):
            assert maximum == MAX_RESPONSE_BYTES + 1
            return b"x" * maximum

    monkeypatch.setattr("urllib.request.OpenerDirector.open", lambda *args, **kwargs: Response())
    with pytest.raises(CatalogError, match="byte budget"):
        SereneDbSearchAdapter("https://search.example").catalogs()


@pytest.mark.parametrize("grant_key,grant_url,sidecar", [
    (False, True, False), (True, False, False), (True, True, True), (True, True, False),
])
def test_public_search_keeps_granted_identity_and_url_without_page_metadata(grant_key, grant_url, sidecar):
    from round_four_fixture import ASSEMBLY, SOURCE_MAP, native_hit, public_catalog

    catalog = public_catalog(grant_key=grant_key, grant_url=grant_url)
    catalog["extensions"][SOURCE_MAP] = {"archive_": {
        "dataset": "observations", "keyFields": ["id", "station_code"], "directTextFields": ["note"],
    }}
    definition = catalog["extensions"][ASSEMBLY]["datasetDefinitions"]["observations"]
    assert not definition.get("customProperties")
    assert not any("primaryKey" in prop for prop in definition["properties"])
    assert bool(catalog["identities"]) == grant_key
    raw = native_hit(pdf_url="https://documents.example/sidecar.pdf") if sidecar else native_hit()

    def transport(_method, url, _headers, _body, _timeout):
        data = wire_metadata({"preparedFields": {"text": ["note"], "url": "source_url"}})
        if url.endswith("/v1/search"):
            data = {"configVersion": data["configVersion"], "results": [raw]}
        return 200, {}, json.dumps(data).encode()

    hit = SereneDbSearchAdapter("https://search.example", http_transport=transport).search({}, catalog=catalog)["results"][0]
    assert hit["snippet"]["text"] == "Public note"
    assert "listed_on" not in hit
    assert ("id" in hit) == grant_key
    assert ("source_url" in hit) == grant_url
    assert hit["locator"].get("primaryKey") == ({"id": 12, "station_code": "private-station"} if grant_key else None)
    withheld = {"score", "page", "page_end", "page_url", "page_end_url", "passage_url"}
    assert not withheld & hit.keys()
    assert not (withheld | {"url"}) & hit["snippet"].keys()


def test_search_key_and_corpus_snippet_require_source_evidence():
    from round_four_fixture import ASSEMBLY, SOURCE_MAP, native_hit, public_catalog

    catalog = public_catalog(grant_url=True, grant_key=True)
    assembly = catalog["extensions"][ASSEMBLY]
    props = assembly["datasetDefinitions"]["observations"]["properties"]
    props.extend({"name": name, "logicalType": "string"} for name in ("member_key", "body", "private_note"))
    paths = assembly["disclosedDefinitionPaths"]["observations"]
    paths.append([{"field": "body"}])
    raw = native_hit()
    raw["snippet"]["field"] = "body"
    native_key = "member_key"

    def transport(_method, url, _headers, _body, _timeout):
        data = wire_metadata({"preparedFields": {"key": native_key, "url": "source_url", "date_default": None}})
        if url.endswith("/v1/search"):
            data = {"configVersion": data["configVersion"], "results": [raw]}
        return 200, {}, json.dumps(data).encode()

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    target = {"dataset": "observations"}
    catalog["extensions"][SOURCE_MAP] = {"archive_": target}
    hit = lambda: client.search({}, catalog=catalog)["results"][0]
    assert "member_key" not in hit()
    assert hit()["snippet"]["redacted"]
    paths.append([{"field": "member_key"}])
    assert "primaryKey" not in hit()["locator"]
    target["snippetSourceFields"] = {"body": ["body", "private_note"]}
    assert hit()["snippet"]["redacted"]
    paths.append([{"field": "private_note"}])
    assert hit()["snippet"]["text"] == "Public note"
    target["keyFields"] = ["id", "station_code"]
    assert "member_key" not in hit()
    native_key = "station_code"
    with pytest.raises(CatalogError, match="unusable metadata"):
        client.catalogs()


def test_record_projects_values_and_uses_returned_canonical_identity():
    from round_four_fixture import SOURCE_MAP, public_catalog

    catalog = public_catalog(grant_key=True)
    catalog["extensions"][SOURCE_MAP] = {"archive_": {
        "dataset": "observations", "keyFields": ["id", "station_code"], "directTextFields": ["note"],
    }}
    record = {"source_id": "archive_", "id": "archive_:17:canonical", "member_key": "17:canonical",
              "record": {"id": 17, "note": "public"}}

    def transport(_method, url, _headers, _body, _timeout):
        data = wire_metadata() if url.endswith("/v1/catalogs") else {**record, "configVersion": "a" * 64}
        return 200, {}, json.dumps(data).encode()

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    assert client.record("archive_:old", catalog=catalog)["locator"]["primaryKey"] == {
        "id": 17, "station_code": "canonical",
    }
    record["source_id"] = "sibling"
    with pytest.raises(CatalogError, match="invalid record identity"):
        client.record("archive_:old", catalog=catalog)


@pytest.mark.parametrize("sort", [["newest"], 7, {}, False, "unknown", ""])
def test_search_refuses_non_enum_sort_before_transport(sort):
    def transport(*_):
        raise AssertionError("Invalid sorts must not reach the transport.")

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    with pytest.raises(CatalogError) as error:
        client.search({"sort": sort}, catalog=_round_three_catalog())
    assert error.value.code == "CATALOG-SEARCH-ARGUMENTS"


def test_search_requires_a_declared_default_date_for_predicates_and_display():
    def transport(_method, url, _headers, _body, _timeout):
        if url.endswith("/v1/catalogs"):
            data = wire_metadata({"dateFields": [{"name": "publication_date", "column": "shown_date"}]})
        else:
            data = {"configVersion": "a" * 64, "results": [{"source_id": "primary", "publication_date": "2000-01-01"}]}
        return 200, {}, json.dumps(data).encode()

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    catalog = _round_three_catalog()
    for args in ({"date_from": "2000-01-01"}, {"date_to": "2000-01-01"}, {"sort": "newest"}):
        with pytest.raises(CatalogError, match="Default date field"):
            client.search({"dataset": "docs", **args}, catalog=catalog)
    hit = client.search({"dataset": "docs", "sort": None}, catalog=catalog)["results"][0]
    assert "publication_date" not in hit


def test_compiler_refuses_a_physical_member_key_that_differs_from_declared_identity():
    from ddk.serenedb import compile_serenedb_index_sql

    schema = {"properties": [
        {"name": "link_key", "logicalType": "string", "primaryKey": True},
        {"name": "member_key", "logicalType": "string"},
        {"name": "body", "logicalType": "string"},
    ]}
    with pytest.raises(CatalogError) as error:
        compile_serenedb_index_sql("detail", schema, input_source={"table": "main.public.detail"})
    assert error.value.code == "CATALOG-SERENEDB-KEY"


def test_search_policy_uses_positive_key_and_indexed_field_provenance():
    from ddk.serenedb_policy import (
        _build_catalog_maps,
        resolve_effective_search_sources,
        resolve_key_disclosure,
        sanitize_search_hit,
        sanitize_search_record,
        validate_catalog_metadata,
        validate_predicates_against_allowed,
    )
    from round_four_fixture import ASSEMBLY, public_catalog

    catalog = public_catalog(grant_key=True, physical_key=True)
    assert any(item["kind"] == "key" for item in catalog["identities"])
    assert all(field["name"] != "member_key" for field in catalog["extensions"][ASSEMBLY]
               ["datasetDefinitions"]["observations"]["properties"])
    evidence = _build_catalog_maps(catalog, "public")["key_evidence"]["observations"]
    target = {"dataset": "observations"}
    assert not resolve_key_disclosure(evidence, target, {"id", "station_code"}, "member_key")[0]
    for fields in (["id"], ["station_code", "id"], ["unknown"]):
        assert not resolve_key_disclosure(evidence, {**target, "keyFields": fields}, {"id", "station_code"}, "member_key")[0]
    assert resolve_key_disclosure(
        evidence, {**target, "keyFields": ["id", "station_code"]}, {"id", "station_code"}, "member_key",
    )[0]
    assert resolve_key_disclosure(evidence, target, None, None)[1] == [("id", "integer"), ("station_code", "string")]
    assert resolve_effective_search_sources(catalog, "public") == ({}, False)
    assert list(resolve_effective_search_sources(catalog, "local")[0]) == ["observations"]

    meta = validate_catalog_metadata(200, wire_metadata({
        "preparedFields": {"title": "title", "url": "source_url", "text": ["body", "later"]},
        "dateFields": [{"name": "document_date", "column": "document_date"}],
    }))
    columns = {"id", "title", "body", "source_url", "document_date", "count"}
    target.update(allowSnippetFields=["body"], snippetSourceFields={"body": ["body", "private_note"], "title": ["private_heading"]},
                  directTextFields=["later"])
    record = {"source_id": "docs", "id": "docs:secret", "member_key": "secret",
              "title": "Private heading",
              "record": {"id": "business", "title": "Private heading", "body": "Combined secret", "count": 9007199254740993},
              "values": {"title": "Private heading", "body": "Also combined"}}
    paths = [[{"field": field}] for field in columns]
    for disclosed in (True, False):
        snippet = {"title": "Private heading", "display_truncated": True, "snippet": {"field": "body", "text": "Combined secret"}}
        hit = sanitize_search_hit(snippet, columns, target, disclosed, None, meta)
        assert hit["snippet"]["redacted"] and "title" not in hit and "display_truncated" not in hit
        first_only = {**target, "snippetSourceFields": {"body": ["body"], "title": ["private_heading"]}}
        assert sanitize_search_hit(snippet, columns, first_only, disclosed, None, meta)["snippet"]["redacted"]
        projected = sanitize_search_record(record, "docs", "secret", columns, paths, target, disclosed, [], None, meta)
        assert projected["record" if disclosed else "values"] == {"id": "business", "count": 9007199254740993}
        assert "body" not in projected["values"]
        assert "title" not in projected and "title" not in projected["values"]
        assert ("id" in projected) == disclosed
    body = {"snippet": {"field": "body", "text": "Body"}}
    publisher_body = {"allowSnippetFields": ["body"], "snippetSourceFields": {"title": ["private_heading"]}}
    assert sanitize_search_hit(body, columns, publisher_body, True, None, meta)["snippet"]["redacted"]
    assert sanitize_search_hit(
        body, columns | {"private_heading", "later"}, {**publisher_body, "directTextFields": ["later"]}, True, None, meta,
    )["snippet"] == body["snippet"]

    source = "https://example.com/file.pdf?q=open"
    title = {"title": "Title", "url": source, "display_truncated": False, "source_url": source, "snippet": {"field": "title", "text": "Title", "url": source + "#page=2&secret=1", "page": 2}}
    mapped = {**target, "sourceUrlField": "body_url"}
    assert "url" not in sanitize_search_hit(title, columns, mapped, True, None, meta)
    assert "source_url" not in sanitize_search_hit(title, columns, mapped, True, None, meta)
    assert "display_truncated" not in sanitize_search_hit(title, columns | {"private_heading"}, mapped, True, None, meta)
    disclosed_url_hit = sanitize_search_hit(title, {"body_url"}, mapped, True, None, meta)
    assert disclosed_url_hit["url"] == source
    assert disclosed_url_hit["source_url"] == source
    assert sanitize_search_hit(title, columns, {**target, "sourceUrlField": None}, True, None, meta)["url"] == source
    assert sanitize_search_hit(title, columns | {"private_heading", "body_url"}, mapped, True, None, meta)["display_truncated"] is False
    url_record = {
        **record,
        "url": source,
        "source_url": source,
        "record": {**record["record"], "source_url": source},
        "values": {**record["values"], "source_url": source},
    }
    for disclosed in (True, False):
        redacted_rec = sanitize_search_record(url_record, "docs", "secret", columns, paths, mapped, disclosed, [], None, meta)
        assert "url" not in redacted_rec and "source_url" not in redacted_rec
        assert "source_url" not in redacted_rec.get("record", {})
        assert "source_url" not in redacted_rec.get("values", {})
        allowed_rec = sanitize_search_record(
            url_record, "docs", "secret", columns | {"body_url"}, paths, mapped, disclosed, [], None, meta,
        )
        assert allowed_rec["url"] == source and allowed_rec["source_url"] == source
        assert allowed_rec["record" if disclosed else "values"]["source_url"] == source
        if disclosed:
            assert allowed_rec["values"]["source_url"] == source
    assert sanitize_search_hit(title, columns | {"private_note", "private_heading", "later"}, target, True, None, meta)["snippet"] == {
        "field": "title", "text": "Title",
    }
    assert sanitize_search_hit(title, columns | {"private_heading"}, target, True, None, meta)["display_truncated"] is False
    assert "display_truncated" not in sanitize_search_hit(
        title, (columns | {"private_heading"}) - {"source_url"}, target, True, None, meta,
    )
    request = {"sort": "relevance", "date_field": "document_date", "date_from": "2026-01-01"}
    validate_predicates_against_allowed(request, columns, meta)
    validate_predicates_against_allowed({**request, "sort": "recency"}, columns, meta)
    with pytest.raises(CatalogError, match="Default date field"):
        validate_predicates_against_allowed({"sort": "recency"}, columns, meta)


def test_search_facets_and_dates_require_whole_backing_columns():
    catalog = _round_three_catalog()
    assembly = catalog["extensions"]["urn:ddk:catalog:assembly"]
    props = assembly["datasetDefinitions"]["docs"]["properties"]
    props.extend([
        {"name": "tags", "logicalType": "array", "items": {"name": "item", "logicalType": "string"}},
        {"name": "expansion", "logicalType": "array", "items": {"name": "item", "logicalType": "string"}},
        {"name": "office", "logicalType": "string"},
        {"name": "dates", "logicalType": "array", "items": {"name": "item", "logicalType": "date"}},
    ])
    grants = assembly["disclosedDefinitionPaths"]["docs"]
    grants.extend([[{"field": "tags"}], [{"field": "dates"}], [{"field": "expansion"}], [{"field": "office"}]])

    def transport(_method, url, _headers, body, _timeout):
        data = wire_metadata({
            "filterFields": [
                {"name": "tags", "column": "tags", "expansionColumn": "expansion"},
                {"name": "office", "column": "office"},
            ],
            "dateFields": [{"name": "dates", "column": "dates"}],
        })
        if url.endswith("/v1/search"):
            data = {"configVersion": data["configVersion"], "results": [
                {"source_id": "primary", "facets": {"tags": ["one"], "office": ["SENATE"]}, "dates": {"dates": "2026-01-01"}},
            ]}
        if url.endswith("/v1/facets"):
            req_field = json.loads(body)["field"]
            assert req_field in ("tags", "office")
            data = {"configVersion": data["configVersion"], "values": [{"value": "one"}]}
        return 200, {}, json.dumps(data).encode()

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    hit = client.search({"dataset": "docs"}, catalog=catalog)["results"][0]
    # Array column without {each: True} is stripped while whole-column scalar 'office' survives
    assert hit["facets"] == {"office": ["SENATE"]}
    assert hit["dates"] == {"dates": "2026-01-01"}
    assert client.facets({"dataset": "docs", "field": "office"}, catalog=catalog)["facets"] == {"office": [{"value": "one"}]}
    with pytest.raises(CatalogError, match="not disclosed"):
        client.facets({"dataset": "docs", "field": "tags"}, catalog=catalog)
    with pytest.raises(CatalogError, match="not disclosed"):
        client.search({"dataset": "docs", "filters": {"tags": ["one"]}}, catalog=catalog)
    for method in (client.search, client.facets):
        for filters in ("bad", [], None):
            with pytest.raises(CatalogError, match="filters must be an object"):
                method({"dataset": "docs", "filters": filters}, catalog=catalog)
    grants.append([{"field": "tags"}, {"each": True}])
    with pytest.raises(CatalogError, match="not disclosed"):
        client.search({"dataset": "docs", "include_descendants": ["tags"]}, catalog=catalog)
    hit = client.search({"dataset": "docs"}, catalog=catalog)["results"][0]
    assert hit["facets"] == {"tags": ["one"], "office": ["SENATE"]}
    assert hit["dates"] == {"dates": "2026-01-01"}
    assert client.facets({"dataset": "docs", "field": "tags"}, catalog=catalog)["facets"] == {"tags": [{"value": "one"}]}


def test_public_sql_checks_physical_types_before_forwarding_columns(tmp_path, monkeypatch):
    from round_four_fixture import ASSEMBLY, public_catalog, write_catalog
    from ddk.catalog_query import execute_catalog_sql

    monkeypatch.setattr("ddk.catalog_query._can_use_owner_worker", lambda *_: True)
    monkeypatch.setattr("ddk.catalog_query._get_owner_worker", lambda *_: pytest.fail("Withheld input reached DocSpec"))

    parquet = tmp_path / "observations.parquet"
    pq.write_table(pa.table({"id": [1], "note": [["hidden element"]]}), parquet)
    catalog = public_catalog(parquet=parquet)
    definition = catalog["extensions"][ASSEMBLY]["datasetDefinitions"]["observations"]
    assert next(field for field in definition["properties"] if field["name"] == "note")["logicalType"] == "string"
    directory = tmp_path / "public"
    write_catalog(directory, catalog, permitted_roots=(tmp_path,))
    with pytest.raises(CatalogError) as refusal:
        execute_catalog_sql(
            directory, expected_lock_sha256=sha256((directory / "catalog.lock.json").read_bytes()).hexdigest(),
            bindings={"observations": catalog["versions"][0]["id"]},
            sql="SELECT note FROM observations", columns_by_binding={"observations": ["note"]},
            adapter=object(), scratch=tmp_path, permitted_roots=(tmp_path,), audience="public",
        )
    assert refusal.value.code == "CATALOG-DISCLOSURE-WITHHELD"


def test_compiler_and_local_resolver_refuse_native_source_id_collision():
    from ddk.serenedb import serenedb_catalog_document
    from ddk.serenedb_policy import resolve_effective_search_sources

    catalog = {"audience": "local", "datasets": [
        {"alias": "a/b", "id": "urn:test:dataset:slash"},
        {"alias": "a--b", "id": "urn:test:dataset:double-dash"},
    ]}
    for resolve in (serenedb_catalog_document, lambda value: resolve_effective_search_sources(value, "local")):
        with pytest.raises(CatalogError, match="Conflicting search source mapping 'a--b'"):
            resolve(catalog)


def test_explicit_at_delimited_engine_identity_and_source_url_field():
    from ddk.serenedb_policy import parse_search_source_target, resolve_key_disclosure

    fields = [("document_number", "string"), ("publication_date", "date")]
    assert decode_member_key("2026-24227@2026-11-30", fields, "at") == {
        "document_number": "2026-24227", "publication_date": "2026-11-30",
    }
    assert decode_member_key("a@b@c", fields, "at") == {"member_key": "a@b@c"}

    # Parse validation accepts keyEncoding="at" and non-blank sourceUrlField, and rejects blank/invalid values.
    parsed = parse_search_source_target({
        "dataset": "federal-register-document-bodies",
        "keyFields": ["document_number", "publication_date"],
        "keyEncoding": "at",
        "sourceUrlField": " body_url ",
        "snippetSourceFields": {"body": ["body_text"]},
    })
    assert parsed is not None
    assert parse_search_source_target({"dataset": "docs", "sourceUrlField": "   "}) is None
    assert parse_search_source_target({"dataset": "docs", "sourceUrlField": 42}) is None
    assert parse_search_source_target({"dataset": "docs", "keyEncoding": "slash"}) is None

    # Compound key disclosure admits keyEncoding="at" when all keyFields are disclosed, and redacts when withheld.
    evidence = (
        ["document_number", "publication_date"],
        [["document_number", "publication_date"]],
        {"document_number": "string", "publication_date": "date", "body_url": "string", "body_text": "string"},
        set(),
    )
    target = {
        "dataset": "federal-register-document-bodies",
        "keyFields": ["document_number", "publication_date"],
        "keyEncoding": "at",
        "sourceUrlField": "body_url",
        "snippetSourceFields": {"body": ["body_text"]},
    }
    pk_ok, pk_fields, withheld = resolve_key_disclosure(
        evidence, target, {"document_number", "publication_date", "body_url"}, "member_key",
    )
    assert pk_ok is True
    assert pk_fields == [("document_number", "string"), ("publication_date", "date")]
    assert withheld == []
    pk_blocked, _, withheld_blocked = resolve_key_disclosure(
        evidence, target, {"document_number"}, "member_key",
    )
    assert pk_blocked is False
    assert set(withheld_blocked) == {"document_number", "publication_date"}

    # End-to-end public search emits decoded @-delimited compound locator and respects sourceUrlField grants.
    catalog = {
        "specVersion": "0.1",
        "kind": "catalog",
        "id": "urn:ddk:catalog:fr-bodies",
        "audience": "public",
        "datasets": [{"id": "urn:ddk:dataset:fr-bodies", "alias": "federal-register-document-bodies"}],
        "identities": [{
            "dataset": "federal-register-document-bodies",
            "kind": "key",
            "fields": [
                {"virtual": False, "path": [{"field": "document_number"}]},
                {"virtual": False, "path": [{"field": "publication_date"}]},
            ],
        }],
        "extensions": {
            "urn:ddk:search:source-map": {"federal_register_bodies": target},
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {
                    "federal-register-document-bodies": {
                        "name": "federal-register-document-bodies",
                        "properties": [
                            {"name": "document_number", "logicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
                            {"name": "publication_date", "logicalType": "date", "primaryKey": True, "primaryKeyPosition": 2},
                            {"name": "body_url", "logicalType": "string"},
                            {"name": "body_text", "logicalType": "string"},
                        ],
                    },
                },
                "disclosedDefinitionPaths": {
                    "federal-register-document-bodies": [
                        [{"field": "document_number"}],
                        [{"field": "publication_date"}],
                        [{"field": "body_url"}],
                        [{"field": "body_text"}],
                    ],
                },
            },
        },
    }
    doc_url = "https://www.federalregister.gov/documents/full_text/xml/2026/11/30/2026-24227.xml"

    def transport(_method, url, _headers, _body, _timeout):
        meta = wire_metadata({
            "preparedFields": {"title": None, "url": "source_url", "text": ["body"], "date_default": None},
            "dateFields": [],
        })
        if url.endswith("/v1/catalogs"):
            return 200, {}, json.dumps(meta).encode()
        return 200, {}, json.dumps({
            "configVersion": meta["configVersion"],
            "results": [{
                "id": "federal_register_bodies:2026-24227@2026-11-30",
                "source_id": "federal_register_bodies",
                "member_key": "2026-24227@2026-11-30",
                "source_url": doc_url,
                "url": doc_url,
                "snippet": {"field": "body", "text": "classification and other compliance pathways"},
            }],
        }).encode()

    client = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    hit = client.search({"query": "compliance pathways"}, catalog=catalog, audience="public")["results"][0]
    assert hit["locator"]["primaryKey"] == {
        "document_number": "2026-24227", "publication_date": "2026-11-30",
    }
    assert hit["source_url"] == doc_url
    assert hit["url"] == doc_url
    assert hit["snippet"] == {"field": "body", "text": "classification and other compliance pathways"}

    # Withholding body_url redacts source_url/url even when source_url is not listed or preparedFields.url differs.
    catalog["extensions"]["urn:ddk:catalog:assembly"]["disclosedDefinitionPaths"]["federal-register-document-bodies"] = [
        [{"field": "document_number"}],
        [{"field": "publication_date"}],
        [{"field": "body_text"}],
    ]
    redacted_hit = client.search({"query": "compliance pathways"}, catalog=catalog, audience="public")["results"][0]
    assert "source_url" not in redacted_hit
    assert "url" not in redacted_hit
    assert redacted_hit["locator"]["primaryKey"] == {
        "document_number": "2026-24227", "publication_date": "2026-11-30",
    }


def test_per_source_search_collection_override_without_catalog_default_and_conflict():
    from urllib.parse import parse_qs, urlsplit
    from ddk.serenedb_policy import parse_search_source_target

    assert parse_search_source_target({"dataset": "fcc-filings", "searchCollection": "fcc_filings"}) is not None
    assert parse_search_source_target({"dataset": "fcc-filings", "searchCollection": "all"}) is None
    assert parse_search_source_target({"dataset": "fcc-filings", "searchCollection": "default"}) is None

    # Catalog omits top-level searchCollection; single source overrides to 'fcc_filings'
    cv = "e" * 64
    seen_cols: list[str] = []

    def transport(_method, url, _headers, body, _timeout):
        parts = urlsplit(url)
        qs = parse_qs(parts.query)
        if parts.path == "/v1/catalogs":
            col = (qs.get("collection") or ["__default__"])[0]
            seen_cols.append(f"catalogs:{col}")
            return 200, {}, json.dumps(wire_metadata({
                "collection": col,
                "configVersion": cv,
                "preparedFields": {"title": "title", "url": None, "text": ["body_text"], "date_default": None},
            })).encode()
        if parts.path == "/v1/search":
            wire = json.loads(body)
            seen_cols.append(f"search:{wire.get('collection')}")
            return 200, {}, json.dumps({
                "collection": wire.get("collection"),
                "configVersion": cv,
                "request": wire,
                "results": [{
                    "collection": "fcc_filings",
                    "id": "fcc_filings:row-1",
                    "source_id": "fcc_filings",
                    "member_key": "row-1",
                    "title": "Filing One",
                }],
            }).encode()
        if parts.path == "/v1/record":
            col = (qs.get("collection") or [""])[0]
            seen_cols.append(f"record:{col}")
            return 200, {}, json.dumps({
                "configVersion": cv,
                "id": "fcc_filings:row-1",
                "source_id": "fcc_filings",
                "member_key": "row-1",
                "record": {"filing_id": "row-1", "title": "Filing One", "secret": "NO"},
            }).encode()
        raise AssertionError(url)

    catalog = {
        "specVersion": "0.1",
        "kind": "catalog",
        "id": "urn:ddk:catalog:fcc-only",
        "audience": "public",
        "datasets": [{"id": "urn:ddk:dataset:fcc-filings", "alias": "fcc-filings"}],
        "identities": [],
        "extensions": {
            "urn:ddk:search:source-map": {
                "fcc_filings": {
                    "dataset": "fcc-filings",
                    "searchCollection": "fcc_filings",
                    "keyFields": ["filing_id"],
                    "keyEncoding": "raw",
                    "directTextFields": ["body_text"],
                },
            },
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {
                    "fcc-filings": {
                        "name": "fcc-filings",
                        "properties": [
                            {"name": "filing_id", "logicalType": "string"},
                            {"name": "title", "logicalType": "string"},
                            {"name": "body_text", "logicalType": "string"},
                            {"name": "secret", "logicalType": "string"},
                        ],
                    },
                },
                "disclosedDefinitionPaths": {
                    "fcc-filings": [[{"field": "filing_id"}], [{"field": "title"}], [{"field": "body_text"}]],
                },
            },
        },
    }

    adapter = SereneDbSearchAdapter("https://search.example", http_transport=transport)
    out = adapter.search({"query": "spectrum"}, catalog=catalog, audience="public")
    rec = adapter.record("fcc_filings:row-1", catalog=catalog, audience="public")
    assert seen_cols == ["catalogs:fcc_filings", "search:fcc_filings", "record:fcc_filings"]
    assert out["results"][0]["locator"]["primaryKey"] == {"filing_id": "row-1"}
    assert "secret" not in rec["record"]

    # Conflicting registration-level searchSourceMap override fails closed with CATALOG-SEARCH-CONFIG
    conflicting = {
        **catalog,
        "searchSourceMap": {
            "fcc_filings": {"dataset": "fcc-filings", "searchCollection": "other_col"},
        },
    }
    with pytest.raises(CatalogError) as exc_conf:
        adapter.search({"query": "spectrum"}, catalog=conflicting, audience="public")
    assert exc_conf.value.code == "CATALOG-SEARCH-CONFIG"


def test_r2_s3_storage_adapter_sigv4_port_and_cache_control(monkeypatch):
    import io

    calls: list[tuple[str, dict[str, Any]]] = []
    objects: dict[str, tuple[bytes, str, str, str | None]] = {}

    class StubClientError(Exception):
        def __init__(self, status_code: int, code: str) -> None:
            super().__init__(f"S3 error {status_code} ({code})")
            self.response = {"ResponseMetadata": {"HTTPStatusCode": status_code}, "Error": {"Code": code}}

    class StubS3Client:
        def head_object(self, **kwargs):
            calls.append(("head_object", kwargs))
            key = kwargs["Key"]
            if key not in objects:
                raise StubClientError(404, "NoSuchKey")
            data, etag, ctype, _ = objects[key]
            return {"ETag": etag, "ContentLength": len(data), "ContentType": ctype}

        def get_object(self, **kwargs):
            calls.append(("get_object", kwargs))
            key = kwargs["Key"]
            if key not in objects:
                raise StubClientError(404, "NoSuchKey")
            data, etag, ctype, _ = objects[key]
            if "IfMatch" in kwargs and kwargs["IfMatch"] != etag:
                raise StubClientError(412, "PreconditionFailed")
            payload = data
            if "Range" in kwargs:
                start, end = [int(part) for part in kwargs["Range"].removeprefix("bytes=").split("-")]
                payload = data[start : end + 1]
            return {"Body": io.BytesIO(payload), "ETag": etag, "ContentType": ctype}

        def put_object(self, **kwargs):
            calls.append(("put_object", kwargs))
            key = kwargs["Key"]
            existing = objects.get(key)
            if kwargs.get("IfNoneMatch") == "*" and existing is not None:
                raise StubClientError(412, "PreconditionFailed")
            if "IfMatch" in kwargs and (existing is None or kwargs["IfMatch"] != existing[1]):
                raise StubClientError(412, "PreconditionFailed")
            etag = f'"etag-{len(objects) + 1}"'
            objects[key] = (kwargs["Body"], etag, kwargs.get("ContentType", "application/octet-stream"), kwargs.get("CacheControl"))
            return {"ETag": etag}

    s3 = R2S3StorageAdapter(bucket="ddk-bkt", account_id="acct1", client=StubS3Client())
    assert isinstance(s3, ObjectStoragePort)

    # Non-pointer upload omits no-store CacheControl; current.json pointer forces CacheControl="no-store".
    data_meta = s3.put_bytes("ns/releases/r1/catalog.ddk.json", b'{"ok":true}', content_type="application/json", if_none_match=True)
    assert calls[-1][1].get("CacheControl") is None
    assert calls[-1][1]["IfNoneMatch"] == "*"
    ptr_meta = s3.put_bytes("ns/current.json", b'{"release":"r1"}', content_type="application/json", if_none_match=True)
    assert calls[-1][1]["CacheControl"] == "no-store"

    # Head and ranged/conditional reads work and enforce If-Match.
    head = s3.head_object("ns/current.json")
    assert head == {"key": "ns/current.json", "etag": ptr_meta["etag"], "size": 16, "contentType": "application/json"}
    assert s3.get_bytes("ns/releases/r1/catalog.ddk.json", byte_range=(2, 5), if_match=data_meta["etag"]) == b'ok":'

    # Conditional conflict maps to CATALOG-REMOTE-CONFLICT on put_bytes and CATALOG-UPSTREAM-MUTATED on get_bytes.
    with pytest.raises(CatalogError) as put_conflict:
        s3.put_bytes("ns/current.json", b"{}", if_match='"wrong"')
    assert put_conflict.value.code == "CATALOG-REMOTE-CONFLICT"

    # put_bytes with if_match returning 404/NoSuchKey maps to CATALOG-REMOTE-CONFLICT, whereas NoSuchBucket is IO.
    class _StubMissingPutClient(StubS3Client):
        def __init__(self, code: str) -> None:
            self._code = code

        def put_object(self, **kwargs):
            raise StubClientError(404, self._code)

    with pytest.raises(CatalogError) as missing_key_conflict:
        R2S3StorageAdapter(bucket="ddk-bkt", account_id="acct1", client=_StubMissingPutClient("NoSuchKey")).put_bytes(
            "ns/current.json", b"{}", if_match='"v1"'
        )
    assert missing_key_conflict.value.code == "CATALOG-REMOTE-CONFLICT"

    with pytest.raises(CatalogError) as missing_bucket_err:
        R2S3StorageAdapter(bucket="ddk-bkt", account_id="acct1", client=_StubMissingPutClient("NoSuchBucket")).put_bytes(
            "ns/current.json", b"{}", if_match='"v1"'
        )
    assert missing_bucket_err.value.code == "CATALOG-STORAGE-IO"

    # get_bytes validates ETag BEFORE reading stream body, wraps stream read failures, and always closes stream.
    class _TrackingStream:
        def __init__(self, *, fail_read: bool = False) -> None:
            self.read_called = False
            self.closed = False
            self._fail_read = fail_read

        def read(self):
            self.read_called = True
            if self._fail_read:
                raise OSError("mid-stream reset")
            return b"payload"

        def close(self):
            self.closed = True

    mismatch_stream = _TrackingStream()
    failing_stream = _TrackingStream(fail_read=True)

    class _StreamClient:
        def __init__(self, body, etag: str) -> None:
            self._body = body
            self._etag = etag

        def get_object(self, **kwargs):
            return {"Body": self._body, "ETag": self._etag}

    with pytest.raises(CatalogError) as etag_mismatch:
        R2S3StorageAdapter(bucket="ddk-bkt", account_id="acct1", client=_StreamClient(mismatch_stream, '"other"')).get_bytes(
            "ns/obj.bin", if_match='"expected"'
        )
    assert etag_mismatch.value.code == "CATALOG-REMOTE-INTEGRITY"
    assert not mismatch_stream.read_called
    assert mismatch_stream.closed

    with pytest.raises(CatalogError) as stream_err:
        R2S3StorageAdapter(bucket="ddk-bkt", account_id="acct1", client=_StreamClient(failing_stream, '"expected"')).get_bytes(
            "ns/obj.bin", if_match='"expected"'
        )
    assert stream_err.value.code == "CATALOG-STORAGE-IO"
    assert failing_stream.read_called
    assert failing_stream.closed

    # Tightened key and empty if_match validations.
    for bad_key in ("", "   ", ".", "a/./b", "a/../b", "a\\b", "a//b", "//leading"):
        with pytest.raises(CatalogError) as key_err:
            s3.head_object(bad_key)
        assert key_err.value.code == "CATALOG-STORAGE-KEY", bad_key
    for fn in (lambda: s3.get_bytes("ns/obj", if_match=""), lambda: s3.put_bytes("ns/obj", b"x", if_match="")):
        with pytest.raises(CatalogError) as pre_err:
            fn()
        assert pre_err.value.code == "CATALOG-STORAGE-PRECONDITION"

    with pytest.raises(CatalogError) as get_conflict:
        s3.get_bytes("ns/current.json", if_match='"wrong"')
    assert get_conflict.value.code == "CATALOG-UPSTREAM-MUTATED"

    with pytest.raises(CatalogError) as missing:
        s3.head_object("ns/absent.json")
    assert missing.value.code == "CATALOG-OBJECT-MISSING"

    # Botocore Config pins checksum options to when_required and unregisters Expect: 100-continue handler.
    import types

    captured_cfg: dict[str, Any] = {}
    unregistered: list[tuple[str, Any]] = []
    fake_expect_handler = object()

    class _FakeConfig:
        def __init__(self, **kwargs):
            captured_cfg.update(kwargs)

    class _FakeEvents:
        def unregister(self, event_name, handler):
            unregistered.append((event_name, handler))

    class _FakeBuiltClient:
        def __init__(self):
            self.meta = types.SimpleNamespace(events=_FakeEvents())

        def head_object(self, **kwargs):
            return {"ETag": '"ok"', "ContentLength": 1}

    fake_boto3 = types.ModuleType("boto3")
    fake_boto3.client = lambda service, **kwargs: _FakeBuiltClient()  # type: ignore[attr-defined]
    fake_botocore = types.ModuleType("botocore")
    fake_botocore_config = types.ModuleType("botocore.config")
    fake_botocore_config.Config = _FakeConfig  # type: ignore[attr-defined]
    fake_botocore_handlers = types.ModuleType("botocore.handlers")
    fake_botocore_handlers.add_expect_header = fake_expect_handler  # type: ignore[attr-defined]
    with monkeypatch.context() as mp:
        mp.setitem(__import__("sys").modules, "boto3", fake_boto3)
        mp.setitem(__import__("sys").modules, "botocore", fake_botocore)
        mp.setitem(__import__("sys").modules, "botocore.config", fake_botocore_config)
        mp.setitem(__import__("sys").modules, "botocore.handlers", fake_botocore_handlers)
        configured = R2S3StorageAdapter(bucket="ddk-bkt", account_id="acct1")
        configured.head_object("ns/current.json")
    assert captured_cfg["request_checksum_calculation"] == "when_required"
    assert captured_cfg["response_checksum_validation"] == "when_required"
    assert captured_cfg["signature_version"] == "s3v4"
    assert ("before-call.s3", fake_expect_handler) in unregistered

    # Missing optional boto3 raises an actionable [s3] ImportError when client is omitted.
    monkeypatch.setitem(__import__("sys").modules, "boto3", None)
    unbacked = R2S3StorageAdapter(bucket="ddk-bkt", account_id="acct1")
    with pytest.raises(ImportError, match=r"data-design-kit\[s3\]"):
        unbacked.head_object("ns/current.json")


def test_ddk_er7g_unified_storage_key_and_base_url_validation(tmp_path):
    """ddk-er7g Part A: unified storage key and base/endpoint URL validation across all three storage adapters."""
    r2_calls: list[tuple[str, str]] = []

    def r2_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        r2_calls.append((method, url))
        if method == "PUT":
            return 200, {"etag": '"e1"'}, b""
        if method == "HEAD":
            return 200, {"etag": '"e1"', "content-length": "3", "content-type": "application/octet-stream"}, b""
        return 200, {"etag": '"e1"'}, b"abc"

    s3_calls: list[tuple[str, str]] = []

    class _RecordingS3Client:
        def head_object(self, **kwargs):
            s3_calls.append(("head", kwargs["Key"]))
            return {"ETag": '"e1"', "ContentLength": 3, "ContentType": "application/octet-stream"}

        def get_object(self, **kwargs):
            s3_calls.append(("get", kwargs["Key"]))
            return {"Body": io.BytesIO(b"abc"), "ETag": '"e1"', "ContentType": "application/octet-stream"}

        def put_object(self, **kwargs):
            s3_calls.append(("put", kwargs["Key"]))
            return {"ETag": '"e1"'}

    r2 = CloudflareR2StorageAdapter(
        bucket="ddk-bkt",
        public_base_url="https://data.example.org/prefix/",
        http_transport=r2_transport,
    )
    assert r2.base_url == "https://data.example.org/prefix"

    s3 = R2S3StorageAdapter(
        bucket="ddk-bkt",
        endpoint_url="https://acct1.r2.cloudflarestorage.com/",
        client=_RecordingS3Client(),
    )
    assert s3.endpoint_url == "https://acct1.r2.cloudflarestorage.com"

    local = LocalFilesystemStorageAdapter(tmp_path / "local_store")

    bad_keys: tuple[Any, ...] = (
        None,
        123,
        "",
        "   ",
        "/",
        ".",
        "./",
        "./foo",
        "/.",
        "/./foo",
        "..",
        "../foo",
        "/..",
        "a/./b",
        "a/.",
        "a/../b",
        "a/..",
        "a//b",
        "//leading",
        "a/",
        "/a/",
        "a\\b",
        "\\a",
        "a\nb",
        "a\rb",
        "a\tb",
        "a\x00b",
        "a\x1fb",
        "a\x7fb",
        "a b",
        "a?b",
        "a?",
        "a#b",
        "a#",
    )
    for adapter in (r2, s3, local):
        for bad_key in bad_keys:
            for op in (
                lambda k=bad_key, a=adapter: a.head_object(k),
                lambda k=bad_key, a=adapter: a.get_bytes(k),
                lambda k=bad_key, a=adapter: a.put_bytes(k, b"x"),
            ):
                with pytest.raises(CatalogError) as exc_info:
                    op()
                assert exc_info.value.code == "CATALOG-STORAGE-KEY", (type(adapter).__name__, bad_key)
    assert r2_calls == []
    assert s3_calls == []

    # Symlinks inside LocalFilesystemStorageAdapter root that target root itself or outside must also fail closed.
    outside_file = tmp_path / "outside.bin"
    outside_file.write_bytes(b"secret")
    (local.root / "loop").symlink_to(local.root)
    (local.root / "escape.bin").symlink_to(outside_file)
    for link_key in ("loop", "escape.bin"):
        for op in (
            lambda k=link_key: local.head_object(k),
            lambda k=link_key: local.get_bytes(k),
            lambda k=link_key: local.put_bytes(k, b"x"),
        ):
            with pytest.raises(CatalogError) as link_err:
                op()
            assert link_err.value.code == "CATALOG-STORAGE-KEY", link_key

    # Valid keys (including Hive partition '=' segments and single-leading-slash normalization) work cleanly.
    for valid_key, normalized in (
        ("tables/items/year=2026/part-0.parquet", "tables/items/year=2026/part-0.parquet"),
        ("/tables/items/part-1.parquet", "tables/items/part-1.parquet"),
    ):
        r2.put_bytes(valid_key, b"abc")
        assert r2_calls[-1] == ("PUT", f"https://data.example.org/prefix/{normalized}")
        s3.put_bytes(valid_key, b"abc")
        assert s3_calls[-1] == ("put", normalized)
        local.put_bytes(valid_key, b"abc")
        assert local.get_bytes(valid_key) == b"abc"
        assert (local.root / normalized).is_file()

    # public_base_url and endpoint_url reject query, fragment, backslash, control/whitespace, and userinfo.
    bad_urls = (
        "   ",
        "ftp://data.example.org",
        "https://data.example.org?",
        "https://data.example.org?token=1",
        "https://data.example.org#",
        "https://data.example.org#frag",
        "https://data.example.org\\x",
        "https://data.example.org\n",
        "https://data.example.org\r",
        "https://data.example.org\t",
        "https://data.example.org\x00",
        "https://data.example.org\x7f",
        " https://data.example.org",
        "https://data.example.org ",
        "https://user@data.example.org",
        "https://user:pass@data.example.org",
        "https://@data.example.org",
        "https://[::1/bad",
    )
    for bad_url in bad_urls:
        with pytest.raises(CatalogError) as r2_cfg_err:
            CloudflareR2StorageAdapter(bucket="ddk-bkt", public_base_url=bad_url)
        assert r2_cfg_err.value.code == "CATALOG-CLOUDFLARE-CONFIG", bad_url
        with pytest.raises(CatalogError) as s3_cfg_err:
            R2S3StorageAdapter(bucket="ddk-bkt", endpoint_url=bad_url)
        assert s3_cfg_err.value.code == "CATALOG-CLOUDFLARE-CONFIG", bad_url
