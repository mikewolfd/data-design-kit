"""Relationship semantics and checked access to catalog versions."""

import base64
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import hashlib
from hashlib import sha256
import hmac
import http.client
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import stat
from urllib.parse import unquote, urlsplit

from .documents import (
    DEFAULT_LIMITS, DocumentError, ResourceLimit, json_dumps, parse_json,
    read_json, resolve_path, schema_validator, validate_document,
)


class CatalogError(DocumentError):
    def __init__(self, code, message, pointer="", *, status="failed", related=(), step=None):
        super().__init__(code, message, pointer)
        self.status = status
        self.related = tuple(related)
        self.step = step


def field_at(schema, path):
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


def row_identity_paths(schema):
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


def row_identity_names(schema):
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


def field_type(field):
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


def compare_equal(source_key, target_key, types, nulls):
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


def relationship_keys(row, paths):
    """Return keys with list positions so components from separate occurrences remain distinguishable."""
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


def resolve_relationship(catalog, relationship_id, *, release=None, selection=None, versions=None, peer_catalogs=None):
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


def resolve_query(catalog, recipe_id, *, release=None, selection=None, versions=None, parameters=None,
                  peer_catalogs=None):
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


def run_checked_query(catalog_path, recipe_id, reader, **binding_args):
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


def bind_continuation_cursor(scope: dict, *, offset: int, last_key=None, secret: bytes | None = None) -> str:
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
    parts = urlsplit(url)
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet location must be an http(s) URL with a host")
    if parts.username or parts.password:
        raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet URLs must not contain embedded credentials")
    host = parts.hostname.lower()
    is_loopback = host in {"localhost", "127.0.0.1", "::1"}
    if not is_loopback:
        try:
            ip = ipaddress.ip_address(host)
            if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
                raise CatalogError("CATALOG-REMOTE-URL", "Remote Parquet host address is not permitted")
            if ip.is_loopback:
                is_loopback = True
        except ValueError:
            pass
    if parts.scheme == "http" and not (is_loopback or allow_insecure_http):
        raise CatalogError("CATALOG-REMOTE-URL", "Insecure http:// is allowed only for loopback test servers unless configured")
    return parts


class _HttpRangeParquetFile(io.RawIOBase):
    """Seekable, bounded HTTP Range reader for Parquet footer + row-group pruning."""

    def __init__(self, url: str, *, expected_byte_size: int | None = None, timeout: float = 15.0,
                 max_requests: int = 64, max_bytes_fetched: int = 16 << 20,
                 tail_preload_bytes: int = 65536, allow_insecure_http: bool = False):
        self.url = url
        self.parts = _validate_remote_parquet_url(url, allow_insecure_http=allow_insecure_http)
        self.expected_byte_size = expected_byte_size
        self.timeout = timeout
        self.max_requests = max_requests
        self.max_bytes_fetched = max_bytes_fetched
        self.tail_preload_bytes = tail_preload_bytes
        self.pos = 0
        self.size = 0
        self.range_requests = 0
        self.bytes_fetched = 0
        self.ranges_log: list[tuple[int, int]] = []
        self._spans: list[tuple[int, int, bytes]] = []
        self._initialize_size_and_tail()

    def _connect(self):
        port = self.parts.port or (443 if self.parts.scheme == "https" else 80)
        cls = http.client.HTTPSConnection if self.parts.scheme == "https" else http.client.HTTPConnection
        return cls(self.parts.hostname, port, timeout=self.timeout)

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
        self.range_requests += 1
        self.ranges_log.append((start, end))
        conn = self._connect()
        try:
            conn.request("GET", self._target_path(), headers={
                "Range": f"bytes={start}-{end}",
                "Accept-Encoding": "identity",
            })
            resp = conn.getresponse()
            if resp.status in (301, 302, 303, 307, 308):
                raise CatalogError("CATALOG-REMOTE-REDIRECT", "Remote Parquet redirects are refused", status="incomplete")
            body = resp.read(self.max_bytes_fetched - self.bytes_fetched + 1)
        except CatalogError:
            raise
        except (TimeoutError, OSError, http.client.HTTPException) as exc:
            raise CatalogError("CATALOG-READ-INTERRUPTED", f"Remote Parquet Range read interrupted: {exc}",
                               status="interrupted") from exc
        finally:
            conn.close()

        if len(body) > requested_len and resp.status == 206:
            raise CatalogError("CATALOG-REMOTE-INCOMPLETE", "Remote server returned more bytes than requested",
                               status="incomplete")
        total_size = None
        if resp.status == 206:
            cr = resp.getheader("Content-Range") or ""
            m = re.fullmatch(r"bytes\s+(\d+)-(\d+)/(\d+)", cr.strip())
            if not m or int(m.group(1)) != start or int(m.group(2)) != start + len(body) - 1:
                raise CatalogError("CATALOG-REMOTE-INCOMPLETE", f"Invalid Content-Range header: {cr!r}",
                                   status="incomplete")
            total_size = int(m.group(3))
            if len(body) != requested_len:
                raise CatalogError("CATALOG-READ-INTERRUPTED", "Truncated HTTP Range response", status="interrupted")
        elif resp.status == 200 and start == 0:
            cl = resp.getheader("Content-Length")
            if cl and cl.isdigit():
                total_size = int(cl)
            else:
                total_size = len(body)
            if len(body) > self.max_bytes_fetched:
                raise CatalogError("CATALOG-REMOTE-BUDGET", "Remote Parquet response exceeded byte budget",
                                   status="incomplete")
            body_end = min(end, len(body) - 1)
            body = body[: body_end + 1]
        else:
            raise CatalogError("CATALOG-REMOTE-INCOMPLETE", f"Remote Parquet Range request failed with HTTP {resp.status}",
                               status="incomplete")

        self.bytes_fetched += len(body)
        if self.expected_byte_size is not None and total_size != self.expected_byte_size:
            raise CatalogError("CATALOG-REMOTE-INTEGRITY",
                               f"Remote Parquet size ({total_size}) differs from pinned byteSize ({self.expected_byte_size})",
                               status="incomplete")
        self._spans.append((start, start + len(body), body))
        return body, total_size

    def _head_size(self) -> int:
        if self.range_requests >= self.max_requests:
            raise CatalogError("CATALOG-REMOTE-BUDGET", "Remote Parquet request budget exceeded", status="incomplete")
        self.range_requests += 1
        conn = self._connect()
        try:
            conn.request("HEAD", self._target_path(), headers={"Accept-Encoding": "identity"})
            resp = conn.getresponse()
            resp.read()
        except (TimeoutError, OSError, http.client.HTTPException) as exc:
            raise CatalogError("CATALOG-READ-INTERRUPTED", f"Remote Parquet HEAD interrupted: {exc}",
                               status="interrupted") from exc
        finally:
            conn.close()
        if resp.status not in (200, 206):
            raise CatalogError("CATALOG-REMOTE-INCOMPLETE", f"Remote Parquet HEAD failed with HTTP {resp.status}",
                               status="incomplete")
        cl = resp.getheader("Content-Length")
        if not cl or not cl.isdigit() or int(cl) < 12:
            raise CatalogError("CATALOG-REMOTE-INCOMPLETE", "Remote Parquet missing valid Content-Length",
                               status="incomplete")
        return int(cl)

    def _initialize_size_and_tail(self):
        if self.expected_byte_size is not None:
            if type(self.expected_byte_size) is not int or self.expected_byte_size < 12:
                raise CatalogError("CATALOG-REMOTE-INTEGRITY", "Invalid pinned byteSize for remote Parquet")
            total = self.expected_byte_size
        else:
            total = self._head_size()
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


def _coerce_comparable(val, arrow_type):
    import pyarrow as pa

    if val is None:
        return None
    if isinstance(val, dict) and "$number" in val:
        val = val["$number"]
    if pa.types.is_integer(arrow_type):
        return int(val)
    if pa.types.is_floating(arrow_type):
        return float(val)
    if pa.types.is_decimal(arrow_type):
        return Decimal(str(val))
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
            return base64.b64decode(val["value"])
        if isinstance(val, str):
            return val.encode("utf-8")
    if pa.types.is_date(arrow_type):
        if isinstance(val, date) and not isinstance(val, datetime):
            return val
        return date.fromisoformat(str(val))
    if pa.types.is_timestamp(arrow_type):
        if isinstance(val, datetime):
            return val
        return datetime.fromisoformat(str(val).replace("Z", "+00:00"))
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


def _row_group_might_match(rg_meta, arrow_schema, filters) -> bool:
    if not filters:
        return True
    name_to_idx = {arrow_schema.field(i).name: i for i in range(len(arrow_schema))}
    for f in filters:
        col = f["column"]
        if col not in name_to_idx:
            raise CatalogError("CATALOG-UNKNOWN-COLUMN", f"Filter column {col!r} is absent from Parquet schema")
        col_idx = name_to_idx[col]
        field = arrow_schema.field(col_idx)
        col_meta = rg_meta.column(col_idx)
        stats = col_meta.statistics
        if stats is None or not stats.has_min_max:
            continue
        try:
            mn = stats.min
            mx = stats.max
            op = f["op"]
            if op == "in":
                targets = [_coerce_comparable(v, field.type) for v in f["value"]]
                if not any((t is not None and mn <= t <= mx) for t in targets):
                    return False
                continue
            target = _coerce_comparable(f["value"], field.type)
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


def _arrow_cell_to_python(val, arrow_type):
    if val is None:
        return None
    if isinstance(val, datetime) and val.tzinfo is None:
        return val.replace(tzinfo=timezone.utc)
    return val


def _row_matches_filters(row: dict, arrow_schema, filters) -> bool:
    for f in filters:
        col = f["column"]
        field = arrow_schema.field(arrow_schema.get_field_index(col))
        cell = row.get(col)
        op = f["op"]
        if op == "in":
            targets = [_coerce_comparable(v, field.type) for v in f["value"]]
            if cell not in targets:
                return False
            continue
        target = _coerce_comparable(f["value"], field.type)
        if cell is None:
            if op == "eq" and target is None:
                continue
            if op == "ne" and target is not None:
                continue
            return False
        if target is None:
            if op == "ne":
                continue
            return False
        if op == "eq" and not (cell == target):
            return False
        if op == "ne" and not (cell != target):
            return False
        if op == "lt" and not (cell < target):
            return False
        if op == "lte" and not (cell <= target):
            return False
        if op == "gt" and not (cell > target):
            return False
        if op == "gte" and not (cell >= target):
            return False
    return True


def _sort_value_key(val):
    if val is None:
        return (1, "")
    if isinstance(val, bool):
        return (0, int(val))
    if isinstance(val, (int, float, Decimal)):
        return (0, val)
    if isinstance(val, datetime):
        return (0, val.timestamp())
    if isinstance(val, date):
        return (0, val.toordinal())
    if isinstance(val, bytes):
        return (0, val)
    return (0, str(val))


def serve_catalog_browse(directory, *, expected_lock_sha256, audience=None):
    """Browse datasets, disclosed definitions/columns, versions, representations and recipes."""
    from .catalog_delivery import load_catalog_artifacts
    from .catalog_query import disclosed_dataset_columns

    captured = load_catalog_artifacts(directory, expected_lock_sha256=expected_lock_sha256, audience=audience)
    catalog = captured.catalog
    datasets = []
    for ds in catalog.get("datasets", ()):
        if ds.get("disclosure") == "withheld":
            continue
        try:
            cols = disclosed_dataset_columns(catalog, ds)
        except CatalogError:
            cols = []
        datasets.append({
            "id": ds["id"],
            "alias": ds["alias"],
            "disclosedColumns": cols,
            **({"description": ds["description"]} if "description" in ds else {}),
        })
    versions = []
    for v in catalog.get("versions", ()):
        withheld = v.get("referenceDisclosure") == "withheld" or "reference" not in v
        versions.append({
            "id": v["id"],
            "dataset": v["dataset"],
            "retention": v.get("retention"),
            "withheld": withheld,
            **({} if withheld or catalog.get("audience") == "public" else {"referenceScheme": v.get("reference", {}).get("scheme")}),
        })
    representations = []
    for r in catalog.get("representations", ()):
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
        }
        if not withheld and (catalog.get("audience") != "public" or is_remote):
            entry["location"] = loc
        representations.append(entry)
    return {
        "catalogId": catalog["id"],
        "audience": catalog["audience"],
        "catalogSha256": sha256(captured.artifacts["catalog.ddk.json"]).hexdigest(),
        "lockSha256": captured.lock_sha256,
        "datasets": datasets,
        "versions": versions,
        "representations": representations,
        "recipes": [{"id": rec["id"], "inputs": dict(rec.get("inputs", {})), "dialect": rec.get("dialect")}
                    for rec in catalog.get("recipes", ())],
    }


def _resolve_representation_sources(directory, captured, dataset_id, version_id, representation_id,
                                    *, permitted_roots=(), allow_insecure_http=False):
    from .catalog_metadata import FILE_SCHEME
    from .catalog_query import disclosed_dataset_columns, resolve_directory_members
    from .docspec_file_inputs import DIRECTORY_SCHEME

    catalog = captured.catalog
    matches_ds = [d for d in catalog.get("datasets", ()) if d.get("id") == dataset_id]
    if len(matches_ds) != 1:
        raise CatalogError("CATALOG-BINDING-MISMATCH", f"Unknown dataset {dataset_id!r}")
    dataset = matches_ds[0]
    disclosed_cols = disclosed_dataset_columns(catalog, dataset)

    cand_versions = [v for v in catalog.get("versions", ())
                     if v.get("dataset") == dataset.get("alias")
                     and (version_id is None or v.get("id") == version_id)]
    if len(cand_versions) > 1:
        raise CatalogError("CATALOG-AMBIGUOUS", f"Multiple versions match dataset {dataset_id!r}; supply explicit version_id",
                           status="ambiguous")
    if not cand_versions:
        raise CatalogError("CATALOG-BINDING-MISMATCH", f"No matching version for dataset {dataset_id!r}")
    version = cand_versions[0]
    if version.get("referenceDisclosure") == "withheld":
        raise CatalogError("CATALOG-VERSION-WITHHELD", "The exact version reference is withheld")
    if version.get("retention") != "present":
        raise CatalogError("CATALOG-UNAVAILABLE", "Selected version is not retained")

    cand_reps = [r for r in catalog.get("representations", ())
                 if r.get("version") == version["id"]
                 and (representation_id is None or r.get("id") == representation_id)]
    if len(cand_reps) > 1:
        raise CatalogError("CATALOG-AMBIGUOUS", "Multiple representations match; supply explicit representation_id",
                           status="ambiguous")
    if not cand_reps:
        raise CatalogError("CATALOG-BINDING-MISMATCH", "No matching representation for version")
    rep = cand_reps[0]
    if rep.get("availability") != "available" or rep.get("mediaType") != "application/vnd.apache.parquet":
        raise CatalogError("CATALOG-UNAVAILABLE", "Selected representation is not an available Parquet dataset")

    ref = version.get("reference") or {}
    scheme = ref.get("scheme")
    ref_val = ref.get("value") if isinstance(ref.get("value"), dict) else {}
    location = rep.get("location") or ref_val.get("location")
    if not isinstance(location, str) or not location:
        raise CatalogError("CATALOG-REMOTE-INCOMPLETE", "Representation lacks a verifiable location", status="incomplete")

    members = rep.get("members") or ()
    sources = []
    if location.startswith("http://") or location.startswith("https://"):
        if members:
            base = location.rstrip("/")
            for m in members:
                rel = m["path"].lstrip("/")
                _validate_remote_parquet_url(f"{base}/{rel}", allow_insecure_http=allow_insecure_http)
                sources.append({"kind": "remote", "url": f"{base}/{rel}",
                                "byteSize": m.get("byteSize"), "sha256": m.get("sha256")})
        else:
            _validate_remote_parquet_url(location, allow_insecure_http=allow_insecure_http)
            sources.append({"kind": "remote", "url": location,
                            "byteSize": rep.get("byteSize") or ref_val.get("byteSize"),
                            "sha256": ref_val.get("sha256")})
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
            resolved_members = resolve_directory_members(resolved, members, max_members=max(128, len(members)))
            for m_path, m_size, m_sha in resolved_members:
                sources.append({"kind": "local", "path": m_path, "byteSize": m_size, "sha256": m_sha})
        elif scheme == FILE_SCHEME or resolved.is_file():
            sources.append({"kind": "local", "path": resolved,
                            "byteSize": rep.get("byteSize"), "sha256": ref_val.get("sha256")})
        else:
            raise CatalogError("CATALOG-UNAVAILABLE", "Unsupported representation location scheme")

    return dataset, version, rep, disclosed_cols, sources


def serve_catalog_read(directory, *, expected_lock_sha256, dataset_id, version_id=None, representation_id=None,
                       columns=None, filters=None, sort=None, limit=25, offset=0, cursor=None,
                       point_lookup=False, cursor_secret=None, audience=None, permitted_roots=(),
                       max_requests=64, max_bytes_fetched=16 << 20, timeout=15.0,
                       allow_insecure_http=False):
    """Bounded shared read / compound-key remote lookup / typed filtering / deterministic paging."""
    from .catalog_delivery import load_catalog_artifacts
    from .catalog_query import _verify_and_read_schema

    if type(limit) is not int or not 1 <= limit <= 100:
        raise CatalogError("CATALOG-INVALID-LIMIT", "Read limit must be an integer between 1 and 100")
    if type(offset) is not int or offset < 0:
        raise CatalogError("CATALOG-INVALID-OFFSET", "Read offset must be a non-negative integer")

    captured = load_catalog_artifacts(directory, expected_lock_sha256=expected_lock_sha256, audience=audience)
    catalog_sha = sha256(captured.artifacts["catalog.ddk.json"]).hexdigest()
    dataset, version, rep, disclosed_cols, sources = _resolve_representation_sources(
        directory, captured, dataset_id, version_id, representation_id,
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

    norm_filters = _normalize_filter_specs(filters, disclosed_cols)
    norm_sort = _normalize_sort_specs(sort, disclosed_cols)

    scope = {
        "catalogSha256": catalog_sha,
        "datasetId": dataset["id"],
        "versionId": version["id"],
        "representationId": rep["id"],
        "columns": requested_cols,
        "filters": norm_filters,
        "sort": norm_sort,
    }
    effective_offset = offset
    if cursor is not None:
        cursor_payload = verify_continuation_cursor(cursor, scope, secret=cursor_secret)
        effective_offset = cursor_payload["offset"]

    import pyarrow.parquet as pq

    telemetry = {
        "rangeRequests": 0,
        "bytesFetched": 0,
        "fileBytes": 0,
        "rowGroupsTotal": 0,
        "rowGroupsScanned": 0,
        "rowGroupsPruned": 0,
        "shardsRead": 0,
    }
    matched_rows: list[tuple[tuple[int, int], dict]] = []
    schema_cols: list[str] | None = None

    try:
        for shard_idx, src in enumerate(sources):
            if src["kind"] == "remote":
                reader = _HttpRangeParquetFile(
                    src["url"],
                    expected_byte_size=src.get("byteSize"),
                    timeout=timeout,
                    max_requests=max(1, max_requests - telemetry["rangeRequests"]),
                    max_bytes_fetched=max(1, max_bytes_fetched - telemetry["bytesFetched"]),
                    allow_insecure_http=allow_insecure_http,
                )
                try:
                    pf = pq.ParquetFile(reader)
                    arrow_schema = pf.schema_arrow
                    telemetry["fileBytes"] += reader.size
                except CatalogError:
                    raise
                except Exception as exc:
                    raise CatalogError("CATALOG-REMOTE-INCOMPLETE", f"Invalid remote Parquet metadata: {exc}",
                                       status="incomplete") from exc
            else:
                local_path = src["path"]
                if src.get("sha256") and src.get("byteSize") is not None:
                    arrow_schema = _verify_and_read_schema(local_path, src["byteSize"], src["sha256"], pq)
                pf = pq.ParquetFile(local_path)
                arrow_schema = pf.schema_arrow
                telemetry["fileBytes"] += local_path.stat().st_size
                reader = None

            telemetry["shardsRead"] += 1
            all_names = [arrow_schema.field(i).name for i in range(len(arrow_schema))]
            proj_cols = list(requested_cols) if requested_cols is not None else all_names
            missing_proj = [c for c in proj_cols if c not in set(all_names)]
            if missing_proj:
                raise CatalogError("CATALOG-UNKNOWN-COLUMN", f"Projected column(s) missing: {', '.join(missing_proj)}")
            if schema_cols is None:
                schema_cols = proj_cols
            needed_cols = list(dict.fromkeys([
                *proj_cols,
                *(f["column"] for f in norm_filters),
                *(s["column"] for s in norm_sort),
            ]))

            num_rgs = pf.metadata.num_row_groups
            telemetry["rowGroupsTotal"] += num_rgs
            for rg_idx in range(num_rgs):
                rg_meta = pf.metadata.row_group(rg_idx)
                if not _row_group_might_match(rg_meta, arrow_schema, norm_filters):
                    telemetry["rowGroupsPruned"] += 1
                    continue
                telemetry["rowGroupsScanned"] += 1
                tbl = pf.read_row_group(rg_idx, columns=needed_cols)
                col_dicts = {col: tbl.column(col).to_pylist() for col in needed_cols}
                for row_idx in range(tbl.num_rows):
                    full_row = {
                        col: _arrow_cell_to_python(col_dicts[col][row_idx], arrow_schema.field(col).type)
                        for col in needed_cols
                    }
                    if _row_matches_filters(full_row, arrow_schema, norm_filters):
                        projected_row = {col: full_row[col] for col in proj_cols}
                        if point_lookup and not norm_sort and len(matched_rows) >= 2:
                            break
                        matched_rows.append(((shard_idx, row_idx), full_row if norm_sort else projected_row))
            if reader is not None:
                telemetry["rangeRequests"] += reader.range_requests
                telemetry["bytesFetched"] += reader.bytes_fetched
    except CatalogError as exc:
        if exc.status in {"incomplete", "interrupted"}:
            return {
                "status": exc.status,
                "outcome": exc.status,
                "reason": str(exc),
                "rows": [],
                "exactRows": [],
                "columns": schema_cols or (requested_cols or []),
                "returned": 0,
                "hasMore": False,
                "nextCursor": None,
                "telemetry": telemetry,
                "consumed": {"datasetId": dataset["id"], "versionId": version["id"], "representationId": rep["id"]},
            }
        raise

    if point_lookup and len(matched_rows) > 1:
        return {
            "status": "ambiguous",
            "outcome": "ambiguous",
            "reason": "Compound-key point lookup matched more than one row",
            "rows": [],
            "exactRows": [],
            "columns": schema_cols or (requested_cols or []),
            "returned": 0,
            "hasMore": False,
            "nextCursor": None,
            "telemetry": telemetry,
            "consumed": {"datasetId": dataset["id"], "versionId": version["id"], "representationId": rep["id"]},
        }

    proj_cols = schema_cols or (requested_cols or [])
    if norm_sort:
        def _row_cmp_key(item):
            (s_idx, r_idx), r_data = item
            # Sort key handles mixed asc/desc cleanly
            key_parts = []
            for spec in norm_sort:
                val_key = _sort_value_key(r_data.get(spec["column"]))
                if spec["direction"] == "desc":
                    # Invert numeric/bool/ordinal/bytes/string ordering cleanly
                    null_flag, inner = val_key
                    if isinstance(inner, (int, float, Decimal)):
                        val_key = (null_flag, -inner)
                    elif isinstance(inner, (bytes, str)):
                        raw = inner.encode("utf-8") if isinstance(inner, str) else inner
                        val_key = (null_flag, bytes(255 - b for b in raw) + (b"\xff",)[0:1])
                key_parts.append(val_key)
            key_parts.append((s_idx, r_idx))
            return tuple(key_parts)

        matched_rows.sort(key=_row_cmp_key)
        ordered_rows = [{col: r_data[col] for col in proj_cols} for _, r_data in matched_rows]
    else:
        ordered_rows = [r_data for _, r_data in matched_rows]

    total_matched = len(ordered_rows)
    page_rows = ordered_rows[effective_offset : effective_offset + limit]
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
        "consumed": {"datasetId": dataset["id"], "versionId": version["id"], "representationId": rep["id"]},
    }


def serve_catalog_query(directory, *, expected_lock_sha256, adapter, scratch, permitted_roots,
                        sql=None, recipe_id=None, bindings=None, parameters=None,
                        columns_by_binding=None, limit=100, audience=None,
                        admitted_version=False, explain=False, max_input_bytes=16 << 20,
                        max_members=128):
    """Unified shared query handler for both prepared recipes and bounded read-only SELECT/WITH SQL."""
    from .catalog_delivery import load_catalog_artifacts
    from .catalog_query import execute_catalog_sql

    captured = load_catalog_artifacts(directory, expected_lock_sha256=expected_lock_sha256, audience=audience)
    catalog = captured.catalog
    if recipe_id is not None:
        resolved = resolve_query(catalog, recipe_id, parameters=parameters or {},
                                 versions=(bindings or None))
        recipe = _record(catalog["recipes"], recipe_id, "query recipe")
        sql_path_rel = recipe["sql"]
        sql_bytes = captured.companions.get(sql_path_rel)
        if sql_bytes is None:
            comp_path = resolve_path(Path(directory).resolve() / "catalog.ddk.json", sql_path_rel, (Path(directory).resolve(),))
            sql_bytes = comp_path.read_bytes()
        recipe_sql = sql_bytes.decode("utf-8")
        # Pass recipe SQL + parameter values using execute_catalog_sql or DocSpec owner-worker run_query
        version_bindings = {name: info["id"] for name, info in resolved["inputs"].items()}
        if parameters:
            # Delegate parameterized recipe to DocSpec owner-worker run_query cleanly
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
    )

