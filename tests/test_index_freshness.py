"""Offline tests for ddk index-freshness (DDK #229 Part 1)."""

from __future__ import annotations

from collections.abc import Mapping
from contextlib import contextmanager
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from typing import Any

import pytest

from ddk.cli import main as cli_main
from ddk.documents import json_dumps, parse_json
from ddk.index_freshness import (
    HttpResult,
    USER_AGENT,
    check_index_freshness,
    exit_code_for_report,
    format_freshness_markdown,
)

BASE = "https://catalog.example"
WORKER = "https://index.example"
ASSEMBLY = "urn:ddk:catalog:assembly"
REL_HOME = "urn:example:rel:home"
REL_TWIN = "urn:example:rel:twin"
REL_SKIP = "urn:example:rel:skip"
REL_NEW = "urn:example:rel:new"


def _bytes(doc: Mapping[str, Any]) -> bytes:
    return json_dumps(dict(doc)).encode("utf-8")


def _catalog_doc(
    *,
    vessel_version: str = "urn:example:v:vessels:1",
    port_version: str = "urn:example:v:ports:1",
    vessel_key: str = "vessel_id",
    vessel_desc: str = "Registered vessels.",
    withhold_notes: bool = False,
    withhold_end_year: bool = False,
    home_match: str = "equal",
    target_limitations: str | None = None,
    include_new_rel: bool = False,
    include_skip_rel: bool = True,
    skip_match: str = "casefold",
    home_when_equals: Any = True,
) -> dict[str, Any]:
    vessel_cols = ["vessel_id", "name", "notes", "kind", "port_id", "twin_id", "end_year"]
    port_cols = ["port_id", "port_name"]
    disclosed_vessels = [
        [{"field": col}]
        for col in vessel_cols
        if not (withhold_notes and col == "notes") and not (withhold_end_year and col == "end_year")
    ]
    target_home: dict[str, Any] = {"dataset": "ports", "paths": [[{"field": "port_id"}]]}
    if target_limitations is not None:
        target_home["limitations"] = target_limitations
    relationships = [
        {
            "id": REL_HOME,
            "source": {
                "dataset": "vessels",
                "paths": [[{"field": "port_id"}]],
                "when": {"field": "active", "equals": home_when_equals},
            },
            "target": target_home,
            "match": home_match,
            "nulls": "skip",
        },
        {
            "id": REL_TWIN,
            "source": {"dataset": "vessels", "paths": [[{"field": "twin_id"}]]},
            "target": {"dataset": "vessels", "paths": [[{"field": "vessel_id"}]]},
            "match": "equal",
            "nulls": "skip",
        },
    ]
    if include_skip_rel:
        relationships.append({
            "id": REL_SKIP,
            "source": {"dataset": "vessels", "paths": [[{"field": "name"}]]},
            "target": {"dataset": "ports", "paths": [[{"field": "port_name"}]]},
            "match": skip_match,
            "nulls": "skip",
        })
    if include_new_rel:
        relationships.append({
            "id": REL_NEW,
            "source": {"dataset": "vessels", "paths": [[{"field": "kind"}]]},
            "target": {"dataset": "ports", "paths": [[{"field": "port_name"}]]},
            "match": "equal",
            "nulls": "skip",
        })
    return {
        "id": "urn:example:harbor",
        "audience": "public",
        "datasets": [
            {"alias": "vessels", "id": "urn:example:ds:vessels", "description": vessel_desc},
            {"alias": "ports", "id": "urn:example:ds:ports", "description": "Ports."},
        ],
        "identities": [
            {"dataset": "vessels", "kind": "key", "fields": [{"path": [{"field": vessel_key}]}]},
            {"dataset": "ports", "kind": "key", "fields": [{"path": [{"field": "port_id"}]}]},
        ],
        "versions": [
            {"id": vessel_version, "dataset": "vessels", "retention": "present"},
            {"id": port_version, "dataset": "ports", "retention": "present"},
        ],
        "representations": [
            {
                "id": "rep-vessels",
                "version": vessel_version,
                "availability": "available",
                "mediaType": "application/vnd.apache.parquet",
            },
            {
                "id": "rep-ports",
                "version": port_version,
                "availability": "available",
                "mediaType": "application/vnd.apache.parquet",
            },
        ],
        "releases": [
            {"id": "urn:example:rel:1", "members": [vessel_version, port_version]},
        ],
        "selections": [
            {"authority": "urn:example", "purpose": "public", "release": "urn:example:rel:1"},
        ],
        "currentSelection": {"authority": "urn:example", "purpose": "public"},
        "relationships": relationships,
        "extensions": {
            ASSEMBLY: {
                "datasetDefinitions": {
                    "vessels": {"properties": [{"name": col, "logicalType": "string"} for col in vessel_cols]},
                    "ports": {"properties": [{"name": col, "logicalType": "string"} for col in port_cols]},
                },
                "disclosedDefinitionPaths": {
                    "vessels": disclosed_vessels,
                    "ports": [[{"field": col}] for col in port_cols],
                },
            },
        },
    }


def _capabilities_doc(
    catalog_sha256: str,
    *,
    live_vessels: bool = False,
    include_links_left_out: bool = True,
    with_graph: bool = True,
    home_when_equals: Any = True,
    exact_keys_list: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    tables: dict[str, Any] = {
        "search": [
            {
                "dataset": "vessels",
                "datasetId": "urn:example:ds:vessels",
                "versionId": "urn:example:v:vessels:1",
                "key": ["vessel_id"],
                "live": live_vessels,
                "columns": ["vessel_id", "name", "notes", "kind"],
            },
            {
                "dataset": "ports",
                "datasetId": "urn:example:ds:ports",
                "versionId": "urn:example:v:ports:1",
                "key": ["port_id"],
                "live": False,
                "columns": ["port_id", "port_name"],
            },
        ],
        "exactKeys": (
            exact_keys_list
            if exact_keys_list is not None
            else [
                {
                    "dataset": "vessels",
                    "datasetId": "urn:example:ds:vessels",
                    "versionId": "urn:example:v:vessels:1",
                    "key": ["vessel_id"],
                    "live": live_vessels,
                },
                {
                    "dataset": "ports",
                    "datasetId": "urn:example:ds:ports",
                    "versionId": "urn:example:v:ports:1",
                    "key": ["port_id"],
                    "live": False,
                },
            ]
        ),
    }
    if with_graph:
        graph: dict[str, Any] = {
            "nodeTables": [
                {
                    "nodeIndex": 0,
                    "external": False,
                    "dataset": "vessels",
                    "datasetId": "urn:example:ds:vessels",
                    "versionId": "urn:example:v:vessels:1",
                    "key": ["vessel_id"],
                    "live": live_vessels,
                    "edgeColumns": ["end_year"],
                },
                {
                    "nodeIndex": 1,
                    "external": False,
                    "dataset": "ports",
                    "datasetId": "urn:example:ds:ports",
                    "versionId": "urn:example:v:ports:1",
                    "key": ["port_id"],
                    "live": False,
                    "edgeColumns": [],
                },
                {
                    "nodeIndex": 2,
                    "external": True,
                    "catalog": "maritime-registry",
                    "dataset": "insurers",
                    "key": ["insurer_id"],
                },
            ],
            "edgeTypes": [
                {
                    "id": REL_HOME,
                    "link": {
                        "source": {
                            "dataset": "vessels",
                            "paths": [[{"field": "port_id"}]],
                            "when": {"field": "active", "equals": home_when_equals},
                        },
                        "target": {"dataset": "ports", "paths": [[{"field": "port_id"}]]},
                        "match": "equal",
                        "nulls": "skip",
                    },
                },
                {
                    "id": REL_TWIN,
                    "link": {
                        "source": {"dataset": "vessels", "paths": [[{"field": "twin_id"}]]},
                        "target": {"dataset": "vessels", "paths": [[{"field": "vessel_id"}]]},
                        "match": "equal",
                        "nulls": "skip",
                    },
                },
            ],
        }
        if include_links_left_out:
            graph["linksLeftOut"] = [
                {
                    "id": REL_SKIP,
                    "link": {
                        "source": {"dataset": "vessels", "paths": [[{"field": "name"}]]},
                        "target": {"dataset": "ports", "paths": [[{"field": "port_name"}]]},
                        "match": "casefold",
                        "nulls": "skip",
                    },
                },
            ]
        tables["graph"] = graph
    return {
        "schema_version": "ddk-search-graph-v2",
        "catalog": "urn:example:harbor",
        "catalogSha256": catalog_sha256,
        "capabilities": ["sparse", "facets", "exact_resolve", "graph_neighbors", "graph_paths"],
        "tables": tables,
    }


def _profile(
    *,
    worker_url: str = f"{WORKER}/harbor",
    catalog_base: str = BASE,
    with_graph: bool = True,
) -> dict[str, Any]:
    doc: dict[str, Any] = {
        "catalogs": {
            "harbor": {"title": "Harbor", "current": f"{catalog_base}/harbor/current.json"},
        },
        "rowSearch": [
            {
                "catalog": "harbor",
                "url": worker_url,
                "capabilities": ["sparse", "facets"],
                "tables": [{"dataset": "vessels"}, {"dataset": "ports"}],
            },
        ],
        "exactKeyIndex": [
            {
                "catalog": "harbor",
                "url": worker_url,
                "tables": [{"dataset": "vessels"}, {"dataset": "ports"}],
            },
        ],
    }
    if with_graph:
        doc["graphIndex"] = [
            {
                "catalog": "harbor",
                "url": worker_url,
                "nodeTables": [{"dataset": "vessels"}, {"dataset": "ports"}],
            },
        ]
    return doc


def _wire_routes(
    catalog_doc: Mapping[str, Any],
    caps_doc: Mapping[str, Any],
    *,
    catalog_base: str = BASE,
    worker_url: str = f"{WORKER}/harbor",
    release_id: str = "rel-20261228abcdef",
    rm_sha_override: str | None = None,
    cat_sha_override: str | None = None,
) -> tuple[dict[str, bytes], str]:
    cat_bytes = _bytes(catalog_doc)
    cat_sha = sha256(cat_bytes).hexdigest()
    cat_key = f"harbor/releases/{release_id}/catalog/catalog.ddk.json"
    rm_doc = {
        "release_id": release_id,
        "catalog_artifacts": [
            {"name": "catalog.ddk.json", "remote_key": cat_key, "sha256": cat_sha_override or cat_sha},
        ],
    }
    rm_bytes = _bytes(rm_doc)
    rm_key = f"harbor/releases/{release_id}/catalog/release.manifest.json"
    ptr_doc = {
        "schema_version": "ddk-remote-pointer-v1",
        "release_id": release_id,
        "release_manifest": {
            "remote_key": rm_key,
            "sha256": rm_sha_override or sha256(rm_bytes).hexdigest(),
        },
    }
    routes = {
        f"{catalog_base}/harbor/current.json": _bytes(ptr_doc),
        f"{catalog_base}/{rm_key}": rm_bytes,
        f"{catalog_base}/{cat_key}": cat_bytes,
        f"{worker_url}/capabilities?tables=1": _bytes(caps_doc),
    }
    return routes, cat_sha


def _mock_fetch(routes: Mapping[str, bytes | HttpResult], calls: list[str] | None = None):
    def _fetch(url: str, max_bytes: int, _timeout: float) -> HttpResult:
        if calls is not None:
            calls.append(url)
        entry = routes.get(url)
        if entry is None:
            return HttpResult(status=404, body=b"", error="HTTP 404: Not Found")
        if isinstance(entry, HttpResult):
            return entry
        if len(entry) > max_bytes:
            return HttpResult(status=200, body=b"", error=f"response exceeded {max_bytes} byte limit")
        return HttpResult(status=200, body=entry)

    return _fetch


def test_all_fresh_avoids_downloading_catalog_document():
    cat = _catalog_doc()
    cat_sha = sha256(_bytes(cat)).hexdigest()
    caps = _capabilities_doc(cat_sha)
    routes, _ = _wire_routes(cat, caps)
    calls: list[str] = []

    report = check_index_freshness(
        _profile(),
        fetch=_mock_fetch(routes, calls),
        checked_at="2026-12-28T16:00:00Z",
    )

    assert report.overall_status == "fresh"
    assert report.counts == {"fresh": 3, "older_index": 0, "catalog_mismatch": 0, "unknown": 0, "unreachable": 0}
    assert all(offer.status == "fresh" for offer in report.offers)
    # Capabilities endpoint fetched once and reused across all 3 planes; catalog.ddk.json skipped.
    assert calls.count(f"{WORKER}/harbor/capabilities?tables=1") == 1
    assert not any(url.endswith("catalog.ddk.json") for url in calls)
    assert exit_code_for_report(report, fail_on_stale=True, strict=True) == 0


def test_description_only_release_stays_fresh():
    old_sha = sha256(_bytes(_catalog_doc(vessel_desc="Old wording."))).hexdigest()
    new_cat = _catalog_doc(vessel_desc="Improved wording.", target_limitations="Advisory note only.")
    routes, _ = _wire_routes(new_cat, _capabilities_doc(old_sha))

    report = check_index_freshness(_profile(), fetch=_mock_fetch(routes))

    assert report.overall_status == "fresh"
    assert {o.plane: o.status for o in report.offers} == {
        "rowSearch": "fresh",
        "exactKeyIndex": "fresh",
        "graphIndex": "fresh",
    }


def test_stale_single_table_marks_older_index_and_catalog_mismatch():
    old_sha = sha256(_bytes(_catalog_doc())).hexdigest()
    new_cat = _catalog_doc(vessel_version="urn:example:v:vessels:2")
    routes, _ = _wire_routes(new_cat, _capabilities_doc(old_sha))

    report = check_index_freshness(_profile(), fetch=_mock_fetch(routes))
    by_plane = {o.plane: o for o in report.offers}

    assert report.overall_status == "stale"
    assert by_plane["rowSearch"].status == "older_index"
    assert by_plane["rowSearch"].facets_status == "catalog_mismatch"
    assert {t.dataset: (t.status, t.reason) for t in by_plane["rowSearch"].tables} == {
        "vessels": ("older_index", "version_changed"),
        "ports": ("fresh", "current"),
    }

    assert by_plane["exactKeyIndex"].status == "catalog_mismatch"
    assert {t.dataset: (t.status, t.reason) for t in by_plane["exactKeyIndex"].tables} == {
        "vessels": ("catalog_mismatch", "version_changed"),
        "ports": ("fresh", "current"),
    }

    assert by_plane["graphIndex"].status == "catalog_mismatch"
    assert exit_code_for_report(report, fail_on_stale=False, strict=False) == 0
    assert exit_code_for_report(report, fail_on_stale=True, strict=False) == 1

    md = format_freshness_markdown(report)
    assert "`older_index`" in md
    assert "`catalog_mismatch`" in md
    assert "vessels: version_changed" in md


def test_exact_key_change_and_bool_int_strictness():
    old_sha = sha256(_bytes(_catalog_doc(home_when_equals=True))).hexdigest()
    new_cat = _catalog_doc(vessel_key="alt_id", home_when_equals=1)
    routes, _ = _wire_routes(new_cat, _capabilities_doc(old_sha, home_when_equals=True))

    report = check_index_freshness(_profile(), fetch=_mock_fetch(routes))
    by_plane = {o.plane: o for o in report.offers}

    assert by_plane["exactKeyIndex"].reason == "key_changed"
    assert any("edge_changed" in issue for issue in by_plane["graphIndex"].issues)


@pytest.mark.parametrize(
    ("cat_kwargs", "caps_kwargs", "expected_fragment"),
    [
        ({"port_version": "urn:example:v:ports:2"}, {}, "ports: version_changed"),
        ({"home_match": "casefold"}, {}, "edge_changed"),
        ({"withhold_end_year": True}, {}, "edge_column_withheld"),
        ({"include_new_rel": True}, {}, "unseen_relationship"),
        ({"skip_match": "equal"}, {}, "left_out_relationship_changed"),
        ({}, {"include_links_left_out": False}, "linksLeftOut"),
    ],
)
def test_graph_index_detects_every_mismatch_mode(cat_kwargs, caps_kwargs, expected_fragment):
    old_sha = sha256(_bytes(_catalog_doc())).hexdigest()
    new_cat = _catalog_doc(**cat_kwargs)
    caps = _capabilities_doc(old_sha, **caps_kwargs)
    routes, _ = _wire_routes(new_cat, caps)

    report = check_index_freshness(_profile(), fetch=_mock_fetch(routes))
    graph = next(o for o in report.offers if o.plane == "graphIndex")
    assert graph.status == "catalog_mismatch"
    assert any(expected_fragment in issue for issue in graph.issues)


def test_withheld_search_column_and_live_flag_detected():
    old_sha = sha256(_bytes(_catalog_doc())).hexdigest()
    new_cat = _catalog_doc(withhold_notes=True)
    routes, _ = _wire_routes(new_cat, _capabilities_doc(old_sha))
    report = check_index_freshness(_profile(), fetch=_mock_fetch(routes))
    row_search = next(o for o in report.offers if o.plane == "rowSearch")
    assert row_search.status == "older_index"
    assert row_search.reason == "column_withheld"
    assert row_search.facets_status == "catalog_mismatch"

    # Even when catalogSha256 matches identically, live=True invalidates freshness proof.
    live_caps = _capabilities_doc(old_sha, live_vessels=True)
    live_routes, _ = _wire_routes(_catalog_doc(), live_caps)
    live_report = check_index_freshness(_profile(), fetch=_mock_fetch(live_routes))
    by_plane = {o.plane: o for o in live_report.offers}
    assert by_plane["rowSearch"].status == "older_index"
    assert by_plane["exactKeyIndex"].status == "catalog_mismatch"
    assert by_plane["graphIndex"].status == "catalog_mismatch"


def test_unreachable_http_errors_and_missing_tables_degrade_explicitly():
    cat = _catalog_doc()
    routes, _ = _wire_routes(cat, _capabilities_doc("0" * 64))

    for status in (403, 500):
        degraded = {**routes, f"{WORKER}/harbor/capabilities?tables=1": HttpResult(status=status, body=b"", error=f"HTTP {status}")}
        report = check_index_freshness(_profile(), fetch=_mock_fetch(degraded))
        assert report.overall_status == "unknown"
        assert all(o.status == "unreachable" and f"HTTP {status}" in o.reason for o in report.offers)
        assert exit_code_for_report(report, fail_on_stale=True, strict=False) == 0
        assert exit_code_for_report(report, fail_on_stale=True, strict=True) == 1

    # Legacy v1 capabilities payload lacks `tables`.
    v1_caps = {"schema_version": "ddk-row-search-v1", "catalog": "harbor", "capabilities": ["sparse"]}
    v1_routes = {**routes, f"{WORKER}/harbor/capabilities?tables=1": _bytes(v1_caps)}
    v1_report = check_index_freshness(_profile(), fetch=_mock_fetch(v1_routes))
    assert all(o.status == "unknown" and o.reason == "capabilities_missing_tables" for o in v1_report.offers)

    # Release manifest digest mismatch degrades to unknown.
    bad_rm_routes, _ = _wire_routes(cat, _capabilities_doc("0" * 64), rm_sha_override="f" * 64)
    bad_rm_report = check_index_freshness(_profile(), fetch=_mock_fetch(bad_rm_routes))
    assert all(o.status == "unknown" and "release_manifest_digest_mismatch" in o.reason for o in bad_rm_report.offers)


def test_internal_host_reports_unreachable_unless_base_url_or_override_given():
    cat = _catalog_doc()
    cat_sha = sha256(_bytes(cat)).hexdigest()
    internal_profile = _profile(worker_url="https://internal-search.internal/harbor")
    routes, _ = _wire_routes(cat, _capabilities_doc(cat_sha))

    without_override = check_index_freshness(internal_profile, fetch=_mock_fetch(routes))
    assert without_override.overall_status == "unknown"
    assert all(o.status == "unreachable" and "Service Binding" in o.reason for o in without_override.offers)

    with_base = check_index_freshness(internal_profile, index_base_url=WORKER, fetch=_mock_fetch(routes))
    assert with_base.overall_status == "fresh"

    standalone_profile = {"catalogs": {"harbor": {"title": "Harbor", "current": f"{BASE}/harbor/current.json"}}}
    with_per_cat = check_index_freshness(
        standalone_profile,
        index_url_overrides={"harbor": f"{WORKER}/harbor"},
        fetch=_mock_fetch(routes),
    )
    assert with_per_cat.overall_status == "fresh"
    assert {o.plane for o in with_per_cat.offers} == {"rowSearch", "exactKeyIndex", "graphIndex"}


@contextmanager
def _loopback_server(routes: Mapping[str, tuple[int, bytes]], seen_ua: list[str]):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            seen_ua.append(self.headers.get("User-Agent", ""))
            entry = routes.get(self.path)
            if entry is None:
                self.send_response(404)
                self.end_headers()
                return
            status, body = entry
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, _format: str, *_args: Any) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_cli_end_to_end_over_loopback_http(tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    old_cat = _catalog_doc()
    old_sha = sha256(_bytes(old_cat)).hexdigest()
    new_cat = _catalog_doc(vessel_version="urn:example:v:vessels:2")
    new_bytes = _bytes(new_cat)
    cat_key = "harbor/releases/r2/catalog/catalog.ddk.json"
    rm_key = "harbor/releases/r2/catalog/release.manifest.json"
    rm_bytes = _bytes({
        "release_id": "r2",
        "catalog_artifacts": [
            {"name": "catalog.ddk.json", "remote_key": cat_key, "sha256": sha256(new_bytes).hexdigest()},
        ],
    })
    ptr_bytes = _bytes({
        "schema_version": "ddk-remote-pointer-v1",
        "release_id": "r2",
        "release_manifest": {"remote_key": rm_key, "sha256": sha256(rm_bytes).hexdigest()},
    })
    routes = {
        "/harbor/current.json": (200, ptr_bytes),
        f"/{rm_key}": (200, rm_bytes),
        f"/{cat_key}": (200, new_bytes),
        "/worker/harbor/capabilities?tables=1": (200, _bytes(_capabilities_doc(old_sha))),
    }
    seen_ua: list[str] = []
    with _loopback_server(routes, seen_ua) as origin:
        profile_path = tmp_path / "profile.json"
        profile_path.write_text(
            json_dumps(_profile(worker_url=f"{origin}/worker/harbor", catalog_base=origin)),
            encoding="utf-8",
        )
        json_out = tmp_path / "report.json"
        md_out = tmp_path / "report.md"

        rc = cli_main([
            "index-freshness",
            str(profile_path),
            "--json",
            "--json-out",
            str(json_out),
            "--markdown-out",
            str(md_out),
            "--fail-on-stale",
            "--allow-insecure-http",
            "--checked-at",
            "2026-12-28T16:30:00Z",
        ])

    assert rc == 1
    assert seen_ua and all(ua == USER_AGENT for ua in seen_ua)
    stdout_doc = parse_json(capsys.readouterr().out.encode("utf-8"))
    assert stdout_doc["overallStatus"] == "stale"
    assert stdout_doc["checkedAt"] == "2026-12-28T16:30:00Z"
    assert parse_json(json_out.read_bytes()) == stdout_doc
    md_text = md_out.read_text(encoding="utf-8")
    assert "## Index Freshness Report" in md_text
    assert "`older_index`" in md_text
    assert "`catalog_mismatch`" in md_text


def test_empty_offers_strict_mode_exits_nonzero():
    report = check_index_freshness({"catalogs": {}}, fetch=_mock_fetch({}))
    assert report.overall_status == "unknown"
    assert exit_code_for_report(report, fail_on_stale=True, strict=False) == 0
    assert exit_code_for_report(report, fail_on_stale=True, strict=True) == 1


@pytest.mark.parametrize("audience", ["public", None])
def test_missing_disclosed_definition_paths_fails_closed(audience):
    old_sha = sha256(_bytes(_catalog_doc())).hexdigest()
    new_cat = _catalog_doc(vessel_desc="Changed.")
    if audience is None:
        new_cat.pop("audience", None)
    else:
        new_cat["audience"] = audience
    del new_cat["extensions"][ASSEMBLY]["disclosedDefinitionPaths"]
    routes, _ = _wire_routes(new_cat, _capabilities_doc(old_sha))

    report = check_index_freshness(_profile(), fetch=_mock_fetch(routes))
    by_plane = {o.plane: o for o in report.offers}
    assert by_plane["rowSearch"].status == "older_index"
    assert by_plane["rowSearch"].reason == "search_tables_behind"
    assert by_plane["rowSearch"].facets_status == "catalog_mismatch"
    assert any("column_withheld" in issue for issue in by_plane["rowSearch"].issues)
    assert by_plane["graphIndex"].status == "catalog_mismatch"
    assert any("edge_column_withheld" in issue for issue in by_plane["graphIndex"].issues)


def test_local_catalog_enforces_withheld_dataset_and_columns():
    old_sha = sha256(_bytes(_catalog_doc())).hexdigest()
    # Whole dataset withheld on local catalog fails closed.
    cat_withheld = _catalog_doc()
    cat_withheld["audience"] = "local"
    cat_withheld["datasets"][0]["disclosure"] = "withheld"
    routes, _ = _wire_routes(cat_withheld, _capabilities_doc(old_sha))
    by_plane = {o.plane: o for o in check_index_freshness(_profile(), fetch=_mock_fetch(routes)).offers}
    assert by_plane["rowSearch"].status == "older_index"
    assert by_plane["rowSearch"].reason == "column_withheld"
    assert by_plane["graphIndex"].reason == "edge_column_withheld"

    # withheldColumns enforced on local catalog even when datasetDefinitions is absent.
    cat_cols = _catalog_doc()
    cat_cols["audience"] = "local"
    cat_cols["datasets"][0]["withheldColumns"] = ["notes"]
    del cat_cols["extensions"][ASSEMBLY]["datasetDefinitions"]
    routes_cols, _ = _wire_routes(cat_cols, _capabilities_doc(old_sha))
    rs = next(o for o in check_index_freshness(_profile(), fetch=_mock_fetch(routes_cols)).offers if o.plane == "rowSearch")
    assert rs.status == "older_index"
    assert rs.reason == "column_withheld"


def test_zero_representations_returns_stale_binding_mismatch():
    old_sha = sha256(_bytes(_catalog_doc())).hexdigest()
    no_reps = _catalog_doc(vessel_desc="No reps.")
    no_reps["representations"] = []
    routes, _ = _wire_routes(no_reps, _capabilities_doc(old_sha))

    report = check_index_freshness(_profile(), fetch=_mock_fetch(routes))
    by_plane = {o.plane: o for o in report.offers}
    assert by_plane["rowSearch"].status == "older_index"
    assert by_plane["rowSearch"].facets_status == "catalog_mismatch"
    assert by_plane["exactKeyIndex"].status == "catalog_mismatch"
    assert by_plane["graphIndex"].status == "catalog_mismatch"
    assert exit_code_for_report(report, fail_on_stale=True, strict=False) == 1


def test_resource_limit_and_missing_rm_sha_and_unsafe_remote_key_degrade_to_unknown():
    from ddk.index_freshness import _safe_remote_url

    cat = _catalog_doc()
    routes, _ = _wire_routes(cat, _capabilities_doc("0" * 64))

    # Deeply nested JSON triggers ResourceLimit inside parse_json; must degrade cleanly to unknown.
    deep_json = b"[" * 120 + b"]" * 120
    deep_routes = {**routes, f"{WORKER}/harbor/capabilities?tables=1": deep_json}
    deep_report = check_index_freshness(_profile(), fetch=_mock_fetch(deep_routes))
    assert all(o.status == "unknown" for o in deep_report.offers)

    # Missing/malformed release_manifest.sha256 fails closed.
    bad_ptr = _bytes({
        "schema_version": "ddk-remote-pointer-v1",
        "release_id": "r1",
        "release_manifest": {"remote_key": "harbor/releases/r1/catalog/release.manifest.json"},
    })
    missing_sha_routes = {**routes, f"{BASE}/harbor/current.json": bad_ptr}
    missing_sha_report = check_index_freshness(_profile(), fetch=_mock_fetch(missing_sha_routes))
    assert all(o.status == "unknown" and "release_manifest.sha256" in o.reason for o in missing_sha_report.offers)

    # Unsafe remote_key rejected.
    assert _safe_remote_url(f"{BASE}/harbor/current.json", "harbor/x?a=1") is None
    assert _safe_remote_url(f"{BASE}/harbor/current.json", "harbor/../secret") is None
    assert _safe_remote_url(f"{BASE}/harbor/current.json", "harbor\\x") is None
    assert _safe_remote_url(f"{BASE}/harbor/current.json", "harbor/x#frag") is None


def test_default_http_fetch_blocks_ssrf_and_redirects():
    from ddk.index_freshness import make_http_fetch

    strict_fetch = make_http_fetch(allow_insecure_http=False)
    assert strict_fetch("http://127.0.0.1:80/x", 1024, 5.0).status == 0
    assert strict_fetch("https://169.254.169.254/latest/meta-data", 1024, 5.0).status == 0
    assert strict_fetch("https://user:pass@catalog.example/x", 1024, 5.0).status == 0

    class RedirectHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/redir":
                self.send_response(302)
                self.send_header("Location", "http://127.0.0.1:1/never")
                self.end_headers()
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, _format: str, *_args: Any) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
    port = server.server_address[1]
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        local_fetch = make_http_fetch(allow_insecure_http=True)
        res = local_fetch(f"http://127.0.0.1:{port}/redir", 1024, 5.0)
        assert res.status == 0 and res.error is not None and "redirect" in res.error.lower()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_pinned_url_fetched_once_and_non_network_catalog_error_is_unknown():
    cat = _catalog_doc()
    pinned_url = f"{BASE}/harbor/catalog.ddk.json"
    profile = {
        "catalogs": {"harbor": {"title": "Harbor", "url": pinned_url}},
        "rowSearch": [{"catalog": "harbor", "url": f"{WORKER}/harbor", "tables": [{"dataset": "vessels"}]}],
    }
    calls: list[str] = []
    routes = {
        pinned_url: _bytes(cat),
        f"{WORKER}/harbor/capabilities?tables=1": _bytes(_capabilities_doc("f" * 64)),
    }
    report = check_index_freshness(profile, fetch=_mock_fetch(routes, calls))
    assert report.overall_status == "fresh"
    assert calls.count(pinned_url) == 1

    bad_json_routes = {**routes, pinned_url: b"{not-json"}
    bad_report = check_index_freshness(profile, fetch=_mock_fetch(bad_json_routes))
    assert bad_report.offers[0].status == "unknown"


def test_cli_json_flag_formats_usage_errors_as_json(tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    profile_path = tmp_path / "profile.json"
    profile_path.write_text(json_dumps({"catalogs": {}}), encoding="utf-8")
    rc = cli_main(["index-freshness", str(profile_path), "--json", "--timeout", "999"])
    assert rc == 64
    err_doc = parse_json(capsys.readouterr().out.encode("utf-8"))
    assert err_doc["decision"] == "error"
    assert err_doc["operationalErrors"][0]["code"] == "CLI-USAGE"
