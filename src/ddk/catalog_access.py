"""Relationship semantics and checked access to catalog versions."""

from __future__ import annotations

import base64
from collections.abc import Callable, Iterable, Mapping, Sequence
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
from decimal import ROUND_FLOOR, Context, Decimal, InvalidOperation
from fractions import Fraction
import hashlib
from hashlib import sha256
import hmac
import http.client
import io
import ipaddress
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import ssl
import stat
from typing import Any, TYPE_CHECKING
from urllib.parse import unquote, urlsplit

from . import __version__
from .documents import (
    CodedError, DEFAULT_LIMITS, DocumentError, ResourceLimit, json_dumps, parse_json,
    read_json, resolve_path, schema_validator, validate_document,
)

if TYPE_CHECKING:
    from .adapters.docspec import DocSpecAdapter
    from .catalog_delivery import CatalogArtifacts

DEFAULT_HTTP_USER_AGENT = f"data-design-kit/{__version__}"


class CatalogError(DocumentError):
    def __init__(self, code, message, pointer="", *, status="failed", related=(), step=None):
        super().__init__(code, message, pointer)
        self.status = status
        self.related = tuple(related)
        self.step = step


class TransientReadError(CatalogError):
    """A server error or a cut response. A repeated read must keep `etag`, the version already seen."""

    def __init__(self, code, message, *, status, etag):
        super().__init__(code, message, status=status)
        self.etag = etag


_MISSING = object()


def _project_value_by_field_paths(value: Any, paths: list[list[dict[str, Any]]]) -> Any:
    if isinstance(value, dict):
        children: dict[str, list[list[dict[str, Any]]]] = {}
        for path in paths:
            if path and isinstance(path[0].get("field"), str):
                children.setdefault(path[0]["field"], []).append(path[1:])
        if not children:
            return _MISSING
        out = {}
        for key, subpaths in children.items():
            if key in value:
                projected = _project_value_by_field_paths(value[key], subpaths)
                if projected is not _MISSING:
                    out[key] = projected
        return out
    if isinstance(value, list):
        each_paths = [path[1:] for path in paths if path and path[0].get("each") is True]
        if each_paths:
            return [
                projected for item in value
                if (projected := _project_value_by_field_paths(item, each_paths)) is not _MISSING
            ]
        return [] if [] in paths else _MISSING
    return value if [] in paths and not isinstance(value, tuple) else _MISSING


def project_record_by_field_paths(record: dict[str, Any], paths: list[list[dict[str, Any]]]) -> dict[str, Any]:
    projected = _project_value_by_field_paths(record, paths)
    return {} if projected is _MISSING else projected


def field_at(schema: dict[str, Any], path: Iterable[Mapping[str, Any]]) -> dict[str, Any] | None:
    field = schema
    for segment in path:
        if "each" in segment:
            if field.get("logicalType") != "array" or "items" not in field:
                return None
            field = field["items"]
        else:
            matches = [item for item in field.get("properties", ()) if item["name"] == segment["field"]]
            if len(matches) != 1:
                return None
            field = matches[0]
    return field


def row_identity_paths(schema: dict[str, Any]) -> list[list[dict[str, Any]]] | None:
    """Read the one ordered ODCS row identity for catalog and data-check owners."""
    declared = [item for item in schema.get("customProperties", ())
                if item.get("vendor") == "ddk" and item.get("property") == "rowIdentity"]
    if not declared:
        return None
    names = declared[0]["value"]
    if (len(declared) != 1 or not isinstance(names, list) or not names
            or any(not isinstance(name, str) for name in names) or len(set(names)) != len(names)):
        raise CatalogError("CATALOG-KEY-INCOMPLETE", "An ODCS row identity needs unique ordered field names.")
    paths = [[{"field": name}] for name in names]
    for name, path in zip(names, paths):
        if field_at(schema, path) is None:
            raise CatalogError("CATALOG-KEY-PATH", f"Declared identity field {name!r} is missing.")
    return paths


def row_identity_names(schema: dict[str, Any]) -> list[str] | None:
    """The object's ordered row identity: its DDK rowIdentity annotation, else its ODCS primaryKey properties."""
    paths = row_identity_paths(schema)
    if paths is not None:
        return [path[0]["field"] for path in paths]
    primary = [field for field in schema.get("properties", ()) if field.get("primaryKey") is True]
    if not primary:
        return None
    positions = [field.get("primaryKeyPosition", -1) for field in primary]
    if len(primary) > 1 and (any(position < 1 for position in positions) or len(set(positions)) != len(positions)):
        raise CatalogError("CATALOG-KEY-INCOMPLETE", "A composite ODCS key needs unambiguous positions.")
    return [field["name"] for field in sorted(primary, key=lambda field: field.get("primaryKeyPosition", -1))]


def is_binary_field(field: dict[str, Any]) -> bool:
    physical = (field.get("physicalType") or "").strip().lower()
    if physical.endswith("[]") or field.get("logicalType") == "array" or field.get("items") is not None:
        return False
    return field.get("logicalType") == "binary" or bool(re.match(
        r"^(?:fixed\[|(?:fixed_size_)?binary\b|(?:bytes|bytea|blob|varbinary)$)", physical,
    ))


def decode_exact_binary(value: dict[str, Any]) -> bytes:
    if (not isinstance(value, dict) or set(value) != {"type", "encoding", "value"}
            or value["type"] != "binary" or value["encoding"] != "base64"
            or not isinstance(value["value"], str)):
        raise CodedError("CATALOG-VALUE-ENCODING", "Expected an exact base64 binary value.")
    decoded = base64.b64decode(value["value"], validate=True)
    if base64.b64encode(decoded).decode("ascii") != value["value"]:
        raise CodedError("CATALOG-VALUE-ENCODING", "Expected an exact base64 binary value.")
    return decoded


def field_type(field: dict[str, Any]) -> str | None:
    """The initial equality profile recognizes only native bytes and supported logical scalars."""
    logical = field.get("logicalType")
    physical = field.get("physicalType", "").lower()
    if physical in {"binary", "bytes", "bytea", "blob", "varbinary", "fixed_size_binary"}:
        return "binary"
    if logical == "string" and field.get("logicalTypeOptions", {}).get("format") in {"byte", "binary"}:
        return None
    if logical == "date":
        calendars = [item["value"] for item in field.get("customProperties", ())
                     if item.get("vendor") == "ddk" and item.get("property") == "calendar"]
        if calendars and calendars != ["gregorian"]:
            return None
    if logical in {"integer", "string", "date"}:
        return logical
    return None


def compare_equal(
    source_key: Sequence[Any],
    target_key: Sequence[Any],
    types: Sequence[str],
    nulls: str,
) -> dict[str, Any]:
    """Compare one ordered key pair under the shared exact equality rule."""
    if not types or len(source_key) != len(target_key) or len(source_key) != len(types):
        raise CatalogError("CATALOG-KEY-INCOMPLETE", "Both keys must supply every ordered component.")
    validators = {"integer": int, "string": str, "binary": bytes, "date": date}
    if nulls not in {"skip", "reject", "match"} or any(kind not in validators for kind in types):
        return {"status": "unknown", "reason": "The equality profile does not support this type or null policy."}
    if any(value is None for value in (*source_key, *target_key)):
        if nulls == "reject":
            raise CatalogError("CATALOG-KEY-NULL", "A rejected null occurred in the comparison key.")
        if nulls == "skip":
            return {"status": "passed", "matched": False}
    for left, right, kind in zip(source_key, target_key, types):
        if any(value is not None and type(value) is not validators[kind] for value in (left, right)):
            raise CatalogError("CATALOG-KEY-TYPE", "A key value has a different type from its definition.")
    return {"status": "passed", "matched": tuple(source_key) == tuple(target_key)}


def endpoint_when_predicates(when: dict[str, Any] | None) -> tuple[dict[str, Any], ...]:
    """Normalize an endpoint ``when`` discriminator to a tuple of ``{"field", "equals"}`` clauses."""
    if not when:
        return ()
    if isinstance(when, dict) and "all" in when:
        clauses = when["all"]
        if isinstance(clauses, (list, tuple)):
            return tuple(clause for clause in clauses if isinstance(clause, dict))
        return ()
    if isinstance(when, dict) and "field" in when and "equals" in when:
        return (when,)
    return ()


def endpoint_matches_row(endpoint: dict[str, Any], row: dict[str, Any]) -> bool:
    """Return True when *row* satisfies an endpoint's optional ``when`` discriminator."""
    when = endpoint.get("when") if isinstance(endpoint, dict) else None
    clauses = endpoint_when_predicates(when)
    if not clauses:
        return True
    if not isinstance(row, dict):
        return False
    for clause in clauses:
        val = row.get(clause["field"])
        expected = clause["equals"]
        if isinstance(expected, bool) or isinstance(val, bool):
            if not (type(val) is type(expected) and val == expected):
                return False
        elif not _same_value(val, expected):
            return False
    return True


def _same_value(value, expected):
    """Compare a row's value, native or as a read encodes it, with the plain value of a condition."""
    import pyarrow as pa

    kind = value.get("type") if isinstance(value, dict) else None
    if kind == "timestamp" or isinstance(value, datetime):
        kind = pa.timestamp("ns")
    elif kind == "date" or isinstance(value, date):
        kind = pa.date32()
    elif isinstance(value, dict) and set(value) == {"$number"} and isinstance(expected, (int, float, Decimal)):
        try:
            return Decimal(value["$number"]) == Decimal(str(expected))
        except (InvalidOperation, ValueError):
            return False
    else:
        return value == expected
    try:
        return _coerce_comparable(value, kind) == _coerce_comparable(expected, kind)
    except (CatalogError, InvalidOperation, ValueError):
        return False


def relationship_keys(
    row: dict[str, Any],
    paths: dict[str, Any] | list[list[Any]],
    *,
    when: dict[str, Any] | None = None,
) -> list[tuple[Any, ...]]:
    """Return keys with list positions so components from separate occurrences remain distinguishable."""
    if isinstance(paths, dict):
        if when is None:
            when = paths.get("when")
        paths = paths["paths"]
    if when is not None and not endpoint_matches_row({"when": when}, row):
        return []

    def occurrences(value, path, prefix=(), positions=()):
        if not path:
            yield value, positions
            return
        segment, *tail = path
        if "field" in segment:
            name = segment["field"]
            if not isinstance(value, dict) or name not in value:
                raise CatalogError("CATALOG-KEY-PATH", "A key path is missing from the row.", status="unknown")
            yield from occurrences(value[name], tail, (*prefix, ("field", name)), positions)
        elif isinstance(value, (list, tuple)):
            prefix = (*prefix, ("each",),)
            for index, member in enumerate(value):
                yield from occurrences(member, tail, prefix, (*positions, (prefix, index)))
        else:
            raise CatalogError("CATALOG-KEY-PATH", "A key path requires a list.", status="unknown")

    keys = [((), {})]
    for path in paths:
        next_keys = []
        for value, positions in occurrences(row, path):
            for components, context in keys:
                if all(context.get(prefix, index) == index for prefix, index in positions):
                    next_keys.append(((*components, value), {**context, **dict(positions)}))
        keys = next_keys
    return keys


def match_relationship_rows(
    relationship: dict[str, Any],
    source_rows: list[dict[str, Any]],
    target_rows: list[dict[str, Any]],
    *,
    types: Sequence[str] | None = None,
) -> list[dict[str, Any]]:
    """Match *source_rows* to *target_rows* under ``relationship``, honoring ``when`` on source and target."""
    source = relationship["source"]
    target = relationship["target"]
    nulls = relationship.get("nulls", "skip")
    matches = []
    eligible_targets = [
        (t_idx, t_row, relationship_keys(t_row, target))
        for t_idx, t_row in enumerate(target_rows)
        if endpoint_matches_row(target, t_row)
    ]
    for s_idx, s_row in enumerate(source_rows):
        if not endpoint_matches_row(source, s_row):
            continue
        for s_key, s_pos in relationship_keys(s_row, source):
            eff_types = types
            if eff_types is None:
                eff_types = tuple(
                    "integer" if (isinstance(v, int) and not isinstance(v, bool))
                    else "binary" if isinstance(v, bytes)
                    else "date" if (isinstance(v, date) and not isinstance(v, datetime))
                    else "string"
                    for v in s_key
                )
            for t_idx, t_row, t_keys in eligible_targets:
                for t_key, t_pos in t_keys:
                    cmp_res = compare_equal(s_key, t_key, eff_types, nulls)
                    if cmp_res.get("matched"):
                        matches.append({
                            "sourceIndex": s_idx,
                            "targetIndex": t_idx,
                            "sourceRow": s_row,
                            "targetRow": t_row,
                            "sourcePositions": s_pos,
                            "targetPositions": t_pos,
                        })
    return matches


def _record(records, identity, role):
    candidates = [item for item in records if item["id"] == identity]
    if len(candidates) != 1:
        raise CatalogError("CATALOG-BINDING-UNRESOLVED", f"Expected one {role} for {identity!r}.")
    return candidates[0]


def _peer_catalog_doc(peer):
    from .catalog_delivery import CatalogArtifacts

    if isinstance(peer, CatalogArtifacts):
        if not peer.externally_pinned:
            raise CatalogError("CATALOG-EXTERNAL-PIN", "Captured peer catalog access requires an external lock pin.")
        return peer.catalog
    if isinstance(peer, dict):
        return peer
    raise CatalogError("CATALOG-BINDING-UNRESOLVED", "Supply a CatalogArtifacts or catalog mapping for peer binding.",
                       status="unknown")


def _version_binding(catalog, aliases, *, release=None, selection=None, versions=None, peer_catalogs=None):
    local_aliases = {name: alias for name, alias in aliases.items() if isinstance(alias, str)}
    peer_aliases = {name: alias for name, alias in aliases.items() if isinstance(alias, dict)}
    if peer_aliases and versions is None:
        raise CatalogError("CATALOG-BINDING-UNRESOLVED",
                           "Cross-catalog bindings require explicit version mappings across catalogs.")
    if (release is not None) + (selection is not None) + (versions is not None) != 1:
        raise CatalogError("CATALOG-BINDING-UNRESOLVED", "Supply one exact release, selection, or version mapping.")
    versions_by_id = {item["id"]: item for item in catalog["versions"]}
    if len(versions_by_id) != len(catalog["versions"]):
        raise CatalogError("CATALOG-BINDING-UNRESOLVED", "Dataset version identifiers are ambiguous.")
    if any(set(item["members"]) - versions_by_id.keys() for item in catalog["releases"]):
        raise CatalogError("CATALOG-BINDING-UNRESOLVED", "A release includes an unresolved version.")
    chosen = None
    if selection is not None:
        if not isinstance(selection, dict) or set(selection) - {"authority", "purpose", "release", "record"}:
            raise CatalogError("CATALOG-BINDING-UNRESOLVED", "The selection needs its authority and purpose.")
        if not {"authority", "purpose"} <= selection.keys():
            raise CatalogError("CATALOG-BINDING-UNRESOLVED", "The selection needs its authority and purpose.")
        matches = [item for item in catalog["selections"] if all(item[key] == value for key, value in selection.items())]
        matches = [item for item in matches if set(local_aliases.values()) <= {
            versions_by_id[member]["dataset"]
            for member in _record(catalog["releases"], item["release"], "release")["members"]
        }]
        if len(matches) != 1:
            raise CatalogError("CATALOG-BINDING-UNRESOLVED", "Expected one selection that covers every required input.")
        chosen = matches[0]
        release = chosen["release"]
    release_record = _record(catalog["releases"], release, "release") if release is not None else None
    if versions is not None and (not isinstance(versions, dict) or set(versions) != set(aliases)):
        raise CatalogError("CATALOG-BINDING-UNRESOLVED", "Supply an exact version for every required input.")
    bound = {}
    for name, alias in local_aliases.items():
        if release_record is not None:
            candidates = [versions_by_id[key] for key in release_record["members"]
                          if versions_by_id[key]["dataset"] == alias]
            if len(candidates) != 1:
                raise CatalogError("CATALOG-BINDING-UNRESOLVED",
                                   f"Release {release!r} needs one version of {alias!r}.")
            version = candidates[0]
        else:
            version = _record(catalog["versions"], versions[name], "dataset version")
            if version["dataset"] != alias:
                raise CatalogError("CATALOG-VERSION-MISMATCH", f"Version {version['id']!r} does not bind {alias!r}.")
        bound[name] = version
    for name, target in peer_aliases.items():
        peer_alias, peer_ds = target["catalog"], target["dataset"]
        if not peer_catalogs or peer_alias not in peer_catalogs:
            raise CatalogError("CATALOG-BINDING-UNRESOLVED",
                               f"Peer catalog {peer_alias!r} is required to bind {name!r}.", status="unknown")
        peer_doc = _peer_catalog_doc(peer_catalogs[peer_alias])
        version = _record(peer_doc["versions"], versions[name], "peer dataset version")
        if version["dataset"] != peer_ds:
            raise CatalogError("CATALOG-VERSION-MISMATCH",
                               f"Version {version['id']!r} does not bind peer dataset {peer_ds!r}.")
        bound[name] = version
    result = {"inputs": bound}
    if release_record is not None:
        result["release"] = release_record
    if chosen is not None:
        result["selection"] = chosen
    return deepcopy(result)


def resolve_relationship(
    catalog: dict[str, Any],
    relationship_id: str,
    *,
    release: str | None = None,
    selection: dict[str, Any] | None = None,
    versions: dict[str, str] | None = None,
    peer_catalogs: Mapping[str, CatalogArtifacts | Path | str] | None = None,
) -> dict[str, Any]:
    relationship = _record(catalog["relationships"], relationship_id, "relationship")
    if "external" in relationship["target"] or relationship["scope"] == "declared":
        raise CatalogError("CATALOG-BINDING-UNRESOLVED", "This relationship needs a project-specific scope resolver.",
                           status="unknown")
    if relationship["scope"] == "same_release" and release is None and selection is None:
        raise CatalogError("CATALOG-RELEASE-SCOPE", "Both endpoints must bind to one exact release.")
    aliases = {
        side: ({"catalog": relationship[side]["catalog"], "dataset": relationship[side]["dataset"]}
               if "catalog" in relationship[side] else relationship[side]["dataset"])
        for side in ("source", "target")
    }
    return _version_binding(catalog, aliases, release=release, selection=selection, versions=versions,
                            peer_catalogs=peer_catalogs)


def resolve_query(
    catalog: dict[str, Any],
    recipe_id: str,
    *,
    release: str | None = None,
    selection: dict[str, Any] | None = None,
    versions: dict[str, str] | None = None,
    parameters: dict[str, Any] | None = None,
    peer_catalogs: Mapping[str, CatalogArtifacts | Path | str] | None = None,
) -> dict[str, Any]:
    recipe = _record(catalog["recipes"], recipe_id, "query recipe")
    parameters = {} if parameters is None else parameters
    errors = list(schema_validator(recipe["parameters"]).iter_errors(parameters))
    if errors:
        raise CatalogError("CATALOG-QUERY-PARAMETERS", errors[0].message)
    binding = _version_binding(catalog, recipe["inputs"], release=release, selection=selection, versions=versions,
                               peer_catalogs=peer_catalogs)
    for relationship_id in recipe["relationships"]:
        relationship = _record(catalog["relationships"], relationship_id, "relationship")
        if relationship["scope"] == "same_release" and "release" not in binding:
            raise CatalogError("CATALOG-RELEASE-SCOPE", "The recipe needs one exact release for its relationship.")
        if relationship["scope"] in {"external", "declared"}:
            raise CatalogError("CATALOG-BINDING-UNRESOLVED", "The recipe uses a relationship with unsupported scope.",
                               status="unknown")
    return {"recipe": recipe_id, "dialect": recipe["dialect"], "parameters": deepcopy(parameters),
            **({"parameterOrder": list(recipe["parameterOrder"])} if "parameterOrder" in recipe else {}), **binding}


def run_checked_query(
    catalog_path: CatalogArtifacts | Path | str,
    recipe_id: str,
    reader: Callable[..., Any],
    **binding_args: Any,
) -> dict[str, Any]:
    """Use a path or one externally pinned CatalogArtifacts capture for the read."""
    from .catalog_delivery import CatalogArtifacts

    captured = catalog_path if isinstance(catalog_path, CatalogArtifacts) else None
    if captured is not None:
        if not captured.externally_pinned:
            raise CatalogError("CATALOG-EXTERNAL-PIN", "Captured data access requires an externally pinned catalog.")
        catalog = captured.catalog
    else:
        document = read_json(catalog_path)
        issues = validate_document(document.value, "catalog")
        if issues:
            raise CatalogError(issues[0].code, issues[0].message, issues[0].pointer)
        catalog = document.value
    binding = resolve_query(catalog, recipe_id, **binding_args)
    recipe = _record(catalog["recipes"], recipe_id, "query recipe")
    candidates = [item for item in catalog["files"] if item["path"] == recipe["sql"] and item["role"] == "recipe"]
    if len(candidates) != 1:
        raise CatalogError("CATALOG-RECIPE-INTEGRITY", "The SQL has no unique companion inventory entry.")
    if any("reference" not in item for item in binding["inputs"].values()):
        raise CatalogError("CATALOG-VERSION-WITHHELD", "The exact native reference is unavailable in this catalog view.",
                           status="unknown")
    if captured is not None:
        sql = captured.companions.get(recipe["sql"])
        if not isinstance(sql, bytes):
            raise CatalogError("CATALOG-RECIPE-INTEGRITY", "The selected capture omits its exact SQL companion bytes.")
    else:
        sql_path = resolve_path(document.path, recipe["sql"], (document.path.parent,))
        with sql_path.open("rb") as stream:
            sql = stream.read(DEFAULT_LIMITS["maxDocumentBytes"] + 1)
    if len(sql) > DEFAULT_LIMITS["maxDocumentBytes"]:
        raise ResourceLimit("The recipe exceeds the default document byte limit.")
    if sha256(sql).hexdigest() != candidates[0]["sha256"]:
        raise CatalogError("CATALOG-RECIPE-INTEGRITY", "The SQL bytes differ from their catalog digest.")
    request = deepcopy(binding)
    request["sql"] = sql
    result = reader(request)
    if not isinstance(result, dict) or not result.get("receipt") or "result" not in result:
        raise CatalogError("CATALOG-READ-RECEIPT", "The reader must return a result and its native read receipt.",
                           status="unknown")
    return {**result, "binding": binding, "sqlSha256": candidates[0]["sha256"]}


_SHARED_CURSOR_SECRET = secrets.token_bytes(32)


def _encode_exact_json_value(value):
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return {"$number": str(value)}
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            raise CatalogError("CATALOG-UNSUPPORTED-VALUE", "Non-finite floats cannot be encoded losslessly")
        return {"$number": "-0" if (value == 0.0 and str(value).startswith("-")) else repr(value)}
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise CatalogError("CATALOG-UNSUPPORTED-VALUE", "Non-finite decimals cannot be encoded losslessly")
        return {"$number": format(value, "f") if "E" not in str(value) and "e" not in str(value) else str(value)}
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"type": "binary", "encoding": "base64", "value": base64.b64encode(bytes(value)).decode("ascii")}
    if isinstance(value, datetime):
        utc = value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
        epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
        delta = utc - epoch
        micros = (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds
        return {"type": "timestamp", "unit": "us", "value": {"$number": str(micros)}}
    if isinstance(value, date):
        days = (value - date(1970, 1, 1)).days
        return {"type": "date", "days": {"$number": str(days)}}
    if isinstance(value, (list, tuple)):
        return [_encode_exact_json_value(item) for item in value]
    if isinstance(value, dict):
        items = [(str(k), _encode_exact_json_value(v)) for k, v in value.items()]
        if any(k in {"$number", "$object"} for k, _ in items):
            return {"$object": items}
        return dict(items)
    return str(value)


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64u_decode(text: str) -> bytes:
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + pad)


def _canonical_scope_bytes(scope: dict) -> bytes:
    return json_dumps(scope, sort_keys=True).encode("utf-8")


def bind_continuation_cursor(scope: dict, *, offset: int, last_key: Any = None, secret: bytes | None = None) -> str:
    """Create an HMAC-bound continuation token tied to exact query/read scope."""
    key = secret or _SHARED_CURSOR_SECRET
    payload = {
        "v": 1,
        "scopeHash": sha256(_canonical_scope_bytes(scope)).hexdigest(),
        "offset": offset,
        **({"lastKey": _encode_exact_json_value(last_key)} if last_key is not None else {}),
    }
    encoded = _b64u_encode(json_dumps(payload, sort_keys=True).encode("utf-8"))
    sig = _b64u_encode(hmac.new(key, encoded.encode("ascii"), hashlib.sha256).digest())
    return f"{encoded}.{sig}"


def verify_continuation_cursor(cursor: str, expected_scope: dict, *, secret: bytes | None = None) -> dict:
    """Verify cursor integrity and exact binding to (catalogSha256, datasetId, versionId, representationId, filters, sort)."""
    if not isinstance(cursor, str) or "." not in cursor:
        raise CatalogError("CATALOG-CURSOR-INVALID", "Malformed continuation cursor")
    parts = cursor.split(".")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        raise CatalogError("CATALOG-CURSOR-INVALID", "Malformed continuation cursor")
    encoded, sig = parts
    key = secret or _SHARED_CURSOR_SECRET
    expected_sig = _b64u_encode(hmac.new(key, encoded.encode("ascii"), hashlib.sha256).digest())
    if not hmac.compare_digest(sig, expected_sig):
        raise CatalogError("CATALOG-CURSOR-INVALID", "Continuation cursor signature failed verification")
    try:
        payload = parse_json(_b64u_decode(encoded))
    except (ValueError, ResourceLimit, Exception) as exc:
        raise CatalogError("CATALOG-CURSOR-INVALID", f"Invalid continuation cursor payload: {exc}") from exc
    if not isinstance(payload, dict) or payload.get("v") != 1:
        raise CatalogError("CATALOG-CURSOR-INVALID", "Unsupported continuation cursor version")
    expected_hash = sha256(_canonical_scope_bytes(expected_scope)).hexdigest()
    if payload.get("scopeHash") != expected_hash:
        raise CatalogError("CATALOG-CURSOR-MISMATCH",
                           "Continuation cursor is bound to a different catalog, version, filters, or sort")
    offset = payload.get("offset")
    if type(offset) is not int or offset < 0:
        raise CatalogError("CATALOG-CURSOR-INVALID", "Invalid continuation cursor offset")
    return payload


def _validate_remote_parquet_url(url: str, *, allow_insecure_http: bool = False):
    if not isinstance(url, str) or not url:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet location must be an http(s) URL with a host")
    if "\\" in url or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in url):
        raise CatalogError(
            "CATALOG-REMOTE-URL",
            "Remote Parquet URLs must not contain control, whitespace, or backslash characters",
        )
    if "#" in url:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet URLs must not contain fragments")
    if "?" in url:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet URLs must not contain query strings")
    try:
        parts = urlsplit(url)
        hostname = parts.hostname
        _ = parts.port
    except ValueError as exc:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet location must be an http(s) URL with a host") from exc
    if parts.scheme not in {"http", "https"} or not hostname:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet location must be an http(s) URL with a host")
    if "@" in parts.netloc or parts.username or parts.password:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet URLs must not contain embedded credentials")
    if parts.fragment:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet URLs must not contain fragments")
    if parts.query:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet URLs must not contain query strings")
    host = hostname.lower()
    is_loopback = host in {"localhost", "127.0.0.1", "::1"}
    if not is_loopback:
        try:
            ip = ipaddress.ip_address(host)
        except ValueError:
            ip = None
        if ip is not None:
            if ip.is_loopback:
                is_loopback = True
            elif ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_private or ip.is_reserved:
                raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet host address is not permitted")
    if parts.scheme == "http" and not (is_loopback or allow_insecure_http):
        raise CatalogError("CATALOG-REMOTE-URL", "Insecure http:// is allowed only for loopback test servers unless configured")
    return parts


def _norm_etag(etag: str | None) -> str | None:
    """Normalize a strong HTTP ETag by stripping whitespace and at most one outer quote pair.

    Returns ``None`` for missing, empty, weak (``W/...`` / ``w/...``), or malformed quote-wrapped ETags.
    """
    if not isinstance(etag, str):
        return None
    s = etag.strip(" \t")
    if s.startswith(("W/", "w/")) or s == "*":
        return None
    if s.startswith('"') and s.endswith('"'):
        s = s[1:-1]
    if not re.fullmatch(r'[\x21\x23-\x7e\x80-\xff]+', s):
        return None
    return s


def _strong_etags_match(observed: str | None, expected: str | None) -> bool:
    """Return True iff both values are valid strong ETags with equal normalized tokens."""
    token = _norm_etag(observed)
    return token is not None and token == _norm_etag(expected)


def _cache_parquet_span(spans, start, data, *, size, expected_sha256, source):
    """Check the pinned digest as soon as cached ranges cover the file, without another download."""
    spans.append((start, start + len(data), data))
    if expected_sha256 is None or sum(len(buf) for _, _, buf in spans) < size:
        return
    digest = sha256()
    cursor = 0
    for left, right, buf in sorted(spans, key=lambda span: (span[0], -span[1])):
        if left > cursor:
            return  # Overlapping requests left an uncached gap.
        if right > cursor:
            digest.update(memoryview(buf)[cursor - left:])
            cursor = right
    if cursor == size and digest.hexdigest() != expected_sha256:
        spans.clear()
        raise CatalogError("CATALOG-REMOTE-INTEGRITY", f"Remote Parquet SHA-256 mismatch for {source}",
                           status="incomplete")


class _HttpRangeParquetFile(io.RawIOBase):
    """Seekable, bounded HTTP Range reader for Parquet footer + row-group pruning."""

    _conn = None

    def __init__(self, url: str, *, expected_byte_size: int | None = None, timeout: float = 15.0,
                 max_requests: int = 64, max_bytes_fetched: int = 16 << 20,
                 tail_preload_bytes: int = 65536, allow_insecure_http: bool = False,
                 user_agent: str | None = None, expected_sha256: str | None = None,
                 expected_etag: str | None = None, telemetry: dict[str, int] | None = None):
        self.url = url
        self.parts = _validate_remote_parquet_url(url, allow_insecure_http=allow_insecure_http)
        self.expected_byte_size = expected_byte_size
        self.expected_sha256 = expected_sha256
        self.expected_etag = expected_etag
        self.timeout = timeout
        self.max_requests = max_requests
        self.max_bytes_fetched = max_bytes_fetched
        self.tail_preload_bytes = tail_preload_bytes
        self.user_agent = (user_agent or "").strip() or DEFAULT_HTTP_USER_AGENT
        self.pos = 0
        self.size = 0
        self.head_etag: str | None = None
        # Charge the read's shared counters immediately, including failed HEADs and range reads.
        self._usage = telemetry if telemetry is not None else {"rangeRequests": 0, "bytesFetched": 0}
        self.ranges_log: list[tuple[int, int]] = []
        self._spans: list[tuple[int, int, bytes]] = []
        self._initialize_size_and_tail()

    @property
    def range_requests(self) -> int:
        return self._usage["rangeRequests"]

    @property
    def bytes_fetched(self) -> int:
        return self._usage["bytesFetched"]

    def _connect(self):
        port = self.parts.port or (443 if self.parts.scheme == "https" else 80)
        cls = http.client.HTTPSConnection if self.parts.scheme == "https" else http.client.HTTPConnection
        return cls(self.parts.hostname, port, timeout=self.timeout)

    def _send(self, method, headers):
        """Reuse one connection for the whole file. Retry once if the server closed it while idle."""
        if self._conn is None:
            self._conn = self._connect()
        reused = self._conn.sock is not None
        request = {"Accept-Encoding": "identity", "User-Agent": self.user_agent, **headers}
        try:
            self._conn.request(method, self._target_path(), headers=request)
            return self._conn.getresponse()
        except (ConnectionError, ssl.SSLEOFError):
            self._conn.close()
            if not reused:
                raise
        self._conn.request(method, self._target_path(), headers=request)
        return self._conn.getresponse()

    def _drop_connection(self):
        if self._conn is not None:
            self._conn.close()

    def close(self):
        self._drop_connection()
        super().close()

    def forget(self):
        """Release the cached ranges once a caller has decoded them."""
        self._spans.clear()

    def _target_path(self) -> str:
        path = self.parts.path or "/"
        return f"{path}?{self.parts.query}" if self.parts.query else path

    def _fetch_range(self, start: int, end: int) -> tuple[bytes, int]:
        if start > end or start < 0:
            raise CatalogError("CATALOG-REMOTE-INCOMPLETE", "Invalid HTTP byte range requested", status="incomplete")
        requested_len = end - start + 1
        if self.range_requests >= self.max_requests:
            raise CatalogError("CATALOG-REMOTE-BUDGET", "Remote Parquet request budget exceeded", status="incomplete")
        if self.bytes_fetched + requested_len > self.max_bytes_fetched:
            raise CatalogError("CATALOG-REMOTE-BUDGET", "Remote Parquet byte budget exceeded", status="incomplete")
        self._usage["rangeRequests"] += 1
        self.ranges_log.append((start, end))
        complete = False
        try:
            resp = self._send("GET", {"Range": f"bytes={start}-{end}", "If-Match": self.head_etag})
            if resp.status in (301, 302, 303, 307, 308):
                raise CatalogError("CATALOG-REMOTE-REDIRECT", "Remote Parquet redirects are refused", status="incomplete")
            if resp.status == 412:
                raise CatalogError("CATALOG-REMOTE-INTEGRITY", "Remote Parquet ETag precondition failed",
                                   status="incomplete")
            if resp.status >= 500:
                raise TransientReadError("CATALOG-REMOTE-INCOMPLETE",
                                         f"Remote Parquet Range request failed with HTTP {resp.status}",
                                         status="incomplete", etag=self.head_etag)
            if resp.status != 206 and not (resp.status == 200 and start == 0 and requested_len == self.size):
                raise CatalogError("CATALOG-REMOTE-INCOMPLETE", f"Remote Parquet Range request failed with HTTP {resp.status}",
                                   status="incomplete")
            if resp.length is not None and resp.length > requested_len:
                raise CatalogError("CATALOG-REMOTE-INCOMPLETE", "Remote server returned more bytes than requested",
                                   status="incomplete")
            # Check the version before the body, so that a cut response cannot hide a replaced file.
            total_size = requested_len
            if resp.status == 206:
                cr = resp.getheader("Content-Range") or ""
                m = re.fullmatch(r"bytes\s+(\d+)-(\d+)/(\d+)", cr.strip())
                if not m or int(m.group(1)) != start or int(m.group(2)) != end:
                    raise CatalogError("CATALOG-REMOTE-INCOMPLETE", f"Invalid Content-Range header: {cr!r}",
                                       status="incomplete")
                total_size = int(m.group(3))

            etag_values = resp.headers.get_all("ETag") or []
            if len(etag_values) > 1:
                raise CatalogError(
                    "CATALOG-REMOTE-INTEGRITY",
                    f"Remote Parquet Range returned duplicate ETag headers for {self.url}",
                    status="incomplete",
                )
            range_etag = etag_values[0].strip(" \t") if etag_values else None
            # Some caches ignore If-Match. Check the response before caching any bytes.
            if range_etag != self.head_etag:
                raise CatalogError(
                    "CATALOG-REMOTE-INTEGRITY",
                    f"Remote Parquet ETag changed mid-read for {self.url} "
                    f"(expected {self.head_etag!r}, got {range_etag!r})",
                    status="incomplete",
                )
            if self.expected_byte_size is not None and total_size != self.expected_byte_size:
                raise CatalogError("CATALOG-REMOTE-INTEGRITY",
                                   f"Remote Parquet size ({total_size}) differs from pinned byteSize ({self.expected_byte_size})",
                                   status="incomplete")
            if self.size and total_size != self.size:
                raise CatalogError(
                    "CATALOG-REMOTE-INTEGRITY",
                    f"Remote Parquet size ({total_size}) changed mid-read (HEAD was {self.size}) for {self.url}",
                    status="incomplete",
                )
            body = resp.read(requested_len)
            self._usage["bytesFetched"] += len(body)
            complete = resp.isclosed()
        except CatalogError:
            raise
        except (TimeoutError, OSError, http.client.HTTPException) as exc:
            raise TransientReadError("CATALOG-READ-INTERRUPTED", f"Remote Parquet Range read interrupted: {exc}",
                                     status="interrupted", etag=self.head_etag) from exc
        finally:
            if not complete:  # Unread bytes would be taken for the next response.
                self._drop_connection()

        if len(body) != requested_len:
            raise TransientReadError("CATALOG-READ-INTERRUPTED", "Truncated HTTP Range response",
                                     status="interrupted", etag=self.head_etag)
        _cache_parquet_span(self._spans, start, body, size=self.size,
                            expected_sha256=self.expected_sha256, source=self.url)
        return body, total_size

    def _head_size(self) -> int:
        if self.range_requests >= self.max_requests:
            raise CatalogError("CATALOG-REMOTE-BUDGET", "Remote Parquet request budget exceeded", status="incomplete")
        self._usage["rangeRequests"] += 1
        try:
            resp = self._send("HEAD", {})
            resp.read()
        except (TimeoutError, OSError, http.client.HTTPException) as exc:
            self._drop_connection()
            raise TransientReadError("CATALOG-READ-INTERRUPTED", f"Remote Parquet HEAD interrupted: {exc}",
                                     status="interrupted", etag=None) from exc
        if resp.status in (301, 302, 303, 307, 308):
            raise CatalogError("CATALOG-REMOTE-REDIRECT", "Remote Parquet redirects are refused", status="incomplete")
        if resp.status >= 500:
            raise TransientReadError("CATALOG-REMOTE-INCOMPLETE", f"Remote Parquet HEAD failed with HTTP {resp.status}",
                                     status="incomplete", etag=None)
        if resp.status not in (200, 206):
            raise CatalogError("CATALOG-REMOTE-INCOMPLETE", f"Remote Parquet HEAD failed with HTTP {resp.status}",
                               status="incomplete")
        cl_values = resp.headers.get_all("Content-Length") or []
        if len(cl_values) > 1:
            raise CatalogError(
                "CATALOG-REMOTE-INTEGRITY",
                f"Remote Parquet HEAD returned duplicate Content-Length headers for {self.url}",
                status="incomplete",
            )
        cl = cl_values[0].strip() if cl_values else ""
        if not cl or not cl.isascii() or not cl.isdigit() or int(cl) < 12:
            raise CatalogError("CATALOG-REMOTE-INCOMPLETE", "Remote Parquet missing valid Content-Length",
                               status="incomplete")
        etag_values = resp.headers.get_all("ETag") or []
        if len(etag_values) > 1:
            raise CatalogError(
                "CATALOG-REMOTE-INTEGRITY",
                f"Remote Parquet HEAD returned duplicate ETag headers for {self.url}",
                status="incomplete",
            )
        etag = etag_values[0].strip(" \t") if etag_values else ""
        if not etag.startswith('"') or _norm_etag(etag) is None:
            raise CatalogError("CATALOG-REMOTE-INTEGRITY", "Remote Parquet HEAD requires a strong ETag",
                               status="incomplete")
        if self.expected_etag is not None and not _strong_etags_match(etag, self.expected_etag):
            raise CatalogError("CATALOG-REMOTE-INTEGRITY", f"Remote Parquet HEAD ETag differs from pinned ETag for {self.url}",
                               status="incomplete")
        self.head_etag = etag
        return int(cl)

    def _initialize_size_and_tail(self):
        expected = self.expected_byte_size
        if expected is not None and (type(expected) is not int or expected < 12):
            raise CatalogError("CATALOG-REMOTE-INTEGRITY", "Invalid pinned byteSize for remote Parquet")
        # A pinned byte count or footer cannot identify the data pages of this response.
        total = self._head_size()
        if expected is not None and total != expected:
            raise CatalogError(
                "CATALOG-REMOTE-INTEGRITY",
                f"Remote Parquet HEAD Content-Length ({total}) differs from pinned byteSize ({expected})",
                status="incomplete",
            )
        self.size = total
        tail_len = min(self.tail_preload_bytes, total)
        start = total - tail_len
        self._fetch_range(start, total - 1)

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self.pos

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        if whence == io.SEEK_SET:
            target = offset
        elif whence == io.SEEK_CUR:
            target = self.pos + offset
        elif whence == io.SEEK_END:
            target = self.size + offset
        else:
            raise OSError("Unsupported seek whence")
        if target < 0:
            raise OSError("Negative seek position")
        self.pos = min(target, self.size)
        return self.pos

    def read(self, size: int = -1) -> bytes:
        if self.pos >= self.size or size == 0:
            return b""
        if size is None or size < 0:
            size = self.size - self.pos
        end_excl = min(self.size, self.pos + size)
        out = self._read_interval(self.pos, end_excl)
        self.pos = end_excl
        return out

    def readinto(self, b) -> int:
        data = self.read(len(b))
        n = len(data)
        b[:n] = data
        return n

    def _read_interval(self, start: int, end_excl: int) -> bytes:
        if start >= end_excl:
            return b""
        # Check if already completely covered by one cached span
        for sp_start, sp_end, sp_buf in self._spans:
            if sp_start <= start and end_excl <= sp_end:
                return sp_buf[start - sp_start : end_excl - sp_start]
        # Fetch missing exact span (or assemble across gaps)
        result = bytearray()
        cursor = start
        ordered = sorted(self._spans, key=lambda item: (item[0], -item[1]))
        for sp_start, sp_end, sp_buf in ordered:
            if sp_end <= cursor:
                continue
            if sp_start >= end_excl:
                break
            if sp_start > cursor:
                fetched, _ = self._fetch_range(cursor, sp_start - 1)
                result.extend(fetched)
                cursor = sp_start
            take_end = min(sp_end, end_excl)
            result.extend(sp_buf[cursor - sp_start : take_end - sp_start])
            cursor = take_end
        if cursor < end_excl:
            fetched, _ = self._fetch_range(cursor, end_excl - 1)
            result.extend(fetched)
        return bytes(result)


def _coerce_exact_integer(val):
    if isinstance(val, bool):
        raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid integer filter value: {val!r}")
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        if not math.isfinite(val) or not val.is_integer():
            raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid integer filter value: {val!r}")
        return int(Decimal(str(val)))
    if isinstance(val, (str, Decimal)):
        text = val.strip() if isinstance(val, str) else val
        if isinstance(text, str) and not text:
            raise CatalogError("CATALOG-INVALID-FILTER", "Invalid integer filter value: empty string")
        try:
            dec = Decimal(text) if isinstance(text, str) else text
        except InvalidOperation:
            raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid integer filter value: {val!r}") from None
        if not dec.is_finite() or dec != dec.to_integral_value():
            raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid integer filter value: {val!r}")
        return int(dec)
    raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid integer filter value: {val!r}")


def _coerce_exact_float(val):
    if isinstance(val, bool):
        raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid numeric filter value: {val!r}")
    if isinstance(val, str) and not val.strip():
        raise CatalogError("CATALOG-INVALID-FILTER", "Invalid numeric filter value: empty string")
    try:
        out = float(val)
    except (TypeError, ValueError):
        raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid numeric filter value: {val!r}") from None
    if not math.isfinite(out):
        raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid numeric filter value: {val!r}")
    return out


_ISO_TS_WITH_ZONE_RE = re.compile(
    r"^(\d{4}-\d\d-\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:[.,](\d+))?)?"
    r"(?:(?:(Z)|([+-]\d\d):?(\d\d))(?:\s*\[[^\]]+\])?| \[[^\]]+\])?)?$",
    re.IGNORECASE,
)


def _timestamp_ticks(val, unit):
    """Place an instant among a unit's ticks since 1970, exactly. One without an offset is UTC.

    A value finer than the unit lands halfway between two ticks. It equals none of them and still sorts correctly.
    """
    fraction = None
    if not isinstance(val, datetime):
        text = str(val).strip()
        match = _ISO_TS_WITH_ZONE_RE.fullmatch(text)
        if match is None:
            raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid timestamp literal: {val!r}")
        date_part, hh, mm, ss, fraction_digits, z_flag, off_h, off_m = match.groups()
        if hh is None:
            iso_core = date_part
            fraction = ""
        else:
            sec_part = f":{ss}" if ss is not None else ""
            tz_part = "Z" if z_flag else (f"{off_h}:{off_m}" if off_h is not None else "")
            iso_core = f"{date_part}T{hh}:{mm}{sec_part}{tz_part}"
            fraction = fraction_digits or ""
        try:
            val = datetime.fromisoformat(iso_core)
        except ValueError as exc:
            raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid timestamp literal: {val!r}") from exc
    if val.tzinfo is None:
        val = val.replace(tzinfo=timezone.utc)
    seconds, micros = divmod((val - datetime(1970, 1, 1, tzinfo=timezone.utc)) // timedelta(microseconds=1), 10**6)
    if fraction is None:
        fraction = f"{micros:06d}"
    parts = 10 ** len(fraction)
    per_second = {"s": 1, "ms": 10**3, "us": 10**6, "ns": 10**9}[unit]
    tick, rest = divmod((seconds * parts + int(fraction or 0)) * per_second, parts)
    return Fraction(2 * tick + 1, 2) if rest else tick


def _coerce_temporal(val, arrow_type):
    import pyarrow as pa

    try:
        if pa.types.is_timestamp(arrow_type):
            return _timestamp_ticks(val, arrow_type.unit)
        return val if isinstance(val, date) and not isinstance(val, datetime) else date.fromisoformat(str(val))
    except (OverflowError, ValueError) as exc:
        raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid filter value for {arrow_type}: {exc}") from None


def _coerce_comparable(val, arrow_type):
    """Read a filter value as the type its column is compared in. Timestamps become ticks of the column's unit."""
    import pyarrow as pa
    from .catalog_query import decode_exact_value

    if val is None:
        return None
    if isinstance(val, dict) and "$number" in val:
        val = val["$number"]
    if isinstance(val, dict) and val.get("type") in ("date", "timestamp"):  # as this reader returns them
        try:
            val = decode_exact_value(val)
        except (OSError, OverflowError, TypeError, ValueError) as exc:
            raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid date or timestamp: {exc}") from None
    if pa.types.is_integer(arrow_type):
        return _coerce_exact_integer(val)
    if pa.types.is_floating(arrow_type):
        return _coerce_exact_float(val)
    if pa.types.is_decimal(arrow_type):
        try:
            return Decimal(str(val))
        except InvalidOperation:
            raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid decimal filter value: {val!r}") from None
    if pa.types.is_boolean(arrow_type):
        if isinstance(val, bool):
            return val
        if isinstance(val, str) and val.lower() in {"true", "false"}:
            return val.lower() == "true"
        return bool(val)
    if pa.types.is_string(arrow_type) or pa.types.is_large_string(arrow_type) or pa.types.is_string_view(arrow_type):
        return str(val)
    if pa.types.is_binary(arrow_type) or pa.types.is_large_binary(arrow_type) or pa.types.is_fixed_size_binary(arrow_type):
        if isinstance(val, bytes):
            return val
        if isinstance(val, dict) and val.get("type") == "binary" and val.get("encoding") == "base64":
            return decode_exact_binary(val)
        if isinstance(val, str):
            if (pa.types.is_fixed_size_binary(arrow_type) and len(val) == 2 * arrow_type.byte_width
                    and re.fullmatch(r"[0-9a-fA-F]+", val)):
                return bytes.fromhex(val)
            return val.encode("utf-8")
    if pa.types.is_date(arrow_type) or pa.types.is_timestamp(arrow_type):
        return _coerce_temporal(val, arrow_type)
    return val


def _normalize_filter_specs(filters, disclosed_cols):
    if filters is None:
        return []
    if not isinstance(filters, list):
        raise CatalogError("CATALOG-INVALID-FILTER", "Filters must be a list of column predicates")
    disclosed_set = set(disclosed_cols) if disclosed_cols is not None else None
    out = []
    for item in filters:
        if not isinstance(item, dict) or not isinstance(item.get("column"), str) or not item["column"]:
            raise CatalogError("CATALOG-INVALID-FILTER", "Each filter requires a column name")
        col = item["column"]
        if disclosed_set is not None and col not in disclosed_set:
            raise CatalogError("CATALOG-DISCLOSURE-WITHHELD", f"Filter column {col!r} is withheld or undisclosed")
        op = item.get("op", "eq")
        if op not in {"eq", "ne", "lt", "lte", "gt", "gte", "in"}:
            raise CatalogError("CATALOG-INVALID-FILTER", f"Unsupported filter operator {op!r}")
        if "value" not in item:
            raise CatalogError("CATALOG-INVALID-FILTER", f"Filter on {col!r} requires a value")
        out.append({"column": col, "op": op, "value": item["value"]})
    return out


def _normalize_sort_specs(sort_spec, disclosed_cols):
    if sort_spec is None:
        return []
    if not isinstance(sort_spec, list):
        raise CatalogError("CATALOG-INVALID-SORT", "Sort must be a list of {column, direction} entries")
    disclosed_set = set(disclosed_cols) if disclosed_cols is not None else None
    out = []
    for item in sort_spec:
        if isinstance(item, str):
            col, direction = item, "asc"
        elif isinstance(item, dict) and isinstance(item.get("column"), str) and item["column"]:
            col = item["column"]
            direction = item.get("direction", "asc")
        else:
            raise CatalogError("CATALOG-INVALID-SORT", "Invalid sort specification entry")
        if direction not in {"asc", "desc"}:
            raise CatalogError("CATALOG-INVALID-SORT", f"Invalid sort direction {direction!r}")
        if disclosed_set is not None and col not in disclosed_set:
            raise CatalogError("CATALOG-DISCLOSURE-WITHHELD", f"Sort column {col!r} is withheld or undisclosed")
        out.append({"column": col, "direction": direction})
    return out


def _is_nested_arrow_type(dtype, pa=None) -> bool:
    """Return True when *dtype* is a nested Arrow container or dictionary wrapping one."""
    if pa is None:
        import pyarrow as pa

    return bool(
        pa.types.is_nested(dtype)
        or pa.types.is_struct(dtype)
        or pa.types.is_list(dtype)
        or pa.types.is_large_list(dtype)
        or pa.types.is_fixed_size_list(dtype)
        or pa.types.is_map(dtype)
        or pa.types.is_union(dtype)
        or (pa.types.is_dictionary(dtype) and _is_nested_arrow_type(dtype.value_type, pa))
    )


def _resolve_primitive_leaf_index(rg_meta, arrow_schema, col_name: str, *, pa=None):
    """Resolve ``(parquet_leaf_index, arrow_type)`` in *rg_meta* iff *col_name* is a unique primitive top-level column."""
    if pa is None:
        import pyarrow as pa

    arrow_matches = [i for i in range(len(arrow_schema)) if arrow_schema.field(i).name == col_name]
    if len(arrow_matches) != 1:
        return None
    field_type = arrow_schema.field(arrow_matches[0]).type
    if _is_nested_arrow_type(field_type, pa) or isinstance(field_type, pa.BaseExtensionType):
        return None
    leaf_matches = [
        i for i in range(rg_meta.num_columns)
        if rg_meta.column(i).path_in_schema == col_name
    ]
    if len(leaf_matches) != 1:
        return None
    return leaf_matches[0], field_type


def _row_group_might_match(rg_meta, arrow_schema, filters) -> bool:
    import pyarrow as pa

    if not filters:
        return True
    arrow_names = {arrow_schema.field(i).name for i in range(len(arrow_schema))}
    for f in filters:
        col = f["column"]
        if col not in arrow_names:
            raise CatalogError("CATALOG-UNKNOWN-COLUMN", f"Filter column {col!r} is absent from Parquet schema")
        resolved = _resolve_primitive_leaf_index(rg_meta, arrow_schema, col, pa=pa)
        if resolved is None:
            continue
        leaf_idx, field_type = resolved
        col_meta = rg_meta.column(leaf_idx)
        stats = col_meta.statistics
        if stats is None or not stats.has_min_max:
            continue
        try:
            raw = pa.types.is_timestamp(field_type)  # Python has no nanoseconds. Compare ticks.
            mn, mx = (stats.min_raw, stats.max_raw) if raw else (stats.min, stats.max)
            op = f["op"]
            if op == "in":
                targets = [_coerce_comparable(v, field_type) for v in f["value"]]
                if not any(
                    (not stats.has_null_count or stats.null_count > 0) if t is None else (mn <= t <= mx)
                    for t in targets
                ):
                    return False
                continue
            target = _coerce_comparable(f["value"], field_type)
            if target is None:
                continue
            if op == "eq" and (target < mn or target > mx):
                return False
            if op == "gt" and mx <= target:
                return False
            if op == "gte" and mx < target:
                return False
            if op == "lt" and mn >= target:
                return False
            if op == "lte" and mn > target:
                return False
        except TypeError:
            continue
    return True


def _coerce_arrow_scalar(val, arrow_type, pa):
    """Return the value in the column's type, and whether it was finer. Then it is the last value before it."""
    coerced = _coerce_comparable(val, arrow_type)
    if coerced is None:
        return None, False
    try:
        floor = coerced
        if isinstance(coerced, Fraction):
            floor = math.floor(coerced)
        elif isinstance(coerced, Decimal):
            unit = Decimal(1).scaleb(-arrow_type.scale)
            floor = coerced.quantize(unit, rounding=ROUND_FLOOR, context=Context(prec=200))
        return pa.scalar(floor, type=arrow_type), floor != coerced
    except (InvalidOperation, OverflowError, TypeError, ValueError, pa.ArrowInvalid) as exc:
        raise CatalogError("CATALOG-INVALID-FILTER", f"Invalid filter value for {arrow_type}: {exc}") from None


def _build_arrow_filter_expression(arrow_schema, filters, pa, pc):
    """Compile normalized filter specifications into one vectorized ``pyarrow.compute.Expression``."""
    if not filters:
        return None
    expr = None
    for f in filters:
        col = f["column"]
        idx = arrow_schema.get_field_index(col)
        if idx < 0:
            raise CatalogError("CATALOG-UNKNOWN-COLUMN", f"Filter column {col!r} is absent from Parquet schema")
        field = arrow_schema.field(idx)
        col_expr = pc.field(col)
        op = f["op"]
        if op == "in":
            raw_vals = f["value"]
            if not isinstance(raw_vals, (list, tuple)):
                raise CatalogError("CATALOG-INVALID-FILTER", f"'in' filter on {col!r} requires a list of values")
            scalars = [_coerce_arrow_scalar(v, field.type, pa) for v in raw_vals]
            has_null = any(s is None for s, _ in scalars)
            raw = pa.types.is_timestamp(field.type)
            non_null_py = [s.value if raw else s.as_py() for s, finer in scalars if s is not None and not finer]
            if non_null_py:
                value_set = pa.array(non_null_py, type=field.type)
                clause = pc.is_in(col_expr, value_set=value_set)
                if has_null:
                    clause = pc.or_kleene(clause, pc.is_null(col_expr))
            elif has_null:
                clause = pc.is_null(col_expr)
            else:
                clause = pc.scalar(False)
        else:
            lit, finer = _coerce_arrow_scalar(f["value"], field.type, pa)
            if finer and op not in {"eq", "ne"}:
                op = "lte" if op in {"lt", "lte"} else "gt"
            if finer and op in {"eq", "ne"}:  # No row holds a value finer than the column's unit or scale.
                clause = pc.scalar(op == "ne")
            elif lit is None:
                if op == "eq":
                    clause = pc.is_null(col_expr)
                elif op == "ne":
                    clause = pc.is_valid(col_expr)
                else:
                    clause = pc.scalar(False)
            elif op == "eq":
                clause = pc.equal(col_expr, lit)
            elif op == "ne":
                clause = pc.or_kleene(pc.is_null(col_expr), pc.not_equal(col_expr, lit))
            elif op == "lt":
                clause = pc.less(col_expr, lit)
            elif op == "lte":
                clause = pc.less_equal(col_expr, lit)
            elif op == "gt":
                clause = pc.greater(col_expr, lit)
            elif op == "gte":
                clause = pc.greater_equal(col_expr, lit)
            else:
                raise CatalogError("CATALOG-INVALID-FILTER", f"Unsupported filter operator {op!r}")
        expr = clause if expr is None else pc.and_kleene(expr, clause)
    return expr


def _normalize_arrow_table_rows(table):
    """Convert a sliced PyArrow Table page into Python row dicts with UTC-normalized timestamps."""
    import pyarrow as pa

    rows = table.to_pylist()
    naive_ts_cols = [
        field.name for field in table.schema
        if pa.types.is_timestamp(field.type) and field.type.tz is None
    ]
    if naive_ts_cols:
        for r in rows:
            for col in naive_ts_cols:
                v = r.get(col)
                if isinstance(v, datetime) and v.tzinfo is None:
                    r[col] = v.replace(tzinfo=timezone.utc)
    return rows


def resolve_catalog_dataset(catalog: dict[str, Any], dataset_ref: str) -> dict[str, Any]:
    """Resolve a dataset record by exact catalog ``id`` or human-friendly ``alias``."""
    if not isinstance(dataset_ref, str) or not dataset_ref.strip():
        raise CatalogError("CATALOG-BINDING-MISMATCH", "Dataset identifier or alias is required")
    datasets = [d for d in catalog.get("datasets", ()) if isinstance(d, dict)]
    by_id = [d for d in datasets if d.get("id") == dataset_ref]
    if len(by_id) == 1:
        return by_id[0]
    cleaned = dataset_ref.lstrip("/")
    by_alias = [d for d in datasets if d.get("alias") == dataset_ref or d.get("alias") == cleaned]
    if len(by_alias) == 1:
        return by_alias[0]
    if len(by_id) > 1 or len(by_alias) > 1:
        raise CatalogError("CATALOG-AMBIGUOUS", f"Ambiguous dataset reference {dataset_ref!r}", status="ambiguous")
    raise CatalogError("CATALOG-BINDING-MISMATCH", f"Unknown dataset {dataset_ref!r}")


def resolve_active_dataset_version(
    catalog: dict[str, Any],
    dataset_alias: str,
    version_id: str | None = None,
) -> dict[str, Any]:
    """Resolve explicit ``version_id`` or auto-select from the active selection / sole release / sole version."""
    all_versions = [v for v in catalog.get("versions", ()) if isinstance(v, dict)]
    versions_by_id = {v["id"]: v for v in all_versions if "id" in v}
    cand_versions = [
        v for v in all_versions
        if v.get("dataset") == dataset_alias and (version_id is None or v.get("id") == version_id)
    ]
    if version_id is not None or len(cand_versions) <= 1:
        if len(cand_versions) > 1:
            raise CatalogError("CATALOG-AMBIGUOUS", f"Multiple versions match dataset {dataset_alias!r}", status="ambiguous")
        if not cand_versions:
            raise CatalogError("CATALOG-BINDING-MISMATCH", f"No matching version for dataset {dataset_alias!r}")
        return cand_versions[0]

    releases_by_id = {r["id"]: r for r in catalog.get("releases", ()) if isinstance(r, dict) and "id" in r}

    # 1. Active selection(s) covering dataset_alias
    selected_version_ids = set()
    for sel in catalog.get("selections", ()) or ():
        rel = releases_by_id.get(sel.get("release"))
        if rel:
            for member_vid in rel.get("members", ()):
                ver = versions_by_id.get(member_vid)
                if ver and ver.get("dataset") == dataset_alias:
                    selected_version_ids.add(member_vid)
    if len(selected_version_ids) == 1:
        chosen_id = next(iter(selected_version_ids))
        return versions_by_id[chosen_id]

    # 2. Sole release covering dataset_alias
    release_version_ids = set()
    for rel in releases_by_id.values():
        for member_vid in rel.get("members", ()):
            ver = versions_by_id.get(member_vid)
            if ver and ver.get("dataset") == dataset_alias:
                release_version_ids.add(member_vid)
    if len(release_version_ids) == 1:
        chosen_id = next(iter(release_version_ids))
        return versions_by_id[chosen_id]

    raise CatalogError(
        "CATALOG-AMBIGUOUS",
        f"Multiple versions match dataset {dataset_alias!r}; supply explicit version_id",
        status="ambiguous",
    )


def serve_catalog_browse(
    directory: Path | str,
    *,
    expected_lock_sha256: str,
    audience: str | None = None,
    dataset: str | None = None,
    query: str | None = None,
) -> dict[str, Any]:
    """Browse datasets, disclosed definitions/columns, versions, representations and recipes."""
    from .catalog_delivery import load_catalog_artifacts
    from .catalog_descriptions import NOT_STATED, dataset_layer, who_made
    from .catalog_query import disclosed_dataset_columns

    captured = load_catalog_artifacts(directory, expected_lock_sha256=expected_lock_sha256, audience=audience)
    catalog = captured.catalog
    lookup_ext = (catalog.get("extensions") or {}).get("urn:ddk:catalog:lookup-keys")
    lookup_by_alias: dict[str, list[dict[str, Any]]] = {}
    if isinstance(lookup_ext, list):
        for item in lookup_ext:
            if isinstance(item, dict) and isinstance(item.get("dataset"), str) and isinstance(item.get("fields"), list):
                lookup_by_alias.setdefault(item["dataset"], []).append({
                    "fields": list(item["fields"]),
                    "cardinality": item.get("cardinality", "one-to-many"),
                    **({"meaning": item["meaning"]} if isinstance(item.get("meaning"), str) and item["meaning"].strip() else {}),
                })

    visible_datasets = [ds for ds in catalog.get("datasets", ()) if ds.get("disclosure") != "withheld"]
    visible_aliases = {ds["alias"] for ds in visible_datasets}
    visible_ids = {ds["id"] for ds in visible_datasets}

    products_by_dataset: dict[str, set[str]] = {}
    product_terms_by_alias: dict[str, list[str]] = {}
    for prod in catalog.get("products", ()):
        if not isinstance(prod, dict) or prod.get("disclosure") == "withheld":
            continue
        raw_p_alias = prod.get("alias")
        if not isinstance(raw_p_alias, str) or not raw_p_alias.strip():
            continue
        p_alias = raw_p_alias.strip()
        terms = [p_alias]
        if isinstance(prod.get("name"), str) and prod["name"].strip():
            terms.append(prod["name"].strip())
        product_terms_by_alias[p_alias] = terms
        for port in prod.get("ports") or ():
            if not isinstance(port, dict):
                continue
            ds_ref = port.get("dataset")
            if isinstance(ds_ref, str) and ds_ref:
                products_by_dataset.setdefault(ds_ref, set()).add(p_alias)

    ds_filter = dataset.strip() if isinstance(dataset, str) and dataset.strip() else None
    q_filter = query.strip().lower() if isinstance(query, str) and query.strip() else None

    datasets = []
    for ds in visible_datasets:
        if ds_filter is not None and ds_filter not in (ds.get("alias"), ds.get("id")):
            continue
        try:
            cols = disclosed_dataset_columns(catalog, ds, include_nested=True)
        except CatalogError:
            cols = []
        contract_desc = (ds.get("contract") or {}).get("description") if isinstance(ds.get("contract"), dict) else {}
        purpose = contract_desc.get("purpose") if isinstance(contract_desc, dict) else None
        limitations = contract_desc.get("limitations") if isinstance(contract_desc, dict) else None
        desc = ds.get("description") or (purpose if isinstance(purpose, str) and not purpose.startswith("Deterministic ODCS ") else None) or ds.get("rowMeaning")
        ds_layer = dataset_layer(ds)
        ds_role = ds.get("role") if isinstance(ds.get("role"), str) and ds["role"].strip() else None
        ds_products = sorted(products_by_dataset.get(ds["alias"], set()) | products_by_dataset.get(ds["id"], set()))
        raw_series = ds.get("series")
        ds_series = (
            deepcopy(raw_series)
            if isinstance(raw_series, dict) and isinstance(raw_series.get("id"), str) and raw_series["id"].strip()
            else None
        )
        if q_filter is not None:
            product_terms = [term for p_alias in ds_products for term in product_terms_by_alias.get(p_alias, (p_alias,))]
            series_terms = (
                [ds_series["id"], ds_series.get("title")]
                if ds_series is not None
                else []
            )
            haystack = " ".join(
                str(part)
                for part in (
                    ds.get("alias"), ds.get("id"), ds.get("title"),
                    ds_layer, ds_role, *product_terms, *series_terms,
                    desc, limitations, *cols,
                )
                if part
            ).lower()
            if q_filter not in haystack:
                continue
        lks = lookup_by_alias.get(ds["alias"], [])
        datasets.append({
            "id": ds["id"],
            "alias": ds["alias"],
            "layer": ds_layer or NOT_STATED,
            "role": ds_role or NOT_STATED,
            "origin": ds.get("origin") or NOT_STATED,
            "whoMadeTheValues": who_made(ds),
            **({"products": ds_products} if ds_products else {}),
            **({"series": ds_series} if ds_series is not None else {}),
            "disclosedColumns": cols,
            **({"description": desc} if isinstance(desc, str) and desc.strip() else {}),
            **({"limitations": limitations} if isinstance(limitations, str) and limitations.strip() else {}),
            **({"lookupKeys": lks} if lks else {}),
        })
    if ds_filter is not None and not datasets:
        raise CatalogError("CATALOG-DATASET-NOT-FOUND", f"Dataset {ds_filter!r} was not found in catalog")

    selected_aliases = {d["alias"] for d in datasets}
    selected_ids = {d["id"] for d in datasets}
    products_out = []
    for prod in catalog.get("products", ()):
        if not isinstance(prod, dict) or prod.get("disclosure") == "withheld":
            continue
        raw_p_alias = prod.get("alias")
        raw_p_id = prod.get("id")
        if not (isinstance(raw_p_alias, str) and raw_p_alias.strip() and isinstance(raw_p_id, str) and raw_p_id.strip()):
            continue
        p_datasets = sorted({
            port["dataset"]
            for port in (prod.get("ports") or ())
            if isinstance(port, dict)
            and isinstance(port.get("dataset"), str)
            and (port["dataset"] in visible_aliases or port["dataset"] in visible_ids)
        })
        if not p_datasets:
            continue
        if (ds_filter is not None or q_filter is not None) and not any(
            ref in selected_aliases or ref in selected_ids for ref in p_datasets
        ):
            continue
        raw_p_desc = prod.get("description")
        p_desc = (
            raw_p_desc.get("purpose")
            if isinstance(raw_p_desc, dict)
            else (raw_p_desc if isinstance(raw_p_desc, str) else None)
        )
        products_out.append({
            "alias": raw_p_alias.strip(),
            "id": raw_p_id.strip(),
            **({"name": prod["name"]} if isinstance(prod.get("name"), str) and prod["name"].strip() else {}),
            **({"version": prod["version"]} if isinstance(prod.get("version"), str) and prod["version"].strip() else {}),
            **({"description": p_desc} if isinstance(p_desc, str) and p_desc.strip() else {}),
            "datasets": p_datasets,
        })
    series_out = []
    for s in catalog.get("series", ()):
        if not isinstance(s, dict) or not isinstance(s.get("id"), str) or not s["id"].strip():
            continue
        members = [
            {"dataset": m["dataset"], "edition": m["edition"]}
            for m in (s.get("members") or ())
            if isinstance(m, dict)
            and isinstance(m.get("dataset"), str)
            and (m["dataset"] in visible_aliases or m["dataset"] in visible_ids)
            and "edition" in m
        ]
        if not members:
            continue
        if (ds_filter is not None or q_filter is not None) and not any(
            m["dataset"] in selected_aliases or m["dataset"] in selected_ids for m in members
        ):
            continue
        series_out.append({
            "id": s["id"],
            **({"title": s["title"]} if isinstance(s.get("title"), str) and s["title"].strip() else {}),
            "members": members,
        })
    versions = []
    for v in catalog.get("versions", ()):
        if (ds_filter is not None or q_filter is not None) and v.get("dataset") not in selected_aliases and v.get("dataset") not in selected_ids:
            continue
        withheld = v.get("referenceDisclosure") == "withheld" or "reference" not in v
        versions.append({
            "id": v["id"],
            "dataset": v["dataset"],
            "retention": v.get("retention"),
            "withheld": withheld,
            **({} if withheld or catalog.get("audience") == "public" else {"referenceScheme": v.get("reference", {}).get("scheme")}),
        })
    selected_version_ids = {v["id"] for v in versions}
    representations = []
    for r in catalog.get("representations", ()):
        if (ds_filter is not None or q_filter is not None) and r.get("version") not in selected_version_ids:
            continue
        ver = next((v for v in catalog.get("versions", ()) if v["id"] == r["version"]), None)
        withheld = ver is None or ver.get("referenceDisclosure") == "withheld"
        loc = r.get("location")
        is_remote = isinstance(loc, str) and (loc.startswith("http://") or loc.startswith("https://"))
        entry = {
            "id": r["id"],
            "version": r["version"],
            "kind": r.get("kind"),
            "availability": r.get("availability"),
            "mediaType": r.get("mediaType"),
            "memberCount": len(r.get("members", ())) or (1 if loc else 0),
            **({"sourceMode": r["sourceMode"]} if "sourceMode" in r else {}),
        }
        if not withheld and (catalog.get("audience") != "public" or is_remote):
            entry["location"] = loc
        representations.append(entry)
    recipes = []
    for rec in catalog.get("recipes", ()):
        inputs = dict(rec.get("inputs", {}))
        if ds_filter is not None or q_filter is not None:
            refs = [inp if isinstance(inp, str) else (inp.get("dataset") if isinstance(inp, dict) else None) for inp in inputs.values()]
            if not any(ref in selected_aliases or ref in selected_ids for ref in refs):
                continue
        recipes.append({"id": rec["id"], "inputs": inputs, "dialect": rec.get("dialect")})
    return {
        "catalogId": catalog["id"],
        "audience": catalog["audience"],
        "catalogSha256": sha256(captured.artifacts["catalog.ddk.json"]).hexdigest(),
        "lockSha256": captured.lock_sha256,
        **({"products": products_out} if products_out else {}),
        **({"series": series_out} if series_out else {}),
        "datasets": datasets,
        "versions": versions,
        "representations": representations,
        "recipes": recipes,
    }


def _extract_member_partition_values(member):
    """Return validated string-valued Hive partition metadata from a representation member."""
    if not isinstance(member, dict):
        return {}
    raw = member.get("partitionValues")
    if not isinstance(raw, dict):
        return {}
    return {
        k: v
        for k, v in raw.items()
        if isinstance(k, str) and bool(k) and isinstance(v, str)
    }


def _resolve_representation_sources(directory, captured, dataset_id, version_id, representation_id,
                                    *, permitted_roots=(), allow_insecure_http=False):
    from .catalog_metadata import FILE_SCHEME
    from .catalog_query import disclosed_dataset_columns, resolve_directory_members
    from .docspec_file_inputs import DIRECTORY_SCHEME

    catalog = captured.catalog
    dataset = resolve_catalog_dataset(catalog, dataset_id)
    disclosed_cols = disclosed_dataset_columns(catalog, dataset, include_nested=True)

    version = resolve_active_dataset_version(catalog, dataset.get("alias"), version_id=version_id)
    if version.get("referenceDisclosure") == "withheld":
        raise CatalogError("CATALOG-VERSION-WITHHELD", "The exact version reference is withheld")
    if version.get("retention") != "present":
        raise CatalogError("CATALOG-UNAVAILABLE", "Selected version is not retained")

    cand_reps = [r for r in catalog.get("representations", ())
                 if r.get("version") == version["id"]
                 and (representation_id is None or r.get("id") == representation_id)]
    if len(cand_reps) > 1 and representation_id is None:
        parquet_reps = [
            r for r in cand_reps
            if r.get("availability") == "available" and r.get("mediaType") == "application/vnd.apache.parquet"
        ]
        if len(parquet_reps) == 1:
            cand_reps = parquet_reps
    if len(cand_reps) > 1:
        raise CatalogError("CATALOG-AMBIGUOUS", "Multiple representations match; supply explicit representation_id",
                           status="ambiguous")
    if not cand_reps:
        raise CatalogError("CATALOG-BINDING-MISMATCH", "No matching representation for version")
    rep = cand_reps[0]
    if rep.get("availability") != "available" or rep.get("mediaType") != "application/vnd.apache.parquet":
        raise CatalogError("CATALOG-UNAVAILABLE", "Selected representation is not an available Parquet dataset")
    source_mode = rep.get("sourceMode", "pinned")
    if source_mode not in {"pinned", "live_external"}:
        raise CatalogError("CATALOG-UNAVAILABLE", f"Unsupported representation sourceMode: {source_mode!r}")
    is_live_external = source_mode == "live_external"

    ref = version.get("reference") or {}
    scheme = ref.get("scheme")
    ref_val = ref.get("value") if isinstance(ref.get("value"), dict) else {}
    location = rep.get("location") or ref_val.get("location")
    if not isinstance(location, str) or not location:
        raise CatalogError("CATALOG-REMOTE-INCOMPLETE", "Representation lacks a verifiable location", status="incomplete")

    iceberg_snap = rep.get("icebergSnapshot") or ref_val.get("icebergSnapshot")
    members = rep.get("members") or ()
    sources = []
    if location.startswith("http://") or location.startswith("https://"):
        base_parts = _validate_remote_parquet_url(location, allow_insecure_http=allow_insecure_http)
        base_origin = (
            base_parts.scheme.lower(),
            (base_parts.hostname or "").lower(),
            base_parts.port or (443 if base_parts.scheme == "https" else 80),
        )
        pinned_etag = None if is_live_external else ref_val.get("etag")
        if members:
            member_etags = {} if is_live_external else ref_val.get("memberEtags", {})
            if not isinstance(member_etags, dict) or (member_etags and not member_etags.keys() <= {m["path"] for m in members}):
                raise CatalogError("CATALOG-REMOTE-INTEGRITY", "Invalid remote Parquet member ETag bindings",
                                   status="incomplete")
            base = location.rstrip("/")
            for m in members:
                raw_member_path = m.get("path")
                if not isinstance(raw_member_path, str) or not raw_member_path:
                    raise CatalogError("CATALOG-REMOTE-URL", "Remote representation member path must be a nonempty string")
                if raw_member_path.startswith(("http://", "https://")):
                    m_parts = _validate_remote_parquet_url(raw_member_path, allow_insecure_http=allow_insecure_http)
                    m_origin = (
                        m_parts.scheme.lower(),
                        (m_parts.hostname or "").lower(),
                        m_parts.port or (443 if m_parts.scheme == "https" else 80),
                    )
                    if m_origin != base_origin:
                        raise CatalogError(
                            "CATALOG-REMOTE-URL",
                            f"Remote representation member origin differs from catalog location: {raw_member_path!r}",
                        )
                    member_url = raw_member_path
                else:
                    if (
                        "?" in raw_member_path
                        or "#" in raw_member_path
                        or "\\" in raw_member_path
                        or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in raw_member_path)
                    ):
                        raise CatalogError("CATALOG-REMOTE-URL", f"Unsafe remote member path: {raw_member_path!r}")
                    rel = PurePosixPath(raw_member_path)
                    if (
                        not rel.parts
                        or rel.is_absolute()
                        or rel.as_posix() != raw_member_path
                        or any(part in {"", ".", ".."} for part in rel.parts)
                    ):
                        raise CatalogError("CATALOG-REMOTE-URL", f"Unsafe remote member path: {raw_member_path!r}")
                    member_url = f"{base}/{raw_member_path}"
                    _validate_remote_parquet_url(member_url, allow_insecure_http=allow_insecure_http)
                pv = _extract_member_partition_values(m)
                sources.append({
                    "kind": "remote",
                    "url": member_url,
                    "sourceMode": source_mode,
                    "byteSize": None if is_live_external else m.get("byteSize"),
                    "sha256": None if is_live_external else m.get("sha256"),
                    "etag": pinned_etag if len(members) == 1 else member_etags.get(raw_member_path),
                    "footerSha256": None if is_live_external else m.get("footerSha256"),
                    "icebergSnapshot": iceberg_snap,
                    **({"partitionValues": pv} if pv else {}),
                })
        else:
            sources.append({
                "kind": "remote",
                "url": location,
                "sourceMode": source_mode,
                "byteSize": None if is_live_external else (rep.get("byteSize") or ref_val.get("byteSize")),
                "sha256": None if is_live_external else ref_val.get("sha256"),
                "etag": pinned_etag,
                "footerSha256": None if is_live_external else (rep.get("footerSha256") or ref_val.get("footerSha256")),
                "icebergSnapshot": iceberg_snap,
            })
    else:
        roots = tuple(Path(r).resolve(strict=True) for r in (permitted_roots or (directory,)))
        parts = urlsplit(location)
        raw_path = unquote(parts.path) if parts.scheme == "file" else location
        local_path = Path(raw_path)
        if not local_path.is_absolute():
            local_path = Path(directory).resolve() / local_path
        resolved = local_path.resolve(strict=True)
        if not any(resolved.is_relative_to(r) for r in roots):
            raise CatalogError("CATALOG-LOCAL-QUERY", "Data input is outside permitted roots")
        if scheme == DIRECTORY_SCHEME or members:
            member_footer_by_rel = {
                m["path"]: m.get("footerSha256")
                for m in members if isinstance(m, dict) and isinstance(m.get("path"), str)
            }
            member_pv_by_rel = {
                m["path"]: _extract_member_partition_values(m)
                for m in members if isinstance(m, dict) and isinstance(m.get("path"), str)
            }
            resolved_members = resolve_directory_members(resolved, members, max_members=max(128, len(members)))
            for m_path, m_size, m_sha in resolved_members:
                rel_key = m_path.relative_to(resolved).as_posix()
                pv = member_pv_by_rel.get(rel_key)
                sources.append({
                    "kind": "local", "path": m_path, "byteSize": m_size, "sha256": m_sha,
                    "footerSha256": member_footer_by_rel.get(rel_key), "icebergSnapshot": iceberg_snap,
                    **({"partitionValues": pv} if pv else {}),
                })
        elif scheme == FILE_SCHEME or resolved.is_file():
            sources.append({
                "kind": "local", "path": resolved,
                "byteSize": rep.get("byteSize"), "sha256": ref_val.get("sha256"),
                "footerSha256": rep.get("footerSha256") or ref_val.get("footerSha256"),
                "icebergSnapshot": iceberg_snap,
            })
        else:
            raise CatalogError("CATALOG-UNAVAILABLE", "Unsupported representation location scheme")

    return dataset, version, rep, disclosed_cols, sources


def _sort_arrow_table(tbl, norm_sort, pa):
    pa_major = int(pa.__version__.split(".", 1)[0])
    if pa_major >= 25:
        sort_keys = [
            *((s["column"], "ascending" if s["direction"] == "asc" else "descending", "at_end") for s in norm_sort),
            ("__ddk_shard__", "ascending", "at_end"),
            ("__ddk_row__", "ascending", "at_end"),
        ]
        return tbl.sort_by(sort_keys)
    sort_keys = [
        *((s["column"], "ascending" if s["direction"] == "asc" else "descending") for s in norm_sort),
        ("__ddk_shard__", "ascending"),
        ("__ddk_row__", "ascending"),
    ]
    return tbl.sort_by(sort_keys, null_placement="at_end")


def _read_row_group_with_partitions(pf, rg_idx, cols_to_read, *, physical_set, part_map, pa):
    """Read one Parquet row group and append constant columns for omitted Hive partition keys."""
    phys_cols = [c for c in cols_to_read if c in physical_set]
    synth_cols = [c for c in cols_to_read if c not in physical_set]
    if phys_cols:
        tbl = pf.read_row_group(rg_idx, columns=phys_cols)
        for col_name in synth_cols:
            tbl = tbl.append_column(
                col_name,
                pa.repeat(pa.scalar(part_map[col_name], pa.string()), tbl.num_rows),
            )
    elif synth_cols:
        rg_rows_cnt = pf.metadata.row_group(rg_idx).num_rows
        tbl = pa.table(
            {col_name: pa.repeat(pa.scalar(part_map[col_name], pa.string()), rg_rows_cnt) for col_name in synth_cols}
        )
    else:
        rg_rows_cnt = pf.metadata.row_group(rg_idx).num_rows
        tbl = pa.table({"__ddk_empty__": pa.nulls(rg_rows_cnt)}).select([])
    return tbl.select(cols_to_read)


def _read_parquet_representation(sources, *, requested_cols, norm_filters, norm_sort,
                                 effective_offset, limit, point_lookup,
                                 timeout, max_requests, max_bytes_fetched, allow_insecure_http,
                                 allowed_paths=None, telemetry=None):
    """Stream-bounded PyArrow Parquet reader with metadata RG offset-skip, O(limit) filter windowing, and top-K sort."""
    from .catalog_query import _verify_and_read_schema, compute_parquet_footer_sha256
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    if telemetry is None:
        telemetry = {}
    telemetry.update({
        "rangeRequests": 0,
        "bytesFetched": 0,
        "fileBytes": 0,
        "rowGroupsTotal": 0,
        "rowGroupsScanned": 0,
        "rowGroupsPruned": 0,
        "shardsRead": 0,
    })
    shard_tables: list[pa.Table] = []
    matched_count = 0
    schema_cols: list[str] | None = None
    opaque_columns = set()

    unfiltered_slice_mode = not norm_filters and not norm_sort and not point_lookup
    filtered_window_mode = bool(norm_filters) and not norm_sort and not point_lookup
    top_k = max(2 if point_lookup else 0, effective_offset + limit + 1)
    trim_threshold = max(top_k * 2, 4096)

    global_row = 0
    collected_window = 0
    more_exist = False
    early_exited = False
    single_shard_total_rows: int | None = None
    buffered_rows = 0

    from .catalog_query import arrow_column_kind, column_use, parquet_document_columns

    for shard_idx, src in enumerate(sources):
        if src["kind"] == "remote":
            is_live = src.get("sourceMode") == "live_external"
            reader = _HttpRangeParquetFile(
                src["url"],
                expected_byte_size=None if is_live else src.get("byteSize"),
                timeout=timeout,
                max_requests=max_requests,
                max_bytes_fetched=max_bytes_fetched,
                telemetry=telemetry,
                expected_etag=None if is_live else src.get("etag"),
                allow_insecure_http=allow_insecure_http,
                expected_sha256=None if is_live else src.get("sha256"),
            )
            try:
                if not is_live and src.get("footerSha256") is not None:
                    if compute_parquet_footer_sha256(reader, reader.size) != src["footerSha256"]:
                        raise CatalogError("CATALOG-REMOTE-INTEGRITY", "Remote Parquet footer SHA-256 mismatch",
                                           status="incomplete")
                    reader.seek(0)
                pf = pq.ParquetFile(reader)
                arrow_schema = pf.schema_arrow
                telemetry["fileBytes"] += reader.size
            except CatalogError as exc:
                if exc.code == "CATALOG-LOCAL-QUERY":
                    raise CatalogError("CATALOG-REMOTE-INCOMPLETE", str(exc), status="incomplete") from exc
                raise
            except Exception as exc:
                raise CatalogError("CATALOG-REMOTE-INCOMPLETE", f"Invalid remote Parquet metadata: {exc}",
                                   status="incomplete") from exc
        else:
            local_path = src["path"]
            if src.get("byteSize") is not None and (src.get("sha256") or src.get("footerSha256") or src.get("icebergSnapshot")):
                arrow_schema = _verify_and_read_schema(
                    local_path, src["byteSize"], src.get("sha256"), pq,
                    footer_sha256=src.get("footerSha256"),
                    iceberg_snapshot=src.get("icebergSnapshot"),
                )
            pf = pq.ParquetFile(local_path)
            arrow_schema = pf.schema_arrow
            telemetry["fileBytes"] += local_path.stat().st_size
            reader = None

        telemetry["shardsRead"] += 1
        physical_names = [arrow_schema.field(i).name for i in range(len(arrow_schema))]
        physical_set = set(physical_names)
        part_map = _extract_member_partition_values(src)
        partition_only_cols = [k for k in part_map if k not in physical_set]
        effective_schema = (
            pa.schema(
                [*arrow_schema, *(pa.field(c, pa.string(), nullable=True) for c in partition_only_cols)],
                metadata=arrow_schema.metadata,
            )
            if partition_only_cols
            else arrow_schema
        )
        document_columns = parquet_document_columns(pf.schema)
        if allowed_paths is not None:
            opaque_columns.update(document_columns)
            opaque_columns.update(
                field.name for field in arrow_schema if isinstance(field.type, pa.BaseExtensionType)
            )

        all_names = [*physical_names, *partition_only_cols]
        all_names_set = set(all_names)
        proj_cols = list(requested_cols) if requested_cols is not None else all_names
        missing_proj = [c for c in proj_cols if c not in all_names_set]
        if missing_proj:
            raise CatalogError("CATALOG-UNKNOWN-COLUMN", f"Projected column(s) missing: {', '.join(missing_proj)}")
        for s in norm_sort:
            if s["column"] not in all_names_set:
                raise CatalogError("CATALOG-UNKNOWN-COLUMN", f"Sort column {s['column']!r} is absent from Parquet schema")
        if schema_cols is None:
            schema_cols = proj_cols

        for entry in (*norm_filters, *norm_sort):
            column = entry["column"]
            if column not in all_names_set:
                continue
            kind = ("composite" if column in document_columns
                    else arrow_column_kind(effective_schema.field(column).type, pa))
            if allowed_paths is not None and column_use(allowed_paths, column, kind) != "whole":
                if reader is not None:
                    reader.close()
                raise CatalogError("CATALOG-DISCLOSURE-WITHHELD", f"Composite predicate column {column!r} is withheld")
            if kind != "scalar":
                if reader is not None:
                    reader.close()
                raise CatalogError("CATALOG-INVALID-FILTER", f"Filter and sort column {column!r} must be scalar")
        filter_expr = _build_arrow_filter_expression(effective_schema, norm_filters, pa, pc)
        partition_filters = [f for f in norm_filters if f["column"] in partition_only_cols]
        if partition_filters:
            partition_row = pa.table({col: [part_map[col]] for col in partition_only_cols})
            partition_expr = _build_arrow_filter_expression(effective_schema, partition_filters, pa, pc)
            if partition_row.filter(partition_expr).num_rows == 0:
                if reader is not None:
                    reader.close()
                continue
        physical_filters = [f for f in norm_filters if f["column"] in physical_set]
        needed_cols = list(dict.fromkeys([
            *proj_cols,
            *(f["column"] for f in norm_filters),
            *(s["column"] for s in norm_sort),
        ]))

        def _read_rg_with_partitions(rg_idx: int, cols_to_read: list[str]) -> pa.Table:
            return _read_row_group_with_partitions(
                pf,
                rg_idx,
                cols_to_read,
                physical_set=physical_set,
                part_map=part_map,
                pa=pa,
            )

        num_rgs = pf.metadata.num_row_groups
        telemetry["rowGroupsTotal"] += num_rgs
        if len(sources) == 1:
            single_shard_total_rows = pf.metadata.num_rows

        matching_rgs: list[int] = []
        for rg_idx in range(num_rgs):
            rg_meta = pf.metadata.row_group(rg_idx)
            if not _row_group_might_match(rg_meta, arrow_schema, physical_filters):
                telemetry["rowGroupsPruned"] += 1
            else:
                matching_rgs.append(rg_idx)

        row_base = 0
        if unfiltered_slice_mode:
            needed_end = effective_offset + limit + 1
            for rg_idx in matching_rgs:
                rg_rows = pf.metadata.row_group(rg_idx).num_rows
                if global_row + rg_rows <= effective_offset:
                    telemetry["rowGroupsPruned"] += 1
                    global_row += rg_rows
                    continue
                if global_row >= needed_end:
                    early_exited = True
                    break
                telemetry["rowGroupsScanned"] += 1
                tbl = _read_rg_with_partitions(rg_idx, proj_cols)
                local_start = max(0, effective_offset - global_row)
                local_end = min(tbl.num_rows, needed_end - global_row)
                if local_end > local_start:
                    sliced = tbl.slice(local_start, local_end - local_start)
                    take = min(sliced.num_rows, max(0, limit - collected_window))
                    if take > 0:
                        shard_tables.append(sliced.slice(0, take))
                    collected_window += sliced.num_rows
                    matched_count += sliced.num_rows
                global_row += rg_rows
                if collected_window >= limit + 1:
                    more_exist = True
                    early_exited = True
                    break
        elif matching_rgs:
            if point_lookup and not norm_sort:
                for rg_idx in matching_rgs:
                    telemetry["rowGroupsScanned"] += 1
                    tbl = _read_rg_with_partitions(rg_idx, needed_cols)
                    if filter_expr is not None and tbl.num_rows > 0:
                        tbl = tbl.filter(filter_expr)
                    if tbl.num_rows > 0:
                        shard_tables.append(tbl.select(proj_cols))
                        matched_count += tbl.num_rows
                        if matched_count >= 2:
                            early_exited = True
                            break
            elif filtered_window_mode:
                needed_end = effective_offset + limit + 1
                for rg_idx in matching_rgs:
                    telemetry["rowGroupsScanned"] += 1
                    tbl = _read_rg_with_partitions(rg_idx, needed_cols)
                    if filter_expr is not None and tbl.num_rows > 0:
                        tbl = tbl.filter(filter_expr)
                    rg_matches = tbl.num_rows
                    if rg_matches > 0:
                        win_start = max(0, effective_offset - matched_count)
                        win_end = min(rg_matches, needed_end - matched_count)
                        if win_end > win_start:
                            sliced = tbl.select(proj_cols).slice(win_start, win_end - win_start)
                            take = min(sliced.num_rows, max(0, limit - collected_window))
                            if take > 0:
                                shard_tables.append(sliced.slice(0, take))
                            collected_window += sliced.num_rows
                        matched_count += rg_matches
                        if matched_count >= needed_end:
                            more_exist = True
                            early_exited = True
                            break
            else:
                for rg_idx in matching_rgs:
                    telemetry["rowGroupsScanned"] += 1
                    rg_rows = pf.metadata.row_group(rg_idx).num_rows
                    tbl = _read_rg_with_partitions(rg_idx, needed_cols)
                    if tbl.num_rows > 0:
                        if norm_sort:
                            tbl = tbl.append_column("__ddk_shard__", pa.repeat(pa.scalar(shard_idx, pa.int32()), tbl.num_rows))
                            tbl = tbl.append_column("__ddk_row__", pa.arange(row_base, row_base + tbl.num_rows))
                        if filter_expr is not None:
                            tbl = tbl.filter(filter_expr)
                        if tbl.num_rows > 0:
                            shard_tables.append(tbl)
                            matched_count += tbl.num_rows
                            buffered_rows += tbl.num_rows
                            if norm_sort and buffered_rows > trim_threshold:
                                trimmed = _sort_arrow_table(
                                    shard_tables[0] if len(shard_tables) == 1 else pa.concat_tables(shard_tables),
                                    norm_sort,
                                    pa,
                                ).slice(0, top_k)
                                shard_tables = [trimmed]
                                buffered_rows = trimmed.num_rows
                    row_base += rg_rows

        if reader is not None:
            reader.close()
        if early_exited:
            break

    proj_cols = schema_cols or (requested_cols or [])
    if point_lookup and matched_count > 1:
        return "ambiguous", [], proj_cols, matched_count, telemetry

    if not shard_tables or matched_count == 0:
        if unfiltered_slice_mode and single_shard_total_rows is not None:
            return "ok", [], proj_cols, single_shard_total_rows, telemetry
        return "ok", [], proj_cols, 0, telemetry

    combined = shard_tables[0] if len(shard_tables) == 1 else pa.concat_tables(shard_tables)
    if norm_sort:
        combined = _sort_arrow_table(combined, norm_sort, pa)
        total_matched = matched_count
        page_table = combined.select(proj_cols).slice(effective_offset, limit)
    elif unfiltered_slice_mode:
        page_table = combined.select(proj_cols).slice(0, limit)
        if single_shard_total_rows is not None:
            total_matched = single_shard_total_rows
        elif early_exited or more_exist:
            total_matched = effective_offset + page_table.num_rows + 1
        else:
            total_matched = global_row
    elif filtered_window_mode:
        page_table = combined.select(proj_cols).slice(0, limit)
        total_matched = matched_count
    else:
        total_matched = combined.num_rows
        page_table = combined.select(proj_cols).slice(effective_offset, limit)

    if opaque_columns:
        page_table = page_table.select([column for column in proj_cols if column not in opaque_columns])
    page_rows = _normalize_arrow_table_rows(page_table) if page_table.num_rows > 0 else []
    return "ok", page_rows, proj_cols, total_matched, telemetry


def serve_catalog_read(
    directory: Path | str,
    *,
    expected_lock_sha256: str,
    dataset_id: str | None = None,
    dataset: str | None = None,
    version_id: str | None = None,
    representation_id: str | None = None,
    columns: list[str] | None = None,
    filters: list[dict[str, Any]] | None = None,
    sort: list[dict[str, Any]] | None = None,
    limit: int = 25,
    offset: int = 0,
    cursor: str | None = None,
    point_lookup: bool = False,
    cursor_secret: bytes | None = None,
    audience: str | None = None,
    permitted_roots: Iterable[Path | str] = (),
    max_requests: int = 64,
    max_bytes_fetched: int = 16 << 20,
    timeout: float = 15.0,
    allow_insecure_http: bool = False,
    link: list[str] | None = None,
) -> dict[str, Any]:
    """Bounded shared read / compound-key remote lookup / typed filtering / deterministic paging.

    ``link`` names the followed relationship a cursor belongs to, so it cannot continue another one.
    """
    from .catalog_delivery import load_catalog_artifacts

    target_dataset_ref = dataset_id if dataset_id is not None else dataset
    if target_dataset_ref is None:
        raise CatalogError("CATALOG-BINDING-MISMATCH", "Supply dataset_id or dataset alias")

    if type(limit) is not int or not 1 <= limit <= 100:
        raise CatalogError("CATALOG-INVALID-LIMIT", "Read limit must be an integer between 1 and 100")
    if type(offset) is not int or offset < 0:
        raise CatalogError("CATALOG-INVALID-OFFSET", "Read offset must be a non-negative integer")

    captured = load_catalog_artifacts(directory, expected_lock_sha256=expected_lock_sha256, audience=audience)
    catalog_sha = sha256(captured.artifacts["catalog.ddk.json"]).hexdigest()
    dataset_rec, version, rep, disclosed_cols, sources = _resolve_representation_sources(
        directory, captured, target_dataset_ref, version_id, representation_id,
        permitted_roots=permitted_roots, allow_insecure_http=allow_insecure_http,
    )

    if columns is not None:
        if not isinstance(columns, (list, tuple)) or not columns or any(not isinstance(c, str) or not c for c in columns):
            raise CatalogError("CATALOG-INVALID-COLUMNS", "columns must be a non-empty list of column names")
        if disclosed_cols is not None and any(c not in set(disclosed_cols) for c in columns):
            raise CatalogError("CATALOG-DISCLOSURE-WITHHELD", "Requested projection includes undisclosed columns")
        requested_cols = list(dict.fromkeys(columns))
    else:
        requested_cols = list(disclosed_cols) if disclosed_cols is not None else None

    from .catalog_query import column_use, defined_column_kind, disclosed_dataset_field_paths

    allowed_paths = disclosed_dataset_field_paths(captured.catalog, dataset_rec)
    norm_filters = _normalize_filter_specs(filters, disclosed_cols)
    norm_sort = _normalize_sort_specs(sort, disclosed_cols)
    # Missing parent grants fail early; whole-column kind admission runs against
    # each shard's physical Arrow + Parquet JSON schema in _read_parquet_representation (Sol 8).
    if allowed_paths is not None and (norm_filters or norm_sort):
        for entry in (*norm_filters, *norm_sort):
            column = entry["column"]
            if (
                column_use(allowed_paths, column, "scalar") != "whole"
                and column_use(allowed_paths, column, "scalar-list") != "whole"
            ):
                raise CatalogError("CATALOG-DISCLOSURE-WITHHELD", f"Predicate column {column!r} is withheld")

    scope = {
        "catalogSha256": catalog_sha,
        "datasetId": dataset_rec["id"],
        "versionId": version["id"],
        "representationId": rep["id"],
        "columns": requested_cols,
        "filters": norm_filters,
        "sort": norm_sort,
        **({"link": link} if link else {}),
    }
    effective_offset = offset
    if cursor is not None:
        cursor_payload = verify_continuation_cursor(cursor, scope, secret=cursor_secret)
        effective_offset = cursor_payload["offset"]

    consumed = {
        "datasetId": dataset_rec["id"],
        "versionId": version["id"],
        "representationId": rep["id"],
        **({"sourceMode": rep["sourceMode"]} if "sourceMode" in rep else {}),
    }

    telemetry = {}
    try:
        read_status, page_rows, proj_cols, total_matched, telemetry = _read_parquet_representation(
            sources,
            telemetry=telemetry,
            requested_cols=requested_cols,
            norm_filters=norm_filters,
            norm_sort=norm_sort,
            effective_offset=effective_offset,
            limit=limit,
            point_lookup=point_lookup,
            timeout=timeout,
            max_requests=max_requests,
            max_bytes_fetched=max_bytes_fetched,
            allow_insecure_http=allow_insecure_http,
            allowed_paths=allowed_paths,
        )
    except CatalogError as exc:
        if exc.status in {"incomplete", "interrupted"}:
            return {
                "status": exc.status,
                "outcome": exc.status,
                "reason": str(exc),
                "rows": [],
                "exactRows": [],
                "columns": requested_cols or [],
                "returned": 0,
                "hasMore": False,
                "nextCursor": None,
                "telemetry": telemetry,
                "consumed": consumed,
            }
        raise

    if read_status == "ambiguous":
        return {
            "status": "ambiguous",
            "outcome": "ambiguous",
            "reason": "Compound-key point lookup matched more than one row",
            "rows": [],
            "exactRows": [],
            "columns": proj_cols,
            "returned": 0,
            "hasMore": False,
            "nextCursor": None,
            "telemetry": telemetry,
            "consumed": consumed,
        }

    if allowed_paths is not None:
        page_rows = [project_record_by_field_paths(row, allowed_paths) for row in page_rows]

    has_more = (effective_offset + len(page_rows)) < total_matched
    next_cursor = (
        bind_continuation_cursor(
            scope,
            offset=effective_offset + len(page_rows),
            secret=cursor_secret,
        )
        if has_more
        else None
    )
    if not page_rows:
        outcome = "exhausted_empty"
    elif has_more:
        outcome = "more"
    else:
        outcome = "complete"
    return {
        "status": "ok",
        "outcome": outcome,
        "rows": page_rows,
        "exactRows": [_encode_exact_json_value(r) for r in page_rows],
        "columns": proj_cols,
        "returned": len(page_rows),
        "total": total_matched,
        "hasMore": has_more,
        "nextCursor": next_cursor,
        "telemetry": telemetry,
        "consumed": consumed,
    }


def follow_catalog_relationship(
    directory: Path | str,
    *,
    expected_lock_sha256: str,
    relationship_id: str,
    source_row: dict[str, Any],
    target_version_id: str | None = None,
    target_representation_id: str | None = None,
    columns: list[str] | None = None,
    limit: int = 25,
    audience: str | None = None,
    permitted_roots: Iterable[Path | str] = (),
    allow_insecure_http: bool = False,
    peer_catalogs: Mapping[str, CatalogArtifacts | Path | str] | None = None,
    cursor: str | None = None,
    cursor_secret: bytes | None = None,
) -> dict[str, Any]:
    """Follow a declared catalog relationship from ``source_row``, honoring ``when`` discriminators and peers.

    To continue, pass the ``nextCursor`` of the last page with the same row and arguments.
    """
    from .catalog_delivery import CatalogArtifacts, load_catalog_artifacts

    captured = load_catalog_artifacts(directory, expected_lock_sha256=expected_lock_sha256, audience=audience)
    catalog = captured.catalog
    relationship = _record(catalog.get("relationships", ()), relationship_id, "relationship")
    source = relationship["source"]
    target = relationship["target"]
    if "external" in target:
        raise CatalogError("CATALOG-BINDING-UNRESOLVED",
                           "Following external or cross-catalog relationships requires peer catalog resolution",
                           status="unknown")
    peer_dir = directory
    peer_lock = expected_lock_sha256
    peer_audience = audience
    if "catalog" in target:
        peer_alias = target["catalog"]
        decl = (catalog.get("imports") or {}).get(peer_alias)
        if not decl or not peer_catalogs or peer_alias not in peer_catalogs:
            raise CatalogError("CATALOG-BINDING-UNRESOLVED",
                               "Following external or cross-catalog relationships requires peer catalog resolution",
                               status="unknown")
        peer_entry = peer_catalogs[peer_alias]
        if isinstance(peer_entry, CatalogArtifacts):
            if (not peer_entry.externally_pinned or peer_entry.lock_sha256 != decl["lockSha256"]
                    or peer_entry.catalog.get("id") != decl["id"]
                    or peer_entry.catalog.get("audience") != decl["audience"]):
                raise CatalogError("CATALOG-IMPORT-MISMATCH",
                                   f"Peer catalog {peer_alias!r} does not match declared import lock or identity.")
            peer_captured = peer_entry
        else:
            peer_captured = load_catalog_artifacts(
                peer_entry, expected_lock_sha256=decl["lockSha256"], audience=decl["audience"],
            )
            if peer_captured.catalog.get("id") != decl["id"]:
                raise CatalogError("CATALOG-IMPORT-MISMATCH",
                                   f"Peer catalog {peer_alias!r} id differs from declared import.")
        peer_dir = peer_captured.directory
        peer_lock = peer_captured.lock_sha256
        peer_audience = decl["audience"]
    if not endpoint_matches_row(source, source_row):
        return {
            "status": "ok",
            "outcome": "exhausted_empty",
            "relationshipId": relationship_id,
            "rows": [],
            "exactRows": [],
            "columns": list(columns) if columns else [],
            "returned": 0,
            "total": 0,
            "hasMore": False,
            "nextCursor": None,
        }
    src_paths = source.get("paths") or ()
    tgt_paths = target.get("paths") or ()
    if not src_paths or len(src_paths) != len(tgt_paths):
        raise CatalogError("CATALOG-KEY-INCOMPLETE", "Relationship endpoints must declare matching key paths")
    nulls = relationship.get("nulls", "skip")
    filters = []
    for sp, tp in zip(src_paths, tgt_paths):
        if len(sp) != 1 or "field" not in sp[0] or len(tp) != 1 or "field" not in tp[0]:
            raise CatalogError("CATALOG-KEY-PATH", "Relationship lookup requires top-level scalar field paths")
        s_val = source_row.get(sp[0]["field"])
        if s_val is None:
            if nulls == "reject":
                raise CatalogError("CATALOG-KEY-NULL", "A rejected null occurred in the source relationship key")
            if nulls == "skip":
                return {
                    "status": "ok",
                    "outcome": "exhausted_empty",
                    "relationshipId": relationship_id,
                    "rows": [],
                    "exactRows": [],
                    "columns": list(columns) if columns else [],
                    "returned": 0,
                    "total": 0,
                    "hasMore": False,
                    "nextCursor": None,
                }
        filters.append({"column": tp[0]["field"], "op": "eq", "value": s_val})
    for clause in endpoint_when_predicates(target.get("when")):
        filters.append({"column": clause["field"], "op": "eq", "value": clause["equals"]})
    res = serve_catalog_read(
        peer_dir,
        expected_lock_sha256=peer_lock,
        dataset=target["dataset"],
        version_id=target_version_id,
        representation_id=target_representation_id,
        columns=columns,
        filters=filters,
        limit=limit,
        audience=peer_audience,
        permitted_roots=permitted_roots,
        allow_insecure_http=allow_insecure_http,
        cursor=cursor,
        cursor_secret=cursor_secret,
        link=[captured.lock_sha256, relationship_id],
    )
    if res["hasMore"]:
        res.pop("total", None)  # It only counts the rows read so far.
    return {**res, "relationshipId": relationship_id}


def _resolve_bindings_or_aliases(catalog, raw_bindings):
    """Allow binding values to be either exact version IDs or human-friendly dataset aliases/IDs."""
    if not raw_bindings:
        return raw_bindings
    version_ids = {v["id"] for v in catalog.get("versions", ()) if isinstance(v, dict) and "id" in v}
    resolved = {}
    for name, ref in raw_bindings.items():
        if ref in version_ids:
            resolved[name] = ref
        else:
            try:
                ds = resolve_catalog_dataset(catalog, ref)
                ver = resolve_active_dataset_version(catalog, ds["alias"])
                resolved[name] = ver["id"]
            except CatalogError:
                # Preserve exact original ref so downstream validation reports canonical error code
                resolved[name] = ref
    return resolved


def serve_catalog_query(
    directory: Path | str,
    *,
    expected_lock_sha256: str,
    adapter: DocSpecAdapter,
    scratch: Path | str,
    permitted_roots: Iterable[Path | str],
    sql: str | None = None,
    recipe_id: str | None = None,
    bindings: dict[str, Any] | None = None,
    parameters: dict[str, Any] | None = None,
    columns_by_binding: dict[str, Any] | None = None,
    limit: int = 100,
    audience: str | None = None,
    admitted_version: bool = False,
    explain: bool = False,
    max_input_bytes: int = 4 << 30,
    max_members: int = 128,
    peer_catalogs: Mapping[str, CatalogArtifacts | Path | str] | None = None,
) -> dict[str, Any]:
    """Unified shared query handler for both prepared recipes and bounded read-only SELECT/WITH SQL."""
    from .catalog_delivery import CatalogArtifacts, load_catalog_artifacts
    from .catalog_query import execute_catalog_sql

    captured = load_catalog_artifacts(directory, expected_lock_sha256=expected_lock_sha256, audience=audience)
    catalog = captured.catalog
    loaded_peers = {}
    if peer_catalogs:
        imports = catalog.get("imports") or {}
        for alias, entry in peer_catalogs.items():
            decl = imports.get(alias)
            if isinstance(entry, CatalogArtifacts):
                if decl and (not entry.externally_pinned or entry.lock_sha256 != decl["lockSha256"]
                             or entry.catalog.get("id") != decl["id"]
                             or entry.catalog.get("audience") != decl["audience"]):
                    raise CatalogError("CATALOG-IMPORT-MISMATCH",
                                       f"Peer catalog {alias!r} does not match declared import lock or identity.")
                loaded_peers[alias] = entry
            elif decl:
                peer_cap = load_catalog_artifacts(
                    entry, expected_lock_sha256=decl["lockSha256"], audience=decl["audience"],
                )
                if peer_cap.catalog.get("id") != decl["id"]:
                    raise CatalogError("CATALOG-IMPORT-MISMATCH",
                                       f"Peer catalog {alias!r} id differs from declared import.")
                loaded_peers[alias] = peer_cap
            else:
                loaded_peers[alias] = load_catalog_artifacts(entry)
    if bindings is not None and isinstance(bindings, dict):
        bindings = _resolve_bindings_or_aliases(catalog, bindings)
    has_peer_inputs = False
    if recipe_id is not None:
        # Support matching recipe by exact ID or unique short suffix/name
        recipes = catalog.get("recipes", ()) or ()
        if not any(r.get("id") == recipe_id for r in recipes):
            suffix_matches = [
                r for r in recipes
                if isinstance(r.get("id"), str) and (
                    r["id"].endswith(f":{recipe_id}") or r["id"].endswith(f"/{recipe_id}")
                )
            ]
            if len(suffix_matches) == 1:
                recipe_id = suffix_matches[0]["id"]
        recipe = _record(recipes, recipe_id, "query recipe")
        effective_versions = dict(bindings) if bindings is not None else {}
        for input_name, input_ref in (recipe.get("inputs") or {}).items():
            if isinstance(input_ref, dict) and "catalog" in input_ref:
                has_peer_inputs = True
                if input_name not in effective_versions:
                    peer_alias = input_ref["catalog"]
                    if peer_alias in loaded_peers:
                        ver = resolve_active_dataset_version(loaded_peers[peer_alias].catalog, input_ref["dataset"])
                        effective_versions[input_name] = ver["id"]
            elif isinstance(input_ref, str) and input_name not in effective_versions:
                ver = resolve_active_dataset_version(catalog, input_ref)
                effective_versions[input_name] = ver["id"]
        resolved = resolve_query(catalog, recipe_id, parameters=parameters or {},
                                 versions=(effective_versions or None),
                                 peer_catalogs=(loaded_peers or None))
        sql_path_rel = recipe["sql"]
        sql_bytes = captured.companions.get(sql_path_rel)
        if sql_bytes is None:
            comp_path = resolve_path(Path(directory).resolve() / "catalog.ddk.json", sql_path_rel, (Path(directory).resolve(),))
            sql_bytes = comp_path.read_bytes()
        recipe_sql = sql_bytes.decode("utf-8")
        # Pass recipe SQL + parameter values using execute_catalog_sql or DocSpec owner-worker run_query
        version_bindings = {name: info["id"] for name, info in resolved["inputs"].items()}
        if parameters and not has_peer_inputs:
            # Delegate parameterized single-catalog recipe to DocSpec owner-worker run_query cleanly
            from .catalog_query import _get_owner_worker
            worker = _get_owner_worker(
                adapter.executable, directory, expected_lock_sha256,
                adapter.limits, [Path(r).resolve(strict=True) for r in permitted_roots],
                getattr(adapter, "timeout", 30), Path(scratch).resolve(),
            )
            worker_inputs = {name: {"versionId": vid, **({"admittedVersion": True} if admitted_version else {})}
                             for name, vid in version_bindings.items()}
            resp = worker.call("run_query", {
                "recipeId": recipe_id,
                "expectedSqlSha256": sha256(sql_bytes).hexdigest(),
                "versions": version_bindings,
                "inputs": worker_inputs,
                "parameters": dict(parameters),
                "limit": limit,
                "wrapLimit": False,
                **({"admittedVersion": True} if admitted_version else {}),
            })
            if not resp.get("ok"):
                err = resp.get("error") or {}
                return {"status": "refused", "reason": err.get("message", "Recipe execution refused"), "error": err}
            res = resp["result"]
            from .catalog_query import decode_exact_row
            exact_rows = res.get("rows", [])
            decoded = [decode_exact_row(r) for r in exact_rows]
            return {
                "status": "succeeded",
                "recipeId": recipe_id,
                "rows": decoded,
                "exactRows": exact_rows,
                "columns": list(decoded[0].keys()) if decoded else [],
                "sqlSha256": res.get("sqlSha256"),
                "receipt": res.get("record") or {"status": "succeeded"},
            }
        sql = recipe_sql
        bindings = version_bindings

    if not sql or not bindings:
        raise CatalogError("CATALOG-LOCAL-QUERY", "Supply either recipe_id or sql with explicit version bindings")
    return execute_catalog_sql(
        directory,
        expected_lock_sha256=expected_lock_sha256,
        bindings=bindings,
        sql=sql,
        adapter=adapter,
        scratch=scratch,
        permitted_roots=permitted_roots,
        max_rows=limit,
        max_input_bytes=max_input_bytes,
        max_members=max_members,
        audience=audience,
        columns_by_binding=columns_by_binding,
        admitted_version=admitted_version,
        explain=explain,
        parameters=parameters,
        peer_catalogs=(loaded_peers or None),
    )

