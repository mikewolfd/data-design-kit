"""Strict JSON and the pinned, local-only schema registry."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from functools import lru_cache
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
from typing import Any, TYPE_CHECKING
import re
import stat
from urllib.parse import urlsplit

from jsonschema import Draft201909Validator, Draft202012Validator, FormatChecker, validators
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT201909, DRAFT202012

if TYPE_CHECKING:
    from jsonschema.protocols import Validator

_PACKAGE = Path(__file__).resolve().parent
REPOSITORY = _PACKAGE / "resources" if (_PACKAGE / "resources").is_dir() else _PACKAGE.parents[1]
SCHEMA_ROOT = REPOSITORY / "schemas" / "0.1"
ODCS_SCHEMA = "vendor/odcs/3.2.0/odcs-json-schema.json"
ODCS_RELEASE_SCHEMA = "vendor/odcs/3.2.0-release/odcs-json-schema.json"
ODCS_RELEASE_PATCH = "vendor/odcs/3.2.0-release/odcs-json-schema.patch"
ODCS_RELEASE_DIGEST = "edb41f33ec46e84780e99872ab2bd67f074959d2bf3e9c9fc54e61f8982b0d93"
ODCS_RELEASE_GIT_BLOB = "f934075459fce0a20a3c8260dd2076872f91e2b9"
ODCS_PINNED_GIT_BLOB = "d0e6ae0c150cf657f0186dddf71e1436f82c6794"
ODPS_SCHEMA = "vendor/odps/1.1.0/odps-json-schema-v1.1.0.json"
OPENLINEAGE_SCHEMA = "vendor/openlineage/1.55.0/OpenLineage.json"
OPENLINEAGE_VERSION_FACET = "vendor/openlineage/1.55.0/DatasetVersionDatasetFacet.json"
PINNED_SCHEMA_DIGESTS = {
    ODCS_SCHEMA: "015669375144f70d5b961dcfa0fdaad4a7f6c07e4cead34bd57402e5d466762d",
    ODPS_SCHEMA: "b7eae1af15b3c6b18e5dffaa2119212acb38ec73286933c76d16c8712e0d90d1",
    OPENLINEAGE_SCHEMA: "69f68bee00b9beac88a87059c0102410e7bb05f3f43c46d02a0409831eceb0d2",
    OPENLINEAGE_VERSION_FACET: "91f57b67bc6d639bb6d600e26b827dac551e3520a233d1785d65870da263dc34",
}

DEFAULT_LIMITS = {
    "maxDocumentBytes": 8 * 1024 * 1024,
    "maxProjectBytes": 64 * 1024 * 1024,
    "maxReferenceDepth": 32,
    "maxNesting": 64,
    "maxArtifacts": 10_000,
    "maxGraphEdges": 100_000,
    "maxDiagnostics": 10_000,
    "maxAdapterSeconds": 120,
}
FORMAT_CHECKER = FormatChecker()
URI = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:[^\s\x00-\x1f]*$")


def json_pointer(parts: Iterable[Any]) -> str:
    return "".join("/" + str(part).replace("~", "~0").replace("/", "~1") for part in parts)


def pointer_get(value: Any, pointer: str) -> Any:
    if pointer == "":
        return value
    if not pointer.startswith("/") or re.search(r"~(?![01])", pointer):
        raise CodedError("DOC-POINTER-INVALID", "Expected an RFC 6901 JSON Pointer")
    for part in pointer[1:].split("/"):
        part = part.replace("~1", "/").replace("~0", "~")
        if isinstance(value, list) and re.fullmatch(r"0|[1-9][0-9]*", part):
            value = value[int(part)]
        elif isinstance(value, dict):
            value = value[part]
        else:
            raise KeyError(part)
    return value


class DocumentError(ValueError):
    def __init__(self, code, message, pointer=""):
        super().__init__(message)
        self.code = code
        self.pointer = pointer


class CodedError(ValueError):
    """A coded fault that does not belong to one document. A command that meets one ends with exit code 3."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class ResourceLimit(Exception):
    pass


class RegistryError(RuntimeError):
    pass


class _Pairs(list):
    pass


class _FrozenDict(dict):
    def _immutable(self, *_args, **_kwargs):
        raise TypeError("An admitted document is immutable.")

    __setitem__ = __delitem__ = __ior__ = clear = pop = popitem = setdefault = update = _immutable

    def __deepcopy__(self, memo):
        from copy import deepcopy

        return {key: deepcopy(value, memo) for key, value in self.items()}


class _FrozenList(list):
    def _immutable(self, *_args, **_kwargs):
        raise TypeError("An admitted document is immutable.")

    __setitem__ = __delitem__ = __iadd__ = __imul__ = append = clear = extend = insert = pop = remove = reverse = sort = _immutable

    def __deepcopy__(self, memo):
        from copy import deepcopy

        return [deepcopy(value, memo) for value in self]


def freeze_json(value: Any) -> Any:
    if isinstance(value, dict):
        return _FrozenDict((key, freeze_json(member)) for key, member in value.items())
    if isinstance(value, list):
        return _FrozenList(freeze_json(member) for member in value)
    return value


def parse_json(
    data: bytes,
    *,
    max_nesting: int = DEFAULT_LIMITS["maxNesting"],
    preserve_integral_decimals: bool = False,
) -> Any:
    def reject_nonfinite(_value):
        raise DocumentError("DOC-NONFINITE-NUMBER", "JSON numbers must be finite.")

    def unpack(value, parts=()):
        if len(parts) > max_nesting:
            raise ResourceLimit(f"Parsed JSON nesting exceeds {max_nesting}.")
        if isinstance(value, _Pairs):
            output = {}
            for key, member in value:
                key_parts = (*parts, key)
                check_unicode(key, key_parts)
                if key in output:
                    raise DocumentError("DOC-DUPLICATE-KEY", "Duplicate JSON object member.", json_pointer(key_parts))
                output[key] = unpack(member, key_parts)
            return output
        if isinstance(value, list):
            return [unpack(member, (*parts, i)) for i, member in enumerate(value)]
        if isinstance(value, str):
            check_unicode(value, parts)
        return value

    def check_unicode(value, parts):
        if re.search(r"[\ud800-\udfff]", value):
            raise DocumentError("DOC-UNICODE-SURROGATE", "JSON strings must contain valid Unicode characters.", json_pointer(parts))

    def decimal(token):
        result = Decimal(token)
        if abs(result.as_tuple().exponent) > 10_000 or len(result.as_tuple().digits) > 10_000:
            raise ResourceLimit("JSON number exceeded the supported exact arithmetic capacity.")
        if result == result.to_integral_value():
            if result.adjusted() >= 4000:
                raise ResourceLimit("JSON integer exceeded the supported exact arithmetic capacity.")
            # Draft validators also examine nested meta-schemas with their
            # built-in integer checker. Preserve mathematical integers there.
            if not preserve_integral_decimals:
                return int(result)
        return result

    try:
        source = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DocumentError("DOC-UTF8", f"Invalid UTF-8 at byte {exc.start}.") from exc
    try:
        return unpack(json.loads(source, object_pairs_hook=_Pairs, parse_float=decimal, parse_constant=reject_nonfinite))
    except json.JSONDecodeError as exc:
        raise DocumentError("DOC-JSON", f"{exc.msg} at line {exc.lineno}, column {exc.colno}.") from exc
    except (RecursionError, InvalidOperation) as exc:
        raise ResourceLimit("JSON nesting or numeric magnitude exceeded parser capacity.") from exc
    except ValueError as exc:
        if isinstance(exc, DocumentError):
            raise
        raise ResourceLimit("JSON integer exceeded parser capacity.") from exc


def _json_dumps_decimal(value, *, sort_keys=True, compact=False):
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise CodedError("DOC-NONFINITE-NUMBER", "Non-finite JSON number")
        if not compact:
            return str(value)
        if not value:
            return "0"
        number = format(value, "f")
        return number.rstrip("0").rstrip(".") if "." in number else number
    item_sep, key_sep = (",", ":") if compact else (", ", ": ")
    if isinstance(value, dict):
        keys = sorted(value) if sort_keys else value
        return "{" + item_sep.join(
            json.dumps(key, ensure_ascii=not compact) + key_sep
            + _json_dumps_decimal(value[key], sort_keys=sort_keys, compact=compact)
            for key in keys
        ) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + item_sep.join(
            _json_dumps_decimal(item, sort_keys=sort_keys, compact=compact) for item in value
        ) + "]"
    return json.dumps(value, ensure_ascii=not compact, allow_nan=False)


def json_dumps(value: Any, *, sort_keys: bool = True, compact: bool = False, indent: int | None = None) -> str:
    """Serialize JSON without turning exact decimals into strings or floats."""
    try:
        return json.dumps(
            value, ensure_ascii=not compact, allow_nan=False, sort_keys=sort_keys,
            separators=(",", ":") if compact else None, indent=indent,
        )
    except TypeError:
        return _json_dumps_decimal(value, sort_keys=sort_keys, compact=compact)


DEFAULT_FILE_HASH_CHUNK_BYTES = 1024 * 1024


def file_sha256(path: Path | str, *, chunk_size: int = DEFAULT_FILE_HASH_CHUNK_BYTES) -> str:
    """Return lowercase SHA-256 hex digest of a local file via streaming reads."""
    if chunk_size <= 0:
        raise CodedError("DOC-HASH-CHUNK", "File hash chunk_size must be positive.")
    with Path(path).open("rb") as stream:
        if chunk_size == DEFAULT_FILE_HASH_CHUNK_BYTES:
            return file_digest(stream, "sha256").hexdigest()
        digest = sha256()
        while chunk := stream.read(chunk_size):
            digest.update(chunk)
        return digest.hexdigest()


@dataclass(frozen=True)
class Document:
    path: Path
    value: Any
    sha256: str
    data: bytes


def git_blob_sha1(data: bytes) -> str:
    """Compute the Git blob object SHA-1 hash for the given byte contents."""
    import hashlib

    header = b"blob " + str(len(data)).encode("utf-8") + b"\0"
    return hashlib.sha1(header + data).hexdigest()


def apply_unified_patch(base: bytes, patch: str, *, reverse: bool = False) -> bytes:
    """Apply a deterministic single- or multi-hunk unified diff patch to base bytes."""
    hunks = []
    current_hunk = None
    for line in patch.splitlines(keepends=True):
        if line.startswith("@@"):
            current_hunk = {"old": [], "new": []}
            hunks.append(current_hunk)
        elif current_hunk is not None:
            if line.startswith(" "):
                content = line[1:].encode("utf-8")
                current_hunk["old"].append(content)
                current_hunk["new"].append(content)
            elif line.startswith("-"):
                current_hunk["old"].append(line[1:].encode("utf-8"))
            elif line.startswith("+"):
                current_hunk["new"].append(line[1:].encode("utf-8"))

    result = base
    for hunk in hunks:
        source_seq = b"".join(hunk["new" if reverse else "old"])
        target_seq = b"".join(hunk["old" if reverse else "new"])
        if source_seq not in result:
            raise CodedError("DOC-PATCH-MISMATCH", "Patch hunk target sequence not found in base bytes.")
        if result.count(source_seq) > 1:
            raise CodedError("DOC-PATCH-MISMATCH",
                             "Patch hunk target sequence appears multiple times; ambiguous application.")
        result = result.replace(source_seq, target_seq, 1)
    return result


def reconstruct_odcs_release_bytes(base_bytes: bytes = None, patch_text: str = None) -> bytes:
    """Deterministically reconstruct published ODCS 3.2.0 release schema bytes and verify digests."""
    if base_bytes is None:
        base_bytes = (REPOSITORY / ODCS_SCHEMA).read_bytes()
    if patch_text is None:
        patch_text = (REPOSITORY / ODCS_RELEASE_PATCH).read_text(encoding="utf-8")
    reconstructed = apply_unified_patch(base_bytes, patch_text, reverse=False)
    digest = sha256(reconstructed).hexdigest()
    blob = git_blob_sha1(reconstructed)
    if digest != ODCS_RELEASE_DIGEST:
        raise RegistryError(f"Reconstructed ODCS release schema SHA-256 mismatch: got {digest}, expected {ODCS_RELEASE_DIGEST}")
    if blob != ODCS_RELEASE_GIT_BLOB:
        raise RegistryError(f"Reconstructed ODCS release schema Git blob mismatch: got {blob}, expected {ODCS_RELEASE_GIT_BLOB}")
    return reconstructed


def reconstruct_odcs_pinned_bytes(release_bytes: bytes = None, patch_text: str = None) -> bytes:
    """Deterministically reconstruct pinned ODCS 3.2.0 development schema bytes in reverse."""
    if release_bytes is None:
        release_bytes = reconstruct_odcs_release_bytes()
    if patch_text is None:
        patch_text = (REPOSITORY / ODCS_RELEASE_PATCH).read_text(encoding="utf-8")
    reconstructed = apply_unified_patch(release_bytes, patch_text, reverse=True)
    digest = sha256(reconstructed).hexdigest()
    blob = git_blob_sha1(reconstructed)
    expected_digest = PINNED_SCHEMA_DIGESTS[ODCS_SCHEMA]
    if digest != expected_digest:
        raise RegistryError(f"Reverse reconstructed ODCS pinned schema SHA-256 mismatch: got {digest}, expected {expected_digest}")
    if blob != ODCS_PINNED_GIT_BLOB:
        raise RegistryError(f"Reverse reconstructed ODCS pinned schema Git blob mismatch: got {blob}, expected {ODCS_PINNED_GIT_BLOB}")
    return reconstructed


def odcs_release_schema(
    *,
    max_nesting: int = DEFAULT_LIMITS["maxNesting"],
    preserve_integral_decimals: bool = False,
) -> Document:
    """Return the reconstructed ODCS v3.2.0 published release-tag schema document."""
    data = reconstruct_odcs_release_bytes()
    path = REPOSITORY / ODCS_RELEASE_SCHEMA
    return Document(path, freeze_json(parse_json(data, max_nesting=max_nesting,
                                               preserve_integral_decimals=preserve_integral_decimals)),
                    ODCS_RELEASE_DIGEST, data)


def verify_upstream_artifacts(repo_root: Path | str | None = None) -> list[dict]:
    """Verify all upstream artifacts recorded in docs/upstream-artifacts.json against their digests."""
    root = Path(repo_root).resolve() if repo_root is not None else REPOSITORY
    manifest_path = root / "docs" / "upstream-artifacts.json"
    if not manifest_path.is_file():
        for candidate in (
            *(p / "docs" / "upstream-artifacts.json" for p in Path.cwd().parents),
            Path.cwd() / "docs" / "upstream-artifacts.json",
        ):
            if candidate.is_file():
                manifest_path = candidate
                root = candidate.parent.parent
                break
    manifest = parse_json(manifest_path.read_bytes())
    verified = []
    for item in manifest:
        if "reconstructs" in item:
            base_file = root / item.get("base", ODCS_SCHEMA)
            patch_file = root / item["path"]
            raw = apply_unified_patch(base_file.read_bytes(), patch_file.read_text(encoding="utf-8"))
            target_path = item["reconstructs"]
        else:
            raw = (root / item["path"]).read_bytes()
            target_path = item["path"]
        digest = sha256(raw).hexdigest()
        blob = git_blob_sha1(raw)
        if digest != item["sha256"]:
            raise RegistryError(f"SHA-256 mismatch for {target_path}: got {digest}, expected {item['sha256']}")
        if blob != item["gitBlob"]:
            raise RegistryError(f"Git blob mismatch for {target_path}: got {blob}, expected {item['gitBlob']}")
        verified.append({"path": item["path"], "target": target_path, "sha256": digest, "gitBlob": blob, "verified": True})
    return verified


def read_json(
    path: Path | str,
    *,
    max_bytes: int = DEFAULT_LIMITS["maxDocumentBytes"],
    max_nesting: int = DEFAULT_LIMITS["maxNesting"],
    preserve_integral_decimals: bool = False,
) -> Document:
    path = Path(path).resolve()
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(descriptor, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise OSError("A JSON document must be a regular file.")
            data = stream.read(max_bytes + 1)
    except FileNotFoundError:
        rel = None
        try:
            rel = path.relative_to(REPOSITORY).as_posix()
        except ValueError:
            pass
        if rel == ODCS_RELEASE_SCHEMA:
            doc = odcs_release_schema(max_nesting=max_nesting,
                                      preserve_integral_decimals=preserve_integral_decimals)
            if len(doc.data) > max_bytes:
                raise ResourceLimit(f"Document exceeds {max_bytes} bytes.")
            return doc
        raise
    if len(data) > max_bytes:
        raise ResourceLimit(f"Document exceeds {max_bytes} bytes.")
    return Document(path, freeze_json(parse_json(data, max_nesting=max_nesting,
                                               preserve_integral_decimals=preserve_integral_decimals)),
                    sha256(data).hexdigest(), data)


def resolve_path(document_path: Path, reference: str, permitted_roots: Iterable[Path | str]) -> Path:
    try:
        parts = urlsplit(reference)
    except ValueError as exc:
        raise DocumentError("REF-PATH-SCHEME", "Invalid local file path.") from exc
    if parts.scheme or parts.netloc or "\x00" in reference:
        raise DocumentError("REF-PATH-SCHEME", "Only local filesystem paths are allowed.")
    try:
        resolved = (Path(document_path).parent / reference).resolve()
    except (RuntimeError, ValueError) as exc:
        raise DocumentError("REF-PATH-INVALID", "The local path cannot be resolved.") from exc
    if not any(resolved.is_relative_to(Path(root).resolve()) for root in permitted_roots):
        raise DocumentError("REF-PATH-OUTSIDE-ROOT", "The path resolves outside the permitted project roots.")
    return resolved


def _is_integer(_checker, value):
    return type(value) is int or (
        isinstance(value, Decimal) and value.is_finite() and value == value.to_integral_value()
    ) or (type(value) is float and value.is_integer())


def _multiple_of(validator, divisor, value, _schema):
    from jsonschema import ValidationError

    if validator.is_type(value, "number") and Fraction(value) % Fraction(divisor):
        yield ValidationError("Number is not an exact multiple of the schema divisor.")


def _extend(validator):
    return validators.extend(
        validator,
        {"multipleOf": _multiple_of},
        type_checker=validator.TYPE_CHECKER.redefine("integer", _is_integer),
    )


Exact202012 = _extend(Draft202012Validator)
Exact201909 = _extend(Draft201909Validator)


@FORMAT_CHECKER.checks("uri")
def _uri(value):
    if not isinstance(value, str):
        return True
    if not URI.fullmatch(value) or re.search(r"%(?![a-fA-F0-9]{2})", value):
        return False
    try:
        return value.isascii() and bool(urlsplit(value).scheme) and not re.search(r'["<>\\^\x60{|}]', value)
    except ValueError:
        return False


@lru_cache(maxsize=1)
def schema_registry() -> tuple[Registry, dict[str, dict[str, Any]], dict[str, str]]:
    paths = sorted(SCHEMA_ROOT.glob("*.schema.json"))
    paths += [REPOSITORY / path for path in (ODCS_SCHEMA, ODPS_SCHEMA, OPENLINEAGE_SCHEMA, OPENLINEAGE_VERSION_FACET)]
    schemas = {}
    entries = {}
    registry = Registry()
    for path in paths:
        try:
            document = read_json(path, max_nesting=128)
        except (OSError, DocumentError, ResourceLimit) as exc:
            raise RegistryError(f"Pinned schema {path.name} could not be loaded.") from exc
        relative = path.relative_to(REPOSITORY).as_posix()
        if relative in PINNED_SCHEMA_DIGESTS and PINNED_SCHEMA_DIGESTS[relative] != document.sha256:
            raise RegistryError(f"Pinned schema {path.name} differs from its recorded SHA-256.")
        value = document.value
        key = path.name.removesuffix(".schema.json")
        if path == REPOSITORY / ODCS_SCHEMA:
            key = "dataset"
        elif path == REPOSITORY / ODPS_SCHEMA:
            key = "product"
        elif path == REPOSITORY / OPENLINEAGE_SCHEMA:
            key = "openlineage"
        elif path == REPOSITORY / OPENLINEAGE_VERSION_FACET:
            key = "openlineage-version-facet"
        dialect = DRAFT201909 if "2019-09" in value.get("$schema", "") else DRAFT202012
        uri = value.get("$id", path.as_uri())
        registry = registry.with_resource(uri, Resource(value, dialect))
        schemas[key] = value
        entries[relative] = document.sha256
    return registry.crawl(), schemas, entries


@dataclass(frozen=True)
class SchemaIssue:
    code: str
    message: str
    pointer: str


def schema_validator(schema: Any, *, resource_registry: Registry | None = None, resolver: Any = None) -> Validator:
    dialect = Exact201909 if isinstance(schema, dict) and "2019-09" in schema.get("$schema", "") else Exact202012
    kwargs = {"_resolver": resolver} if resolver is not None else {}
    return dialect(schema, registry=resource_registry if resource_registry is not None else schema_registry()[0],
                   format_checker=FORMAT_CHECKER, **kwargs)


def validate_document(value: Any, kind: str | None = None) -> list[SchemaIssue]:
    registry, schemas, _ = schema_registry()
    if kind is None and isinstance(value, dict):
        kind = {"DataContract": "dataset", "DataProduct": "product"}.get(value.get("kind"), value.get("kind"))
    if kind == "definition":
        odcs = schemas["dataset"]
        schema = {"$schema": odcs["$schema"], "$defs": odcs["$defs"], "type": "object",
                  "$ref": "#/$defs/SchemaBaseProperty", "unevaluatedProperties": False}
    else:
        schema = schemas.get(kind)
    if schema is None or kind == "common":
        return [SchemaIssue("DOC-KIND-UNSUPPORTED", "Unknown or missing document kind.", "/kind")]
    if isinstance(value, dict):
        expected = {"dataset": "v3.2.0", "product": "v1.1.0"}.get(kind)
        if expected and value.get("apiVersion") != expected:
            return [SchemaIssue("DOC-VERSION-UNSUPPORTED", f"This profile requires apiVersion {expected}.", "/apiVersion")]
        if kind not in {"definition", "dataset", "product", "openlineage", "openlineage-version-facet"}:
            if "specVersion" in value and value["specVersion"] != "0.1":
                return [SchemaIssue("DOC-VERSION-UNSUPPORTED", "Expected DDK specVersion 0.1.", "/specVersion")]
    return sorted(
        (SchemaIssue(
            "DOC-UNKNOWN-PROPERTY" if error.validator == "additionalProperties" else "DOC-SCHEMA",
            error.message,
            json_pointer(error.absolute_path),
        ) for error in schema_validator(schema, resource_registry=registry).iter_errors(value)),
        key=lambda issue: (issue.pointer, issue.code, issue.message),
    )
