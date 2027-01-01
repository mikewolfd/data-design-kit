#!/usr/bin/env python3
"""Metadata-only backfill CLI for canonical `search-routing.json` release artifacts.

Dry-run is the default and writes zero remote or local objects. Explicit `--execute`
requires `--output-dir` and atomically stages immutable `search-routing.json` plus
updated `release.manifest.json` files locally without mutating live pointers or
`catalog.lock.json`.
"""

from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from typing import Any, Callable
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, build_opener

_SRC_DIR = Path(__file__).resolve().parents[1] / "src"
if str(_SRC_DIR) not in sys.path:
    sys.path.insert(0, str(_SRC_DIR))

from blake3 import blake3

from ddk.catalog_delivery import FrozenCatalogArtifact, FrozenCatalogRelease
from ddk.documents import parse_json
from ddk.publication import (
    JSON_CONTENT_TYPE,
    _NoRedirectHttpHandler,
    _canonical_json_bytes,
    _safe_rel_path,
    _search_routing_artifact,
    _validate_external_http_url,
)

USER_AGENT = "DDK-SearchRouting-Backfill/1.0"
MAX_META_BYTES = 2 << 20
MAX_CATALOG_BYTES = 64 << 20
MAX_SEARCH_ROUTING_BYTES = 512 * 1024
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_CATALOG_REL_RE = re.compile(r"^[0-9a-f]{64}/catalog/catalog\.ddk\.json$")
_DNS_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_PUBLIC_TLD_RE = re.compile(r"^[a-z]{2,63}$")
_PATH_SEG_RE = re.compile(r"^[\w.~-]+$")
_ROUTING_FIELDS = frozenset({
    "schema_version",
    "audience",
    "catalogSha256",
    "catalogId",
    "title",
    "rowSearchUrl",
    "datasets",
})
_DATASET_FIELDS = frozenset({
    "id",
    "alias",
    "versionId",
    "keyColumns",
    "binaryKeyColumns",
    "disclosure",
    "disclosedColumns",
    "withheldColumns",
})
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _fail(message: str) -> None:
    raise ValueError(message)


def _is_routing_name(value: Any) -> bool:
    return (
        isinstance(value, str)
        and bool(value)
        and value.strip() == value
        and _CONTROL_RE.search(value) is None
    )


def _validate_public_https_url(raw_url: Any, label: str) -> str:
    """Validate a public HTTPS URL with no credentials, query, fragment, or `.internal` host."""
    if not isinstance(raw_url, str) or not raw_url or any(ch.isspace() for ch in raw_url):
        _fail(f"{label}: URL must be a nonempty HTTPS string without whitespace")
    if not raw_url.startswith("https://"):
        _fail(f"{label}: URL must use https://")
    parsed = urlsplit(raw_url)
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        _fail(f"{label}: URL must not include credentials, query, or fragment")
    try:
        port = parsed.port
    except ValueError:
        _fail(f"{label}: URL has an invalid port")
    if port is not None and not (1 <= port <= 65535):
        _fail(f"{label}: URL port out of range")
    raw_host = parsed.hostname or ""
    norm_host = raw_host.rstrip(".").lower()
    if norm_host.endswith(".internal"):
        _fail(f"{label}: private .internal hostname is forbidden")
    if raw_host != norm_host:
        _fail(f"{label}: URL hostname must not carry trailing dots")
    _validate_external_http_url(raw_url, allow_insecure_http=False, allow_query=False)
    return raw_url


def _validate_public_row_search_url(raw_url: Any, label: str) -> str:
    """Match `viewer/src/server/search-routing.ts` + `offers.ts` public HTTPS rules."""
    url = _validate_public_https_url(raw_url, label)
    parsed = urlsplit(url)
    norm_host = (parsed.hostname or "").rstrip(".").lower()
    if norm_host == "localhost" or norm_host.endswith(".localhost") or len(norm_host) > 253:
        _fail(f"{label}: rowSearchUrl requires a public hostname")
    labels = norm_host.split(".")
    if (
        len(labels) < 2
        or not all(_DNS_LABEL_RE.fullmatch(part) for part in labels)
        or not _PUBLIC_TLD_RE.fullmatch(labels[-1])
    ):
        _fail(f"{label}: rowSearchUrl requires a public DNS hostname")
    parts = parsed.path.split("/")
    if not parsed.path.startswith("/") or len(parts) < 2 or not all(
        seg not in ("", ".", "..") and _PATH_SEG_RE.fullmatch(seg) for seg in parts[1:]
    ):
        _fail(f"{label}: rowSearchUrl requires a safe non-empty path")
    return url


def _validate_routing_document(
    raw: bytes,
    *,
    catalog_id: str,
    catalog_sha256: str,
    row_search_url: str,
    label: str,
) -> dict[str, Any]:
    """Mirror `viewer/src/server/search-routing.ts` checks in pure Python."""
    if len(raw) >= MAX_SEARCH_ROUTING_BYTES:
        _fail(f"{label}: search-routing.json exceeds {MAX_SEARCH_ROUTING_BYTES} bytes")
    doc = parse_json(raw)
    if not isinstance(doc, dict):
        _fail(f"{label}: search-routing.json must be a JSON object")
    if doc.get("audience") != "public":
        _fail(f"{label}: search-routing.json audience must be public")
    if doc.get("catalogSha256") != catalog_sha256:
        _fail(f"{label}: search-routing.json catalogSha256 mismatch")
    if doc.get("schema_version") != "ddk-search-routing-v1":
        _fail(f"{label}: unexpected schema_version")
    if not set(doc.keys()) <= _ROUTING_FIELDS:
        _fail(f"{label}: unexpected top-level fields in search-routing.json")
    if doc.get("catalogId") != catalog_id or not _is_routing_name(catalog_id):
        _fail(f"{label}: catalogId mismatch")
    if "title" in doc and not _is_routing_name(doc["title"]):
        _fail(f"{label}: invalid title")
    if doc.get("rowSearchUrl") != row_search_url:
        _fail(f"{label}: rowSearchUrl mismatch")
    datasets = doc.get("datasets")
    if not isinstance(datasets, list) or not datasets:
        _fail(f"{label}: datasets must be a non-empty list")
    seen: set[str] = set()
    for row in datasets:
        if not isinstance(row, dict) or not set(row.keys()) <= _DATASET_FIELDS:
            _fail(f"{label}: invalid dataset entry")
        did, alias, vid = row.get("id"), row.get("alias"), row.get("versionId")
        if not (_is_routing_name(did) and _is_routing_name(alias) and _is_routing_name(vid)):
            _fail(f"{label}: invalid dataset identifiers")
        if did in seen or alias in seen:
            _fail(f"{label}: duplicate dataset id or alias")
        seen.update((did, alias))
        keys = row.get("keyColumns")
        shown = row.get("disclosedColumns")
        withheld = row.get("withheldColumns")
        for arr_name, arr in (("keyColumns", keys), ("disclosedColumns", shown), ("withheldColumns", withheld)):
            if not isinstance(arr, list) or not all(_is_routing_name(x) for x in arr) or len(set(arr)) != len(arr):
                _fail(f"{label}: invalid {arr_name}")
        if "binaryKeyColumns" in row:
            bkeys = row["binaryKeyColumns"]
            if (
                not isinstance(bkeys, list)
                or not all(_is_routing_name(x) for x in bkeys)
                or len(set(bkeys)) != len(bkeys)
                or not set(bkeys) <= set(keys)
            ):
                _fail(f"{label}: invalid binaryKeyColumns")
        disclosure = row.get("disclosure")
        if disclosure not in ("disclosed", "withheld", "partial"):
            _fail(f"{label}: invalid disclosure value")
        if set(shown) & set(withheld):
            _fail(f"{label}: disclosedColumns and withheldColumns overlap")
        if disclosure == "withheld" and shown:
            _fail(f"{label}: withheld dataset must have empty disclosedColumns")
        if disclosure != "withheld" and not set(keys) <= set(shown):
            _fail(f"{label}: keyColumns must be disclosed")
    return doc


def _verify_with_viewer(raw: bytes, catalog_sha256: str, lock_sha256: str, catalog_name: str, catalog_id: str, row_search_url: str) -> None:
    viewer_dir = Path(__file__).resolve().parents[1] / "viewer"
    check = """
import {parseSearchRouting} from './src/server/search-routing.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const doc = JSON.parse(readFileSync(0, 'utf8'));
const [name, catalogId, rowSearchUrl, catalogSha256, lockSha256] = process.argv.slice(1);
const parsed = parseSearchRouting(
  doc,
  {id: name, catalogId, rowSearchUrl, audience: 'public'},
  {catalogSha256, lockSha256},
  () => assert.fail('must not load full catalog'),
);
assert.equal(parsed.rowSearchUrl, rowSearchUrl);
"""
    subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "-e", check,
         catalog_name, catalog_id, row_search_url, catalog_sha256, lock_sha256],
        cwd=viewer_dir,
        input=raw,
        check=True,
        timeout=20,
    )


def _http_fetch(url: str, max_bytes: int) -> bytes:
    safe_url = _validate_public_https_url(url, "fetch")
    req = Request(safe_url, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "identity"})
    with build_opener(_NoRedirectHttpHandler()).open(req, timeout=60) as resp:
        if resp.status != 200:
            _fail(f"HTTP {resp.status} fetching {safe_url}")
        body = resp.read(max_bytes + 1)
    if len(body) > max_bytes:
        _fail(f"Response exceeded {max_bytes} bytes for {safe_url}")
    return body


def _make_local_mirror_fetch(root: Path) -> Callable[[str, int], bytes]:
    resolved_root = root.resolve(strict=True)

    def _fetch(url: str, max_bytes: int) -> bytes:
        _validate_public_https_url(url, "mirror fetch")
        rel = _safe_rel_path(urlsplit(url).path.lstrip("/"), allow_equals=False)
        cursor = resolved_root
        for part in rel.split("/"):
            cursor = cursor / part
            if cursor.is_symlink():
                _fail(f"Local mirror contains symlink component: {rel}")
        target = cursor.resolve(strict=True)
        if not target.is_relative_to(resolved_root) or not target.is_file():
            _fail(f"Local mirror path escaped root or missing: {rel}")
        data = target.read_bytes()
        if len(data) > max_bytes:
            _fail(f"Local mirror file exceeded {max_bytes} bytes: {rel}")
        return data

    return _fetch


def _safe_atomic_write(output_dir: Path, rel_key: str, data: bytes) -> None:
    """Reject symlink components under `output_dir`, assert containment, and write atomically."""
    clean_rel = _safe_rel_path(rel_key, allow_equals=False)
    if output_dir.is_symlink():
        _fail(f"output_dir must not be a symlink: {output_dir}")
    parts = clean_rel.split("/")
    cursor = output_dir
    for part in parts[:-1]:
        cursor = cursor / part
        if cursor.is_symlink():
            _fail(f"Refusing symlink directory under output_dir: {clean_rel}")
    target = cursor / parts[-1]
    if target.is_symlink():
        _fail(f"Refusing symlink target under output_dir: {clean_rel}")
    output_dir.mkdir(parents=True, exist_ok=True)
    base_resolved = output_dir.resolve(strict=True)
    cursor = output_dir
    for part in parts[:-1]:
        cursor = cursor / part
        if cursor.is_symlink():
            _fail(f"Refusing symlink directory under output_dir: {clean_rel}")
        cursor.mkdir(exist_ok=True)
        if not cursor.resolve(strict=True).is_relative_to(base_resolved):
            _fail(f"Output directory escaped root: {clean_rel}")
    if target.is_symlink() or not target.parent.resolve(strict=True).is_relative_to(base_resolved):
        _fail(f"Output target escaped root: {clean_rel}")
    if target.exists() and not target.resolve().is_relative_to(base_resolved):
        _fail(f"Existing output target escaped root: {clean_rel}")
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".tmp-", delete=False) as tmp:
            tmp_path = Path(tmp.name)
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        if target.is_symlink():
            _fail(f"Refusing symlink target under output_dir: {clean_rel}")
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def _parse_overrides(entries: list[str]) -> dict[str, str]:
    overrides: dict[str, str] = {}
    for entry in entries:
        if "=" not in entry:
            _fail(f"Expected <catalog>=<https-url>, got {entry!r}")
        name, raw_url = entry.split("=", 1)
        name = name.strip()
        if not name or name in overrides:
            _fail(f"Duplicate or empty --row-search-url key: {name!r}")
        overrides[name] = _validate_public_row_search_url(raw_url.strip(), name)
    return overrides


def _process_catalog(
    name: str,
    member: dict[str, Any],
    federation_doc: dict[str, Any],
    overrides: dict[str, str],
    fetch: Callable[[str, int], bytes],
    *,
    execute: bool,
    output_dir: Path | None,
    verify_viewer: bool,
) -> dict[str, Any]:
    if not isinstance(member, dict):
        _fail(f"{name}: invalid catalog member entry")
    current_url = _validate_public_https_url(member.get("current"), f"{name}.current")
    if not urlsplit(current_url).path.endswith("/current.json"):
        _fail(f"{name}: member current URL must end with /current.json")
    cat_url = _validate_public_https_url(member.get("url"), f"{name}.url")
    releases_root = urljoin(urljoin(current_url, "."), "releases/")
    if not cat_url.startswith(releases_root) or not _CATALOG_REL_RE.fullmatch(cat_url.removeprefix(releases_root)):
        _fail(f"{name}: catalog URL must sit under {releases_root}<hex64>/catalog/catalog.ddk.json")
    expected_lock_url = urljoin(cat_url, "catalog.lock.json")
    lock_url = expected_lock_url if "lockUrl" not in member else _validate_public_https_url(member["lockUrl"], f"{name}.lockUrl")
    if lock_url != expected_lock_url:
        _fail(f"{name}: member lockUrl must equal {expected_lock_url}")
    manifest_url = urljoin(cat_url, "release.manifest.json")
    expected_cat_key = _safe_rel_path(urlsplit(cat_url).path.lstrip("/"), allow_equals=False)
    release_key_prefix = expected_cat_key.rsplit("/", 1)[0]
    routing_remote_key = _safe_rel_path(f"{release_key_prefix}/search-routing.json", allow_equals=False)
    manifest_remote_key = _safe_rel_path(f"{release_key_prefix}/release.manifest.json", allow_equals=False)

    expected_cat_sha = member.get("catalogSha256")
    expected_lock_sha = member.get("lockSha256")
    if not (
        isinstance(expected_cat_sha, str)
        and _HEX64_RE.fullmatch(expected_cat_sha)
        and isinstance(expected_lock_sha, str)
        and _HEX64_RE.fullmatch(expected_lock_sha)
    ):
        _fail(f"{name}: invalid catalog/lock sha256 in federation.json")

    if name in overrides:
        row_search_url = overrides[name]
    else:
        offer = next(
            (item for item in federation_doc.get("rowSearch", ()) if isinstance(item, dict) and item.get("catalog") == name),
            None,
        )
        if offer is None or "url" not in offer:
            _fail(f"{name}: no public rowSearch URL in federation.json (pass --row-search-url {name}=https://...)")
        row_search_url = _validate_public_row_search_url(offer["url"], name)

    catalog_bytes = fetch(cat_url, MAX_CATALOG_BYTES)
    lock_bytes = fetch(lock_url, MAX_META_BYTES)
    manifest_bytes = fetch(manifest_url, MAX_META_BYTES)

    if sha256(catalog_bytes).hexdigest() != expected_cat_sha:
        _fail(f"{name}: catalog.ddk.json SHA-256 mismatch against federation pin")
    if sha256(lock_bytes).hexdigest() != expected_lock_sha:
        _fail(f"{name}: catalog.lock.json SHA-256 mismatch against federation pin")

    catalog = parse_json(catalog_bytes)
    lock = parse_json(lock_bytes)
    manifest = parse_json(manifest_bytes)
    if not isinstance(manifest, dict) or not isinstance(manifest.get("catalog_artifacts"), list):
        _fail(f"{name}: invalid release.manifest.json")

    orig_artifacts = list(manifest["catalog_artifacts"])
    orig_by_name: dict[str, dict[str, Any]] = {}
    for entry in orig_artifacts:
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
            _fail(f"{name}: invalid catalog_artifacts entry")
        if entry["name"] in orig_by_name:
            _fail(f"{name}: duplicate catalog artifact {entry['name']!r}")
        orig_by_name[entry["name"]] = entry

    cat_art = orig_by_name.get("catalog.ddk.json")
    lock_art = orig_by_name.get("catalog.lock.json")
    if not cat_art or cat_art.get("sha256") != expected_cat_sha:
        _fail(f"{name}: release.manifest.json catalog.ddk.json pin mismatch")
    if cat_art.get("remote_key") != expected_cat_key:
        _fail(f"{name}: release.manifest.json catalog.ddk.json remote_key mismatch")
    if not lock_art or lock_art.get("sha256") != expected_lock_sha:
        _fail(f"{name}: release.manifest.json catalog.lock.json pin mismatch")

    frozen_cat = FrozenCatalogArtifact(
        name="catalog.ddk.json",
        content_type=JSON_CONTENT_TYPE,
        size=len(catalog_bytes),
        sha256=expected_cat_sha,
        blake3=blake3(catalog_bytes).hexdigest(),
        bytes=catalog_bytes,
    )
    release = FrozenCatalogRelease(
        directory=Path("."),
        catalog=catalog,
        report={},
        lock=lock,
        lock_sha256=expected_lock_sha,
        catalog_sha256=expected_cat_sha,
        artifacts=(frozen_cat,),
    )
    routing = _search_routing_artifact(release, row_search_url)
    if routing is None:
        _fail(f"{name}: _search_routing_artifact returned None (check audience and dataset disclosure)")
    _validate_routing_document(
        routing.bytes,
        catalog_id=catalog["id"],
        catalog_sha256=expected_cat_sha,
        row_search_url=row_search_url,
        label=name,
    )
    if verify_viewer:
        _verify_with_viewer(
            routing.bytes, expected_cat_sha, expected_lock_sha, name, catalog["id"], row_search_url
        )

    routing_pin = {
        "name": "search-routing.json",
        "remote_key": routing_remote_key,
        "sha256": routing.sha256,
        "blake3": routing.blake3,
        "size": routing.size,
    }
    already_present = False
    if "search-routing.json" in orig_by_name:
        existing_pin = orig_by_name["search-routing.json"]
        if (
            existing_pin.get("sha256") != routing.sha256
            or existing_pin.get("blake3") != routing.blake3
            or existing_pin.get("size") != routing.size
            or existing_pin.get("remote_key") != routing_remote_key
        ):
            _fail(f"{name}: existing search-routing.json pin conflicts with computed artifact")
        updated_artifacts = orig_artifacts
        already_present = True
    else:
        updated_artifacts = [*orig_artifacts, routing_pin]

    updated_manifest = {**manifest, "catalog_artifacts": updated_artifacts}
    updated_manifest_bytes = _canonical_json_bytes(updated_manifest)

    # Strict immutability assertions against serialized output bytes: only search-routing.json may be added.
    parsed_updated = json.loads(updated_manifest_bytes.decode("utf-8"))
    orig_tables_bytes = _canonical_json_bytes(manifest.get("logical_tables"))
    new_tables_bytes = _canonical_json_bytes(parsed_updated.get("logical_tables"))
    tables_unchanged = (
        orig_tables_bytes == new_tables_bytes
        and parsed_updated.get("logical_tables") == manifest.get("logical_tables")
    )
    other_unchanged = parsed_updated["catalog_artifacts"][: len(orig_artifacts)] == orig_artifacts
    lock_unchanged = sha256(lock_bytes).hexdigest() == expected_lock_sha
    if not (tables_unchanged and other_unchanged and lock_unchanged):
        _fail(f"{name}: immutability invariant failed")

    if execute:
        assert output_dir is not None
        _safe_atomic_write(output_dir, routing_remote_key, routing.bytes)
        _safe_atomic_write(output_dir, manifest_remote_key, updated_manifest_bytes)

    return {
        "catalog": name,
        "release_id": manifest.get("release_id") or member.get("releaseId"),
        "row_search_url": row_search_url,
        "routing_bytes": routing.size,
        "routing_sha256": routing.sha256,
        "routing_remote_key": routing_remote_key,
        "manifest_sha256": sha256(updated_manifest_bytes).hexdigest(),
        "already_present": already_present,
        "lock_unchanged": lock_unchanged,
        "tables_unchanged": tables_unchanged,
        "other_artifacts_unchanged": other_unchanged,
        "dry_run": not execute,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--federation-url", required=True, help="HTTPS URL of federation current.json")
    parser.add_argument("--catalog", default="all", help="Catalog registration ID or 'all'")
    parser.add_argument(
        "--row-search-url",
        action="append",
        default=[],
        help="Optional public HTTPS override <catalog>=<https-url> (forbids .internal)",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", default=True, help="Validate and report only (default)")
    mode.add_argument("--execute", action="store_true", default=False, help="Stage artifacts locally to --output-dir")
    parser.add_argument("--output-dir", type=Path, default=None, help="Local staging directory required with --execute")
    parser.add_argument(
        "--local-mirror",
        type=Path,
        default=None,
        help="Read-only local mirror directory (for offline --dry-run verification only)",
    )
    parser.add_argument(
        "--verify-viewer",
        action="store_true",
        default=False,
        help="Validate generated search-routing.json using viewer/src/server/search-routing.ts",
    )
    args = parser.parse_args(argv)
    execute = bool(args.execute)
    if execute and args.local_mirror is not None:
        parser.error("--execute cannot be combined with --local-mirror")
    if execute and args.output_dir is None:
        parser.error("--execute requires --output-dir (never mutates remote R2 pointers directly)")

    fed_url = _validate_public_https_url(args.federation_url, "--federation-url")
    if not urlsplit(fed_url).path.endswith("/current.json"):
        parser.error("--federation-url must be an HTTPS URL ending in /current.json")
    overrides = _parse_overrides(args.row_search_url)
    fetch = _make_local_mirror_fetch(args.local_mirror) if args.local_mirror is not None else _http_fetch

    pointer = parse_json(fetch(fed_url, MAX_META_BYTES))
    base_url = urljoin(fed_url, ".")
    fed_ref = pointer.get("federation") if isinstance(pointer, dict) else None
    if (
        not isinstance(pointer, dict)
        or pointer.get("schema_version") != "ddk-federation-pointer-v1"
        or pointer.get("id") != base_url
        or not isinstance(fed_ref, dict)
        or pointer.get("release_id") != fed_ref.get("sha256")
    ):
        _fail("Invalid federation current.json pointer")
    fed_sha = fed_ref.get("sha256")
    fed_size = fed_ref.get("size")
    if not (isinstance(fed_sha, str) and _HEX64_RE.fullmatch(fed_sha)):
        _fail("Invalid federation.json sha256 in pointer")
    if type(fed_size) is not int or not (0 < fed_size <= MAX_META_BYTES):
        _fail("Invalid federation.json size in pointer")
    expected_fed_url = base_url + f"releases/{fed_sha}/federation.json"
    if fed_ref.get("url") != expected_fed_url:
        _fail(f"federation.json URL must equal {expected_fed_url}")
    fed_bytes = fetch(expected_fed_url, fed_size)
    if len(fed_bytes) != fed_size or sha256(fed_bytes).hexdigest() != fed_sha:
        _fail("federation.json size or SHA-256 mismatch")
    federation_doc = parse_json(fed_bytes)
    catalogs = federation_doc.get("catalogs") if isinstance(federation_doc, dict) else None
    if not isinstance(catalogs, dict) or not catalogs:
        _fail("federation.json contains no catalogs")

    if args.catalog == "all":
        targets = sorted(catalogs.keys())
    else:
        if args.catalog not in catalogs:
            _fail(f"Unknown catalog {args.catalog!r}; available: {', '.join(sorted(catalogs))}")
        targets = [args.catalog]

    summaries = [
        _process_catalog(
            name,
            catalogs[name],
            federation_doc,
            overrides,
            fetch,
            execute=execute,
            output_dir=args.output_dir,
            verify_viewer=bool(args.verify_viewer),
        )
        for name in targets
    ]
    print(json.dumps({"dry_run": not execute, "catalogs": summaries}, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
