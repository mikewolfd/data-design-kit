#!/usr/bin/env python3
"""Read-only Layer 1 shadow-mode consumer parity gate for Congressional Tech and SpicyRegs R2 bridges."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import struct
import sys
import urllib.request
from typing import Any

USER_AGENT = "ddk-shadow-parity/1.0"
MAX_FOOTER_BYTES = 16 * 1024 * 1024

CT_ORIGIN = "https://congressional-data.spicygov.ai"
CT_POINTER_KEY = "ddk-catalogs/congressional-tech/current.json"
CT_LEGACY_MANIFEST_URL = f"{CT_ORIGIN}/viewer-publications/manifest.json"
CT_BODY_TEXT_URL = f"{CT_ORIGIN}/derived/body_text/current.json"

SR_ORIGIN = "https://data.spicygov.ai"
SR_POINTER_KEY = "ddk-catalogs/spicy-regs/current.json"
SR_LEGACY_PUB_V2_URL = f"{SR_ORIGIN}/publication.v2.json"
SR_LEGACY_RULEMAKING_URL = f"{SR_ORIGIN}/materialized/rulemaking/latest.json"

CT_REPRESENTATIVE_TABLES = ("meetings", "witnesses", "committees", "detail")
SR_REPRESENTATIVE_TABLES = (
    "congress-bills",
    "members",
    "roll-call-votes",
    "amendments",
    "nominations",
    "committee-assignments",
    "federal-register",
    "agency-lifecycle-stats",
    "proceedings",
)
SR_PILOT_FAMILIES: dict[str, str] = {
    "amendments": "amendments",
    "bill-family": "congress-bills",
    "committee-rosters": "committee-assignments",
    "members": "members",
    "nominations": "nominations",
    "roll-call-votes": "roll-call-votes",
    "federal-register": "federal-register",
}


def http_get(url: str, *, extra_headers: dict[str, str] | None = None, timeout: int = 30) -> tuple[int, dict[str, str], bytes]:
    headers = {"User-Agent": USER_AGENT, "Connection": "close", **(extra_headers or {})}
    last_exc: Exception | None = None
    for _attempt in range(3):
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
        except urllib.error.HTTPError:
            raise
        except Exception as exc:
            last_exc = exc
    assert last_exc is not None
    raise last_exc


def http_head(url: str, *, timeout: int = 20) -> tuple[int, dict[str, str]]:
    last_exc: Exception | None = None
    for _attempt in range(3):
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Connection": "close"}, method="HEAD")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, {k.lower(): v for k, v in resp.headers.items()}
        except urllib.error.HTTPError:
            raise
        except Exception as exc:
            last_exc = exc
    assert last_exc is not None
    raise last_exc


def fetch_json(url: str, *, expected_sha256: str | None = None) -> tuple[Any, str, int]:
    status, _headers, raw = http_get(url)
    if status != 200:
        raise RuntimeError(f"Expected HTTP 200 for {url}, got {status}")
    digest = sha256(raw).hexdigest()
    if expected_sha256 is not None and digest != expected_sha256:
        raise RuntimeError(f"SHA-256 mismatch for {url}: expected {expected_sha256}, got {digest}")
    return json.loads(raw.decode("utf-8")), digest, len(raw)


def verify_parquet_range_tail(url: str, expected_byte_size: int | None = None) -> dict[str, Any]:
    status, head_headers = http_head(url)
    if status != 200:
        raise RuntimeError(f"HEAD {url} returned HTTP {status}")
    cl_raw = head_headers.get("content-length")
    if not cl_raw or not cl_raw.isdigit():
        raise RuntimeError(f"HEAD {url} missing numeric Content-Length")
    file_size = int(cl_raw)
    if expected_byte_size is not None and file_size != expected_byte_size:
        raise RuntimeError(f"Byte size mismatch for {url}: catalog={expected_byte_size}, head={file_size}")
    if file_size < 12:
        raise RuntimeError(f"Parquet file {url} too small: {file_size} bytes")

    tail_start = max(0, file_size - 8)
    r_status, r_headers, tail = http_get(
        url,
        extra_headers={"Range": f"bytes={tail_start}-{file_size - 1}", "Accept-Encoding": "identity"},
    )
    if r_status != 206 or len(tail) != 8:
        raise RuntimeError(f"Range tail {url} returned status={r_status}, len={len(tail)}")
    if tail[4:] != b"PAR1":
        raise RuntimeError(f"Missing PAR1 trailer for {url}: {tail[4:]!r}")
    footer_len = struct.unpack("<I", tail[:4])[0]
    if footer_len <= 0 or footer_len > MAX_FOOTER_BYTES or footer_len + 8 > file_size:
        raise RuntimeError(
            f"Footer length {footer_len} out of bounded cap ({MAX_FOOTER_BYTES}) for {url}"
        )

    h_status, _h_headers, magic = http_get(
        url,
        extra_headers={"Range": "bytes=0-3", "Accept-Encoding": "identity"},
    )
    if h_status != 206 or magic != b"PAR1":
        raise RuntimeError(f"Missing leading PAR1 magic for {url}: status={h_status}, magic={magic!r}")
    return {
        "file_bytes": file_size,
        "footer_bytes": footer_len,
        "etag": head_headers.get("etag") or r_headers.get("etag"),
    }


def verify_bridge_chain(origin: str, pointer_key: str) -> dict[str, Any]:
    pointer, pointer_sha, _ = fetch_json(f"{origin}/{pointer_key}")
    if pointer.get("schema_version") != "ddk-remote-pointer-v1":
        raise RuntimeError(f"Unexpected pointer schema_version for {origin}/{pointer_key}")
    rel_manifest_ref = pointer["release_manifest"]
    manifest, manifest_sha, _ = fetch_json(
        f"{origin}/{rel_manifest_ref['remote_key']}",
        expected_sha256=rel_manifest_ref["sha256"],
    )

    artifacts = {art["name"]: art for art in manifest.get("catalog_artifacts", [])}
    lock_art = artifacts.get("catalog.lock.json")
    if not lock_art:
        raise RuntimeError(f"Release manifest {rel_manifest_ref['remote_key']} missing catalog.lock.json")
    lock_doc, _, _ = fetch_json(f"{origin}/{lock_art['remote_key']}", expected_sha256=lock_art["sha256"])
    output_set = {row["path"]: row["sha256"] for row in lock_doc.get("extensions", {}).get("urn:ddk:catalog:output-set", [])}

    verified_catalog_artifacts: dict[str, str] = {}
    parsed_docs: dict[str, Any] = {}
    for name in ("catalog.ddk.json", "catalog.report.json", "discovery.dcat.json", "discovery.graph.jsonld"):
        art = artifacts.get(name)
        if not art:
            raise RuntimeError(f"Missing {name} in release.manifest catalog_artifacts")
        expected_sha = output_set.get(name)
        if expected_sha and art["sha256"] != expected_sha:
            raise RuntimeError(f"Manifest/lock sha256 disagreement for {name}: {art['sha256']} vs {expected_sha}")
        doc, actual_sha, _ = fetch_json(f"{origin}/{art['remote_key']}", expected_sha256=art["sha256"])
        verified_catalog_artifacts[name] = actual_sha
        parsed_docs[name] = doc

    iceberg_pins = manifest.get("iceberg_snapshots") or pointer.get("iceberg_snapshots") or []

    def _check_iceberg_pin(pin: dict[str, Any]) -> None:
        meta_url = pin["metadata_location"]
        meta_doc, meta_sha, _ = fetch_json(meta_url, expected_sha256=pin["metadata_sha256"])
        if meta_sha != pin["metadata_sha256"]:
            raise RuntimeError(f"Iceberg metadata sha256 mismatch for {pin['table_name']}")
        if meta_doc.get("format-version") != 2:
            raise RuntimeError(f"Iceberg metadata format-version != 2 for {pin['table_name']}")
        if meta_doc.get("current-snapshot-id") != pin.get("snapshot_id"):
            raise RuntimeError(f"Iceberg current-snapshot-id mismatch for {pin['table_name']}")
        snaps = meta_doc.get("snapshots") or []
        if not snaps or snaps[0].get("manifest-list") != pin.get("manifest_list"):
            raise RuntimeError(f"Iceberg manifest-list reference mismatch for {pin['table_name']}")

    with ThreadPoolExecutor(max_workers=6) as pool:
        for _ in pool.map(_check_iceberg_pin, iceberg_pins):
            pass
    verified_iceberg = len(iceberg_pins)

    return {
        "pointer_sha256": pointer_sha,
        "manifest_sha256": manifest_sha,
        "release_id": manifest.get("release_id") or pointer.get("release_id"),
        "lock_sha256": lock_art["sha256"],
        "catalog_artifacts": verified_catalog_artifacts,
        "iceberg_snapshots_verified": verified_iceberg,
        "catalog": parsed_docs["catalog.ddk.json"],
        "report": parsed_docs["catalog.report.json"],
    }


def index_active_representations(catalog: dict[str, Any]) -> dict[str, dict[str, Any]]:
    version_by_id = {v["id"]: v for v in catalog.get("versions", [])}
    reps_by_dataset: dict[str, dict[str, Any]] = {}
    for rep in catalog.get("representations", []):
        ver = version_by_id.get(rep.get("version"))
        if not ver:
            continue
        ds = ver["dataset"]
        if ds not in reps_by_dataset:
            reps_by_dataset[ds] = {"version": ver, "representation": rep}
    return reps_by_dataset


def check_ct_parity() -> dict[str, Any]:
    bridge = verify_bridge_chain(CT_ORIGIN, CT_POINTER_KEY)
    catalog = bridge["catalog"]
    datasets = catalog.get("datasets", [])
    if len(datasets) != 35 or bridge["iceberg_snapshots_verified"] != 35:
        raise RuntimeError(
            f"Expected 35 CT datasets and 35 Iceberg snapshots, got {len(datasets)} / {bridge['iceberg_snapshots_verified']}"
        )

    legacy_ptr, _, _ = fetch_json(CT_LEGACY_MANIFEST_URL)
    legacy_rel_id = legacy_ptr["release_id"]
    legacy_rel, _, _ = fetch_json(f"{CT_ORIGIN}/viewer-publications/releases/{legacy_rel_id}/manifest.json")
    body_text_ptr, _, _ = fetch_json(CT_BODY_TEXT_URL)

    if body_text_ptr.get("release_id") != legacy_rel_id:
        raise RuntimeError(
            f"CT body_text release {body_text_ptr.get('release_id')} != legacy release {legacy_rel_id}"
        )

    catalog_json_text = json.dumps(catalog)
    if legacy_rel_id not in catalog_json_text or body_text_ptr["sha256"] not in catalog_json_text:
        raise RuntimeError("CT catalog.ddk.json is missing live release_id or BodyTextSSOT sha256 binding")

    active_by_ds = index_active_representations(catalog)
    sha_to_rep = {
        entry["version"]["reference"]["value"]["sha256"]: (ds, entry)
        for ds, entry in active_by_ds.items()
    }

    legacy_files = [
        lf for lf in legacy_rel.get("files", [])
        if str(lf.get("name", "")).endswith(".parquet")
    ]
    if len(legacy_files) != 35:
        raise RuntimeError(f"Expected 35 legacy .parquet files in CT release {legacy_rel_id}, got {len(legacy_files)}")
    row_mismatches: list[str] = []
    for lf in legacy_files:
        sha = lf.get("sha256")
        if sha not in sha_to_rep:
            row_mismatches.append(f"Missing legacy file {lf.get('name')} ({sha}) in CT bridge")
            continue
        ds, entry = sha_to_rep[sha]
        rep = entry["representation"]
        if rep.get("rowCount") != lf.get("rows") or rep.get("byteSize") != lf.get("size"):
            row_mismatches.append(
                f"Parity mismatch on {ds}: rows={rep.get('rowCount')} vs {lf.get('rows')}, bytes={rep.get('byteSize')} vs {lf.get('size')}"
            )
    if row_mismatches:
        raise RuntimeError("CT legacy release parity failures: " + "; ".join(row_mismatches))

    range_checks: dict[str, Any] = {}
    for alias in CT_REPRESENTATIVE_TABLES:
        rep = active_by_ds[alias]["representation"]
        range_checks[alias] = verify_parquet_range_tail(rep["location"], rep.get("byteSize"))

    return {
        "bridge_release_id": bridge["release_id"],
        "legacy_release_id": legacy_rel_id,
        "body_text_sha256": body_text_ptr["sha256"],
        "datasets": len(datasets),
        "legacy_files_matched": len(legacy_files),
        "iceberg_snapshots_verified": bridge["iceberg_snapshots_verified"],
        "range_tail_checks": range_checks,
        "consumer_readback_parity": "passed",
    }


def check_sr_parity(allow_stale_spicy_regs: bool) -> dict[str, Any]:
    bridge = verify_bridge_chain(SR_ORIGIN, SR_POINTER_KEY)
    catalog = bridge["catalog"]
    datasets = catalog.get("datasets", [])
    if len(datasets) != 40 or bridge["iceberg_snapshots_verified"] != 40:
        raise RuntimeError(
            f"Expected 40 SR datasets and 40 Iceberg snapshots, got {len(datasets)} / {bridge['iceberg_snapshots_verified']}"
        )

    active_by_ds = index_active_representations(catalog)
    range_checks: dict[str, Any] = {}
    for alias in SR_REPRESENTATIVE_TABLES:
        rep = active_by_ds[alias]["representation"]
        loc = rep["location"] if rep.get("location") else rep["members"][0]["path"]
        expected_size = rep.get("byteSize") if rep.get("location") else rep["members"][0].get("byteSize")
        range_checks[alias] = verify_parquet_range_tail(loc, expected_size)

    pub_v2, _, _ = fetch_json(SR_LEGACY_PUB_V2_URL)
    rm_latest, _, _ = fetch_json(SR_LEGACY_RULEMAKING_URL)
    stale_families: dict[str, dict[str, str]] = {}
    for fam, rep_ds in SR_PILOT_FAMILIES.items():
        live_prefix = pub_v2["families"][fam]["prefix"]
        bridge_key = active_by_ds[rep_ds]["version"]["reference"]["value"]["remoteKey"]
        if not bridge_key.startswith(f"{live_prefix}/"):
            stale_families[fam] = {
                "dataset": rep_ds,
                "bridge_key": bridge_key,
                "live_prefix": live_prefix,
            }

    rm_bridge_key = active_by_ds["agency-lifecycle-stats"]["version"]["reference"]["value"]["remoteKey"]
    live_rm_snap = rm_latest["snapshot_id"]
    if f"/{live_rm_snap}/" not in rm_bridge_key:
        stale_families["rulemaking"] = {
            "dataset": "agency-lifecycle-stats",
            "bridge_key": rm_bridge_key,
            "live_snapshot_id": live_rm_snap,
        }

    if stale_families and not allow_stale_spicy_regs:
        raise RuntimeError(
            "SpicyRegs bridge is stale vs live legacy pointers across "
            f"{len(stale_families)}/8 pilot families (blocked by ss-ixig): {sorted(stale_families)}. "
            "Pass --allow-stale-spicy-regs to verify read-only consumer parity separately."
        )

    return {
        "bridge_release_id": bridge["release_id"],
        "datasets": len(datasets),
        "iceberg_snapshots_verified": bridge["iceberg_snapshots_verified"],
        "range_tail_checks": range_checks,
        "upstream_freshness": "fresh" if not stale_families else "stale_blocked_by_ss_ixig",
        "stale_pilot_families": stale_families,
        "consumer_readback_parity": "passed",
    }


def snapshot_legacy_pointers() -> dict[str, str]:
    urls = (
        CT_LEGACY_MANIFEST_URL,
        CT_BODY_TEXT_URL,
        SR_LEGACY_PUB_V2_URL,
        SR_LEGACY_RULEMAKING_URL,
    )
    return {url: fetch_json(url)[1] for url in urls}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--allow-stale-spicy-regs",
        action="store_true",
        help="Allow consumer readback parity pass when SpicyRegs upstream freshness is blocked by ss-ixig.",
    )
    parser.add_argument("--json-out", type=Path, help="Optional path to write full JSON parity receipt.")
    args = parser.parse_args(argv)

    before_pointers = snapshot_legacy_pointers()
    try:
        ct_result = check_ct_parity()
        sr_result = check_sr_parity(allow_stale_spicy_regs=args.allow_stale_spicy_regs)
    except Exception as exc:
        receipt = {
            "status": "failed",
            "error": str(exc),
        }
        if args.json_out:
            args.json_out.parent.mkdir(parents=True, exist_ok=True)
            args.json_out.write_text(json.dumps(receipt, indent=2) + "\n")
        print(json.dumps(receipt, indent=2), file=sys.stderr)
        return 1

    after_pointers = snapshot_legacy_pointers()
    if before_pointers != after_pointers:
        raise RuntimeError("Legacy pointer digest changed during read-only parity gate!")

    receipt = {
        "status": "ok_with_stale_upstream_warning" if sr_result["stale_pilot_families"] else "ok",
        "legacy_pointers_unchanged": True,
        "legacy_pointer_sha256": after_pointers,
        "congressional_tech": ct_result,
        "spicy_regs": sr_result,
    }
    encoded = json.dumps(receipt, indent=2) + "\n"
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(encoded)
    print(encoded, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
