"""Shared remote publication planning, guarded CAS execution, and readback verification.

One product-agnostic publication layer for any DDK catalog and DocSpec managed job:
- pins accepted whole-job Parquet outputs into declared logical table partitions;
- bundles frozen catalog artifacts (catalog.ddk.json, catalog.lock.json,
  catalog.report.json, and companion SQL/schema artifacts);
- delegates immutable remote object upload, guarded CAS pointer swap, cold
  reconciliation, guarded restore, orphan cleanup protection, and native
  readback verification to `docspec remote-publication`;
- never stores cloud credentials in configs, requests, or retained receipts.
"""

import base64
from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass, field
from hashlib import md5, sha256
from pathlib import Path, PurePosixPath
import re
from types import MappingProxyType

from blake3 import blake3

from .adapters.docspec_publication import (
    validate_remote_destination_config,
    validate_remote_publication_receipt,
)
from .catalog_access import CatalogError
from .catalog_delivery import CatalogArtifacts, FrozenCatalogRelease, export_frozen_catalog_release
from .catalog_managed_jobs import managed_job_publication_inputs
from .documents import json_dumps, parse_json
from .locks import verify_remote_release_lock_pin


POINTER_SCHEMA_VERSION = "ddk-remote-pointer-v1"
PARQUET_CONTENT_TYPE = "application/vnd.apache.parquet"
JSON_CONTENT_TYPE = "application/json"
DEFAULT_POINTER_CACHE_CONTROL = "no-store"
_SAFE_PART = re.compile(r"^[A-Za-z0-9._=-]{1,128}$")
_SAFE_KEY_PART = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_HEX64 = re.compile(r"^[0-9a-f]{64}$")


def _need(condition, message):
    if not condition:
        raise CatalogError("CATALOG-PUBLICATION", message)


def _canonical_json_bytes(value):
    return json_dumps(value, sort_keys=True).encode("utf-8")


def _safe_rel_path(path_str, *, allow_equals=True):
    _need(isinstance(path_str, str) and bool(path_str), "Remote relative path must be a nonempty string")
    rel = PurePosixPath(path_str)
    pattern = _SAFE_PART if allow_equals else _SAFE_KEY_PART
    _need(
        rel.as_posix() == path_str
        and not rel.is_absolute()
        and not any(part in {"", ".", ".."} or not pattern.fullmatch(part) for part in rel.parts)
        and "\\" not in path_str,
        f"Unsafe remote publication relative path: {path_str!r}",
    )
    return path_str


def default_partition_remote_rel_key(table_name, partition_keys, partition_values, *, filename="part.parquet"):
    """Build deterministic Hive-style remote member path under tables/<table_name>/."""
    _need(_SAFE_KEY_PART.fullmatch(table_name or ""), f"Invalid logical table name: {table_name!r}")
    _need(_SAFE_KEY_PART.fullmatch(filename or ""), f"Invalid member filename: {filename!r}")
    segments = ["tables", table_name]
    for key in partition_keys:
        _need(_SAFE_KEY_PART.fullmatch(key or ""), f"Invalid partition key: {key!r}")
        value = partition_values[key]
        _need(isinstance(value, str) and _SAFE_KEY_PART.fullmatch(value),
              f"Invalid partition value for {key!r}: {value!r}")
        segments.append(f"{key}={value}")
    segments.append(filename)
    return "/".join(segments)


@dataclass(frozen=True)
class RemoteDestination:
    """Remote S3-compatible prefix and env-var credential bindings."""

    owned_prefix: str
    properties: Mapping[str, str] = field(default_factory=dict)
    secret_env: Mapping[str, str] = field(default_factory=dict)
    release_prefix: str = "releases"
    pointer_key: str = "current.json"

    def __post_init__(self):
        validated = validate_remote_destination_config({
            "owned_prefix": self.owned_prefix,
            "properties": dict(self.properties),
            "secret_env": dict(self.secret_env),
            "release_prefix": self.release_prefix,
            "pointer_key": self.pointer_key,
        })
        object.__setattr__(self, "properties", MappingProxyType(validated["properties"]))
        object.__setattr__(self, "secret_env", MappingProxyType(validated["secret_env"]))
        _safe_rel_path(self.release_prefix, allow_equals=False)
        _safe_rel_path(self.pointer_key, allow_equals=False)

    def to_payload(self):
        return {
            "owned_prefix": self.owned_prefix,
            "properties": dict(self.properties),
            "secret_env": dict(self.secret_env),
            "release_prefix": self.release_prefix,
            "pointer_key": self.pointer_key,
        }


@dataclass(frozen=True)
class ExpectedPointer:
    """Optimistic concurrency precondition on the live CAS pointer."""

    kind: str
    etag: str | None = None
    sha256: str | None = None
    size: int | None = None

    @classmethod
    def absent(cls):
        return cls(kind="absent")

    @classmethod
    def present(cls, etag, sha256_hex, size):
        _need(isinstance(etag, str) and bool(etag), "Expected CAS pointer requires nonempty etag")
        _need(isinstance(sha256_hex, str) and bool(_HEX64.fullmatch(sha256_hex)),
              "Expected CAS pointer requires 64-hex sha256")
        _need(type(size) is int and size > 0, "Expected CAS pointer requires positive integer size")
        return cls(kind="present", etag=etag, sha256=sha256_hex, size=size)

    def to_payload(self):
        if self.kind == "absent":
            return {"kind": "absent"}
        if self.kind == "present":
            return {
                "kind": "present",
                "etag": self.etag,
                "sha256": self.sha256,
                "size": self.size,
            }
        raise CatalogError("CATALOG-PUBLICATION", f"Unsupported ExpectedPointer kind: {self.kind!r}")


@dataclass(frozen=True)
class LogicalTableMemberSpec:
    """Mapping from one sealed whole-job Parquet output to one logical-table partition."""

    output_name: str
    partition_values: Mapping[str, str] = field(default_factory=dict)
    remote_rel_key: str | None = None
    content_type: str = PARQUET_CONTENT_TYPE

    def __post_init__(self):
        _need(isinstance(self.output_name, str) and bool(self.output_name),
              "Logical table member requires nonempty output_name")
        _need(isinstance(self.partition_values, Mapping)
              and all(isinstance(k, str) and isinstance(v, str) for k, v in self.partition_values.items()),
              "Partition values must map string partition names to string values")
        object.__setattr__(self, "partition_values", MappingProxyType(dict(self.partition_values)))
        if self.remote_rel_key is not None:
            _safe_rel_path(self.remote_rel_key, allow_equals=True)


@dataclass(frozen=True)
class LogicalTableSpec:
    """Logical dataset table grouping one or more whole-job Parquet partitions/members."""

    table_name: str
    partition_keys: tuple[str, ...] = ()
    members: tuple[LogicalTableMemberSpec, ...] = ()

    def __post_init__(self):
        _need(_SAFE_KEY_PART.fullmatch(self.table_name or ""),
              f"Invalid logical table name: {self.table_name!r}")
        keys = tuple(self.partition_keys)
        _need(len(keys) == len(set(keys)) and all(_SAFE_KEY_PART.fullmatch(k or "") for k in keys),
              f"Invalid or duplicate partition keys for table {self.table_name!r}")
        members = tuple(self.members)
        _need(bool(members), f"Logical table {self.table_name!r} requires at least one member")
        object.__setattr__(self, "partition_keys", keys)
        object.__setattr__(self, "members", members)


@dataclass(frozen=True)
class RemotePublicationPlan:
    """Self-contained immutable remote publication request and CAS pointer payload."""

    release_id: str
    publish_command: Mapping
    pointer_bytes: bytes
    pointer_sha256: str
    pointer_size: int
    manifest_bytes: bytes
    manifest_sha256: str
    manifest_blake3: str
    remote_keys: tuple[str, ...]


def _normalize_catalog_release(catalog_release):
    if isinstance(catalog_release, FrozenCatalogRelease):
        return catalog_release
    if isinstance(catalog_release, (CatalogArtifacts, str, Path)):
        return export_frozen_catalog_release(catalog_release)
    raise CatalogError("CATALOG-PUBLICATION", "Unsupported catalog_release type for remote publication")


def _compute_release_id(job_inputs, release, logical_tables_payload, private_outputs):
    seed = {
        "dataset": job_inputs["dataset"],
        "candidate_manifest_digest": job_inputs["candidate"]["manifest"]["digest"],
        "policy_id": job_inputs["policy_id"],
        "lock_sha256": release.lock_sha256,
        "catalog_sha256": release.catalog_sha256,
        "logical_tables": logical_tables_payload,
        "private_outputs": sorted(private_outputs),
    }
    return sha256(_canonical_json_bytes(seed)).hexdigest()


def _stage_artifact_entry(artifact, remote_key, staging_dir):
    entry = {
        "name": artifact["name"],
        "remote_key": remote_key,
        "content_type": artifact["content_type"],
        "size": artifact["size"],
        "sha256": artifact["sha256"],
        "blake3": artifact["blake3"],
    }
    raw = artifact["bytes"]
    if staging_dir is not None:
        staging_root = Path(staging_dir).resolve()
        staging_root.mkdir(parents=True, exist_ok=True)
        staged = staging_root / f"{artifact['sha256']}-{PurePosixPath(artifact['name']).name}"
        if not staged.exists():
            staged.write_bytes(raw)
        entry["path"] = str(staged)
    else:
        entry["bytes_base64"] = base64.b64encode(raw).decode("ascii")
    return entry


def build_remote_publication_plan(
    *,
    job_inputs,
    catalog_release,
    logical_tables,
    destination,
    operation,
    expected_pointer,
    private_outputs=(),
    expected_epoch=None,
    expected_selection_revision=None,
    artifact_staging_dir=None,
    release_id=None,
    compact_pointer=True,
    pointer_cache_control=DEFAULT_POINTER_CACHE_CONTROL,
    authority=None,
    witness_reader=None,
):
    """Assemble and validate one deterministic `docspec remote-publication` publish plan."""
    if not (isinstance(job_inputs, Mapping) and "completed_outputs" in job_inputs
            and "accepted_qualification" in job_inputs and "candidate" in job_inputs):
        job_inputs = managed_job_publication_inputs(
            job_inputs,
            authority=authority,
            witness_reader=witness_reader,
            expected_epoch=expected_epoch,
            expected_selection_revision=expected_selection_revision,
        )
    epoch = job_inputs["expected_epoch"] if expected_epoch is None else expected_epoch
    selection_rev = (
        job_inputs["expected_selection_revision"]
        if expected_selection_revision is None
        else expected_selection_revision
    )
    _need(type(epoch) is int and epoch >= 0, "Remote publication requires integer expected_epoch")
    _need(type(selection_rev) is int and selection_rev >= 0,
          "Remote publication requires integer expected_selection_revision")
    _need(isinstance(operation, str) and bool(operation), "Remote publication requires nonempty operation id")
    _need(isinstance(destination, RemoteDestination), "destination must be a RemoteDestination")
    _need(isinstance(expected_pointer, ExpectedPointer), "expected_pointer must be an ExpectedPointer")

    frozen_catalog = _normalize_catalog_release(catalog_release)
    completed_outputs = job_inputs["completed_outputs"]
    private_set = set(private_outputs)
    _need(private_set <= set(completed_outputs),
          "Declared private_outputs must refer to completed job outputs")

    seen_tables = set()
    seen_outputs = set()
    rel_member_specs = []
    for table in logical_tables:
        _need(isinstance(table, LogicalTableSpec), "logical_tables entries must be LogicalTableSpec")
        _need(table.table_name not in seen_tables, f"Duplicate logical table {table.table_name!r}")
        seen_tables.add(table.table_name)
        seen_partitions = set()
        expected_pkeys = set(table.partition_keys)
        table_members = []
        for member in table.members:
            _need(member.output_name not in private_set,
                  f"Private output {member.output_name!r} cannot appear in published logical table")
            _need(member.output_name in completed_outputs,
                  f"Logical table member {member.output_name!r} missing from completed whole-job outputs")
            _need(member.output_name not in seen_outputs,
                  f"Duplicate logical table mapping for output {member.output_name!r}")
            seen_outputs.add(member.output_name)
            _need(set(member.partition_values) == expected_pkeys,
                  f"Partition keys mismatch for {table.table_name!r}/{member.output_name!r}")
            pkey = tuple(sorted(member.partition_values.items()))
            _need(pkey not in seen_partitions,
                  f"Duplicate partition values {dict(member.partition_values)!r} in {table.table_name!r}")
            seen_partitions.add(pkey)
            rel_key = member.remote_rel_key or default_partition_remote_rel_key(
                table.table_name, table.partition_keys, member.partition_values,
            )
            _safe_rel_path(rel_key, allow_equals=True)
            out = completed_outputs[member.output_name]
            table_members.append((member, out, rel_key))
        rel_member_specs.append((table, table_members))

    missing_outputs = sorted(set(completed_outputs) - seen_outputs - private_set)
    _need(not missing_outputs,
          f"Non-private whole-job outputs missing from logical_tables: {missing_outputs!r}")

    if release_id is None:
        id_basis = [
            {
                "table_name": table.table_name,
                "partition_keys": list(table.partition_keys),
                "members": [
                    {
                        "output_name": member.output_name,
                        "partition_values": dict(member.partition_values),
                        "rel_key": rel_key,
                        "sha256": out["sha256"],
                    }
                    for member, out, rel_key in members
                ],
            }
            for table, members in rel_member_specs
        ]
        release_id = _compute_release_id(job_inputs, frozen_catalog, id_basis, private_set)
    else:
        _need(isinstance(release_id, str) and bool(_HEX64.fullmatch(release_id)),
              "Explicit release_id must be 64-character lowercase hex")

    prefix = f"{destination.release_prefix}/{release_id}"
    logical_tables_cmd = []
    manifest_tables = []
    all_remote_keys = []
    used_remote_keys = set()
    for table, members in rel_member_specs:
        cmd_members = []
        man_members = []
        for member, out, rel_key in members:
            remote_key = f"{prefix}/{rel_key}"
            _need(remote_key not in used_remote_keys, f"Duplicate remote key {remote_key!r}")
            used_remote_keys.add(remote_key)
            all_remote_keys.append(remote_key)
            obj_ref = out["completion"]
            cmd_members.append({
                "output_name": member.output_name,
                "partition_values": dict(member.partition_values),
                "object": deepcopy(obj_ref),
                "remote_key": remote_key,
                "sha256": out["sha256"],
                "blake3": obj_ref["digest"],
                "md5": out["md5"],
                "rows": out["rows"],
                "size": out["size"],
                "content_type": member.content_type,
            })
            man_members.append({
                "output_name": member.output_name,
                "partition_values": dict(member.partition_values),
                "remote_key": remote_key,
                "sha256": out["sha256"],
                "blake3": obj_ref["digest"],
                "md5": out["md5"],
                "rows": out["rows"],
                "size": out["size"],
            })
        logical_tables_cmd.append({
            "table_name": table.table_name,
            "partition_keys": list(table.partition_keys),
            "members": cmd_members,
        })
        manifest_tables.append({
            "table_name": table.table_name,
            "partition_keys": list(table.partition_keys),
            "members": man_members,
        })

    catalog_dicts = []
    manifest_catalog_pins = []
    for art in frozen_catalog.artifacts:
        _safe_rel_path(art.name, allow_equals=False)
        remote_key = f"{prefix}/catalog/{art.name}"
        _need(remote_key not in used_remote_keys, f"Duplicate remote key {remote_key!r}")
        used_remote_keys.add(remote_key)
        all_remote_keys.append(remote_key)
        catalog_dicts.append((
            {
                "name": art.name,
                "content_type": art.content_type,
                "size": art.size,
                "sha256": art.sha256,
                "blake3": art.blake3,
                "bytes": art.bytes,
            },
            remote_key,
        ))
        manifest_catalog_pins.append({
            "name": art.name,
            "remote_key": remote_key,
            "sha256": art.sha256,
            "blake3": art.blake3,
            "size": art.size,
        })

    manifest_doc = {
        "schema_version": POINTER_SCHEMA_VERSION,
        "release_id": release_id,
        "dataset": job_inputs["dataset"],
        "operation": operation,
        "epoch": epoch,
        "selection_revision": selection_rev,
        "catalog_artifacts": manifest_catalog_pins,
        "logical_tables": manifest_tables,
    }
    manifest_bytes = _canonical_json_bytes(manifest_doc)
    manifest_sha = sha256(manifest_bytes).hexdigest()
    manifest_b3 = blake3(manifest_bytes).hexdigest()
    manifest_remote_key = f"{prefix}/catalog/release.manifest.json"
    _need(manifest_remote_key not in used_remote_keys,
          "Frozen catalog artifacts cannot already contain release.manifest.json")

    if compact_pointer:
        used_remote_keys.add(manifest_remote_key)
        all_remote_keys.append(manifest_remote_key)
        catalog_dicts.append((
            {
                "name": "release.manifest.json",
                "content_type": JSON_CONTENT_TYPE,
                "size": len(manifest_bytes),
                "sha256": manifest_sha,
                "blake3": manifest_b3,
                "bytes": manifest_bytes,
            },
            manifest_remote_key,
        ))
        pointer_doc = {
            "schema_version": POINTER_SCHEMA_VERSION,
            "release_id": release_id,
            "dataset": job_inputs["dataset"],
            "operation": operation,
            "epoch": epoch,
            "selection_revision": selection_rev,
            "release_manifest": {
                "remote_key": manifest_remote_key,
                "sha256": manifest_sha,
                "blake3": manifest_b3,
                "size": len(manifest_bytes),
            },
        }
    else:
        pointer_doc = manifest_doc

    pointer_bytes = _canonical_json_bytes(pointer_doc)
    pointer_sha = sha256(pointer_bytes).hexdigest()
    catalog_artifacts_cmd = [
        _stage_artifact_entry(art_dict, remote_key, artifact_staging_dir)
        for art_dict, remote_key in catalog_dicts
    ]

    publish_cmd = {
        "action": "publish",
        "dataset": job_inputs["dataset"],
        "operation": operation,
        "candidate": deepcopy(job_inputs["candidate"]),
        "job_request_digest": job_inputs["job_request_digest"],
        "policy_id": job_inputs["policy_id"],
        "accepted_qualification": deepcopy(job_inputs["accepted_qualification"]),
        "expected_epoch": epoch,
        "expected_selection_revision": selection_rev,
        "destination": destination.to_payload(),
        "release_id": release_id,
        "catalog_artifacts": catalog_artifacts_cmd,
        "logical_tables": logical_tables_cmd,
        "private_outputs": sorted(private_set),
        "expected_pointer": expected_pointer.to_payload(),
        "pointer": {
            "content_type": JSON_CONTENT_TYPE,
            "cache_control": pointer_cache_control,
            "bytes_base64": base64.b64encode(pointer_bytes).decode("ascii"),
        },
    }
    return RemotePublicationPlan(
        release_id=release_id,
        publish_command=publish_cmd,
        pointer_bytes=pointer_bytes,
        pointer_sha256=pointer_sha,
        pointer_size=len(pointer_bytes),
        manifest_bytes=manifest_bytes,
        manifest_sha256=manifest_sha,
        manifest_blake3=manifest_b3,
        remote_keys=tuple(all_remote_keys),
    )


class RemotePublisher:
    """Product-agnostic facade executing shared `docspec remote-publication` operations."""

    def __init__(self, adapter, workspace):
        self.adapter = adapter
        self.workspace = Path(workspace).resolve(strict=True)

    def _run(self, action, request, *, secret_env=None, cancel_event=None):
        response = self.adapter.remote_publication(
            self.workspace, request, secret_env=secret_env, cancel_event=cancel_event,
        )
        return validate_remote_publication_receipt(action, response)

    def publish(self, plan, *, secret_env=None, cancel_event=None):
        cmd = plan.publish_command if isinstance(plan, RemotePublicationPlan) else plan
        return self._run("publish", cmd, secret_env=secret_env, cancel_event=cancel_event)

    def reconcile(self, dataset, operation, destination, *, secret_env=None, cancel_event=None):
        dest_payload = destination.to_payload() if isinstance(destination, RemoteDestination) else destination
        validate_remote_destination_config(dest_payload)
        return self._run(
            "reconcile",
            {"action": "reconcile", "dataset": dataset, "operation": operation, "destination": dest_payload},
            secret_env=secret_env,
            cancel_event=cancel_event,
        )

    def inspect(self, dataset, operation):
        return self._run("inspect", {"action": "inspect", "dataset": dataset, "operation": operation})

    def restore(
        self,
        *,
        dataset,
        operation,
        source_operation,
        destination,
        release_id,
        expected_epoch,
        expected_pointer,
        pointer_bytes,
        cache_control=DEFAULT_POINTER_CACHE_CONTROL,
        secret_env=None,
        cancel_event=None,
    ):
        dest_payload = destination.to_payload() if isinstance(destination, RemoteDestination) else destination
        validate_remote_destination_config(dest_payload)
        exp_payload = expected_pointer.to_payload() if isinstance(expected_pointer, ExpectedPointer) else expected_pointer
        return self._run(
            "restore",
            {
                "action": "restore",
                "dataset": dataset,
                "operation": operation,
                "source_operation": source_operation,
                "expected_epoch": expected_epoch,
                "destination": dest_payload,
                "release_id": release_id,
                "expected_pointer": exp_payload,
                "pointer": {
                    "content_type": JSON_CONTENT_TYPE,
                    "cache_control": cache_control,
                    "bytes_base64": base64.b64encode(bytes(pointer_bytes)).decode("ascii"),
                },
            },
            secret_env=secret_env,
            cancel_event=cancel_event,
        )

    def verify_readback(self, destination, *, expected_etag=None, expected_release_id=None,
                        secret_env=None, cancel_event=None):
        dest_payload = destination.to_payload() if isinstance(destination, RemoteDestination) else destination
        validate_remote_destination_config(dest_payload)
        cmd = {"action": "verify_readback", "destination": dest_payload}
        if expected_etag is not None:
            cmd["expected_etag"] = expected_etag
        if expected_release_id is not None:
            cmd["expected_release_id"] = expected_release_id
        return self._run("verify_readback", cmd, secret_env=secret_env, cancel_event=cancel_event)

    def prune_orphans(self, dataset, destination, candidate_keys, *, apply=False, refuse_protected=True,
                      secret_env=None, cancel_event=None):
        dest_payload = destination.to_payload() if isinstance(destination, RemoteDestination) else destination
        validate_remote_destination_config(dest_payload)
        return self._run(
            "prune_orphans",
            {
                "action": "prune_orphans",
                "dataset": dataset,
                "destination": dest_payload,
                "candidate_keys": list(candidate_keys),
                "apply": bool(apply),
                "refuse_protected": bool(refuse_protected),
            },
            secret_env=secret_env,
            cancel_event=cancel_event,
        )


def _norm_etag(etag):
    if etag is None:
        return None
    return etag.strip().strip('"')


def verify_http_consumer_readback(
    fetch_object,
    destination,
    *,
    expected_etag=None,
    expected_release_id=None,
    expected_lock_sha256=None,
    verify_member_bytes=True,
):
    """Independently read and verify the live pointer, frozen catalog, lock, and Parquet members."""
    pointer_key = destination.pointer_key if isinstance(destination, RemoteDestination) else destination["pointer_key"]
    ptr_bytes, live_etag = fetch_object(pointer_key)
    if expected_etag is not None and _norm_etag(live_etag) != _norm_etag(expected_etag):
        raise ValueError(f"Live CAS pointer ETag {live_etag!r} differs from expected {expected_etag!r}")
    ptr_doc = parse_json(ptr_bytes)
    if not isinstance(ptr_doc, dict) or not isinstance(ptr_doc.get("release_id"), str):
        raise ValueError("Live CAS pointer missing release_id")
    live_release_id = ptr_doc["release_id"]
    if expected_release_id is not None and live_release_id != expected_release_id:
        raise ValueError(f"Live release_id {live_release_id!r} differs from expected {expected_release_id!r}")

    if "release_manifest" in ptr_doc:
        rm = ptr_doc["release_manifest"]
        man_bytes, _ = fetch_object(rm["remote_key"])
        if (len(man_bytes) != rm["size"]
                or sha256(man_bytes).hexdigest() != rm["sha256"]
                or blake3(man_bytes).hexdigest() != rm["blake3"]):
            raise ValueError("Downloaded release.manifest.json failed integrity verification")
        manifest_doc = parse_json(man_bytes)
        if manifest_doc.get("release_id") != live_release_id:
            raise ValueError("Downloaded release.manifest.json release_id disagrees with CAS pointer")
    else:
        manifest_doc = ptr_doc

    catalog_bytes_by_name = {}
    for entry in manifest_doc.get("catalog_artifacts", ()):
        raw, _ = fetch_object(entry["remote_key"])
        if (len(raw) != entry["size"]
                or sha256(raw).hexdigest() != entry["sha256"]
                or blake3(raw).hexdigest() != entry["blake3"]):
            raise ValueError(f"Remote catalog artifact {entry['name']} failed integrity verification")
        catalog_bytes_by_name[entry["name"]] = raw

    lock_info = verify_remote_release_lock_pin(
        catalog_bytes_by_name["catalog.lock.json"],
        manifest_doc,
        expected_lock_sha256=expected_lock_sha256,
    )
    catalog_doc = parse_json(catalog_bytes_by_name["catalog.ddk.json"])
    report_doc = parse_json(catalog_bytes_by_name["catalog.report.json"])
    if report_doc.get("decision") != "passed":
        raise ValueError("Published catalog.report.json does not carry decision='passed'")

    verified_members = []
    if verify_member_bytes:
        for table in manifest_doc.get("logical_tables", ()):
            for member in table.get("members", ()):
                raw, _ = fetch_object(member["remote_key"])
                if (len(raw) != member["size"]
                        or sha256(raw).hexdigest() != member["sha256"]
                        or blake3(raw).hexdigest() != member["blake3"]
                        or md5(raw).hexdigest() != member["md5"]):
                    raise ValueError(f"Remote Parquet member {member['remote_key']} failed digest verification")
                verified_members.append({
                    "table_name": table["table_name"],
                    "output_name": member["output_name"],
                    "partition_values": dict(member["partition_values"]),
                    "remote_key": member["remote_key"],
                    "size": len(raw),
                    "sha256": member["sha256"],
                    "rows": member["rows"],
                })

    return {
        "release_id": live_release_id,
        "etag": live_etag,
        "catalog": catalog_doc,
        "report": report_doc,
        "lock": lock_info["lock"],
        "lock_sha256": lock_info["lock_sha256"],
        "manifest": manifest_doc,
        "verified_members": verified_members,
        "catalog_artifacts": set(catalog_bytes_by_name),
    }
