"""Structured access to DocSpec's bounded and retained execution services."""

from collections.abc import Mapping
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import math
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from uuid import uuid4
from time import monotonic
from typing import Any

from ddk.adapters.native import SecretRedaction, file_sha256, request_transport, run_bounded, write_json
from ddk.adapters.docspec_schema import (
    PRIMITIVE_PROFILE, RECURSIVE_PROFILE, source_native_read, validate_physical_snapshot,
)
from ddk.docspec_file_inputs import parquet_directory_identity, parquet_directory_members
from ddk.docspec_job_evidence import JobEvidenceError, active_witness_reader
from ddk.documents import CodedError, ResourceLimit, json_dumps, parse_json


RUNTIME = "docspec"
REQUEST_SCHEME = "urn:ddk:docspec-request:sha256"
VERSION_SCHEME = "urn:docspec:version-ref"
DEFAULT_CAPTURE_BYTES = 8 << 20


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _binary_identity(path):
    stat = path.stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def _error(code, message):
    return {"code": code, "message": message}



class BindingRefusal(ValueError):
    """An adapter admission refusal before a native request is sent."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def nan_columns(path: Path) -> list[str]:
    """The columns of a Parquet file that hold NaN.

    A file's lowest and highest values leave NaN out. DocSpec trusts them, so it can read NaN as another number.
    """
    import pyarrow.compute as pc
    import pyarrow.parquet as pq
    import pyarrow.types as types

    with pq.ParquetFile(path) as file:
        names = [field.name for field in file.schema_arrow if types.is_float32(field.type) or types.is_float64(field.type)]
        found = {name for batch in (file.iter_batches(columns=names) if names else ())
                 for name in names if pc.any(pc.is_nan(batch.column(name))).as_py()}
    return sorted(found)


class DocSpecAdapter:
    """Prepare and execute through an explicitly selected DocSpec executable.

    A supervising host can set ``new_process_group=False`` to retain native
    children in its owned process group. That host owns group-wide cleanup;
    adapter timeouts still stop and reap the direct native child.
    """

    def __init__(self, executable, limits, *, timeout=120, evidence_dir=None,
                 capture_bytes=DEFAULT_CAPTURE_BYTES, metadata_bytes=DEFAULT_CAPTURE_BYTES,
                 source_commit=None, secret_values=(), native_mapping_profile=PRIMITIVE_PROFILE,
                 new_process_group=True):
        if not math.isfinite(timeout) or timeout <= 0 or capture_bytes <= 0:
            raise ValueError("DocSpec timeout and capture size must be positive")
        if type(metadata_bytes) is not int or metadata_bytes <= 0:
            raise ValueError("DocSpec recovery metadata size must be a positive byte count")
        if native_mapping_profile not in {PRIMITIVE_PROFILE, RECURSIVE_PROFILE}:
            raise ValueError("Select an explicitly supported native mapping profile")
        if type(new_process_group) is not bool:
            raise ValueError("DocSpec process-group placement must be an explicit boolean")
        self.new_process_group = new_process_group
        self.native_mapping_profile = native_mapping_profile
        self.executable = Path(executable).resolve(strict=True)
        self.timeout = timeout
        self.capture_bytes = capture_bytes
        self.metadata_bytes = metadata_bytes
        self.redaction = SecretRedaction(secret_values)
        self.evidence_dir = (
            Path(evidence_dir).resolve() if evidence_dir is not None
            else Path(tempfile.mkdtemp(prefix="ddk-docspec-")).resolve()
        )
        self.evidence_dir.mkdir(parents=True, exist_ok=True)
        self.limits = dict(limits) if isinstance(limits, Mapping) else parse_json(
            Path(limits).read_bytes()
        )
        self.tool = {"id": RUNTIME, "version": "0.1.0",
                     "distributionSha256": file_sha256(self.executable)}
        if source_commit is not None:
            self.tool["commit"] = source_commit
        self._executable_stat = _binary_identity(self.executable)

    def prepare(self, request: Mapping[str, Any]) -> dict[str, Any]:
        """Infer a schema and optionally produce Substrait bytes without input rows."""
        return self._invoke("job-plan", request)

    def inspect_version(
        self,
        workspace: Path | str,
        version: dict[str, Any],
        *,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        """Admit one exact protected source schema without a calculation or export.

        The maintained native job input path checks the unchanged VersionRef,
        retention and source-view metadata. Empty steps, outputs and queries
        leave that provider unscanned. This is an observation, not a retained
        lease, complete data read, quality result or permission to select it.
        Subsequent reads must independently pass native admission again.
        """
        scratch = Path(tempfile.mkdtemp(prefix="inspect-version-", dir=self.evidence_dir))
        return self._invoke("job", {
            "scratch": str(scratch),
            "inputs": [{"kind": "native", "name": "source", "workspace": str(workspace),
                        "nativeVersion": version}],
            "steps": [], "outputs": [], "queries": [],
        }, cancel_event=cancel_event)

    def prepare_job(self, request: Mapping[str, Any]) -> dict[str, Any]:
        """Prepare an exact complete JobSpec through the native schema-only profile.

        The native result retains inferred schemas and explicit not-run input
        admission/execution. It supplies no candidate or managed acceptance.
        """
        return self._invoke("prepare-job", request)

    def execute(
        self,
        request: Mapping[str, Any],
        *,
        input_digests: Mapping[str, str] | None = None,
        semantic_profile: str | None = None,
        cancel_event: threading.Event | None = None,
        spec_path: Path | str | None = None,
    ) -> dict[str, Any]:
        """Run a bounded job and preserve exact source and partial output identities.

        Flat Parquet directories require a named job. Pin their native inventory
        digest through ``input_digests[directory]`` or supply every member's
        absolute path and SHA-256. Both pins may be supplied together.
        """
        return self._invoke("job", request, input_digests=input_digests, semantic_profile=semantic_profile,
                            cancel_event=cancel_event, spec_path=spec_path)

    def managed(
        self,
        workspace: Path | str,
        request: Mapping[str, Any],
        *,
        prior: dict[str, Any] | None = None,
        backend: str = "local-iceberg",
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        """Submit or reconcile the original local managed Build or Update."""
        if self.redaction:
            raise ValueError("Managed reconciliation requires its original native request")
        workspace = Path(workspace).resolve(strict=True)
        operation_context = _managed_context(workspace, request)
        previous_operation = _managed_prior(operation_context, prior)
        refusal = None
        if backend != "local-iceberg":
            refusal = BindingRefusal("DOCSPEC-BACKEND-UNSUPPORTED", "The configured managed backend is unavailable")
        elif request["action"] == "accept" and not request.get("evidence", {}).get("native_read"):
            refusal = BindingRefusal("DOCSPEC-QUALITY-ACCESS-MISSING", "Managed quality requires an exact protected native read")
        return self._invoke(
            "managed-build", request, prefix=("--workspace", str(workspace)),
            operation_context=operation_context, prior=previous_operation, refusal=refusal, cancel_event=cancel_event,
        )

    def managed_job(
        self,
        workspace: Path | str,
        request: Mapping[str, Any],
        *,
        prior: dict[str, Any] | None = None,
        backend: str = "local",
        snapshot_source: Path | None = None,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        """Call the explicit retained whole-job protocol with its original identity.

        Native phases, prerequisite admission, evidence acceptance and selection
        remain DocSpec-owned. This source API does not claim a qualified profile.
        An optional snapshot source configuration path selects native input access;
        its contents, credentials and durable placement remain native-owned.
        """
        from .docspec_jobs import managed_job_context, managed_job_prior, verify_prepare_intent

        if self.redaction:
            raise ValueError("Retained job reconciliation requires its original native request")
        request = deepcopy(request)
        workspace = Path(workspace).resolve(strict=True)
        context = managed_job_context(workspace, request)
        previous, confirmation, original, constraint = managed_job_prior(context, prior, max_bytes=self.capture_bytes)
        if original is not None and request["action"] == "prepare":
            verify_prepare_intent(original["value"], request)
        refusal = None if backend == "local" else BindingRefusal(
            "DOCSPEC-BACKEND-UNSUPPORTED", "The configured retained-job backend is unavailable",
        )
        prefix = ["--workspace", str(workspace)]
        if snapshot_source is not None:
            prefix.extend(("--snapshot-source", str(Path(snapshot_source).resolve())))
        return self._invoke(
            "managed-job", request, prefix=prefix,
            operation_context=context, prior=previous, confirmation=confirmation, original_request=original,
            identity_constraint=constraint,
            refusal=refusal, cancel_event=cancel_event,
        )

    def publication_intent(
        self,
        workspace: Path | str,
        request: Mapping[str, Any],
        *,
        prior: dict[str, Any] | None = None,
        backend: str = "local",
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        """Freeze or inspect native publication metadata without external effects.

        Keep the private request and evidence directory for cold reconciliation.
        After an unconfirmed first freeze, replay that exact request. A standalone
        inspect observes the owner's saved decision, not the caller's proposal.
        """
        from .docspec_publication import publication_context, publication_prior

        if self.redaction:
            raise ValueError("Publication reconciliation requires its original native request")
        request = deepcopy(request)
        workspace = Path(workspace).resolve(strict=True)
        context = publication_context(workspace, request)
        previous, confirmation, original = publication_prior(
            context, request, prior, max_metadata_bytes=self.metadata_bytes, max_native_bytes=self.capture_bytes,
        )
        refusal = None if backend == "local" else BindingRefusal(
            "DOCSPEC-BACKEND-UNSUPPORTED", "The configured publication-intent backend is unavailable",
        )
        return self._invoke(
            "job-publication-intent", request, prefix=("--workspace", str(workspace)),
            operation_context=context, prior=previous, confirmation=confirmation,
            original_request=original, refusal=refusal, cancel_event=cancel_event,
        )

    def read_job_witness(
        self,
        workspace: Path | str,
        witness: Mapping[str, Any],
        *,
        verify_only: bool = False,
        max_witness_bytes: int | None = None,
        new_process_group: bool | None = None,
    ) -> bytes | dict[str, Any]:
        """Stream or verify a native externalized JobArtifactWitness via docspec read-job-witness."""
        workspace = Path(workspace).resolve(strict=True)
        cap = max(self.metadata_bytes, 64 << 20) if max_witness_bytes is None else max_witness_bytes
        if type(cap) is not int or cap <= 0:
            raise ValueError("Witness byte limit must be a positive integer")
        if not isinstance(witness, Mapping) or "reference" not in witness or "sha256" not in witness:
            raise JobEvidenceError("DOCSPEC-JOB-EVIDENCE", "Invalid JobArtifactWitness payload.")
        if _binary_identity(self.executable) != self._executable_stat:
            raise CodedError("DOCSPEC-BINDING",
                             "Selected DocSpec executable changed after adapter initialization")
        folder = Path(tempfile.mkdtemp(prefix="read-job-witness-", dir=self.evidence_dir))
        spec_path = folder / "witness.json"
        limits_path = folder / "limits.json"
        out_path = folder / "witness.bin"
        write_json(spec_path, dict(witness))
        write_json(limits_path, self.limits)
        argv = [
            str(self.executable), "--limits", str(limits_path), "--workspace", str(workspace),
            "read-job-witness", "--spec", str(spec_path),
        ]
        if verify_only:
            argv.append("--verify-only")
        else:
            argv.extend(("--output", str(out_path)))
        try:
            transport = run_bounded(
                argv, timeout=self.timeout, limit=self.capture_bytes, stop_on_stdout_limit=True,
                new_process_group=self.new_process_group if new_process_group is None else new_process_group,
            )
            (folder / "stderr.log").write_bytes(self.redaction.captured(transport["stderr"]))
            if transport["timedOut"] or transport["stdoutTruncated"]:
                raise JobEvidenceError("DOCSPEC-JOB-WITNESS-LIMIT",
                                       "Native witness verification exceeded capture or timeout bounds.", status="unknown")
            if transport["exitCode"] != 0:
                raise JobEvidenceError("DOCSPEC-JOB-WITNESS-REFUSED",
                                       "Native witness read or owner verification failed.")
            receipt = parse_json(transport["stdout"], preserve_integral_decimals=True)
            if (not isinstance(receipt, dict) or receipt.get("verified") is not True
                    or receipt.get("reference") != witness["reference"]
                    or receipt.get("sha256") != witness["sha256"]):
                raise JobEvidenceError("DOCSPEC-JOB-WITNESS-MISMATCH",
                                       "Native witness receipt disagrees with requested reference.")
            if verify_only:
                return receipt
            fd = os.open(out_path, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0))
            with os.fdopen(fd, "rb") as stream:
                raw = stream.read(cap + 1)
            if len(raw) > cap:
                raise JobEvidenceError("DOCSPEC-JOB-WITNESS-LIMIT",
                                       "Externalized witness exceeded configured reader byte allowance.")
            if sha256(raw).hexdigest() != witness["sha256"] or len(raw) != witness["reference"]["bytes"]:
                raise JobEvidenceError("DOCSPEC-JOB-EVIDENCE",
                                       "Streamed witness bytes differ from their pinned reference.")
            return raw
        finally:
            shutil.rmtree(folder, ignore_errors=True)

    def remote_publication(
        self,
        workspace: Path | str,
        request: Mapping[str, Any],
        *,
        secret_env: Mapping[str, str] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        """Execute shared remote publication, CAS pointer swap, reconciliation, restore, or readback."""
        workspace = Path(workspace).resolve(strict=True)
        payload = deepcopy(request)
        env_overrides = dict(secret_env) if secret_env is not None else None
        return self._invoke(
            "remote-publication", payload, prefix=("--workspace", str(workspace)),
            env_overrides=env_overrides, cancel_event=cancel_event,
        )

    def read_version(
        self,
        workspace: Path | str,
        version: dict[str, Any],
        *,
        max_ipc_bytes: int = DEFAULT_CAPTURE_BYTES,
        new_process_group: bool | None = None,
    ) -> dict[str, Any]:
        """Read protected IPC, inheriting process placement unless overridden."""
        if not isinstance(max_ipc_bytes, int) or max_ipc_bytes <= 0:
            raise ValueError("Native Arrow IPC limit must be a positive byte count")
        workspace = Path(workspace).resolve(strict=True)
        reference = _version_reference(workspace, version)
        folder = Path(tempfile.mkdtemp(prefix="read-version-", dir=self.evidence_dir))
        request_path = folder / "request.json"
        limits_path = folder / "limits.json"
        receipt_path = folder / "native-read.json"
        write_json(request_path, {"version": reference, "receipt_path": str(receipt_path)})
        write_json(limits_path, self.limits)
        if _binary_identity(self.executable) != self._executable_stat:
            raise CodedError("DOCSPEC-BINDING",
                             "Selected DocSpec executable changed after adapter initialization")
        transport = run_bounded(
            [str(self.executable), "--limits", str(limits_path), "--workspace", str(workspace),
             "read-version", "--spec", str(request_path)],
            timeout=self.timeout, limit=max_ipc_bytes, stop_on_stdout_limit=True,
            new_process_group=self.new_process_group if new_process_group is None else new_process_group,
        )
        ipc = transport["stdout"]
        (folder / "stderr.log").write_bytes(transport["stderr"])
        if transport["timedOut"] or transport["stdoutTruncated"]:
            return {"status": "unknown", "error": _error(
                "DOCSPEC-NATIVE-READ-LIMIT", "Exact native read exceeded the adapter time or byte limit",
            )}
        if transport["exitCode"] != 0 or not receipt_path.is_file():
            return {"status": "failed", "error": _error(
                "DOCSPEC-NATIVE-UNAVAILABLE", "Native runtime refused or could not finish the exact read",
            ), "diagnostics": str(folder / "stderr.log")}
        data = receipt_path.read_bytes()
        receipt = parse_json(data)
        if receipt["version"] != reference or receipt["ipc_sha256"] != sha256(ipc).hexdigest():
            return {"status": "unknown", "error": _error(
                "DOCSPEC-NATIVE-READ-IDENTITY", "The read receipt does not match the requested version and observed stream",
            )}
        evidence = {"kind": "native-report", "path": str(receipt_path),
                    "sha256": sha256(data).hexdigest(), "tool": RUNTIME}
        try:
            observed = _native_read(version, receipt, self.native_mapping_profile)
        except ValueError as exc:
            return {"status": "unknown", "result": receipt, "evidence": evidence,
                    "error": _error("DOCSPEC-NATIVE-SCHEMA", str(exc))}
        observed_result = {"result": receipt, "evidence": evidence, "nativeRead": observed}
        if transport["stderrTruncated"] or transport.get("drainIncomplete"):
            return {
                "status": "error", "nativeOutcome": "succeeded", **observed_result,
                "error": _error("DOCSPEC-DIAGNOSTIC-LIMIT", "Native diagnostic capture did not complete"),
            }
        return {"status": "succeeded", "ipc": ipc, **observed_result}

    def export_nquads(
        self,
        input_path: Path | str,
        output_path: Path | str,
        *,
        column: str = "nquad",
        new_process_group: bool | None = None,
    ) -> dict[str, Any]:
        """Stream a Parquet string column to an atomic N-Quads (.nq) file in native Rust."""
        input_resolved = Path(input_path).resolve(strict=True)
        output_resolved = Path(output_path).resolve()
        if not isinstance(column, str) or not column.strip():
            raise ValueError("N-Quads export column name must be a non-empty string")
        folder = Path(tempfile.mkdtemp(prefix="export-nquads-", dir=self.evidence_dir))
        limits_path = folder / "limits.json"
        write_json(limits_path, self.limits)
        if _binary_identity(self.executable) != self._executable_stat:
            raise CodedError("DOCSPEC-BINDING",
                             "Selected DocSpec executable changed after adapter initialization")
        started_at = _now()
        started = monotonic()
        transport = run_bounded(
            [
                str(self.executable),
                "--limits",
                str(limits_path),
                "export-nquads",
                "--input",
                str(input_resolved),
                "--output",
                str(output_resolved),
                "--column",
                column,
            ],
            timeout=self.timeout,
            limit=self.capture_bytes,
            stop_on_stdout_limit=True,
            new_process_group=self.new_process_group if new_process_group is None else new_process_group,
        )
        stdout = transport["stdout"]
        (folder / "stdout.json").write_bytes(self.redaction.captured(stdout))
        (folder / "stderr.log").write_bytes(self.redaction.captured(transport["stderr"]))
        status = "unknown"
        result = {}
        error = None
        if transport["timedOut"] or transport["stdoutTruncated"]:
            error = _error("DOCSPEC-TIMEOUT", "Native N-Quads export exceeded time or receipt limit")
        else:
            try:
                parsed = parse_json(stdout)
            except (ValueError, ResourceLimit):
                parsed = None
            if transport["exitCode"] == 0 and isinstance(parsed, dict):
                status = "succeeded"
                result = parsed
            elif isinstance(parsed, dict) and isinstance(parsed.get("error"), dict):
                status = "failed"
                error = parsed["error"]
            else:
                error = _error("DOCSPEC-NO-RECEIPT", "Native N-Quads export returned no structured result")
        receipt = {
            "status": status,
            "tool": self.tool,
            "endpoint": str(self.executable),
            "input": {"path": str(input_resolved), "sha256": file_sha256(input_resolved)},
            "output": str(output_resolved),
            "column": column,
            "startedAt": started_at,
            "endedAt": _now(),
            "durationSeconds": monotonic() - started,
            "result": result,
            "exitCode": transport["exitCode"],
        }
        if error is not None:
            receipt["error"] = error
        receipt_path = folder / "receipt.json"
        receipt_sha256 = write_json(receipt_path, receipt)["sha256"]
        response = {
            "status": status,
            "result": result,
            "receipt": receipt,
            "evidence": {
                "kind": "native-report",
                "path": str(receipt_path),
                "sha256": receipt_sha256,
                "tool": RUNTIME,
            },
        }
        if error is not None:
            response["error"] = error
        return response

    def inspect_dataset(
        self,
        workspace: Path | str,
        dataset: str,
        *,
        work_dir: Path | str | None = None,
    ) -> dict[str, Any] | None:
        """Inspect retained native authority metadata for one dataset via ``docspec inspect``."""
        if _binary_identity(self.executable) != self._executable_stat:
            raise CodedError("DOCSPEC-BINDING",
                             "Selected DocSpec executable changed after adapter initialization")
        safe_ds = re.sub(r"[^A-Za-z0-9_-]+", "_", str(dataset)) or "dataset"
        if work_dir is not None:
            folder = Path(work_dir).resolve()
            folder.mkdir(parents=True, exist_ok=True)
            limits_path = folder / f"inspect-{safe_ds}-limits.json"
        else:
            folder = Path(tempfile.mkdtemp(prefix=f"inspect-{safe_ds}-", dir=self.evidence_dir))
            limits_path = folder / "limits.json"
        limits_path.write_text(json_dumps(self.limits) + "\n", encoding="utf-8")
        transport = run_bounded(
            [
                str(self.executable),
                "--workspace",
                str(Path(workspace).resolve()),
                "--limits",
                str(limits_path),
                "inspect",
                "--dataset",
                dataset,
            ],
            timeout=self.timeout,
            limit=self.capture_bytes,
            stop_on_stdout_limit=True,
            new_process_group=self.new_process_group,
        )
        if transport["exitCode"] != 0 or not transport["stdout"]:
            return None
        out = transport["stdout"]
        return parse_json(out if isinstance(out, bytes) else out.encode("utf-8"))

    def _invoke(self, command, request, *, input_digests=None, prefix=(), operation_context=None,
                prior=None, confirmation=None, original_request=None, identity_constraint=None,
                refusal=None, semantic_profile=None, cancel_event=None, spec_path=None,
                env_overrides=None):
        folder = Path(tempfile.mkdtemp(prefix=f"{command}-", dir=self.evidence_dir))
        request_path = folder / "request.json"
        limits_path = folder / "limits.json"
        if spec_path is not None and not self.redaction:
            authored = Path(spec_path).resolve(strict=True).read_bytes()
            request_path.write_bytes(authored)
            request_sha256 = sha256(authored).hexdigest()
        else:
            request_sha256 = write_json(request_path, self.redaction.data(request) if self.redaction else request)["sha256"]
        if ((command == "managed-job" and request["action"] == "prepare")
                or (command == "job-publication-intent" and request["action"] == "freeze")) and original_request is None:
            original_request = {"reference": {"path": str(request_path), "sha256": request_sha256}, "value": request}
        if (command == "managed-job" and request["action"] in {"accept", "select", "requalify"}
                and identity_constraint is None and request.get("request_digest") and request.get("candidate")):
            identity_constraint = {"reference": {"path": str(request_path), "sha256": request_sha256}, "value": request}
        write_json(limits_path, self.limits)
        bounded = command == "job"
        result = {}
        unverified_result = None
        error = None
        status = "not_submitted"
        known_inputs = []
        native_versions = {}
        native_reads = []
        submitted = False
        transport = None
        native_evidence = None
        started_at = _now()
        started = monotonic()
        try:
            if refusal is not None:
                raise refusal
            if command == "job-publication-intent" and request_path.stat().st_size > self.metadata_bytes:
                raise BindingRefusal("DOCSPEC-REQUEST-LIMIT", "Publication request exceeds its recovery metadata limit")
            if cancel_event is not None and cancel_event.is_set():
                raise BindingRefusal("DOCSPEC-CANCELLED", "Caller cancelled before native submission")
            if _binary_identity(self.executable) != self._executable_stat:
                raise CodedError("DOCSPEC-BINDING",
                                 "Selected DocSpec executable changed after adapter initialization")
            known_inputs = (
                _file_inputs(request, input_digests, metadata_bytes=self.metadata_bytes)
                if bounded or command == "job-plan" else []
            )
            calculation = request.get("calculation", {})
            if self.redaction and (
                calculation.get("format") == "substrait" or calculation.get("save_substrait")
                or any("substrait" in step for step in request.get("steps", ()))
            ):
                raise CodedError("DOCSPEC-BINDING", "Designated secret parameters require the bounded SQL profile")
            compiled = request
            transport_path = request_path
            if bounded:
                compiled, native_versions = _job_request(request)
                if native_versions:
                    transport_path = folder / "native-request.json"
                    write_json(transport_path, self.redaction.data(compiled) if self.redaction else compiled)
            if self.redaction or env_overrides:
                blocked = set(self.redaction.values)
                environment = {
                    key: value for key, value in os.environ.items() if value not in blocked
                }
                if env_overrides:
                    for key, value in env_overrides.items():
                        environment[str(key)] = str(value)
            else:
                environment = None
            extra_secrets = tuple(str(value) for value in (env_overrides or {}).values() if str(value))
            output_redaction = (
                SecretRedaction((*self.redaction.values, *extra_secrets))
                if extra_secrets else self.redaction
            )
            with request_transport(folder, compiled, transport_path, self.redaction) as path:
                # Once handed to the process runner, a transport exception does
                # not establish whether native execution began or completed.
                submitted = True
                transport = run_bounded(
                    [str(self.executable), "--limits", str(limits_path), *prefix,
                     command, "--spec", str(path)],
                    timeout=self.timeout, limit=self.capture_bytes, stop_on_stdout_limit=True, env=environment,
                    cancel_event=cancel_event, new_process_group=self.new_process_group,
                )
            stdout = transport["stdout"]
            (folder / "stdout.json").write_bytes(output_redaction.captured(stdout))
            native_evidence = {"kind": "native-report", "path": str(folder / "stdout.json"),
                               "sha256": sha256(stdout).hexdigest(), "tool": RUNTIME}
            (folder / "stderr.log").write_bytes(output_redaction.captured(transport["stderr"]))
            if transport["cancelled"]:
                status = "unknown"
                error = _error("DOCSPEC-CANCELLED", "Caller cancelled the wait for the native result")
            elif transport["timedOut"]:
                status = "unknown"
                error = _error("DOCSPEC-TIMEOUT", "Caller stopped waiting for the native result")
            elif transport["stdoutTruncated"]:
                status = "unknown"
                error = _error("DOCSPEC-RECEIPT-LIMIT", "Native result exceeded the captured output limit")
            else:
                try:
                    response = parse_json(stdout, preserve_integral_decimals=True)
                except (ValueError, UnicodeError, ResourceLimit):
                    response = None
                if (response is None and command == "job-plan" and calculation.get("save_substrait")
                        and transport["exitCode"] == 1
                        and b"unknown field `save_substrait`" in transport["stderr"]):
                    status = "not_submitted"
                    error = _error("DOCSPEC-FORMAT-UNAVAILABLE", "The selected DocSpec build omits Substrait support")
                elif not isinstance(response, dict):
                    status = "unknown"
                    error = _error("DOCSPEC-NO-RECEIPT", "Native process returned no structured result")
                elif transport["exitCode"] == 0:
                    status = "succeeded"
                    result = response
                elif response.get("status") == "failed" and isinstance(response.get("error"), dict):
                    status = "failed"
                    result = response.get("completed") or {}
                    error = response["error"]
                else:
                    status = "unknown"
                    error = _error("DOCSPEC-INVALID-RECEIPT", "Native exit status conflicts with its result")
            if command == "job-publication-intent" and status == "failed":
                if result or not (isinstance(error.get("code"), str) and error["code"]
                                  and isinstance(error.get("message"), str) and error["message"]):
                    unverified_result, result = result or None, {}
                    status = "unknown"
                    error = _error("DOCSPEC-INVALID-RECEIPT", "Native publication refusal conflicts with its protocol")
            for path, digest in {item["path"]: item["sha256"] for item in known_inputs if "files" not in item}.items():
                if file_sha256(path) != digest:
                    status = "unknown"
                    error = _error("DOCSPEC-INPUT-CHANGED", "Input bytes changed during the invocation")
            try:
                _verify_directory_inputs(known_inputs, result, status, metadata_bytes=self.metadata_bytes)
            except (ValueError, KeyError, TypeError, OSError):
                unverified_result, result = result or None, {}
                raise
            try:
                observed_names = set()
                observations = result.get("native_versions", [])
                if not isinstance(observations, list):
                    raise CodedError("DOCSPEC-BINDING", "Native version observations must be an array")
                for observation in observations:
                    name = observation["name"]
                    if name in observed_names:
                        raise CodedError("DOCSPEC-BINDING", "Native job returned duplicate version observations")
                    observed_names.add(name)
                    version = native_versions.get(name)
                    if version is None or observation["version"] != version["reference"]:
                        raise CodedError("DOCSPEC-BINDING",
                                         "Native job observation disagrees with the admitted binding")
                    _version_reference(Path(version["namespace"]), {**version, "reference": observation["version"]})
                    if "physical_snapshot" in observation:
                        validate_physical_snapshot(observation["physical_snapshot"])
                    native_reads.append(_native_read(version, observation, self.native_mapping_profile))
                if status == "succeeded" and len(native_reads) != len(native_versions):
                    raise CodedError("DOCSPEC-BINDING", "Native job returned incomplete version observations")
            except (ValueError, KeyError, TypeError):
                unverified_result, result, native_reads = result, {}, []
                raise
            if operation_context is not None and (status == "succeeded" or result):
                if (result.get("dataset") != operation_context["dataset"]
                        or result.get("operation") != operation_context["operationId"]):
                    if command == "job-publication-intent":
                        unverified_result = result
                    result = {}
                    raise CodedError("DOCSPEC-BINDING", "Native response refers to a different managed operation")
                if command == "managed-job":
                    from .docspec_jobs import validate_managed_job_response

                    try:
                        with active_witness_reader(
                            lambda witness: self.read_job_witness(operation_context["workspace"], witness)
                        ):
                            validate_managed_job_response(
                                operation_context, request, result, prior,
                                original_request=original_request["value"] if original_request else None,
                                identity_constraint=identity_constraint["value"] if identity_constraint else None,
                            )
                    except ValueError:
                        unverified_result, result = result, {}
                        raise
                elif command == "job-publication-intent":
                    from .docspec_publication import validate_publication_response

                    try:
                        validate_publication_response(
                            operation_context, request, result,
                            original_request=original_request["value"] if original_request else None,
                            prior_result=confirmation["value"] if confirmation else None,
                        )
                    except (ValueError, KeyError, TypeError):
                        unverified_result, result = result, {}
                        raise
        except BindingRefusal as exc:
            status = "unknown" if submitted else "not_submitted"
            error = _error(exc.code, str(exc))
        except (OSError, subprocess.TimeoutExpired) as exc:
            error = _error("DOCSPEC-IO", str(exc))
            if notes := getattr(exc, "__notes__", None):
                error["cleanupDiagnostics"] = list(notes)
            if submitted:
                status = "unknown"
        except (ValueError, KeyError, TypeError) as exc:
            if command == "job-publication-intent" and result:
                unverified_result, result = result, {}
            status = "unknown" if submitted else "not_submitted"
            error = _error(getattr(exc, "code", "DOCSPEC-BINDING"), str(exc))

        native_outcome = status
        native_error = error
        if transport is not None and (transport["stderrTruncated"] or transport.get("drainIncomplete")):
            status = "error"
            error = _error("DOCSPEC-DIAGNOSTIC-LIMIT", "Native diagnostic capture did not complete")
        receipt_path = folder / "receipt.json"
        receipt = {
            "status": status,
            "nativeOutcome": native_outcome,
            "request": {"path": str(request_path), "sha256": request_sha256},
            "limits": self.limits,
            "tool": self.tool,
            "endpoint": str(self.executable),
            "inputs": known_inputs,
            "nativeReads": native_reads,
            "startedAt": started_at,
            "endedAt": _now(),
            "durationSeconds": monotonic() - started,
            "result": result,
        }
        if semantic_profile is not None:
            receipt["semantics"] = semantic_profile
        if command in {"managed-job", "job-publication-intent"} and original_request is not None:
            receipt["originalRequest"] = original_request["reference"]
        if command == "managed-job" and identity_constraint is not None:
            receipt["identityConstraint"] = identity_constraint["reference"]
        if unverified_result is not None:
            receipt["unverifiedResult"] = unverified_result
        if command == "managed-job" and confirmation is not None and result.get("status") != "completed":
            # One exact prior receipt preserves confirmed computation through
            # later transport loss; the pointer never grows into a retry chain.
            receipt["confirmation"] = confirmation
        if error is not None:
            receipt["error"] = error
        if transport is not None:
            receipt["exitCode"] = transport["exitCode"]
            receipt["stderrTruncated"] = transport["stderrTruncated"]
            receipt["drainIncomplete"] = transport.get("drainIncomplete", False)
            if transport.get("cleanupDiagnostics"):
                receipt["cleanupDiagnostics"] = transport["cleanupDiagnostics"]
        operation = None
        if bounded:
            operation = {
                "runtime": RUNTIME,
                "mode": "bounded_job",
                "requestIdentity": (
                    {"scheme": "urn:ddk:docspec-sensitive-request:opaque", "value": str(uuid4())}
                    if self.redaction else {"scheme": REQUEST_SCHEME, "value": request_sha256}
                ),
                "reconciliation": "unsupported",
                "execution": native_outcome,
                "selection": "not_requested",
                "outputs": _observed_outputs(request, result),
            }
            if native_outcome == "unknown":
                operation["reason"] = native_error["message"]
            receipt["operation"] = operation
        if operation_context is not None:
            operation_mapper = _managed_operation
            if command == "managed-job":
                from .docspec_jobs import managed_job_operation

                operation_mapper = managed_job_operation
            if command == "job-publication-intent":
                from .docspec_publication import publication_operation

                operation = publication_operation(
                    operation_context, request["action"], request_sha256, result, native_outcome, native_error, prior,
                    native_evidence,
                )
            else:
                operation = operation_mapper(
                    operation_context, request["action"], request_sha256, result, native_outcome, native_error, prior,
                )
            receipt["operation"] = operation
            receipt["operationContext"] = operation_context
        if status == "error" and native_error is not None:
            receipt["nativeError"] = native_error
        if self.redaction:
            receipt = self.redaction.data(receipt)
            receipt["redaction"] = {"kind": "designated-parameters", "nativeEvidence": "redacted-view",
                                    "requestReusable": False}
            result = receipt["result"]
            error = receipt.get("error")
            operation = receipt.get("operation")
            native_reads = receipt["nativeReads"]
        if command == "job-publication-intent":
            from ddk.documents import json_dumps

            # Native inline controls live once in bounded stdout. The private
            # recovery record keeps only their pin and the compact observation.
            receipt.pop("result")
            receipt["metadataBytes"] = self.metadata_bytes
            receipt["captureBytes"] = self.capture_bytes
            if native_evidence is not None:
                receipt["nativeResponse"] = native_evidence
            if receipt.pop("unverifiedResult", None) is not None:
                receipt["unverifiedResponse"] = native_evidence
            if len((json_dumps(receipt) + "\n").encode()) > self.metadata_bytes:
                # Request and raw response already have stable files. Do not
                # return saved success for a recovery record we cannot admit.
                raise OSError(
                    "Publication recovery receipt exceeds its metadata limit; "
                    f"original request retained at {original_request['reference']['path'] if original_request else request_path}; "
                    f"native response retained at {folder / 'stdout.json'}"
                )
        receipt_sha256 = write_json(receipt_path, receipt)["sha256"]
        response = {
            "status": status,
            "result": result,
            "receipt": receipt,
            "evidence": {"kind": "native-report", "path": str(receipt_path),
                         "sha256": receipt_sha256, "tool": RUNTIME},
        }
        if operation is not None:
            response["operation"] = operation
        if operation_context is not None:
            response["operationContext"] = operation_context
        if native_reads:
            response["nativeReads"] = native_reads
        if error is not None:
            response["error"] = error
        if status == "error":
            response["nativeOutcome"] = native_outcome
        return response


def _file_inputs(request, input_digests, *, metadata_bytes=DEFAULT_CAPTURE_BYTES):
    paths = {}
    for binding in request.get("inputs", []):
        kind = binding.get("kind")
        if kind == "parquet":
            paths[binding["path"]] = (binding["name"], "parquet")
        elif kind == "json_lines":
            for member in binding["files"]:
                paths[member["path"]] = (binding["name"], "json_lines")
        elif kind in {"native_table", "iceberg", "version"}:
            raise CodedError("DOCSPEC-BINDING",
                             "DDK exact native access requires a protected DocSpec version reference")
    for step in request.get("steps", []):
        if plan := step.get("substrait"):
            paths[plan["path"]] = (step["name"], "substrait")
    calculation = request.get("calculation", {})
    if calculation.get("format") == "substrait":
        paths[calculation["path"]] = ("calculation", "substrait")
    expected = {} if input_digests is None else dict(input_digests)
    for plan in [
        *(step["substrait"] for step in request.get("steps", []) if "substrait" in step),
        *([calculation] if calculation.get("format") == "substrait" else []),
    ]:
        if plan["path"] in expected and expected[plan["path"]] != plan["sha256"]:
            raise CodedError("DOCSPEC-BINDING", "Conflicting saved plan digests")
        expected[plan["path"]] = plan["sha256"]
    inventory = []
    admitted_paths = set(paths)
    for path, (name, kind) in paths.items():
        file = Path(path)
        if kind == "parquet" and file.is_absolute() and file.is_dir():
            if not isinstance(request.get("id"), str) or not request["id"]:
                raise CodedError("DOCSPEC-BINDING",
                                 "A Parquet directory requires an explicit job id for native member digests")
            supplied_members = {key for key in expected if Path(key).is_relative_to(file) and key != path}
            observed = _directory_input(name, file, metadata_bytes=metadata_bytes,
                                        expected_members=supplied_members or None)
            members = {item["path"]: item["sha256"] for item in observed["files"]}
            if supplied_members and supplied_members != set(members):
                raise CodedError("DOCSPEC-BINDING",
                                 f"Expected Parquet directory members differ from the complete inventory for {name}")
            admitted_paths.update(members)
            if path in expected and expected[path] != observed["sha256"]:
                raise CodedError("DOCSPEC-BINDING", f"SHA-256 mismatch for {name}")
            if any(expected[member] != members[member] for member in supplied_members):
                raise CodedError("DOCSPEC-BINDING", f"SHA-256 mismatch for a Parquet directory member of {name}")
            inventory.append(observed)
            continue
        if not file.is_absolute() or not file.is_file():
            raise CodedError("DOCSPEC-BINDING", f"DocSpec {kind} binding requires one explicit absolute file path")
        digest = file_sha256(file)
        if path in expected and expected[path] != digest:
            raise CodedError("DOCSPEC-BINDING", f"SHA-256 mismatch for {name}")
        inventory.append({"name": name, "format": kind, "path": path, "sha256": digest})
    if set(expected) - admitted_paths:
        raise CodedError("DOCSPEC-BINDING", "Expected input digest supplied for an unbound path")
    return inventory


def _directory_input(name, root, *, metadata_bytes, expected_members=None):
    """Capture bounded local custody using the native directory hash algorithm."""
    if root.is_symlink() or root.resolve() != root:
        raise CodedError("DOCSPEC-BINDING", "A Parquet directory must use its absolute physical path without links")
    files, candidates = [], []
    observed_bytes = 0

    with os.scandir(root) as entries:
        for entry in entries:
            path = Path(entry.path)
            if entry.is_symlink():
                raise CodedError("DOCSPEC-BINDING", "Parquet directory members must not be links")
            if entry.is_dir(follow_symlinks=False):
                # The retained native build inventories nested members but does
                # not scan them. Refuse that scope before it can claim success.
                raise BindingRefusal("DOCSPEC-PARQUET-DIRECTORY-SCOPE",
                                     "Only flat Parquet directories are supported; nested directories are not admitted")
            if path.suffix.lower() == ".parquet":
                if path.suffix != ".parquet" or not entry.is_file(follow_symlinks=False):
                    raise CodedError("DOCSPEC-BINDING", "Parquet directory members require regular .parquet files")
                before = _binary_identity(path)
                if before[2] <= 0:
                    raise CodedError("DOCSPEC-BINDING", "A Parquet directory member must contain a nonempty file")
                # Admit the whole member set before reading payload bytes. An
                # unexpected large file must not consume the pinned allocation.
                if expected_members is not None and str(path) not in expected_members:
                    raise CodedError("DOCSPEC-BINDING", f"Unexpected Parquet directory member for {name}")
                item = {"path": str(path), "sha256": "0" * 64, "bytes": before[2]}
                observed_bytes += len(json_dumps(item).encode())
                if observed_bytes > metadata_bytes:
                    raise CodedError("DOCSPEC-BINDING",
                                     "Parquet directory inventory exceeds the adapter metadata byte limit")
                candidates.append((path, before, item))
    if expected_members is not None and {str(path) for path, _, _ in candidates} != expected_members:
        raise CodedError("DOCSPEC-BINDING",
                         f"Expected Parquet directory members differ from the complete inventory for {name}")
    if not candidates:
        raise CodedError("DOCSPEC-BINDING", "A Parquet directory requires at least one retained Parquet member")
    for path, before, item in candidates:
        if _binary_identity(path) != before:
            raise BindingRefusal("DOCSPEC-INPUT-CHANGED", "Parquet member changed before admission")
        item["sha256"] = file_sha256(path)
        if _binary_identity(path) != before:
            raise BindingRefusal("DOCSPEC-INPUT-CHANGED", "Parquet member changed during admission")
        files.append(item)
    files.sort(key=lambda item: item["path"])
    observed = {"name": name, "format": "parquet", "path": str(root), "files": files,
                **parquet_directory_identity(root, files)}
    parquet_directory_members(observed)
    return observed


def _verify_directory_inputs(inventory, result, status, *, metadata_bytes):
    for expected in inventory:
        if "files" not in expected:
            continue
        try:
            current = _directory_input(expected["name"], Path(expected["path"]), metadata_bytes=metadata_bytes,
                                       expected_members={item["path"] for item in expected["files"]})
        except (OSError, ValueError) as exc:
            raise BindingRefusal("DOCSPEC-INPUT-CHANGED", "Parquet directory changed during the invocation") from exc
        if current != expected:
            raise BindingRefusal("DOCSPEC-INPUT-CHANGED", "Parquet directory changed during the invocation")
        inputs = result.get("inputs", [])
        if not isinstance(inputs, list):
            raise CodedError("DOCSPEC-BINDING", "Native input observations must be an array")
        matches = [item for item in inputs if isinstance(item, dict) and item.get("name") == expected["name"]]
        if not matches and status != "succeeded":
            continue  # A known failure may precede this input's native admission.
        if len(matches) != 1 or matches[0].get("kind") != "parquet":
            raise CodedError("DOCSPEC-BINDING",
                             "Native job returned incomplete or duplicate Parquet directory observations")
        observed = matches[0]
        if observed.get("path") != expected["path"]:
            raise CodedError("DOCSPEC-BINDING", "Native Parquet directory path disagrees with the admitted binding")
        if parquet_directory_members(observed) != parquet_directory_members(expected):
            raise CodedError("DOCSPEC-BINDING",
                             "Native Parquet directory members disagree with the admitted inventory")


def _observed_outputs(request, result):
    paths = {output["name"]: output["path"] for output in request.get("outputs", [])}
    return [
        {
            "kind": "dataset-snapshot",
            "path": paths[output["name"]],
            "sha256": output["sha256"],
            "tool": RUNTIME,
            "attributes": {"name": output["name"], "rows": output["rows"], "size": output["size"]},
        }
        for output in result.get("outputs", [])
    ]


def _job_request(request):
    if request.get("catalog_root") is not None or request.get("table_operations"):
        raise CodedError("DOCSPEC-BINDING", "The DDK bounded calculation profile does not admit catalog operations")
    native_versions = {}
    inputs = []
    for binding in request.get("inputs", []):
        if binding.get("kind") != "native":
            inputs.append(binding)
            continue
        if set(binding) != {"kind", "name", "workspace", "nativeVersion"}:
            raise CodedError("DOCSPEC-BINDING",
                             "Native input requires only name, workspace, and exact nativeVersion")
        workspace = Path(binding["workspace"]).resolve(strict=True)
        version = binding["nativeVersion"]
        reference = _version_reference(workspace, version)
        name = binding["name"]
        if name in native_versions:
            raise CodedError("DOCSPEC-BINDING", "Duplicate native input name")
        native_versions[name] = version
        inputs.append({"kind": "version", "name": name, "workspace": str(workspace), "version": reference})
    return {**request, "inputs": inputs}, native_versions


def native_version(workspace: Path | str, reference: dict[str, Any]) -> dict[str, Any]:
    """Wrap the runtime's unchanged VersionRef using the local profile."""
    return {
        "runtime": RUNTIME, "scheme": VERSION_SCHEME, "schemeVersion": "1",
        "namespace": str(Path(workspace).resolve()), "digestAlgorithm": "blake3",
        "reference": reference,
    }


def _version_reference(workspace, version):
    reference = version.get("reference")
    if not isinstance(reference, dict) or native_version(workspace, reference) != version:
        raise BindingRefusal("DOCSPEC-NATIVE-IDENTITY", "Expected an exact local DocSpec VersionRef with native BLAKE3")
    manifest = reference.get("manifest")
    if (set(reference) != {"dataset", "version", "manifest"}
            or not isinstance(manifest, dict)
            or set(manifest) != {"owner", "path", "digest", "bytes"}
            or not all(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value)
                       for value in (reference["dataset"], reference["version"], manifest["owner"]))
            or not isinstance(manifest["path"], str) or not Path(manifest["path"]).is_absolute()
            or not isinstance(manifest["digest"], str) or not re.fullmatch(r"[0-9a-f]{64}", manifest["digest"])
            or type(manifest["bytes"]) is not int or manifest["bytes"] <= 0):
        raise BindingRefusal("DOCSPEC-NATIVE-IDENTITY", "Invalid DocSpec VersionRef")
    return reference


_LOGICAL_TYPES = {
    "Boolean": "boolean", "Int8": "integer", "Int16": "integer",
    "Int32": "integer", "Int64": "integer", "UInt8": "integer", "UInt16": "integer",
    "UInt32": "integer", "UInt64": "integer", "Float16": "number", "Float32": "number",
    "Float64": "number", "Utf8": "string", "LargeUtf8": "string", "Utf8View": "string",
    "Binary": "binary", "LargeBinary": "binary", "BinaryView": "binary",
    "Date32": "date", "Date64": "date",
}


def arrow_type_to_odcs(dtype: Any) -> dict[str, Any] | None:
    """Recursively map a DocSpec JSON Arrow data_type to an ODCS logical shape."""
    if isinstance(dtype, str):
        if dtype in _LOGICAL_TYPES:
            return {"logicalType": _LOGICAL_TYPES[dtype]}
        return None
    if not isinstance(dtype, dict) or len(dtype) != 1:
        return None
    kind, detail = next(iter(dtype.items()))
    if kind in {"Decimal128", "Decimal256"}:
        return {"logicalType": "number"}
    if kind == "FixedSizeBinary":
        return {"logicalType": "binary"}
    if kind in {"Time32", "Time64"}:
        return {"logicalType": "time"}
    if kind == "Timestamp":
        return {"logicalType": "timestamp"}
    if kind == "Date32" or kind == "Date64":
        return {"logicalType": "date"}
    if kind in {"List", "LargeList", "FixedSizeList"}:
        item_field = detail[0] if kind == "FixedSizeList" and isinstance(detail, list) and detail else detail
        if not isinstance(item_field, dict) or "data_type" not in item_field:
            return None
        mapped = arrow_type_to_odcs(item_field["data_type"])
        return {"logicalType": "array", "items": mapped} if mapped is not None else None
    if kind == "Struct":
        if not isinstance(detail, list):
            return None
        props = []
        for child in detail:
            if not isinstance(child, dict) or "name" not in child or "data_type" not in child:
                return None
            mapped = arrow_type_to_odcs(child["data_type"])
            if mapped is None:
                return None
            props.append({"name": child["name"], **mapped})
        return {"logicalType": "object", "properties": props}
    return None


def _native_read(version, receipt, profile=PRIMITIVE_PROFILE):
    if profile == RECURSIVE_PROFILE:
        return source_native_read(version, receipt)
    if profile != PRIMITIVE_PROFILE:
        raise CodedError("DOCSPEC-BINDING", "Unsupported native mapping profile")
    fields = []
    for position, field in enumerate(receipt["schema"]["fields"]):
        physical = field["data_type"]
        native_id = field["metadata"].get("PARQUET:field_id")
        if not isinstance(physical, str) or physical not in _LOGICAL_TYPES or native_id is None:
            raise CodedError("DOCSPEC-BINDING", f"Exact mapping unavailable for native field {field['name']!r}")
        fields.append({
            "logicalName": field["name"], "engineName": field["name"], "position": position,
            "logicalType": _LOGICAL_TYPES[physical], "physicalType": physical,
            "nullable": field["nullable"], "nativeFieldId": int(native_id),
        })
    digest = version["reference"]["manifest"]["digest"]
    return {
        "version": version,
        "schemaIdentity": {
            "scheme": "urn:docspec:iceberg-schema",
            "value": f"blake3:{digest}:{receipt['schema_id']}",
        },
        "fields": fields,
    }


def _managed_context(workspace, request):
    action = request.get("action")
    if action == "prepare":
        operation = request.get("build", {})
    elif action == "prepare_update":
        operation = request.get("update", {})
    elif action in {"inspect", "accept", "requalify", "select"}:
        operation = request
    else:
        raise CodedError("DOCSPEC-BINDING", "Unsupported local managed action")
    dataset, operation_id = operation.get("dataset"), operation.get("operation")
    if not all(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value)
               for value in (dataset, operation_id)):
        raise CodedError("DOCSPEC-BINDING", "Managed operation requires exact dataset and operation identifiers")
    return {"runtime": RUNTIME, "workspace": str(workspace), "dataset": dataset, "operationId": operation_id}


def _managed_prior(context, prior):
    if prior is None:
        return None
    if "operationContext" in prior:
        prior_context = prior["operationContext"]
        operation = prior.get("operation", {})
    elif candidate := prior.get("candidate"):
        operation = prior
        prior_context = {
            "runtime": prior.get("runtime"), "workspace": candidate.get("namespace"),
            "dataset": candidate.get("reference", {}).get("dataset"), "operationId": prior.get("operationId"),
        }
    else:
        raise CodedError("DOCSPEC-BINDING", "Previous managed receipt must retain its workspace and dataset")
    if (prior_context != context or operation.get("runtime") != RUNTIME
            or operation.get("mode") != "managed_operation"
            or operation.get("operationId") != context["operationId"]):
        raise CodedError("DOCSPEC-BINDING",
                         "Previous managed receipt refers to another workspace, dataset or operation")
    return operation


def _managed_operation(context, action, request_sha256, result, status, error, prior):
    native_request = result.get("request_digest")
    candidate = result.get("candidate")
    prior_candidate = prior.get("candidate") if prior else None
    execution = "succeeded" if candidate or prior_candidate else (
        "not_submitted" if status == "not_submitted" else "unknown"
    )
    selection = result.get("selection", "unknown")
    if execution == "not_submitted":
        selection = "not_requested"
    elif status == "failed" and action == "select":
        selection = "refused"
    operation = {
        "runtime": RUNTIME, "mode": "managed_operation", "operationId": context["operationId"],
        "qualificationRequired": True,
        "requestIdentity": (
            {"scheme": "urn:docspec:managed-build-request:blake3", "value": native_request}
            if native_request else prior["requestIdentity"] if prior else
            {"scheme": REQUEST_SCHEME, "value": request_sha256}
        ),
        "reconciliation": "supported", "execution": execution,
        "selection": selection, "outputs": [],
    }
    if candidate or prior_candidate:
        version = native_version(context["workspace"], candidate) if candidate else prior_candidate
        operation["candidate"] = version
        operation["outputs"] = [{"kind": "dataset-snapshot", "nativeVersion": version, "tool": RUNTIME}]
    if accepted := result.get("accepted_qualification"):
        operation["acceptedQualification"] = {
            "scheme": "urn:docspec:accepted-qualification:blake3", "value": accepted,
        }
    if "unknown" in (execution, selection):
        operation["reason"] = error["message"] if error else "Native candidate preparation has no retained completion"
    return operation
