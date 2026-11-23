"""Tests for Cloudflare-default Dependency Injection (DI) and SereneDB (spicyengine) search integration."""

from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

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
            return 200, {}, json.dumps({"configVersion": "cfg-v2", "count": 2}).encode("utf-8")
        if url.endswith("/v1/search"):
            if first_search["stale_once"]:
                first_search["stale_once"] = False
                return 409, {}, json.dumps({"error": "stale configVersion"}).encode("utf-8")
            return 200, {}, json.dumps({
                "request": parsed,
                "configVersion": "cfg-v2",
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
                "configVersion": "cfg-v2",
                "facets": {"docket_id": {"ACF-2026-0595": 1}, "submitter_email": {"alice@private.example": 1}},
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
    assert [c[1].split(".org")[1] for c in seen_calls] == ["/v1/search", "/v1/catalogs", "/v1/search"]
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
                            {"name": "docket_ids", "logicalType": "array"},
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
