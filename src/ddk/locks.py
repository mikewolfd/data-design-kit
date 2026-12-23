"""Exact input locks and atomic writes."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from hashlib import sha256
from importlib.metadata import version
import os
from pathlib import Path
from typing import Any, TYPE_CHECKING
import re
import stat
import sys
import tempfile

from .documents import CodedError, DocumentError, ResourceLimit, json_dumps, parse_json, read_json, resolve_path, schema_registry, validate_document
from .distribution import distribution_identity
from .interfaces import json_equal
from .results import VERSION, ReportBuilder, diagnostic

if TYPE_CHECKING:
    from .inventory import ProjectInventory

STANDARDS = {
    "ddk": "0.1",
    "jsonSchema": "2020-12",
    "odcs": "3.2.0@448f7b93329ece7827897d7dd51e827a3e279460",
    "odcsSchemaDialect": "2019-09",
    "odps": "1.1.0@04995037fc003ead1da27f65a40a09eb0664b591",
    "openLineage": "1.55.0@5ec09f180d0857327a58b85531b7447d069abf07",
    "dataContractCliDefinitionSemantics": "34b12923e0366fa4004c2f90644da41769699e0f",
}


def tool_identities() -> dict[str, Any]:
    resolver = Path(__file__).with_name("definitions.py")
    tools = {
        "ddk": distribution_identity(),
        "python": {"version": ".".join(map(str, sys.version_info[:3]))},
        "jsonschema": {"version": version("jsonschema")},
        "referencing": {"version": version("referencing")},
        "ddk-local-definition-resolver": {
            "version": "0.1.0",
            "distributionSha256": sha256(resolver.read_bytes()).hexdigest(),
        },
    }
    return tools


def _key(entry):
    return (entry["path"], entry["role"], entry.get("selection", ""), entry.get("identity", ""))


def _selected_tools(supplied):
    observed = tool_identities()
    for name, identity in (supplied or {}).items():
        if name == "ddk":
            if not isinstance(identity, dict) or any(observed[name].get(key) != value for key, value in identity.items()):
                raise CodedError("LOCK-TOOL-IDENTITY-CONFLICT",
                                 "Supplied DDK identity conflicts with the loaded installation's local records.")
        else:
            observed[name] = identity
    return observed


def _missing_development_identity(identity):
    if re.search(r"(?:^|[.-])dev(?:[.-]?\d+)?(?:$|[.+-])", identity["version"], re.IGNORECASE):
        return [key for key in ("commit", "distributionSha256") if key not in identity]
    return []


def build_lock(
    inventory: ProjectInventory,
    *,
    tools: dict[str, Any] | None = None,
    native_inputs: Iterable[dict[str, Any]] = (),
    reuse_records: Iterable[dict[str, Any]] = (),
    extra_files: Iterable[dict[str, Any]] = (),
    catalog_options: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a lock from admitted bytes and caller-supplied native records."""
    if inventory.root is None:
        raise CodedError("LOCK-PROJECT-INVALID", "A lock requires a valid root project.")
    identity = inventory.root.value["id"]
    files = [entry.record() for entry in inventory.files]
    files.extend({"path": f"@ddk/{path}", "role": "schema", "sha256": digest}
                 for path, digest in schema_registry()[2].items())
    files.extend(entry.record() if hasattr(entry, "record") else dict(entry) for entry in extra_files)
    keyed = {}
    for entry in files:
        existing = keyed.setdefault(_key(entry), entry)
        if existing != entry:
            raise CodedError("LOCK-DIGEST-CONFLICT", f"Conflicting digests for lock input {entry['path']!r}.")
    lock = {
        "specVersion": "0.1", "kind": "lock",
        "id": f"urn:ddk:lock:{identity.encode().hex()}",
        "version": VERSION,
        "project": identity,
        "files": [keyed[key] for key in sorted(keyed)],
        "tools": _selected_tools(tools),
        "standards": dict(STANDARDS),
    }
    if native_inputs:
        lock["nativeInputs"] = list(native_inputs)
    if reuse_records:
        lock["reuseRecords"] = list(reuse_records)
    if catalog_options is not None:
        lock["catalogOptions"] = catalog_options
    if issues := validate_document(lock, "lock"):
        raise CodedError("LOCK-INVALID", f"Invalid lock at {issues[0].pointer or '/'}: {issues[0].message}")
    return lock


def verify_lock(
    inventory: ProjectInventory,
    lock: Path | dict[str, Any] | str | None,
    *,
    locked: bool = True,
    tools: dict[str, Any] | None = None,
    native_inputs: Iterable[dict[str, Any]] = (),
    reuse_records: Iterable[dict[str, Any]] = (),
    extra_files: Iterable[dict[str, Any]] = (),
    catalog_options: dict[str, Any] | None = None,
) -> bool:
    report = inventory.report
    if lock is None and not locked:
        return False
    path = "<lock>"
    details = []
    if lock is None:
        details.append(diagnostic("LOCK-MISSING", "Locked checking requires an explicit lock.", path=path))
    elif not isinstance(lock, dict):
        path = str(Path(lock))
        report.lock["path"] = path
        try:
            lock = read_json(path, max_bytes=inventory.limits["maxDocumentBytes"],
                             max_nesting=inventory.limits["maxNesting"]).value
        except DocumentError as exc:
            details.append(diagnostic(exc.code, str(exc), path=path, pointer=exc.pointer))
        except FileNotFoundError:
            details.append(diagnostic("LOCK-MISSING", "The explicitly named lock does not exist.", path=path))
        except OSError:
            item = diagnostic("LOCK-UNREADABLE", "The lock could not be read.", path=path)
            report.error(item)
            report.add("DDK-LOCK-002", "core.references", "lock", "not_run", reason=item["message"], diagnostics=[item])
            return False

    if not details:
        issues = validate_document(lock, "lock")
        details.extend(diagnostic(issue.code, issue.message, path=path, pointer=issue.pointer) for issue in issues)
    if not details and inventory.root is None:
        report.add("DDK-LOCK-002", "core.references", "lock", "not_run",
                   reason="The root project did not load.")
        return False
    if not details:
        try:
            expected = build_lock(inventory, tools=tools, native_inputs=native_inputs,
                                  reuse_records=reuse_records, extra_files=extra_files, catalog_options=catalog_options)
        except ValueError as exc:
            details.append(diagnostic("LOCK-INPUT-MISMATCH", str(exc), path=path, pointer="/tools"))
    if not details:
        if missing := _missing_development_identity(expected["tools"]["ddk"]):
            details.append(diagnostic("LOCK-TOOL-IDENTITY-MISSING",
                                      f"Development lock verification requires locally recorded DDK {', '.join(missing)}.",
                                      path=path, pointer="/tools/ddk"))
    if not details:
        for key in ("project", "tools", "standards", "nativeInputs", "reuseRecords", "catalogOptions"):
            if expected.get(key) != lock.get(key):
                details.append(diagnostic("LOCK-INPUT-MISMATCH", f"Locked {key} differs from the admitted input.",
                                          path=path, pointer=f"/{key}"))
        actual = {}
        for index, entry in enumerate(lock["files"]):
            key = _key(entry)
            if key in actual:
                details.append(diagnostic("LOCK-ENTRY-DUPLICATE", "Duplicate lock input identity.",
                                          path=path, pointer=f"/files/{index}"))
            actual[key] = entry
        needed = {_key(entry): entry for entry in expected["files"]}
        for key in sorted(actual.keys() | needed.keys()):
            if key not in actual:
                details.append(diagnostic("LOCK-ENTRY-MISSING", "An admitted input is absent from the lock.", path=key[0]))
            elif key not in needed:
                details.append(diagnostic("LOCK-ENTRY-UNEXPECTED", "The lock includes an unadmitted input.", path=key[0]))
            elif actual[key]["sha256"] != needed[key]["sha256"]:
                details.append(diagnostic("LOCK-DIGEST-MISMATCH", "Input bytes differ from the lock.", path=key[0]))
    report.add("DDK-LOCK-002", "core.references", "lock", "failed" if details else "passed", diagnostics=details)
    report.lock["verified"] = not details
    return not details


def evidence_sha256(path: Path | str, *, max_bytes: int = 1 << 30) -> str:
    """Hash a retained local artifact without copying or opening a stream device."""
    digest = sha256()
    descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise OSError("Execution evidence must be a regular file.")
        if info.st_size > max_bytes:
            raise ResourceLimit("Execution evidence exceeds the configured byte limit.")
        remaining = max_bytes
        while chunk := stream.read(min(remaining + 1, 1 << 20)):
            remaining -= len(chunk)
            if remaining < 0:
                raise ResourceLimit("Execution evidence exceeds the configured byte limit.")
            digest.update(chunk)
    return digest.hexdigest()


def verify_execution_inputs(
    receipt_path: Path | str,
    *,
    current_inputs: list[dict[str, Any]] | None = None,
    expected_tool: dict[str, Any] | None = None,
    permitted_roots: Iterable[Path | str] = (),
    current_native_reads: Any = None,
    expected_semantics: Any = None,
    max_file_bytes: int = 1 << 30,
) -> dict[str, Any]:
    """Revalidate captured local input bytes before a caller reuses executed evidence."""
    group = "runtime.inputs"
    report = ReportBuilder("urn:ddk:execution-inputs", (group,))
    report.limits["maxFileBytes"] = max_file_bytes
    receipt_path = Path(receipt_path).resolve()
    roots = (receipt_path.parent, *permitted_roots)
    diagnostics = []

    def mismatch(message, pointer=""):
        diagnostics.append(diagnostic("LOCK-EXECUTION-INPUT-MISMATCH", message, path=receipt_path, pointer=pointer))

    try:
        receipt = read_json(receipt_path).value
        inputs = receipt.get("inputs") if isinstance(receipt, dict) else None
        if not isinstance(inputs, list) or not (inputs or receipt.get("nativeReads")):
            mismatch("The retained receipt does not identify its exact execution inputs.", "/inputs")
        elif receipt.get("status") != "succeeded":
            mismatch("Only a succeeded native receipt can establish reusable execution evidence.", "/status")
        else:
            keys = set()
            for index, item in enumerate(inputs):
                pointer = f"/inputs/{index}"
                if not isinstance(item, dict) or any(not isinstance(item.get(key), str) or not item[key]
                                                     for key in ("path", "sha256", "format", "name")):
                    mismatch("An execution input has no exact identity.", pointer)
                    continue
                key = (item["format"], item["name"], item["path"])
                if key in keys:
                    mismatch("The execution receipt repeats an input identity.", pointer)
                    continue
                keys.add(key)
                try:
                    path = resolve_path(receipt_path, item["path"], roots)
                    if evidence_sha256(path, max_bytes=max_file_bytes) != item["sha256"]:
                        mismatch(f"Execution input bytes changed for {item['name']!r}.", pointer)
                except (DocumentError, OSError):
                    mismatch(f"Recorded execution input {item['name']!r} is missing or outside admitted roots.", pointer)
            if current_inputs is not None and sorted(map(json_dumps, inputs)) != sorted(map(json_dumps, current_inputs)):
                mismatch("The admitted current file inventory differs from the retained receipt.", "/inputs")
            if expected_tool is not None and not json_equal(receipt.get("tool"), expected_tool):
                mismatch("The native tool identity differs from the current execution tool.", "/tool")
            if expected_semantics is not None and not json_equal(receipt.get("semantics"), expected_semantics):
                diagnostics.append(diagnostic("EXEC-SEMANTICS-MISMATCH", "The execution semantic profile differs from the admitted profile.",
                                              path=receipt_path, pointer="/semantics"))
            if current_native_reads is not None and not json_equal(receipt.get("nativeReads"), current_native_reads):
                mismatch("The admitted exact native input identities differ from the retained receipt.", "/nativeReads")
            request = receipt.get("request")
            if not isinstance(request, dict) or any(not isinstance(request.get(key), str) or not request[key]
                                                     for key in ("path", "sha256")):
                mismatch("The retained receipt does not identify its effective request bytes.", "/request")
            else:
                try:
                    path = resolve_path(receipt_path, request["path"], roots)
                    if evidence_sha256(path, max_bytes=max_file_bytes) != request["sha256"]:
                        mismatch("The retained request bytes changed.", "/request")
                except (DocumentError, OSError):
                    mismatch("The retained request is missing or outside admitted roots.", "/request")
        if not diagnostics and isinstance(receipt, dict) and receipt.get("nativeReads") and current_native_reads is None:
            report.add("DDK-LOCK-003", group, "execution-inputs", "not_run",
                       reason="Current runtime evidence is required to verify exact native inputs.")
            return report.build()
    except (DocumentError, OSError, ResourceLimit) as exc:
        record = diagnostic("EXEC-RESOURCE-LIMIT" if isinstance(exc, ResourceLimit) else "LOCK-EXECUTION-INPUT-MISMATCH",
                            str(exc), path=receipt_path)
        if isinstance(exc, (OSError, ResourceLimit)):
            report.error(record)
            report.add("DDK-LOCK-003", group, "execution-inputs", "not_run", reason="The input inventory could not be verified.",
                       diagnostics=[record])
            return report.build()
        diagnostics.append(record)
    report.add("DDK-LOCK-003", group, "execution-inputs", "failed" if diagnostics else "passed",
               diagnostics=diagnostics)
    return report.build()


def write_json_atomic(path: Path | str, value: Any, *, for_editing: bool = False) -> None:
    """Replace a file in one step. ``for_editing`` keeps the given order and puts each part on its own line."""
    path = Path(path)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", delete=False) as stream:
            temporary = Path(stream.name)
            text = json_dumps(value, sort_keys=False, indent=2) if for_editing else json_dumps(value)
            stream.write((text + "\n").encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def lock_project(
    path: Path | str,
    output: Path | str | None = None,
    *,
    permitted_roots: Iterable[Path | str] = (),
    limits: Mapping[str, int] | None = None,
    required_groups: Iterable[str] = (),
    adapter_manifests: Iterable[Path | str] = (),
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Check before producing a lock and preserve existing output on failure."""
    from .core import check_inventory, load_project

    inventory = load_project(path, permitted_roots=permitted_roots, limits=limits)
    result = check_inventory(inventory, required_groups=required_groups, adapter_manifests=adapter_manifests)
    if result["decision"] != "passed":
        return result, None
    try:
        lock = build_lock(inventory)
        if missing := _missing_development_identity(lock["tools"]["ddk"]):
            reason = f"Development lock creation requires locally recorded DDK {', '.join(missing)}."
            inventory.report.add("DDK-LOCK-001", "core.references", "lock", "not_run", required=True,
                                 reason=reason, diagnostics=[diagnostic("LOCK-TOOL-IDENTITY-MISSING", reason,
                                                                      path=output or path, pointer="/tools/ddk")])
            return inventory.report.build(), None
        if output is not None:
            destination = Path(output).resolve()
            if destination in inventory.documents:
                raise CodedError("LOCK-OUTPUT-CONFLICT", "Lock output would replace an admitted input.")
            write_json_atomic(output, lock)
    except (OSError, ValueError, ResourceLimit) as exc:
        inventory.report.error(diagnostic("LOCK-WRITE-FAILED", f"Could not produce the lock: {exc}", path=output or path))
        return inventory.report.build(), None
    return result, lock


def verify_remote_release_lock_pin(
    lock_bytes: bytes,
    release_manifest: dict[str, Any],
    *,
    expected_lock_sha256: str | None = None,
) -> dict[str, Any]:
    """Verify downloaded catalog.lock.json bytes against schema, manifest, and companion pins."""
    try:
        from blake3 import blake3
    except ImportError as exc:
        raise CodedError("EXEC-NATIVE-UNAVAILABLE",
                         "Remote release lock verification requires the native-metadata extra (blake3)") from exc
    if not isinstance(lock_bytes, (bytes, bytearray, memoryview)):
        raise CodedError("LOCK-REMOTE-MISMATCH", "Remote catalog lock must be supplied as raw bytes")
    raw = bytes(lock_bytes)
    lock_sha = sha256(raw).hexdigest()
    lock_b3 = blake3(raw).hexdigest()
    if expected_lock_sha256 is not None and lock_sha != expected_lock_sha256:
        raise CodedError("LOCK-REMOTE-MISMATCH", "Downloaded catalog.lock.json differs from expected SHA-256")
    doc = parse_json(raw)
    if validate_document(doc, "lock"):
        raise CodedError("LOCK-REMOTE-MISMATCH", "Downloaded catalog.lock.json failed DDK lock schema validation")
    if not isinstance(release_manifest, dict):
        raise CodedError("LOCK-REMOTE-MISMATCH", "Remote release manifest must be a JSON object")
    artifacts = release_manifest.get("catalog_artifacts")
    if not isinstance(artifacts, list):
        raise CodedError("LOCK-REMOTE-MISMATCH", "Remote release manifest missing catalog_artifacts list")
    by_name = {}
    for item in artifacts:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str):
            raise CodedError("LOCK-REMOTE-MISMATCH",
                             "Remote release manifest contains invalid catalog artifact entry")
        if item["name"] in by_name:
            raise CodedError("LOCK-REMOTE-MISMATCH",
                             "Remote release manifest contains duplicate catalog artifact name")
        by_name[item["name"]] = item
    for required in ("catalog.ddk.json", "catalog.lock.json", "catalog.report.json"):
        if required not in by_name:
            raise CodedError("LOCK-REMOTE-MISMATCH", f"Remote release manifest missing required artifact {required}")
    lock_pin = by_name["catalog.lock.json"]
    if (lock_pin.get("sha256") != lock_sha or lock_pin.get("blake3") != lock_b3
            or lock_pin.get("size") != len(raw)):
        raise CodedError("LOCK-REMOTE-MISMATCH",
                         "Downloaded catalog.lock.json disagrees with release manifest digest pin")
    output_set = doc.get("extensions", {}).get("urn:ddk:catalog:output-set")
    if isinstance(output_set, list):
        pinned_set = {row["path"]: row["sha256"] for row in output_set
                      if isinstance(row, dict) and isinstance(row.get("path"), str)
                      and isinstance(row.get("sha256"), str)}
        for name, expected_sha in pinned_set.items():
            if name not in by_name or by_name[name].get("sha256") != expected_sha:
                raise CodedError("LOCK-REMOTE-MISMATCH",
                                 f"Remote release artifact {name} disagrees with catalog.lock.json pin")
    lock_snapshots = doc.get("icebergSnapshots")
    if isinstance(lock_snapshots, list) and lock_snapshots:
        manifest_snaps = release_manifest.get("iceberg_snapshots")
        if not isinstance(manifest_snaps, list):
            raise CodedError("LOCK-REMOTE-MISMATCH",
                             "Remote release manifest omits iceberg_snapshots pinned in catalog.lock.json")
        manifest_by_loc = {
            item.get("metadata_location"): item
            for item in manifest_snaps
            if isinstance(item, dict) and isinstance(item.get("metadata_location"), str)
        }
        for pinned in lock_snapshots:
            loc = pinned.get("metadataLocation")
            actual = manifest_by_loc.get(loc)
            if actual is None:
                raise CodedError("LOCK-REMOTE-MISMATCH",
                                 f"Remote release manifest missing pinned Iceberg metadata {loc!r}")
            if (
                actual.get("metadata_sha256") != pinned.get("metadataSha256")
                or actual.get("snapshot_id") != pinned.get("snapshotId")
                or actual.get("schema_id") != pinned.get("schemaId")
                or actual.get("manifest_list") != pinned.get("manifestList")
            ):
                raise CodedError("LOCK-REMOTE-MISMATCH",
                                 f"Remote release manifest Iceberg snapshot {loc!r} disagrees with catalog.lock.json")
    return {
        "lock": doc,
        "lock_sha256": lock_sha,
        "lock_blake3": lock_b3,
        "size": len(raw),
        "artifacts_by_name": by_name,
    }
