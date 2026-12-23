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
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import UTC, datetime, timezone
from decimal import Decimal
from hashlib import file_digest, md5, sha256
import http.client
import io
import ipaddress
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import tempfile
from tempfile import TemporaryDirectory
import time
from types import MappingProxyType
from typing import Any
from urllib.parse import urljoin, urlsplit
import urllib.error
import urllib.request
from uuid import NAMESPACE_URL, uuid5

from blake3 import blake3

from .adapters.docspec_publication import (
    validate_remote_destination_config,
    validate_remote_publication_receipt,
)
from .catalog_access import (
    DEFAULT_HTTP_USER_AGENT, CatalogError, _cache_parquet_span, _norm_etag, _strong_etags_match,
    field_at, field_type, row_identity_names,
)
from .catalog_delivery import CatalogArtifacts, FrozenCatalogRelease, export_frozen_catalog_release
from .catalog_managed_jobs import managed_job_publication_inputs
from .documents import json_dumps, parse_json, read_json
from .iceberg_avro import (
    AVRO_CONTENT_TYPE,
    IcebergAvroArtifact,
    IcebergDataFileSpec,
    ParquetFooterStats,
    build_iceberg_name_mapping,
    build_iceberg_v2_manifest_and_list,
    decode_iceberg_manifest_data_files,
    decode_iceberg_manifest_list,
    iceberg_leaf_field_ids,
    iceberg_schema_leaf_field_ids,
    inspect_avro_ocf_header,
    read_parquet_footer_stats,
    validate_iceberg_manifest_avro_schema,
    validate_iceberg_manifest_list_avro_schema,
    validate_iceberg_name_mapping,
)
from .locks import verify_remote_release_lock_pin


POINTER_SCHEMA_VERSION = "ddk-remote-pointer-v1"
PARQUET_CONTENT_TYPE = "application/vnd.apache.parquet"
JSON_CONTENT_TYPE = "application/json"
DEFAULT_POINTER_CACHE_CONTROL = "no-store"
_SAFE_PART = re.compile(r"^[A-Za-z0-9._=-]{1,128}$")
_SAFE_KEY_PART = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_HEX32 = re.compile(r"^[0-9a-f]{32}$")
_ALIAS_SAFE = re.compile(r"^[a-z][a-z0-9-]*$")
_SOURCE_MODES = frozenset({"pinned", "live_external"})
_VALID_DATASET_ROLES = frozenset({"original", "source_record", "derived", "application", "evidence"})
_VALID_DATASET_ORIGINS = frozenset({"publisher", "third_party", "rule", "human", "model"})
_READ_PRESET_BYTES = 32 * 1024
_READ_PRESET_VALUE_BYTES = 4 * 1024
_VALID_DATASET_LAYERS = frozenset({"original", "source", "extracted", "linked", "answers"})


def _validate_source_mode(source_mode: Any, *, context: str) -> str:
    _need(
        isinstance(source_mode, str) and source_mode in _SOURCE_MODES,
        f"{context} source_mode must be 'pinned' or 'live_external', got {source_mode!r}",
    )
    return source_mode


def _member_uses_external_http_origin(
    url: str | None,
    *,
    is_live: bool,
    pub_base: str | None,
) -> bool:
    if not is_live or not isinstance(url, str) or not url.startswith(("http://", "https://")):
        return False
    clean_base = (pub_base or "").rstrip("/")
    return not (clean_base and url.startswith(clean_base + "/"))


def _common_http_origin(urls: Sequence[str]) -> str | None:
    if not urls:
        return None
    origins: set[tuple[str, str]] = set()
    for raw_url in urls:
        if not isinstance(raw_url, str) or not raw_url.startswith(("http://", "https://")):
            return None
        parsed = urlsplit(raw_url)
        if not parsed.scheme or not parsed.netloc:
            return None
        origins.add((parsed.scheme.lower(), parsed.netloc))
    if len(origins) != 1:
        return None
    scheme, netloc = next(iter(origins))
    return f"{scheme}://{netloc}"


def _need(condition, message):
    if not condition:
        raise CatalogError("CATALOG-PUBLICATION", message)


def _canonical_json_bytes(value):
    return json_dumps(value, sort_keys=True).encode("utf-8")


def _preset_wire_bytes(value):
    """Measure compact wire JSON with literal object keys and exact-number tags."""
    def wire(item):
        if isinstance(item, (Decimal, float)) or (type(item) is int and abs(item) > 2**53 - 1):
            return {"$number": json_dumps(item)}
        if isinstance(item, Mapping):
            return {key: wire(child) for key, child in item.items()}
        if isinstance(item, (list, tuple)):
            return [wire(child) for child in item]
        return item

    return len(json.dumps(wire(value), ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _validate_external_http_url(
    url: str,
    *,
    allow_insecure_http: bool = False,
    allow_query: bool = False,
) -> str:
    _need(isinstance(url, str) and bool(url.strip()), "External URL must be a nonempty string")
    if "\\" in url or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in url):
        raise CatalogError(
            "CATALOG-REMOTE-URL",
            f"External URL must not contain control, whitespace, or backslash characters: {url!r}",
        )
    if "#" in url:
        raise CatalogError("CATALOG-REMOTE-URL", f"External URL must not include a fragment: {url!r}")
    if not allow_query and "?" in url:
        raise CatalogError("CATALOG-REMOTE-URL", f"External URL must not include a query string: {url!r}")
    try:
        parsed = urlsplit(url)
        hostname = parsed.hostname
        _ = parsed.port
    except ValueError as exc:
        raise CatalogError("CATALOG-REMOTE-URL", f"External URL is malformed: {url!r}") from exc
    _need(parsed.scheme in {"http", "https"} and bool(hostname),
          f"External URL must use http:// or https:// with a valid host: {url!r}")
    _need("@" not in parsed.netloc and not parsed.username and not parsed.password,
          f"External URL must not embed credentials: {url!r}")
    if parsed.fragment:
        raise CatalogError("CATALOG-REMOTE-URL", f"External URL must not include a fragment: {url!r}")
    if not allow_query and parsed.query:
        raise CatalogError("CATALOG-REMOTE-URL", f"External URL must not include a query string: {url!r}")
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
                raise CatalogError("CATALOG-REMOTE-URL", f"External URL host address is not permitted: {url!r}")
    if is_loopback and not allow_insecure_http:
        raise CatalogError(
            "CATALOG-REMOTE-URL",
            f"Loopback external URL requires allow_insecure_http=True: {url!r}",
        )
    if parsed.scheme == "http" and not allow_insecure_http:
        raise CatalogError(
            "CATALOG-REMOTE-URL",
            f"Plain http:// external URL requires allow_insecure_http=True: {url!r}",
        )
    return url


class _NoRedirectHttpHandler(urllib.request.HTTPRedirectHandler):
    """Refuse HTTP redirects during remote verification and anonymous readback."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise CatalogError("CATALOG-REMOTE-REDIRECT", f"HTTP redirects are refused during verification (HTTP {code})")


def _no_redirect_http_get(
    url: str,
    *,
    allow_insecure_http: bool = False,
    timeout: float = 15.0,
    user_agent: str | None = None,
) -> tuple[bytes, str | None]:
    clean_url = _validate_external_http_url(url, allow_insecure_http=allow_insecure_http, allow_query=True)
    opener = urllib.request.build_opener(_NoRedirectHttpHandler())
    ua = (user_agent or "").strip() or DEFAULT_HTTP_USER_AGENT
    req = urllib.request.Request(clean_url, headers={"User-Agent": ua}, method="GET")
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.read(), resp.headers.get("ETag")
    except CatalogError:
        raise
    except urllib.error.HTTPError as exc:
        if exc.code in (301, 302, 303, 307, 308):
            raise CatalogError("CATALOG-REMOTE-REDIRECT", f"HTTP redirect refused for {clean_url}") from exc
        raise CatalogError("CATALOG-REMOTE-IO", f"Anonymous HTTP GET {clean_url} failed with HTTP {exc.code}") from exc
    except (urllib.error.URLError, http.client.HTTPException) as exc:
        reason = getattr(exc, "reason", exc)
        raise CatalogError("CATALOG-REMOTE-IO", f"Anonymous HTTP GET {clean_url} failed: {reason}") from exc


def _no_redirect_http_head(
    url: str,
    *,
    allow_insecure_http: bool = False,
    timeout: float = 15.0,
    user_agent: str | None = None,
    max_attempts: int = 3,
) -> dict[str, Any]:
    _need(
        isinstance(max_attempts, int) and not isinstance(max_attempts, bool) and max_attempts >= 1,
        f"max_attempts must be a positive integer, got {max_attempts!r}",
    )
    clean_url = _validate_external_http_url(url, allow_insecure_http=allow_insecure_http, allow_query=True)
    opener = urllib.request.build_opener(_NoRedirectHttpHandler())
    ua = (user_agent or "").strip() or DEFAULT_HTTP_USER_AGENT
    req = urllib.request.Request(clean_url, headers={"User-Agent": ua}, method="HEAD")
    retryable_5xx = (500, 502, 503, 504)
    for attempt in range(1, max_attempts + 1):
        try:
            with opener.open(req, timeout=timeout) as resp:
                status = getattr(resp, "status", None)
                if status is None:
                    status = resp.getcode()
                if status != 200:
                    if status in retryable_5xx and attempt < max_attempts:
                        time.sleep(0.25 * attempt)
                        continue
                    raise CatalogError(
                        "CATALOG-REMOTE-IO",
                        f"Anonymous HTTP HEAD {clean_url} returned unexpected HTTP {status}",
                    )
                cl_values = resp.headers.get_all("Content-Length") or []
                if len(cl_values) == 0:
                    raise CatalogError(
                        "CATALOG-REMOTE-INTEGRITY",
                        f"Anonymous HTTP HEAD {clean_url} missing Content-Length header",
                    )
                if len(cl_values) > 1:
                    raise CatalogError(
                        "CATALOG-REMOTE-INTEGRITY",
                        f"Anonymous HTTP HEAD {clean_url} returned duplicate Content-Length headers: {cl_values!r}",
                    )
                cl_str = cl_values[0].strip()
                if not cl_str or not cl_str.isascii() or not cl_str.isdigit():
                    raise CatalogError(
                        "CATALOG-REMOTE-INTEGRITY",
                        f"Anonymous HTTP HEAD {clean_url} returned invalid Content-Length {cl_values[0]!r}",
                    )
                size = int(cl_str)
                etag_values = resp.headers.get_all("ETag") or []
                if len(etag_values) > 1:
                    raise CatalogError(
                        "CATALOG-REMOTE-INTEGRITY",
                        f"Anonymous HTTP HEAD {clean_url} returned duplicate ETag headers: {etag_values!r}",
                    )
                etag = etag_values[0] if etag_values else None
                return {
                    "status": int(status),
                    "size": size,
                    "etag": etag,
                    "content_type": resp.headers.get("Content-Type"),
                }
        except CatalogError:
            raise
        except urllib.error.HTTPError as exc:
            if exc.code in (301, 302, 303, 307, 308):
                raise CatalogError("CATALOG-REMOTE-REDIRECT", f"HTTP redirect refused for {clean_url}") from exc
            if exc.code in retryable_5xx and attempt < max_attempts:
                time.sleep(0.25 * attempt)
                continue
            raise CatalogError("CATALOG-REMOTE-IO", f"Anonymous HTTP HEAD {clean_url} failed with HTTP {exc.code}") from exc
        except (urllib.error.URLError, http.client.HTTPException) as exc:
            reason = getattr(exc, "reason", exc)
            raise CatalogError("CATALOG-REMOTE-IO", f"Anonymous HTTP HEAD {clean_url} failed: {reason}") from exc
    raise CatalogError("CATALOG-REMOTE-IO", f"Anonymous HTTP HEAD {clean_url} failed")


def _file_sha256(path: Path) -> str:
    with path.open("rb") as fh:
        return file_digest(fh, "sha256").hexdigest()


def _verify_local_file_digests(
    path: Path,
    *,
    expected_size: int,
    expected_sha256: str,
    expected_blake3: str | None = None,
    expected_md5: str | None = None,
    label: str = "Local file",
) -> None:
    if path.stat().st_size != expected_size:
        raise CatalogError(
            "CATALOG-PUBLICATION",
            f"{label} failed digest/size verification against plan",
        )
    if expected_blake3 is None and expected_md5 is None:
        if _file_sha256(path) != expected_sha256:
            raise CatalogError(
                "CATALOG-PUBLICATION",
                f"{label} failed digest/size verification against plan",
            )
        return
    h_sha = sha256()
    h_b3 = blake3() if expected_blake3 is not None else None
    h_md5 = md5() if expected_md5 is not None else None
    with path.open("rb") as fh:
        while chunk := fh.read(1 << 20):
            h_sha.update(chunk)
            if h_b3 is not None:
                h_b3.update(chunk)
            if h_md5 is not None:
                h_md5.update(chunk)
    if (
        h_sha.hexdigest() != expected_sha256
        or (h_b3 is not None and h_b3.hexdigest() != expected_blake3)
        or (h_md5 is not None and h_md5.hexdigest() != expected_md5)
    ):
        raise CatalogError(
            "CATALOG-PUBLICATION",
            f"{label} failed digest/size verification against plan",
        )


def _safe_rel_path(path_str, *, allow_equals=True):
    _need(isinstance(path_str, str) and bool(path_str), "Remote relative path must be a nonempty string")
    rel = PurePosixPath(path_str)
    pattern = _SAFE_PART if allow_equals else _SAFE_KEY_PART
    _need(
        bool(rel.parts)
        and rel.as_posix() == path_str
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


def _owned_prefix_subpath(owned_prefix: str) -> str:
    """Parse and validate an ``s3://<bucket>[/<subpath>]`` owned_prefix, returning its clean subpath (or ``""``)."""
    _need(
        isinstance(owned_prefix, str) and owned_prefix.startswith("s3://"),
        "Remote destination owned_prefix must start with s3://",
    )
    _need(
        "\\" not in owned_prefix
        and "?" not in owned_prefix
        and "#" not in owned_prefix
        and not any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in owned_prefix),
        f"Unsafe remote destination owned_prefix: {owned_prefix!r}",
    )
    parsed = urlsplit(owned_prefix)
    _need(
        parsed.scheme == "s3"
        and bool(parsed.netloc)
        and bool(_SAFE_KEY_PART.fullmatch(parsed.netloc))
        and parsed.netloc not in {".", ".."}
        and not parsed.query
        and not parsed.fragment,
        f"Invalid remote destination owned_prefix: {owned_prefix!r}",
    )
    raw_path = parsed.path
    if not raw_path or raw_path == "/":
        return ""
    _need("//" not in raw_path, f"Unsafe remote destination owned_prefix: {owned_prefix!r}")
    trimmed = raw_path[1:]
    if trimmed.endswith("/"):
        trimmed = trimmed[:-1]
    _need(bool(trimmed), f"Invalid remote destination owned_prefix: {owned_prefix!r}")
    return _safe_rel_path(trimmed, allow_equals=False)


def _key_within_subpath(key: str, subpath: str, *, allow_exact: bool) -> bool:
    if not subpath:
        return True
    if allow_exact and key == subpath:
        return True
    return key.startswith(f"{subpath}/")


def _validate_bucket_scoped_keys(
    owned_prefix: str,
    release_prefix: str,
    pointer_key: str,
    *,
    artifact_keys: Sequence[str] = (),
) -> None:
    """Enforce that bucket-root release, pointer, and artifact keys stay inside ``owned_prefix``."""
    subpath = _owned_prefix_subpath(owned_prefix)
    _safe_rel_path(release_prefix, allow_equals=False)
    _safe_rel_path(pointer_key, allow_equals=False)
    for art_key in artifact_keys:
        _safe_rel_path(art_key, allow_equals=True)
    if not subpath:
        return
    if not _key_within_subpath(release_prefix, subpath, allow_exact=True):
        raise ValueError(
            f"release_prefix {release_prefix!r} escapes owned_prefix {owned_prefix!r}; "
            f"expected a path under {subpath + '/'!r} (e.g. {f'{subpath}/releases'!r})"
        )
    if not _key_within_subpath(pointer_key, subpath, allow_exact=False):
        raise ValueError(
            f"pointer_key {pointer_key!r} escapes owned_prefix {owned_prefix!r}; "
            f"expected a key under {subpath + '/'!r} (e.g. {f'{subpath}/current.json'!r})"
        )
    for art_key in artifact_keys:
        if not _key_within_subpath(art_key, subpath, allow_exact=False):
            raise ValueError(
                f"catalog artifact remote_key {art_key!r} escapes owned_prefix {owned_prefix!r}; "
                f"expected a key under {subpath + '/'!r}"
            )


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
        _owned_prefix_subpath(self.owned_prefix)
        _safe_rel_path(self.release_prefix, allow_equals=False)
        _safe_rel_path(self.pointer_key, allow_equals=False)
        if self.properties.get("provider") == "cloudflare-r2":
            _validate_bucket_scoped_keys(self.owned_prefix, self.release_prefix, self.pointer_key)

    def to_payload(self):
        return {
            "owned_prefix": self.owned_prefix,
            "properties": dict(self.properties),
            "secret_env": dict(self.secret_env),
            "release_prefix": self.release_prefix,
            "pointer_key": self.pointer_key,
        }


def cloudflare_r2_destination(
    account_id: str,
    bucket: str,
    prefix: str,
    *,
    access_key_env: str = "R2_ACCESS_KEY_ID",
    secret_key_env: str = "R2_SECRET_ACCESS_KEY",
    public_base_url: str | None = None,
    release_prefix: str | None = None,
    pointer_key: str | None = None,
) -> RemoteDestination:
    """Construct a default Cloudflare R2 ``RemoteDestination`` without inline secrets."""
    acct = (account_id or "").strip()
    bkt = (bucket or "").strip().strip("/")
    pfx = (prefix or "").strip().strip("/")
    _need(bool(acct) and "/" not in acct, "Cloudflare R2 destination requires a valid account_id")
    _need(bool(bkt) and "/" not in bkt, "Cloudflare R2 destination requires a valid bucket")
    _need(bool(pfx), "Cloudflare R2 destination requires a nonempty prefix")
    _safe_rel_path(pfx, allow_equals=False)
    eff_release_prefix = f"{pfx}/releases" if release_prefix is None else release_prefix
    eff_pointer_key = f"{pfx}/current.json" if pointer_key is None else pointer_key
    props: dict[str, str] = {
        "endpoint": f"https://{acct}.r2.cloudflarestorage.com",
        "region": "auto",
        "provider": "cloudflare-r2",
    }
    if public_base_url:
        props["public_base_url"] = public_base_url.rstrip("/")
    return RemoteDestination(
        owned_prefix=f"s3://{bkt}/{pfx}",
        properties=props,
        secret_env={
            "access_key_id": access_key_env,
            "secret_access_key": secret_key_env,
        },
        release_prefix=eff_release_prefix,
        pointer_key=eff_pointer_key,
    )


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
class IcebergTableSnapshotSpec:
    """Immutable Apache Iceberg v2 table snapshot pin for DDK locks and remote pointer releases."""

    metadata_location: str
    metadata_sha256: str
    snapshot_id: int
    schema_id: int
    manifest_list: str
    table_name: str | None = None
    table_uuid: str | None = None
    metadata_bytes: bytes | None = None
    remote_rel_key: str | None = None
    avro_artifacts: tuple[IcebergAvroArtifact, ...] = ()

    def __post_init__(self):
        _need(isinstance(self.metadata_location, str) and bool(self.metadata_location.strip()),
              "Iceberg snapshot requires nonempty metadata_location")
        _need(isinstance(self.metadata_sha256, str) and bool(_HEX64.fullmatch(self.metadata_sha256)),
              "Iceberg snapshot requires 64-character lowercase hex metadata_sha256")
        _need(type(self.snapshot_id) is int, "Iceberg snapshot requires integer snapshot_id")
        _need(type(self.schema_id) is int and self.schema_id >= 0,
              "Iceberg snapshot requires non-negative integer schema_id")
        _need(isinstance(self.manifest_list, str) and bool(self.manifest_list.strip()),
              "Iceberg snapshot requires nonempty manifest_list")
        if self.table_name is not None:
            _need(_SAFE_KEY_PART.fullmatch(self.table_name),
                  f"Invalid Iceberg logical table_name: {self.table_name!r}")
        if self.table_uuid is not None:
            _need(isinstance(self.table_uuid, str) and bool(self.table_uuid.strip()),
                  "Iceberg table_uuid must be a nonempty string when provided")
        if self.remote_rel_key is not None:
            _safe_rel_path(self.remote_rel_key, allow_equals=False)
        if self.metadata_bytes is not None:
            raw = bytes(self.metadata_bytes)
            _need(sha256(raw).hexdigest() == self.metadata_sha256,
                  "Supplied Iceberg metadata_bytes SHA-256 differs from metadata_sha256")
            object.__setattr__(self, "metadata_bytes", raw)
        _need(
            isinstance(self.avro_artifacts, Sequence) and not isinstance(self.avro_artifacts, (str, bytes)),
            "Iceberg snapshot avro_artifacts must be a sequence of IcebergAvroArtifact",
        )
        arts = tuple(self.avro_artifacts)
        seen_avro_rel_keys: set[str] = set()
        manifest_list_count = 0
        for art in arts:
            _need(
                isinstance(art, IcebergAvroArtifact),
                "Iceberg snapshot avro_artifacts entries must be IcebergAvroArtifact",
            )
            _need(
                art.kind in {"manifest", "manifest_list"},
                f"Invalid Iceberg Avro artifact kind: {art.kind!r}",
            )
            _safe_rel_path(art.rel_key, allow_equals=False)
            _need(
                art.rel_key.endswith(".avro"),
                f"Iceberg Avro artifact rel_key must end with '.avro', got {art.rel_key!r}",
            )
            _need(
                art.rel_key not in seen_avro_rel_keys,
                f"Duplicate Iceberg Avro artifact rel_key: {art.rel_key!r}",
            )
            seen_avro_rel_keys.add(art.rel_key)
            if self.remote_rel_key is not None:
                _need(
                    art.rel_key != self.remote_rel_key,
                    f"Iceberg Avro artifact rel_key {art.rel_key!r} collides with snapshot remote_rel_key",
                )
            norm_art_url = art.url.replace("\\", "/")
            _need(
                norm_art_url == art.rel_key or norm_art_url.endswith("/" + art.rel_key),
                f"Iceberg Avro artifact url {art.url!r} does not end with rel_key {art.rel_key!r}",
            )
            if self.table_name is not None:
                _need(
                    art.table_name == self.table_name,
                    f"Iceberg Avro artifact table_name {art.table_name!r} disagrees with snapshot table_name {self.table_name!r}",
                )
            if art.kind == "manifest_list":
                manifest_list_count += 1
                _need(
                    manifest_list_count <= 1,
                    "Iceberg snapshot cannot contain more than one manifest_list artifact",
                )
                _need(
                    art.url == self.manifest_list,
                    f"Iceberg manifest_list artifact url {art.url!r} disagrees with snapshot manifest_list {self.manifest_list!r}",
                )
            _need(
                sha256(art.data).hexdigest() == art.sha256,
                f"Supplied Iceberg Avro artifact {art.rel_key!r} SHA-256 differs from sha256",
            )
        object.__setattr__(self, "avro_artifacts", arts)

    @classmethod
    def from_metadata(cls, metadata_json_bytes_or_path, *, metadata_location=None,
                      table_name=None, remote_rel_key=None, include_bytes=False,
                      avro_artifacts: Sequence[IcebergAvroArtifact] = ()):
        raw = _read_iceberg_metadata_bytes(metadata_json_bytes_or_path)
        inspected = inspect_iceberg_table_metadata(raw)
        loc = metadata_location or inspected.get("location")
        if not loc and isinstance(metadata_json_bytes_or_path, (str, Path)):
            p = Path(metadata_json_bytes_or_path)
            if p.is_file():
                loc = p.resolve().as_uri()
        _need(isinstance(loc, str) and bool(loc),
              "Supply metadata_location or Iceberg metadata containing a table location")
        _need(inspected["current_snapshot_id"] is not None and inspected["manifest_list"] is not None,
              "Iceberg metadata has no active current snapshot or manifest-list")
        return cls(
            metadata_location=loc,
            metadata_sha256=inspected["metadata_sha256"],
            snapshot_id=inspected["current_snapshot_id"],
            schema_id=inspected["current_schema_id"],
            manifest_list=inspected["manifest_list"],
            table_name=table_name,
            table_uuid=inspected["table_uuid"],
            metadata_bytes=raw if include_bytes else None,
            remote_rel_key=remote_rel_key,
            avro_artifacts=tuple(avro_artifacts),
        )

    def to_catalog_dict(self):
        return {
            **({"tableUuid": self.table_uuid} if self.table_uuid else {}),
            "metadataLocation": self.metadata_location,
            "metadataSha256": self.metadata_sha256,
            "snapshotId": self.snapshot_id,
            "schemaId": self.schema_id,
            "manifestList": self.manifest_list,
        }

    def to_lock_dict(self, *, remote_key=None):
        return {
            **({"tableName": self.table_name} if self.table_name else {}),
            **({"tableUuid": self.table_uuid} if self.table_uuid else {}),
            "metadataLocation": self.metadata_location,
            "metadataSha256": self.metadata_sha256,
            "snapshotId": self.snapshot_id,
            "schemaId": self.schema_id,
            "manifestList": self.manifest_list,
            **({"remoteKey": remote_key} if remote_key else {}),
        }

    def to_manifest_dict(self, *, remote_key=None):
        return {
            **({"table_name": self.table_name} if self.table_name else {}),
            **({"table_uuid": self.table_uuid} if self.table_uuid else {}),
            "metadata_location": self.metadata_location,
            "metadata_sha256": self.metadata_sha256,
            "snapshot_id": self.snapshot_id,
            "schema_id": self.schema_id,
            "manifest_list": self.manifest_list,
            **({"remote_key": remote_key} if remote_key else {}),
        }


def _read_iceberg_metadata_bytes(metadata_json_bytes_or_path) -> bytes:
    if isinstance(metadata_json_bytes_or_path, (bytes, bytearray, memoryview)):
        return bytes(metadata_json_bytes_or_path)
    if isinstance(metadata_json_bytes_or_path, Path):
        return metadata_json_bytes_or_path.read_bytes()
    if isinstance(metadata_json_bytes_or_path, str):
        stripped = metadata_json_bytes_or_path.lstrip()
        if stripped.startswith("{"):
            return metadata_json_bytes_or_path.encode("utf-8")
        return Path(metadata_json_bytes_or_path).read_bytes()
    raise CatalogError("CATALOG-PUBLICATION", "Iceberg metadata must be bytes, JSON text, or a file Path")


def inspect_iceberg_table_metadata(metadata_json_bytes_or_path) -> dict:
    """Parse standard Apache Iceberg v2 ``metadata.json`` and extract snapshot & schema pins."""
    raw = _read_iceberg_metadata_bytes(metadata_json_bytes_or_path)
    doc = parse_json(raw)
    _need(isinstance(doc, dict), "Iceberg table metadata must be a JSON object")
    fmt_version = doc.get("format-version")
    _need(type(fmt_version) is int and fmt_version >= 2,
          f"Expected Apache Iceberg format-version >= 2, got {fmt_version!r}")
    table_uuid = doc.get("table-uuid")
    _need(isinstance(table_uuid, str) and bool(table_uuid.strip()),
          "Iceberg v2 metadata requires a nonempty string 'table-uuid'")

    current_schema_id = doc.get("current-schema-id")
    _need(type(current_schema_id) is int and current_schema_id >= 0,
          "Iceberg v2 metadata requires non-negative integer 'current-schema-id'")

    schemas = doc.get("schemas")
    _need(isinstance(schemas, list) and bool(schemas),
          "Iceberg v2 metadata requires a nonempty 'schemas' array")
    matched_schemas = [
        s for s in schemas
        if isinstance(s, dict) and s.get("schema-id") == current_schema_id
    ]
    _need(len(matched_schemas) == 1,
          f"Iceberg v2 metadata must contain exactly one schema matching current-schema-id {current_schema_id}")
    active_schema = matched_schemas[0]
    raw_fields = active_schema.get("fields")
    _need(isinstance(raw_fields, list), "Iceberg schema requires a 'fields' list")
    schema_fields = []
    for f in raw_fields:
        _need(isinstance(f, dict) and type(f.get("id")) is int and isinstance(f.get("name"), str) and "type" in f,
              "Invalid field entry in Iceberg schema")
        schema_fields.append({
            "id": f["id"],
            "name": f["name"],
            "required": bool(f.get("required", False)),
            "type": deepcopy(f["type"]),
            **({"doc": f["doc"]} if isinstance(f.get("doc"), str) else {}),
        })

    current_snapshot_id = doc.get("current-snapshot-id")
    manifest_list = None
    if current_snapshot_id is not None and current_snapshot_id != -1:
        _need(type(current_snapshot_id) is int,
              "Iceberg 'current-snapshot-id' must be an integer")
        snapshots = doc.get("snapshots") or ()
        matched_snaps = [
            s for s in snapshots
            if isinstance(s, dict) and s.get("snapshot-id") == current_snapshot_id
        ]
        _need(len(matched_snaps) == 1,
              f"Iceberg metadata missing snapshot entry for current-snapshot-id {current_snapshot_id}")
        snap = matched_snaps[0]
        manifest_list = snap.get("manifest-list")
        _need(isinstance(manifest_list, str) and bool(manifest_list.strip()),
              "Active Iceberg v2 snapshot requires a nonempty 'manifest-list'")
    else:
        current_snapshot_id = None

    meta_sha = sha256(raw).hexdigest()
    meta_b3 = blake3(raw).hexdigest()
    return {
        "format_version": fmt_version,
        "format-version": fmt_version,
        "table_uuid": table_uuid,
        "table-uuid": table_uuid,
        "location": doc.get("location"),
        "current_snapshot_id": current_snapshot_id,
        "current-snapshot-id": current_snapshot_id,
        "current_schema_id": current_schema_id,
        "current-schema-id": current_schema_id,
        "manifest_list": manifest_list,
        "manifest-list": manifest_list,
        "fields": schema_fields,
        "metadata_sha256": meta_sha,
        "metadata_blake3": meta_b3,
        "size": len(raw),
    }


def bind_iceberg_snapshots_to_lock(lock_doc_or_bytes, snapshots):
    """Bind one or more ``IcebergTableSnapshotSpec`` pins into ``catalog.lock.json``."""
    from .documents import validate_document

    as_bytes = isinstance(lock_doc_or_bytes, (bytes, bytearray, memoryview))
    doc = deepcopy(parse_json(bytes(lock_doc_or_bytes)) if as_bytes else lock_doc_or_bytes)
    _need(isinstance(doc, dict) and doc.get("kind") == "lock", "Expected a DDK catalog.lock.json document")
    entries = []
    seen_locs = set()
    for snap in snapshots:
        spec = snap if isinstance(snap, IcebergTableSnapshotSpec) else IcebergTableSnapshotSpec(**snap)
        _need(spec.metadata_location not in seen_locs,
              f"Duplicate Iceberg metadata_location in lock: {spec.metadata_location!r}")
        seen_locs.add(spec.metadata_location)
        entries.append(spec.to_lock_dict())
    doc["icebergSnapshots"] = sorted(entries, key=lambda x: (x.get("tableName", ""), x["metadataLocation"]))
    issues = validate_document(doc, "lock")
    _need(not issues, f"Updated lock failed schema validation: {issues[0].message if issues else ''}")
    return (_canonical_json_bytes(doc) + b"\n") if as_bytes else doc


@dataclass(frozen=True)
class LogicalTableMemberSpec:
    """Mapping from one sealed whole-job or external Parquet output to one logical-table partition."""

    output_name: str
    partition_values: Mapping[str, str] = field(default_factory=dict)
    remote_rel_key: str | None = None
    content_type: str = PARQUET_CONTENT_TYPE
    external_url: str | None = None
    preserve_remote_key: bool = False
    footer_sha256: str | None = None
    allow_insecure_http: bool = False

    def __post_init__(self):
        _need(isinstance(self.output_name, str) and bool(self.output_name),
              "Logical table member requires nonempty output_name")
        _need(isinstance(self.partition_values, Mapping)
              and all(isinstance(k, str) and isinstance(v, str) for k, v in self.partition_values.items()),
              "Partition values must map string partition names to string values")
        object.__setattr__(self, "partition_values", MappingProxyType(dict(self.partition_values)))
        if self.remote_rel_key is not None:
            _safe_rel_path(self.remote_rel_key, allow_equals=True)
        if self.preserve_remote_key:
            _need(self.remote_rel_key is not None,
                  "preserve_remote_key=True requires an explicit remote_rel_key")
        if self.external_url is not None:
            object.__setattr__(
                self,
                "external_url",
                _validate_external_http_url(self.external_url, allow_insecure_http=self.allow_insecure_http),
            )
        if self.footer_sha256 is not None:
            _need(isinstance(self.footer_sha256, str) and bool(_HEX64.fullmatch(self.footer_sha256)),
                  "Logical table member footer_sha256 must be 64-character lowercase hex")


@dataclass(frozen=True)
class LogicalTableSpec:
    """Logical dataset table grouping one or more whole-job Parquet partitions/members and/or an Iceberg snapshot."""

    table_name: str
    partition_keys: tuple[str, ...] = ()
    members: tuple[LogicalTableMemberSpec, ...] = ()
    iceberg_snapshot: IcebergTableSnapshotSpec | None = None
    source_mode: str = "pinned"

    def __post_init__(self):
        _need(_SAFE_KEY_PART.fullmatch(self.table_name or ""),
              f"Invalid logical table name: {self.table_name!r}")
        _validate_source_mode(self.source_mode, context=f"Logical table {self.table_name!r}")
        keys = tuple(self.partition_keys)
        _need(len(keys) == len(set(keys)) and all(_SAFE_KEY_PART.fullmatch(k or "") for k in keys),
              f"Invalid or duplicate partition keys for table {self.table_name!r}")
        members = tuple(self.members)
        if self.iceberg_snapshot is not None:
            _need(isinstance(self.iceberg_snapshot, IcebergTableSnapshotSpec),
                  f"iceberg_snapshot on {self.table_name!r} must be an IcebergTableSnapshotSpec")
        _need(bool(members) or self.iceberg_snapshot is not None,
              f"Logical table {self.table_name!r} requires at least one member or iceberg_snapshot")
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
    external_member_keys: tuple[str, ...] = ()


def _normalize_catalog_release(catalog_release):
    if isinstance(catalog_release, FrozenCatalogRelease):
        return catalog_release
    if isinstance(catalog_release, (CatalogArtifacts, str, Path)):
        return export_frozen_catalog_release(catalog_release)
    raise CatalogError("CATALOG-PUBLICATION", "Unsupported catalog_release type for remote publication")


def _compute_release_id(job_inputs, release, logical_tables_payload, private_outputs, iceberg_snapshots_payload=()):
    seed = {
        "dataset": job_inputs["dataset"],
        "candidate_manifest_digest": job_inputs["candidate"]["manifest"]["digest"],
        "policy_id": job_inputs["policy_id"],
        "lock_sha256": release.lock_sha256,
        "catalog_sha256": release.catalog_sha256,
        "logical_tables": logical_tables_payload,
        "private_outputs": sorted(private_outputs),
        **({"iceberg_snapshots": iceberg_snapshots_payload} if iceberg_snapshots_payload else {}),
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


def _resolve_plan_member_schema_source(
    output_name: str,
    out: Mapping[str, Any],
    member_paths: Mapping[str, Path | str] | None,
    evidence_schemas: Mapping[str, str],
) -> Any:
    if member_paths is not None and output_name in member_paths:
        return member_paths[output_name]
    raw_path = out.get("path")
    if isinstance(raw_path, (str, Path)) and Path(raw_path).is_file():
        return Path(raw_path)
    comp = out.get("completion")
    if isinstance(comp, Mapping):
        comp_path = comp.get("path") or comp.get("locator")
        if isinstance(comp_path, (str, Path)) and Path(comp_path).is_file():
            return Path(comp_path)
    schema_sha = out.get("schema_sha256")
    if isinstance(schema_sha, str) and schema_sha in evidence_schemas:
        return base64.b64decode(evidence_schemas[schema_sha])
    ipc_b64 = out.get("schema_ipc_base64")
    if isinstance(ipc_b64, str) and ipc_b64:
        return base64.b64decode(ipc_b64)
    raise _schema_error(
        f"Cannot resolve Parquet file or Arrow schema IPC for output {output_name!r}; "
        "supply member_paths or completed job schema evidence"
    )


def federation_link(url):
    """A discovery link only. Catalog selection is always pinned by release_manifest."""
    _need(isinstance(url, str) and url == url.strip() and not any(ord(c) < 32 for c in url)
          and not any(c in url for c in ("*", "[", "]", "%", "\\")), "Expected literal federation URL")
    url = _validate_external_http_url(url)
    _need(url.endswith("/current.json") and all(part not in ("", ".", "..")
          for part in urlsplit(url).path[1:].split("/")), "Expected federation current.json URL")
    return {"url": url, "type": "ddk-federation-pointer-v1",
            "description": "Follow for related catalogs, bidirectional record joins and DuckDB examples."}


def build_remote_publication_plan(
    *,
    job_inputs,
    catalog_release,
    logical_tables,
    destination,
    operation,
    expected_pointer,
    iceberg_snapshots=(),
    private_outputs=(),
    expected_epoch=None,
    expected_selection_revision=None,
    artifact_staging_dir=None,
    release_id=None,
    compact_pointer=True,
    federation_url=None,
    pointer_cache_control=DEFAULT_POINTER_CACHE_CONTROL,
    authority=None,
    witness_reader=None,
    declared_schemas: Mapping[str, Any] | None = None,
    member_paths: Mapping[str, Path | str] | None = None,
    schema_check_order: bool = True,
    schema_check_nullability: bool = False,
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

    if declared_schemas is not None:
        evidence = job_inputs.get("evidence")
        evidence_manifest = getattr(evidence, "manifest", None)
        evidence_schemas = (
            evidence_manifest.get("schemas", {}) if isinstance(evidence_manifest, Mapping) else {}
        )
        schema_candidates: dict[str, list[Any]] = {}
        has_iceberg_only = False
        for table, table_members in rel_member_specs:
            if not table_members:
                has_iceberg_only = True
                continue
            schema_candidates[table.table_name] = [
                _resolve_plan_member_schema_source(member.output_name, out, member_paths, evidence_schemas)
                for member, out, _rel_key in table_members
            ]
        verify_parquet_schema_parity(
            declared_schemas,
            schema_candidates,
            check_order=schema_check_order,
            check_nullability=schema_check_nullability,
            allow_subset_tables=has_iceberg_only,
            partition_keys_by_table={
                table.table_name: table.partition_keys
                for table, _ in rel_member_specs
                if table.partition_keys
            } or None,
        )

    collected_snapshots: list[IcebergTableSnapshotSpec] = []
    seen_snap_locs = set()
    for table, _ in rel_member_specs:
        if table.iceberg_snapshot is not None:
            snap = table.iceberg_snapshot
            if snap.table_name is None:
                snap = IcebergTableSnapshotSpec(
                    metadata_location=snap.metadata_location,
                    metadata_sha256=snap.metadata_sha256,
                    snapshot_id=snap.snapshot_id,
                    schema_id=snap.schema_id,
                    manifest_list=snap.manifest_list,
                    table_name=table.table_name,
                    table_uuid=snap.table_uuid,
                    metadata_bytes=snap.metadata_bytes,
                    remote_rel_key=snap.remote_rel_key,
                    avro_artifacts=snap.avro_artifacts,
                )
            _need(snap.metadata_location not in seen_snap_locs,
                  f"Duplicate Iceberg snapshot metadata_location {snap.metadata_location!r}")
            seen_snap_locs.add(snap.metadata_location)
            collected_snapshots.append(snap)
    for extra_snap in iceberg_snapshots or ():
        _need(isinstance(extra_snap, IcebergTableSnapshotSpec),
              "iceberg_snapshots entries must be IcebergTableSnapshotSpec")
        _need(extra_snap.metadata_location not in seen_snap_locs,
              f"Duplicate Iceberg snapshot metadata_location {extra_snap.metadata_location!r}")
        seen_snap_locs.add(extra_snap.metadata_location)
        collected_snapshots.append(extra_snap)

    snap_id_basis = [
        {
            **s.to_manifest_dict(),
            **(
                {"avro_artifacts": [{"rel_key": a.rel_key, "sha256": a.sha256} for a in s.avro_artifacts]}
                if s.avro_artifacts
                else {}
            ),
        }
        for s in collected_snapshots
    ]

    if release_id is None:
        id_basis = []
        for table, members in rel_member_specs:
            is_live = table.source_mode == "live_external"
            member_basis = []
            for member, out, rel_key in members:
                if not is_live:
                    _need(
                        isinstance(out.get("sha256"), str) and bool(_HEX64.fullmatch(out["sha256"])),
                        f"Pinned member {member.output_name!r} requires 64-hex lowercase sha256",
                    )
                member_basis.append({
                    "output_name": member.output_name,
                    "partition_values": dict(member.partition_values),
                    "rel_key": rel_key,
                    **({"sha256": out["sha256"]} if out.get("sha256") is not None else {}),
                    **({"etag": out["etag"]} if not is_live and out.get("etag") is not None else {}),
                })
            id_basis.append({
                "table_name": table.table_name,
                "partition_keys": list(table.partition_keys),
                **({"source_mode": table.source_mode} if is_live else {}),
                "members": member_basis,
                **({"iceberg_snapshot": table.iceberg_snapshot.to_manifest_dict()} if table.iceberg_snapshot else {}),
            })
        release_id = _compute_release_id(job_inputs, frozen_catalog, id_basis, private_set, snap_id_basis)
    else:
        _need(isinstance(release_id, str) and bool(_HEX64.fullmatch(release_id)),
              "Explicit release_id must be 64-character lowercase hex")

    prefix = f"{destination.release_prefix}/{release_id}"
    logical_tables_cmd = []
    manifest_tables = []
    all_remote_keys = []
    external_member_keys = []
    used_remote_keys = set()
    snap_remote_keys_by_loc = {}
    staged_iceberg_artifacts = []
    for idx, snap in enumerate(collected_snapshots):
        if snap.metadata_bytes is not None:
            rel_meta_key = snap.remote_rel_key or (
                f"iceberg/{snap.table_name or f'table-{idx}'}/metadata/{snap.snapshot_id}.metadata.json"
            )
            _safe_rel_path(rel_meta_key, allow_equals=False)
            remote_key = f"{prefix}/{rel_meta_key}"
            _need(remote_key not in used_remote_keys, f"Duplicate remote key {remote_key!r}")
            used_remote_keys.add(remote_key)
            all_remote_keys.append(remote_key)
            snap_remote_keys_by_loc[snap.metadata_location] = remote_key
            staged_iceberg_artifacts.append((
                {
                    "name": rel_meta_key,
                    "content_type": JSON_CONTENT_TYPE,
                    "size": len(snap.metadata_bytes),
                    "sha256": snap.metadata_sha256,
                    "blake3": blake3(snap.metadata_bytes).hexdigest(),
                    "bytes": snap.metadata_bytes,
                },
                remote_key,
            ))
        for art in snap.avro_artifacts:
            _safe_rel_path(art.rel_key, allow_equals=False)
            art_remote_key = f"{prefix}/{art.rel_key}"
            if art.remote_key is not None:
                _need(
                    art.remote_key == art_remote_key,
                    f"Iceberg Avro artifact remote_key {art.remote_key!r} differs from {art_remote_key!r}",
                )
            _need(art_remote_key not in used_remote_keys, f"Duplicate remote key {art_remote_key!r}")
            used_remote_keys.add(art_remote_key)
            all_remote_keys.append(art_remote_key)
            staged_iceberg_artifacts.append((
                {
                    "name": art.rel_key,
                    "content_type": AVRO_CONTENT_TYPE,
                    "size": len(art.data),
                    "sha256": art.sha256,
                    "blake3": blake3(art.data).hexdigest(),
                    "bytes": art.data,
                },
                art_remote_key,
            ))

    for table, members in rel_member_specs:
        is_live = table.source_mode == "live_external"
        cmd_members = []
        man_members = []
        for member, out, rel_key in members:
            is_external = (
                is_live
                or member.preserve_remote_key
                or member.external_url is not None
                or ("completion" not in out)
            )
            if not is_live:
                _need(
                    isinstance(out.get("sha256"), str) and bool(_HEX64.fullmatch(out["sha256"])),
                    f"Pinned member {member.output_name!r} requires 64-hex lowercase sha256",
                )
                _need(
                    isinstance(out.get("size"), int) and not isinstance(out.get("size"), bool) and out["size"] > 0,
                    f"Pinned member {member.output_name!r} requires positive integer size",
                )
                _need(
                    isinstance(out.get("rows"), int) and not isinstance(out.get("rows"), bool) and out["rows"] >= 0,
                    f"Pinned member {member.output_name!r} requires non-negative integer rows",
                )
            remote_key = rel_key if member.preserve_remote_key else f"{prefix}/{rel_key}"
            _need(remote_key not in used_remote_keys, f"Duplicate remote key {remote_key!r}")
            used_remote_keys.add(remote_key)
            all_remote_keys.append(remote_key)
            if is_external:
                external_member_keys.append(remote_key)
            obj_ref = out.get("completion")
            blake3_digest = obj_ref["digest"] if isinstance(obj_ref, Mapping) else out.get("blake3")
            pinned_tag = out.get("etag") if is_external and not is_live else None
            if isinstance(obj_ref, Mapping) and not is_external:
                cmd_members.append({
                    "output_name": member.output_name,
                    "partition_values": dict(member.partition_values),
                    "object": deepcopy(obj_ref),
                    "remote_key": remote_key,
                    "sha256": out["sha256"],
                    "blake3": blake3_digest,
                    "md5": out["md5"],
                    "rows": out["rows"],
                    "size": out["size"],
                    "content_type": member.content_type,
                })
            else:
                cmd_members.append({
                    "output_name": member.output_name,
                    "partition_values": dict(member.partition_values),
                    "remote_key": remote_key,
                    **({"url": member.external_url} if member.external_url else {}),
                    "external": True,
                    **({"etag": pinned_tag} if pinned_tag is not None else {}),
                    **({"sha256": out["sha256"]} if out.get("sha256") is not None else {}),
                    **({"blake3": blake3_digest} if blake3_digest else {}),
                    **({"md5": out["md5"]} if out.get("md5") else {}),
                    **({"footer_sha256": member.footer_sha256} if member.footer_sha256 else {}),
                    **({"rows": out["rows"]} if out.get("rows") is not None else {}),
                    **({"size": out["size"]} if out.get("size") is not None else {}),
                    "content_type": member.content_type,
                })
            man_members.append({
                "output_name": member.output_name,
                "partition_values": dict(member.partition_values),
                "remote_key": remote_key,
                **({"url": member.external_url} if member.external_url else {}),
                **({"external": True} if is_external else {}),
                **({"etag": pinned_tag} if pinned_tag is not None else {}),
                **({"sha256": out["sha256"]} if out.get("sha256") is not None else {}),
                **({"blake3": blake3_digest} if blake3_digest else {}),
                **({"md5": out["md5"]} if out.get("md5") else {}),
                **({"footer_sha256": member.footer_sha256} if member.footer_sha256 else {}),
                **({"rows": out["rows"]} if out.get("rows") is not None else {}),
                **({"size": out["size"]} if out.get("size") is not None else {}),
            })
        tbl_snap_dict = None
        if table.iceberg_snapshot is not None:
            rk = snap_remote_keys_by_loc.get(table.iceberg_snapshot.metadata_location)
            tbl_snap_dict = table.iceberg_snapshot.to_manifest_dict(remote_key=rk)
        if cmd_members:
            logical_tables_cmd.append({
                "table_name": table.table_name,
                "partition_keys": list(table.partition_keys),
                **({"source_mode": table.source_mode} if is_live else {}),
                "members": cmd_members,
                **({"iceberg_snapshot": tbl_snap_dict} if tbl_snap_dict else {}),
            })
        manifest_tables.append({
            "table_name": table.table_name,
            "partition_keys": list(table.partition_keys),
            **({"source_mode": table.source_mode} if is_live else {}),
            "members": man_members,
            **({"iceberg_snapshot": tbl_snap_dict} if tbl_snap_dict else {}),
        })

    catalog_dicts = list(staged_iceberg_artifacts)
    manifest_catalog_pins = [
        {
            "name": art_dict["name"],
            "remote_key": r_key,
            "sha256": art_dict["sha256"],
            "blake3": art_dict["blake3"],
            "size": art_dict["size"],
        }
        for art_dict, r_key in staged_iceberg_artifacts
    ]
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

    manifest_iceberg_snaps = [
        s.to_manifest_dict(remote_key=snap_remote_keys_by_loc.get(s.metadata_location))
        for s in collected_snapshots
    ]
    manifest_doc = {
        "schema_version": POINTER_SCHEMA_VERSION,
        "release_id": release_id,
        "dataset": job_inputs["dataset"],
        "operation": operation,
        "epoch": epoch,
        "selection_revision": selection_rev,
        "catalog_artifacts": manifest_catalog_pins,
        "logical_tables": manifest_tables,
        **({"iceberg_snapshots": manifest_iceberg_snaps} if manifest_iceberg_snaps else {}),
    }
    manifest_bytes = _canonical_json_bytes(manifest_doc)
    manifest_sha = sha256(manifest_bytes).hexdigest()
    manifest_b3 = blake3(manifest_bytes).hexdigest()
    manifest_remote_key = f"{prefix}/catalog/release.manifest.json"
    _need(manifest_remote_key not in used_remote_keys,
          "Frozen catalog artifacts cannot already contain release.manifest.json")

    if federation_url is not None:
        _need(compact_pointer, "Federation links require a compact catalog pointer")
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
            **({"federation": federation_link(federation_url)} if federation_url is not None else {}),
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
            **({"iceberg_snapshots": manifest_iceberg_snaps} if manifest_iceberg_snaps else {}),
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
        external_member_keys=tuple(external_member_keys),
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
        if isinstance(plan, RemotePublicationPlan):
            if plan.external_member_keys:
                raise CatalogError(
                    "CATALOG-EXTERNAL-PUBLISHER",
                    "RemotePublisher cannot publish plans referencing external Parquet objects",
                )
            cmd = plan.publish_command
        else:
            cmd = plan
        if any(
            m.get("external")
            for t in (cmd.get("logical_tables") or ())
            for m in (t.get("members") or ())
        ):
            raise CatalogError(
                "CATALOG-EXTERNAL-PUBLISHER",
                "RemotePublisher refuses commands containing external Parquet members",
            )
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


def _validate_max_workers(max_workers: int) -> int:
    if not isinstance(max_workers, int) or isinstance(max_workers, bool) or max_workers < 1:
        raise ValueError(f"max_workers must be a positive integer >= 1, got {max_workers!r}")
    return max_workers


def _callable_is_thread_safe(obj: Any) -> bool:
    return bool(
        getattr(obj, "thread_safe", False)
        or getattr(getattr(obj, "__self__", None), "thread_safe", False)
    )


def _run_ordered_member_tasks(
    tasks: Sequence[Any],
    worker_fn: Callable[[Any], Any],
    *,
    max_workers: int,
) -> list[Any]:
    """Run per-member tasks preserving original order and failing deterministically on the earliest failure."""
    if not tasks:
        return []
    eff_workers = min(max_workers, len(tasks))
    if eff_workers <= 1:
        return [worker_fn(task) for task in tasks]
    with ThreadPoolExecutor(max_workers=eff_workers) as executor:
        futures = [executor.submit(worker_fn, task) for task in tasks]
        try:
            return [fut.result() for fut in futures]
        except BaseException:
            for fut in futures:
                fut.cancel()
            raise


def _probe_http_range_parquet_member(
    member_url: str,
    member: Mapping[str, Any],
    *,
    table_name: str,
    is_live: bool,
    timeout: float,
    allow_insecure_http: bool,
    user_agent: str,
    pq_module: Any,
    compute_footer_fn: Any,
    include_verified_entry: bool,
) -> tuple[Any, int, dict[str, Any] | None]:
    from .catalog_access import _HttpRangeParquetFile

    reader = _HttpRangeParquetFile(
        member_url,
        expected_byte_size=None if is_live else member["size"],
        expected_sha256=None if is_live else member.get("sha256"),
        expected_etag=None if is_live else member.get("etag"),
        timeout=timeout,
        allow_insecure_http=allow_insecure_http,
        user_agent=user_agent,
    )
    footer_sha = compute_footer_fn(reader, reader.size)
    if not is_live and member.get("footer_sha256") is not None and footer_sha != member["footer_sha256"]:
        raise CatalogError(
            "CATALOG-REMOTE-INTEGRITY",
            f"Remote Parquet member {member['remote_key']} footer SHA-256 {footer_sha} "
            f"disagrees with expected {member['footer_sha256']}",
        )
    reader.seek(0)
    try:
        arrow_schema = pq_module.ParquetFile(reader).schema_arrow
    except CatalogError:
        raise
    except Exception as exc:
        raise _schema_error(
            f"Could not read remote Parquet schema for {member['remote_key']!r} via Range read: {exc}"
        ) from exc
    verified_entry = None
    if include_verified_entry:
        verified_entry = {
            "table_name": table_name,
            "output_name": member["output_name"],
            "partition_values": dict(member["partition_values"]),
            "remote_key": member["remote_key"],
            "size": reader.size,
            **({"sha256": member["sha256"]} if member.get("sha256") is not None else {}),
            "footer_sha256": footer_sha,
            **({"rows": member["rows"]} if member.get("rows") is not None else {}),
            "verification": "range",
            **({"source_mode": "live_external"} if is_live else {}),
            **({"etag": reader.head_etag} if is_live or member.get("etag") is not None else {}),
        }
    return arrow_schema, reader.bytes_fetched, verified_entry


def _detect_live_external_tables(
    manifest_doc: Mapping[str, Any],
    catalog_doc: Mapping[str, Any],
    *,
    pub_base: str,
) -> tuple[set[str], set[str], set[str]]:
    ver_dataset_by_id = {
        v["id"]: v.get("dataset")
        for v in catalog_doc.get("versions", ())
        if isinstance(v, Mapping) and isinstance(v.get("id"), str)
    }
    live_datasets: set[str] = set()
    live_urls: set[str] = set()
    for rep in catalog_doc.get("representations", ()):
        if not isinstance(rep, Mapping):
            continue
        rep_mode = rep.get("sourceMode", "pinned")
        if rep_mode not in _SOURCE_MODES:
            raise ValueError(f"Unsupported representation sourceMode {rep_mode!r}")
        if rep_mode != "live_external":
            continue
        ds_alias = ver_dataset_by_id.get(rep.get("version", ""))
        if isinstance(ds_alias, str) and ds_alias:
            live_datasets.add(ds_alias)
        if isinstance(rep.get("location"), str) and rep["location"]:
            live_urls.add(rep["location"])
        for rm in rep.get("members") or ():
            if isinstance(rm, Mapping) and isinstance(rm.get("path"), str) and rm["path"]:
                live_urls.add(rm["path"])

    live_tables: set[str] = set()
    for tbl in manifest_doc.get("logical_tables", ()):
        if not isinstance(tbl, Mapping):
            continue
        tname = tbl.get("table_name")
        tmode = tbl.get("source_mode", "pinned")
        if tmode not in _SOURCE_MODES:
            raise ValueError(f"Unsupported logical table source_mode {tmode!r} for {tname!r}")
        is_live = tmode == "live_external"
        if not is_live and isinstance(tname, str) and tname:
            try:
                if _normalize_dataset_alias(tname) in live_datasets:
                    is_live = True
            except CatalogError:
                pass
        if not is_live:
            for mem in tbl.get("members", ()):
                m_url = mem.get("url")
                if isinstance(m_url, str) and m_url in live_urls:
                    is_live = True
                    break
                rk = mem.get("remote_key")
                if isinstance(rk, str) and pub_base and f"{pub_base}/{rk.lstrip('/')}" in live_urls:
                    is_live = True
                    break
        if is_live and isinstance(tname, str):
            live_tables.add(tname)
    return live_tables, live_datasets, live_urls


def verify_http_consumer_readback(
    fetch_object,
    destination,
    *,
    expected_etag=None,
    expected_release_id=None,
    expected_lock_sha256=None,
    verify_member_bytes=False,
    staged_pointer_bytes=None,
    allow_insecure_http=False,
    declared_schemas: Mapping[str, Any] | None = None,
    schema_check_order: bool = True,
    schema_check_nullability: bool = False,
    schema_readback_mode: str = "auto",
    user_agent: str | None = None,
    timeout: float = 15.0,
    verify_member_head: bool = True,
    max_workers: int = 8,
):
    """Independently read and verify the live (or staged) pointer, frozen catalog, lock, and Parquet members."""
    _validate_max_workers(max_workers)
    if schema_readback_mode not in {"auto", "full", "range"}:
        raise ValueError(
            f"schema_readback_mode must be 'auto', 'full', or 'range', got {schema_readback_mode!r}"
        )
    if declared_schemas is not None and not verify_member_bytes and schema_readback_mode == "full":
        raise ValueError("verify_member_bytes=True is required when schema_readback_mode='full'")
    eff_schema_mode: str | None = None
    if declared_schemas is not None:
        if schema_readback_mode == "auto":
            eff_schema_mode = "full" if verify_member_bytes else "range"
        else:
            eff_schema_mode = schema_readback_mode
    eff_user_agent = (
        (user_agent or "").strip()
        or getattr(fetch_object, "user_agent", None)
        or DEFAULT_HTTP_USER_AGENT
    )

    pointer_key = destination.pointer_key if isinstance(destination, RemoteDestination) else destination["pointer_key"]
    pub_base = (
        (
            destination.properties.get("public_base_url")
            if isinstance(destination, RemoteDestination)
            else (destination.get("properties") or {}).get("public_base_url")
        )
        or ""
    ).rstrip("/")
    if staged_pointer_bytes is not None:
        ptr_bytes = bytes(staged_pointer_bytes)
        live_etag = None
        total_bytes_read = 0
    else:
        ptr_bytes, live_etag = fetch_object(pointer_key)
        total_bytes_read = len(ptr_bytes)
    if expected_etag is not None and not _strong_etags_match(live_etag, expected_etag):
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
        total_bytes_read += len(man_bytes)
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
        total_bytes_read += len(raw)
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

    live_tables, live_datasets, live_urls = _detect_live_external_tables(
        manifest_doc,
        catalog_doc,
        pub_base=pub_base,
    )
    if verify_member_bytes and (live_tables or live_datasets or live_urls):
        raise ValueError(
            "verify_member_bytes=True is not supported for live_external representations; "
            "use verify_member_bytes=False or schema_readback_mode='range'"
        )

    verified_members = []
    member_bytes_by_table: dict[str, list[bytes]] = {}
    member_schemas_by_table: dict[str, list[Any]] = {}
    has_iceberg_only = False
    if verify_member_bytes:
        byte_tasks: list[tuple[str, Mapping[str, Any], str, str, bool]] = []
        fetch_url_fn = getattr(fetch_object, "fetch_url", None)
        for table in manifest_doc.get("logical_tables", ()):
            members = table.get("members", ())
            if not members:
                has_iceberg_only = True
                continue
            if eff_schema_mode == "full":
                member_bytes_by_table.setdefault(table["table_name"], [])
            for member in members:
                m_url = member.get("url")
                if isinstance(m_url, str) and m_url:
                    _validate_external_http_url(m_url, allow_insecure_http=allow_insecure_http)
                    if pub_base and m_url.startswith(pub_base + "/"):
                        mode = "fetch_key"
                        target = m_url[len(pub_base) + 1 :]
                        calls_custom = not _callable_is_thread_safe(fetch_object)
                    elif fetch_url_fn is not None:
                        mode = "fetch_url"
                        target = m_url
                        calls_custom = not (_callable_is_thread_safe(fetch_url_fn) or _callable_is_thread_safe(fetch_object))
                    else:
                        mode = "http_get"
                        target = m_url
                        calls_custom = False
                else:
                    mode = "fetch_key"
                    target = member["remote_key"]
                    calls_custom = not _callable_is_thread_safe(fetch_object)
                byte_tasks.append((table["table_name"], member, mode, target, calls_custom))

        def _verify_bytes_task(task: tuple[str, Mapping[str, Any], str, str, bool]) -> tuple[str, bytes | None, int, dict[str, Any]]:
            table_name, member, mode, target, _ = task
            if mode == "fetch_key":
                raw, etag = fetch_object(target)
            elif mode == "fetch_url":
                raw, etag = fetch_url_fn(target)
            else:
                raw, etag = _no_redirect_http_get(
                    target,
                    allow_insecure_http=allow_insecure_http,
                    timeout=timeout,
                    user_agent=eff_user_agent,
                )
            if member.get("etag") is not None and not _strong_etags_match(etag, member["etag"]):
                raise CatalogError("CATALOG-REMOTE-INTEGRITY",
                                   f"Remote Parquet member {member['remote_key']} GET ETag differs from pinned ETag")
            if (len(raw) != member["size"]
                    or sha256(raw).hexdigest() != member["sha256"]
                    or (member.get("blake3") is not None and blake3(raw).hexdigest() != member["blake3"])
                    or (member.get("md5") is not None and md5(raw).hexdigest() != member["md5"])):
                raise ValueError(f"Remote Parquet member {member['remote_key']} failed digest verification")
            payload = bytes(raw) if eff_schema_mode == "full" else None
            verified_entry = {
                "table_name": table_name,
                "output_name": member["output_name"],
                "partition_values": dict(member["partition_values"]),
                "remote_key": member["remote_key"],
                "size": len(raw),
                "sha256": member["sha256"],
                "rows": member["rows"],
            }
            return table_name, payload, len(raw), verified_entry

        bytes_workers = max_workers if not any(t[4] for t in byte_tasks) else 1
        for table_name, payload, byte_len, verified_entry in _run_ordered_member_tasks(
            byte_tasks, _verify_bytes_task, max_workers=bytes_workers
        ):
            total_bytes_read += byte_len
            if payload is not None:
                member_bytes_by_table[table_name].append(payload)
            verified_members.append(verified_entry)

    if eff_schema_mode == "range":
        import pyarrow.parquet as pq

        from .catalog_query import compute_parquet_footer_sha256

        range_tasks: list[tuple[str, Mapping[str, Any], str, bool]] = []
        for table in manifest_doc.get("logical_tables", ()):
            members = table.get("members", ())
            if not members:
                has_iceberg_only = True
                continue
            is_live = table["table_name"] in live_tables
            member_schemas_by_table.setdefault(table["table_name"], [])
            for member in members:
                m_url = member.get("url")
                if isinstance(m_url, str) and m_url:
                    member_url = _validate_external_http_url(m_url, allow_insecure_http=allow_insecure_http)
                elif pub_base:
                    rel_key = member["remote_key"].lstrip("/")
                    _safe_rel_path(rel_key, allow_equals=True)
                    member_url = _validate_external_http_url(
                        f"{pub_base}/{rel_key}",
                        allow_insecure_http=allow_insecure_http,
                    )
                else:
                    raise ValueError(
                        "Range-based schema verification requires member url or destination "
                        f"public_base_url for {member['remote_key']!r}"
                    )
                range_tasks.append((table["table_name"], member, member_url, is_live))

        def _verify_range_task(task: tuple[str, Mapping[str, Any], str, bool]) -> tuple[str, Any, int, dict[str, Any] | None]:
            table_name, member, member_url, is_live = task
            arrow_schema, bytes_fetched, verified_entry = _probe_http_range_parquet_member(
                member_url,
                member,
                table_name=table_name,
                is_live=is_live,
                timeout=timeout,
                allow_insecure_http=allow_insecure_http,
                user_agent=eff_user_agent,
                pq_module=pq,
                compute_footer_fn=compute_parquet_footer_sha256,
                include_verified_entry=not verify_member_bytes,
            )
            return table_name, arrow_schema, bytes_fetched, verified_entry

        for table_name, arrow_schema, bytes_fetched, verified_entry in _run_ordered_member_tasks(
            range_tasks, _verify_range_task, max_workers=max_workers
        ):
            total_bytes_read += bytes_fetched
            member_schemas_by_table[table_name].append(arrow_schema)
            if verified_entry is not None:
                verified_members.append(verified_entry)

    if not verify_member_bytes and eff_schema_mode is None and verify_member_head:
        head_obj_fn = getattr(fetch_object, "head_object", None)
        if head_obj_fn is None and isinstance(getattr(fetch_object, "__self__", None), DryRunObjectStore):
            head_obj_fn = fetch_object.__self__.head_object
        head_url_fn = getattr(fetch_object, "head_url", None)

        head_tasks: list[tuple[str, Mapping[str, Any], str, str | None, bool, bool]] = []
        for table in manifest_doc.get("logical_tables", ()):
            members = table.get("members", ())
            if not members:
                has_iceberg_only = True
                continue
            is_live = table["table_name"] in live_tables
            for member in members:
                m_url = member.get("url")
                if is_live:
                    if isinstance(m_url, str) and m_url:
                        mode = "live_http_range"
                        target = _validate_external_http_url(m_url, allow_insecure_http=allow_insecure_http)
                        calls_custom = False
                    elif pub_base:
                        rel_key = member["remote_key"].lstrip("/")
                        _safe_rel_path(rel_key, allow_equals=True)
                        mode = "live_http_range"
                        target = _validate_external_http_url(
                            f"{pub_base}/{rel_key}",
                            allow_insecure_http=allow_insecure_http,
                        )
                        calls_custom = False
                    elif head_obj_fn is not None:
                        mode = "live_storage_range"
                        target = member["remote_key"]
                        calls_custom = not (_callable_is_thread_safe(head_obj_fn) or _callable_is_thread_safe(fetch_object))
                    else:
                        raise CatalogError(
                            "CATALOG-REMOTE-INCOMPLETE",
                            f"Live external member {member['remote_key']!r} requires HTTP URL or storage backend for verification",
                        )
                elif isinstance(m_url, str) and m_url:
                    _validate_external_http_url(m_url, allow_insecure_http=allow_insecure_http)
                    if pub_base and m_url.startswith(pub_base + "/") and head_obj_fn is not None:
                        mode = "head_obj"
                        target = m_url[len(pub_base) + 1 :]
                        calls_custom = not (_callable_is_thread_safe(head_obj_fn) or _callable_is_thread_safe(fetch_object))
                    elif head_url_fn is not None:
                        mode = "head_url"
                        target = m_url
                        calls_custom = not (_callable_is_thread_safe(head_url_fn) or _callable_is_thread_safe(fetch_object))
                    else:
                        mode = "http_head"
                        target = m_url
                        calls_custom = False
                elif pub_base:
                    if head_obj_fn is not None:
                        mode = "head_obj"
                        target = member["remote_key"]
                        calls_custom = not (_callable_is_thread_safe(head_obj_fn) or _callable_is_thread_safe(fetch_object))
                    else:
                        rel_key = member["remote_key"].lstrip("/")
                        _safe_rel_path(rel_key, allow_equals=True)
                        member_url = _validate_external_http_url(
                            f"{pub_base}/{rel_key}",
                            allow_insecure_http=allow_insecure_http,
                        )
                        mode = "http_head"
                        target = member_url
                        calls_custom = False
                elif head_obj_fn is not None:
                    mode = "head_obj"
                    target = member["remote_key"]
                    calls_custom = not (_callable_is_thread_safe(head_obj_fn) or _callable_is_thread_safe(fetch_object))
                else:
                    mode = "manifest"
                    target = None
                    calls_custom = False
                head_tasks.append((table["table_name"], member, mode, target, calls_custom, is_live))

        def _verify_head_task(task: tuple[str, Mapping[str, Any], str, str | None, bool, bool]) -> tuple[int, dict[str, Any]]:
            table_name, member, mode, target, _, is_live = task
            if mode == "live_http_range":
                import pyarrow.parquet as pq
                from .catalog_query import compute_parquet_footer_sha256

                _, bytes_fetched, verified_entry = _probe_http_range_parquet_member(
                    target,  # type: ignore[arg-type]
                    member,
                    table_name=table_name,
                    is_live=True,
                    timeout=timeout,
                    allow_insecure_http=allow_insecure_http,
                    user_agent=eff_user_agent,
                    pq_module=pq,
                    compute_footer_fn=compute_parquet_footer_sha256,
                    include_verified_entry=True,
                )
                return bytes_fetched, verified_entry  # type: ignore[return-value]

            if mode == "live_storage_range":
                import pyarrow as pa
                import pyarrow.parquet as pq
                from .catalog_query import compute_parquet_footer_sha256

                head = head_obj_fn(target)
                raw_size = head.get("size")
                if not isinstance(raw_size, int) or isinstance(raw_size, bool) or raw_size < 12:
                    raise CatalogError(
                        "CATALOG-REMOTE-INTEGRITY",
                        f"Live external Parquet member {member['remote_key']} HEAD missing valid Content-Length",
                    )
                storage_obj = getattr(head_obj_fn, "__self__", None)
                if storage_obj is not None and hasattr(storage_obj, "get_bytes"):
                    reader = _ObjectStorageRangeFile(storage_obj, target, expected_size=None)  # type: ignore[arg-type]
                    footer_sha = compute_parquet_footer_sha256(reader, reader.size)
                    reader.seek(0)
                    pq.ParquetFile(reader).schema_arrow
                    obs_size = reader.size
                    bytes_fetched = sum(len(sp[2]) for sp in reader._spans)
                else:
                    raw_bytes, _ = fetch_object(target)
                    buf = pa.BufferReader(raw_bytes)
                    footer_sha = compute_parquet_footer_sha256(buf, len(raw_bytes))
                    buf.seek(0)
                    pq.ParquetFile(buf).schema_arrow
                    obs_size = len(raw_bytes)
                    bytes_fetched = len(raw_bytes)
                raw_etag = head.get("etag")
                head_etag = raw_etag.strip() if isinstance(raw_etag, str) and raw_etag.strip() else None
                return bytes_fetched, {
                    "table_name": table_name,
                    "output_name": member["output_name"],
                    "partition_values": dict(member["partition_values"]),
                    "remote_key": member["remote_key"],
                    "size": obs_size,
                    **({"sha256": member["sha256"]} if member.get("sha256") is not None else {}),
                    "footer_sha256": footer_sha,
                    **({"rows": member["rows"]} if member.get("rows") is not None else {}),
                    "verification": "range",
                    "source_mode": "live_external",
                    **({"etag": head_etag} if head_etag is not None else {}),
                }

            head: dict[str, Any] | None = None
            verification = "head"
            if mode == "head_obj":
                head = head_obj_fn(target)
            elif mode == "head_url":
                head = head_url_fn(target)
            elif mode == "http_head":
                head = _no_redirect_http_head(
                    target,  # type: ignore[arg-type]
                    allow_insecure_http=allow_insecure_http,
                    timeout=timeout,
                    user_agent=eff_user_agent,
                )
            else:
                verification = "manifest"

            head_size: int | None = None
            head_etag: str | None = None
            if head is not None:
                raw_size = head.get("size")
                if raw_size is None:
                    raise CatalogError(
                        "CATALOG-REMOTE-INTEGRITY",
                        f"Remote Parquet member {member['remote_key']} HEAD response missing Content-Length",
                    )
                if not isinstance(raw_size, int) or isinstance(raw_size, bool) or raw_size != member["size"]:
                    raise CatalogError(
                        "CATALOG-REMOTE-INTEGRITY",
                        f"Remote Parquet member {member['remote_key']} HEAD Content-Length ({raw_size}) "
                        f"disagrees with expected {member['size']}",
                    )
                head_size = raw_size
                raw_etag = head.get("etag")
                if isinstance(raw_etag, str) and raw_etag.strip():
                    head_etag = raw_etag.strip()
                expected_member_etag = member.get("etag")
                if expected_member_etag is not None:
                    if not _strong_etags_match(head_etag, expected_member_etag):
                        raise CatalogError(
                            "CATALOG-REMOTE-INTEGRITY",
                            f"Remote Parquet member {member['remote_key']} HEAD ETag {head_etag!r} "
                            f"disagrees with expected strong ETag {expected_member_etag!r}",
                        )

            return 0, {
                "table_name": table_name,
                "output_name": member["output_name"],
                "partition_values": dict(member["partition_values"]),
                "remote_key": member["remote_key"],
                "size": head_size if head_size is not None else member["size"],
                "sha256": member["sha256"],
                "rows": member["rows"],
                "verification": verification,
                **({"etag": head_etag} if head_etag is not None else {}),
            }

        head_workers = max_workers if not any(t[4] for t in head_tasks) else 1
        for bytes_fetched, verified_entry in _run_ordered_member_tasks(
            head_tasks, _verify_head_task, max_workers=head_workers
        ):
            total_bytes_read += bytes_fetched
            verified_members.append(verified_entry)

    verified_schemas = None
    if declared_schemas is not None:
        verified_schemas = verify_parquet_schema_parity(
            declared_schemas,
            member_schemas_by_table if eff_schema_mode == "range" else member_bytes_by_table,
            check_order=schema_check_order,
            check_nullability=schema_check_nullability,
            allow_subset_tables=has_iceberg_only,
            partition_keys_by_table=_partition_keys_by_table_from_dicts(
                manifest_doc.get("logical_tables", ())
            ),
        )

    catalog_entries_by_remote_key: dict[str, tuple[Mapping[str, Any], bytes]] = {}
    for entry in manifest_doc.get("catalog_artifacts", ()):
        rkey = entry.get("remote_key")
        name = entry.get("name")
        if isinstance(rkey, str) and isinstance(name, str) and name in catalog_bytes_by_name:
            catalog_entries_by_remote_key[rkey] = (entry, catalog_bytes_by_name[name])

    def _find_staged_avro(uri: str) -> tuple[Mapping[str, Any], bytes] | None:
        if not isinstance(uri, str) or not uri:
            return None
        if uri.startswith(("http://", "https://")):
            if not pub_base or not uri.startswith(pub_base + "/"):
                return None
            cand_key = uri[len(pub_base) + 1 :]
            hit = catalog_entries_by_remote_key.get(cand_key)
            if hit is not None and str(hit[0].get("name", "")).endswith(".avro"):
                return hit
            return None
        for rkey, pair in catalog_entries_by_remote_key.items():
            entry, _ = pair
            if str(entry.get("name", "")).endswith(".avro") and (
                uri == rkey or uri.endswith("/" + rkey.lstrip("/"))
            ):
                return pair
        return None

    verified_iceberg_snapshots = []
    verified_iceberg_by_loc: dict[str, Mapping[str, Any]] = {}
    for snap in manifest_doc.get("iceberg_snapshots", ()):
        meta_loc = snap.get("metadata_location")
        remote_key = snap.get("remote_key")
        is_http_meta = isinstance(meta_loc, str) and meta_loc.startswith(("http://", "https://"))
        raw_meta: bytes | None = None
        meta_label = meta_loc or remote_key or "<unknown>"

        if is_http_meta:
            _validate_external_http_url(meta_loc, allow_insecure_http=allow_insecure_http)
            if remote_key and pub_base:
                expected_meta_url = f"{pub_base}/{remote_key.lstrip('/')}"
                if meta_loc != expected_meta_url:
                    raise ValueError(
                        f"Remote Iceberg metadata_location {meta_loc!r} disagrees with "
                        f"remote_key URL {expected_meta_url!r}"
                    )
            if pub_base and meta_loc.startswith(pub_base + "/"):
                meta_rel_key = meta_loc[len(pub_base) + 1 :]
                raw_meta = next(
                    (raw for name, raw in catalog_bytes_by_name.items()
                     if any(e.get("name") == name and e.get("remote_key") == meta_rel_key
                            for e in manifest_doc.get("catalog_artifacts", ()))),
                    None,
                )
                if raw_meta is None:
                    fetched_meta, _ = fetch_object(meta_rel_key)
                    raw_meta = bytes(fetched_meta)
                    total_bytes_read += len(raw_meta)
            elif hasattr(fetch_object, "fetch_url"):
                fetched_meta, _ = fetch_object.fetch_url(meta_loc)
                raw_meta = bytes(fetched_meta)
                total_bytes_read += len(raw_meta)
            else:
                fetched_meta, _ = _no_redirect_http_get(
                    meta_loc,
                    allow_insecure_http=allow_insecure_http,
                    timeout=timeout,
                    user_agent=eff_user_agent,
                )
                raw_meta = bytes(fetched_meta)
                total_bytes_read += len(raw_meta)
        elif remote_key:
            raw_meta = next(
                (raw for name, raw in catalog_bytes_by_name.items()
                 if any(e.get("name") == name and e.get("remote_key") == remote_key
                        for e in manifest_doc.get("catalog_artifacts", ()))),
                None,
            )
            if raw_meta is None:
                fetched_meta, _ = fetch_object(remote_key)
                raw_meta = bytes(fetched_meta)
                total_bytes_read += len(raw_meta)

        snap_table_name = str(snap.get("table_name") or "<unknown>")
        if raw_meta is not None:
            if sha256(raw_meta).hexdigest() != snap["metadata_sha256"]:
                raise ValueError(f"Remote Iceberg metadata {meta_label} failed SHA-256 verification")
            inspected = inspect_iceberg_table_metadata(raw_meta)
            if (
                inspected["current_snapshot_id"] != snap["snapshot_id"]
                or inspected["current_schema_id"] != snap["schema_id"]
                or inspected["manifest_list"] != snap["manifest_list"]
            ):
                raise ValueError(f"Remote Iceberg metadata {meta_label} disagrees with pinned snapshot")
            meta_doc = parse_json(raw_meta)
            if (
                isinstance(meta_doc, Mapping)
                and isinstance(meta_doc.get("properties"), Mapping)
                and "schema.name-mapping.default" in meta_doc["properties"]
            ):
                active_schema = next(
                    (
                        s for s in (meta_doc.get("schemas") or ())
                        if isinstance(s, Mapping) and s.get("schema-id") == snap["schema_id"]
                    ),
                    None,
                )
                if active_schema is not None:
                    nm_violations = validate_iceberg_name_mapping(
                        meta_doc, active_schema, table_name=snap_table_name
                    )
                    if nm_violations:
                        raise ValueError(nm_violations[0])

        ml_uri = snap.get("manifest_list")
        staged_ml = _find_staged_avro(ml_uri) if isinstance(ml_uri, str) else None
        if (
            staged_ml is None
            and isinstance(ml_uri, str)
            and ml_uri.startswith(("http://", "https://"))
            and pub_base
            and not ml_uri.startswith(pub_base + "/")
            and any(
                str(e.get("name", "")).endswith(".avro") and ml_uri.endswith("/" + rk.lstrip("/"))
                for rk, (e, _) in catalog_entries_by_remote_key.items()
            )
        ):
            raise ValueError(
                f"Remote Iceberg manifest_list {ml_uri!r} uses foreign HTTP origin outside {pub_base!r}"
            )
        if staged_ml is not None:
            ml_art_entry, ml_bytes = staged_ml
            if sha256(ml_bytes).hexdigest() != ml_art_entry["sha256"]:
                raise ValueError(f"Remote Iceberg manifest_list {ml_uri!r} failed SHA-256 verification")
            ml_ocf = inspect_avro_ocf_header(ml_bytes)
            ml_violations = validate_iceberg_manifest_list_avro_schema(
                ml_ocf["schema"], table_name=snap_table_name
            )
            if ml_violations:
                raise ValueError(ml_violations[0])
            ml_snap_meta = ml_ocf["metadata"].get("snapshot-id")
            if isinstance(ml_snap_meta, str) and ml_snap_meta != str(snap["snapshot_id"]):
                raise ValueError(
                    f"Remote Iceberg manifest_list {ml_uri!r} header snapshot-id {ml_snap_meta!r} "
                    f"!= pinned snapshot_id {snap['snapshot_id']}"
                )
            ml_entries = decode_iceberg_manifest_list(ml_bytes)
            if not ml_entries:
                raise ValueError(f"Remote Iceberg manifest_list {ml_uri!r} contains no manifest entries")
            for ml_rec in ml_entries:
                man_uri = ml_rec["manifest_path"]
                staged_man = _find_staged_avro(man_uri)
                if staged_man is None:
                    raise ValueError(
                        f"Remote Iceberg manifest_list {ml_uri!r} references manifest_path {man_uri!r} "
                        "not staged in catalog_artifacts"
                    )
                man_art_entry, man_bytes = staged_man
                if sha256(man_bytes).hexdigest() != man_art_entry["sha256"]:
                    raise ValueError(f"Remote Iceberg manifest {man_uri!r} failed SHA-256 verification")
                if len(man_bytes) != ml_rec["manifest_length"]:
                    raise ValueError(
                        f"Remote Iceberg manifest {man_uri!r} byte length {len(man_bytes)} "
                        f"!= manifest_list manifest_length {ml_rec['manifest_length']}"
                    )
                man_ocf = inspect_avro_ocf_header(man_bytes)
                man_violations = validate_iceberg_manifest_avro_schema(
                    man_ocf["schema"], table_name=snap_table_name
                )
                if man_violations:
                    raise ValueError(man_violations[0])
                df_entries = decode_iceberg_manifest_data_files(man_bytes)
                if (
                    ml_rec["existing_files_count"] == 0
                    and ml_rec["deleted_files_count"] == 0
                    and len(df_entries) != ml_rec["added_files_count"]
                ):
                    raise ValueError(
                        f"Remote Iceberg manifest {man_uri!r} decoded {len(df_entries)} data file(s), "
                        f"manifest_list declared added_files_count={ml_rec['added_files_count']}"
                    )

        if isinstance(meta_loc, str):
            verified_iceberg_by_loc[meta_loc] = snap
        verified_iceberg_snapshots.append(dict(snap))

    for rep in catalog_doc.get("representations", ()):
        if not isinstance(rep, Mapping):
            continue
        cat_ice = rep.get("icebergSnapshot")
        if not isinstance(cat_ice, Mapping):
            continue
        cat_loc = cat_ice.get("metadataLocation")
        matched = verified_iceberg_by_loc.get(cat_loc) if isinstance(cat_loc, str) else None
        if matched is None:
            raise ValueError(
                f"Catalog representation icebergSnapshot metadataLocation {cat_loc!r} "
                "is missing from verified release manifest iceberg_snapshots"
            )
        if (
            cat_ice.get("metadataSha256") != matched.get("metadata_sha256")
            or cat_ice.get("snapshotId") != matched.get("snapshot_id")
            or cat_ice.get("schemaId") != matched.get("schema_id")
            or cat_ice.get("manifestList") != matched.get("manifest_list")
        ):
            raise ValueError(
                f"Catalog representation icebergSnapshot {cat_loc!r} disagrees with release manifest"
            )

    return {
        "release_id": live_release_id,
        "etag": live_etag,
        "catalog": catalog_doc,
        "report": report_doc,
        "lock": lock_info["lock"],
        "lock_sha256": lock_info["lock_sha256"],
        "manifest": manifest_doc,
        "verified_members": verified_members,
        "verified_iceberg_snapshots": verified_iceberg_snapshots,
        "catalog_artifacts": set(catalog_bytes_by_name),
        "public_bytes_read": total_bytes_read,
        **({"verified_schemas": verified_schemas} if verified_schemas is not None else {}),
    }


def odcs_to_iceberg_type(
    prop: Mapping[str, Any],
    *,
    default_integer: str = "int",
    _alloc_id: Any = None,
) -> str | dict[str, Any]:
    """Map an ODCS field definition property to an Apache Iceberg v2 primitive or nested type."""
    logical = str(prop.get("logicalType") or "string").lower()
    physical_raw = str(prop.get("physicalType") or "").strip()
    physical = physical_raw.upper()
    options = prop.get("logicalTypeOptions") or {}
    fmt = str(options.get("format") or "").lower()

    if logical == "integer":
        if "BIGINT" in physical or "INT64" in physical or physical in {"I64", "INT8"} or fmt == "i64":
            return "long"
        if (
            "INT32" in physical
            or physical in {"I32", "INT", "INTEGER", "INT4", "SMALLINT", "TINYINT", "I16", "I8"}
            or fmt in {"i32", "i16", "i8"}
        ):
            return "int"
        return default_integer
    if logical in {"number", "float", "double", "decimal"}:
        dec_match = re.fullmatch(r"(?:DECIMAL(?:128|256)?|NUMERIC)\(\s*(\d+)\s*,\s*(\d+)\s*\)", physical)
        if dec_match:
            return f"decimal({int(dec_match[1])}, {int(dec_match[2])})"
        if isinstance(options.get("precision"), int) and isinstance(options.get("scale"), int):
            return f"decimal({options['precision']}, {options['scale']})"
        if fmt == "f32" or physical in {"FLOAT", "FLOAT32", "REAL", "F32"}:
            return "float"
        return "double"
    if logical == "boolean":
        return "boolean"
    if logical == "date":
        return "date"
    if logical == "timestamp":
        return "timestamptz"
    if logical == "binary" or fmt == "binary" or physical in {"BINARY", "LARGE_BINARY", "BYTEA"} or physical.startswith("FIXED["):
        return "binary"
    if logical == "object":
        alloc = _alloc_id or (lambda _counter=[100]: (_counter.__setitem__(0, _counter[0] + 1) or _counter[0]))
        sub_fields = []
        for sub in prop.get("properties") or ():
            if not isinstance(sub, Mapping) or "name" not in sub:
                continue
            fid = alloc()
            sub_fields.append({
                "id": fid,
                "name": str(sub["name"]),
                "required": bool(sub.get("required", False)),
                "type": odcs_to_iceberg_type(sub, default_integer=default_integer, _alloc_id=alloc),
            })
        return {"type": "struct", "fields": sub_fields}
    if logical == "array" and isinstance(prop.get("items"), Mapping):
        alloc = _alloc_id or (lambda _counter=[100]: (_counter.__setitem__(0, _counter[0] + 1) or _counter[0]))
        elem_id = alloc()
        items = prop["items"]
        return {
            "type": "list",
            "element-id": elem_id,
            "element-required": bool(items.get("required", False)),
            "element": odcs_to_iceberg_type(items, default_integer=default_integer, _alloc_id=alloc),
        }
    return "string"


def synthesize_iceberg_v2_snapshot(
    *,
    table_name: str,
    properties: Sequence[Mapping[str, Any]],
    table_location: str,
    metadata_location: str,
    table_uuid: str,
    snapshot_id: int,
    timestamp_ms: int,
    manifest_list: str,
    partition_keys: Sequence[str] = (),
    summary: Mapping[str, str] | None = None,
    metadata_out_path: Path | None = None,
    remote_rel_key: str | None = None,
    include_bytes: bool = True,
    default_integer: str = "int",
    include_name_mapping: bool = True,
    properties_extra: Mapping[str, str] | None = None,
    data_files: Sequence[IcebergDataFileSpec] | None = None,
    manifest_url: str | None = None,
    manifest_rel_key: str | None = None,
    manifest_list_rel_key: str | None = None,
) -> IcebergTableSnapshotSpec:
    """Synthesize, validate, and optionally write an Apache Iceberg v2 table ``metadata.json`` snapshot."""
    next_id = [0]

    def _alloc_id() -> int:
        next_id[0] += 1
        return next_id[0]

    fields: list[dict[str, Any]] = []
    col_id_by_name: dict[str, int] = {}
    for prop in properties:
        col_name = str(prop["name"])
        fid = _alloc_id()
        col_id_by_name[col_name] = fid
        field_entry: dict[str, Any] = {
            "id": fid,
            "name": col_name,
            "required": bool(prop.get("required", False)),
            "type": odcs_to_iceberg_type(prop, default_integer=default_integer, _alloc_id=_alloc_id),
        }
        if prop.get("description"):
            field_entry["doc"] = str(prop["description"])
        fields.append(field_entry)

    real_partition_keys = [pkey for pkey in partition_keys if pkey in col_id_by_name]
    part_fields = [
        {
            "source-id": col_id_by_name[pkey],
            "field-id": 1000 + offset,
            "name": pkey,
            "transform": "identity",
        }
        for offset, pkey in enumerate(real_partition_keys)
    ]

    clean_location = table_location.rstrip("/")
    schema_doc = {
        "type": "struct",
        "schema-id": 0,
        "fields": fields,
    }
    iceberg_doc: dict[str, Any] = {
        "format-version": 2,
        "table-uuid": table_uuid,
        "location": clean_location,
        "last-sequence-number": 1,
        "last-updated-ms": timestamp_ms,
        "last-column-id": next_id[0],
        "current-schema-id": 0,
        "schemas": [schema_doc],
        "default-spec-id": 0,
        "partition-specs": [{"spec-id": 0, "fields": part_fields}],
        "last-partition-id": 999 + len(part_fields),
        "default-sort-order-id": 0,
        "sort-orders": [{"order-id": 0, "fields": []}],
        "current-snapshot-id": snapshot_id,
        "snapshots": [
            {
                "snapshot-id": snapshot_id,
                "sequence-number": 1,
                "timestamp-ms": timestamp_ms,
                "manifest-list": manifest_list,
                "summary": dict(summary) if summary is not None else {"operation": "append"},
                "schema-id": 0,
            }
        ],
    }

    table_props: dict[str, str] = {}
    if properties_extra is not None:
        _need(isinstance(properties_extra, Mapping), "Iceberg properties_extra must be a mapping")
        for k, v in properties_extra.items():
            _need(
                isinstance(k, str) and isinstance(v, str),
                f"Iceberg properties_extra must map str to str, got ({k!r}, {v!r})",
            )
            table_props[k] = v
    if include_name_mapping:
        table_props["schema.name-mapping.default"] = json_dumps(
            build_iceberg_name_mapping(schema_doc),
            sort_keys=True,
        )
    if table_props:
        iceberg_doc["properties"] = table_props

    avro_artifacts: tuple[IcebergAvroArtifact, ...] = ()
    if data_files is not None:
        _need(
            isinstance(manifest_url, str) and bool(manifest_url.strip()),
            "synthesize_iceberg_v2_snapshot requires manifest_url when data_files is provided",
        )
        _need(
            isinstance(manifest_rel_key, str) and bool(manifest_rel_key.strip()),
            "synthesize_iceberg_v2_snapshot requires manifest_rel_key when data_files is provided",
        )
        _need(
            isinstance(manifest_list_rel_key, str) and bool(manifest_list_rel_key.strip()),
            "synthesize_iceberg_v2_snapshot requires manifest_list_rel_key when data_files is provided",
        )
        _safe_rel_path(manifest_rel_key, allow_equals=False)
        _safe_rel_path(manifest_list_rel_key, allow_equals=False)
        manifest_bytes, manifest_list_bytes = build_iceberg_v2_manifest_and_list(
            iceberg_schema=schema_doc,
            snapshot_id=snapshot_id,
            manifest_url=manifest_url,
            data_files=data_files,
            partition_spec=part_fields,
            partition_spec_id=0,
            sequence_number=1,
        )
        avro_artifacts = (
            IcebergAvroArtifact(
                table_name=table_name,
                kind="manifest",
                rel_key=manifest_rel_key,
                url=manifest_url,
                data=manifest_bytes,
                sha256=sha256(manifest_bytes).hexdigest(),
            ),
            IcebergAvroArtifact(
                table_name=table_name,
                kind="manifest_list",
                rel_key=manifest_list_rel_key,
                url=manifest_list,
                data=manifest_list_bytes,
                sha256=sha256(manifest_list_bytes).hexdigest(),
            ),
        )

    raw_bytes = (json_dumps(iceberg_doc, sort_keys=True) + "\n").encode("utf-8")
    inspect_iceberg_table_metadata(raw_bytes)
    if metadata_out_path is not None:
        metadata_out_path.parent.mkdir(parents=True, exist_ok=True)
        metadata_out_path.write_bytes(raw_bytes)

    return IcebergTableSnapshotSpec.from_metadata(
        raw_bytes,
        metadata_location=metadata_location,
        table_name=table_name,
        include_bytes=include_bytes,
        remote_rel_key=remote_rel_key,
        avro_artifacts=avro_artifacts,
    )


class _ObjectStorageRangeFile(io.RawIOBase):
    """Seekable range-reader over an ``ObjectStoragePort`` for zero-copy Parquet footer reads."""

    def __init__(self, storage: Any, remote_key: str, *, expected_size: int | None = None,
                 expected_sha256: str | None = None, expected_etag: str | None = None):
        self.storage = storage
        self.remote_key = remote_key
        self.expected_sha256 = expected_sha256
        self._conditions = {}
        if expected_size is not None and expected_etag is None:
            _need(isinstance(expected_size, int) and not isinstance(expected_size, bool) and expected_size >= 12,
                  f"Invalid Parquet byte size for {remote_key!r}: {expected_size!r}")
            self.size = expected_size
        else:
            head = storage.head_object(remote_key)
            if expected_etag is not None:
                if not _strong_etags_match(head.get("etag"), expected_etag):
                    raise CatalogError("CATALOG-REMOTE-INTEGRITY",
                                       f"Remote Parquet object {remote_key!r} HEAD ETag differs from pinned ETag")
                self._conditions["if_match"] = head["etag"]
            size = head.get("size")
            _need(isinstance(size, int) and not isinstance(size, bool) and size >= 12,
                  f"Remote Parquet object {remote_key!r} missing valid byte size in HEAD response")
            _need(expected_size is None or expected_size == size, f"Remote Parquet size changed for {remote_key!r}")
            self.size = size
        self.pos = 0
        self._spans: list[tuple[int, int, bytes]] = []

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

    def _fetch_span(self, start: int, end_inclusive: int) -> bytes:
        data = self.storage.get_bytes(self.remote_key, byte_range=(start, end_inclusive), **self._conditions)
        if len(data) != end_inclusive - start + 1:
            raise CatalogError("CATALOG-REMOTE-INTEGRITY", f"Unexpected range length for {self.remote_key!r}")
        _cache_parquet_span(self._spans, start, data, size=self.size,
                            expected_sha256=self.expected_sha256, source=self.remote_key)
        return data

    def _read_interval(self, start: int, end_excl: int) -> bytes:
        if start >= end_excl:
            return b""
        for sp_start, sp_end, sp_buf in self._spans:
            if sp_start <= start and end_excl <= sp_end:
                return sp_buf[start - sp_start : end_excl - sp_start]
        fetched = self._fetch_span(start, end_excl - 1)
        return fetched[: end_excl - start]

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


def _extract_odcs_schema_object(
    odcs_contract_or_schema: Mapping[str, Any] | Path | str,
    *,
    table_name: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Load an ODCS v3.2.0 DataContract (if given) and select one target SchemaObject."""
    if isinstance(odcs_contract_or_schema, (Path, str)):
        doc = read_json(odcs_contract_or_schema).value
    elif isinstance(odcs_contract_or_schema, Mapping):
        doc = deepcopy(dict(odcs_contract_or_schema))
    else:
        raise CatalogError("CATALOG-SCHEMA-PARITY", "ODCS contract or schema must be a mapping or JSON path")

    if isinstance(doc, dict) and doc.get("kind") == "DataContract":
        api_ver = doc.get("apiVersion")
        _need(api_ver == "v3.2.0", f"External generation requires ODCS apiVersion 'v3.2.0', got {api_ver!r}")
        schemas = doc.get("schema")
        _need(isinstance(schemas, list) and bool(schemas), "ODCS DataContract requires a nonempty 'schema' list")
        if table_name is not None:
            matches = [s for s in schemas if isinstance(s, dict) and s.get("name") == table_name]
            if not matches and len(schemas) == 1:
                matches = [schemas[0]]
            _need(len(matches) == 1,
                  f"ODCS DataContract {doc.get('id', '')!r} does not uniquely identify schema object {table_name!r}")
            return deepcopy(matches[0]), doc
        _need(len(schemas) == 1, "ODCS DataContract contains multiple schema objects; supply table_name")
        return deepcopy(schemas[0]), doc

    _need(isinstance(doc, dict) and isinstance(doc.get("properties"), list),
          "Expected an ODCS v3.2.0 DataContract or SchemaObject with 'properties'")
    return doc, None


def _uses_managed_schema_v3(declaration: Mapping[str, Any]) -> bool:
    """Detect declarations authored using MANAGED_SCHEMA_V3 exact physicalType/logicalTypeOptions conventions."""
    v3_formats = {"i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64", "binary"}

    def _is_v3_node(node: Mapping[str, Any]) -> bool:
        phys = str(node.get("physicalType") or "").strip().lower()
        opts = node.get("logicalTypeOptions") if isinstance(node.get("logicalTypeOptions"), Mapping) else {}
        logical = str(node.get("logicalType") or "").lower()
        fmt = str(opts.get("format") or "").lower()
        if phys.startswith(("decimal128(", "decimal256(")) or fmt in v3_formats:
            return True
        if logical == "date" and opts.get("format") == "yyyy-MM-dd":
            return True
        if logical == "timestamp" and isinstance(opts.get("timezone"), bool):
            return True
        return False

    def _walk(node: Mapping[str, Any]) -> bool:
        for prop in node.get("properties") or ():
            if not isinstance(prop, Mapping):
                continue
            if _is_v3_node(prop) or _walk(prop):
                return True
        if isinstance(node.get("items"), Mapping):
            item = node["items"]
            if _is_v3_node(item) or _walk(item):
                return True
        return False

    return _walk(declaration)


def _normalize_arrow_type(dtype: Any, decl_node: Mapping[str, Any] | None, pa: Any) -> Any:
    """Opt-in normalization of equivalent external Arrow encodings without loosening actual semantic types."""
    while pa.types.is_dictionary(dtype):
        dtype = dtype.value_type
    if pa.types.is_timestamp(dtype):
        utc_zones = {"UTC", "Etc/UTC", "+00:00"}
        if dtype.tz in utc_zones:
            opts = decl_node.get("logicalTypeOptions") if isinstance(decl_node, Mapping) else None
            decl_tz = opts.get("defaultTimezone") if isinstance(opts, Mapping) else None
            target_tz = decl_tz if decl_tz in utc_zones else "UTC"
            if dtype.tz != target_tz:
                return pa.timestamp(dtype.unit, tz=target_tz)
        return dtype
    if pa.types.is_list(dtype) or pa.types.is_large_list(dtype):
        items_node = decl_node.get("items") if isinstance(decl_node, Mapping) else None
        vf = dtype.value_field
        new_name = (
            "element"
            if vf.name == "item" and isinstance(items_node, Mapping) and "name" not in items_node
            else vf.name
        )
        norm_child = _normalize_arrow_type(vf.type, items_node if isinstance(items_node, Mapping) else None, pa)
        new_vf = pa.field(new_name, norm_child, nullable=vf.nullable, metadata=vf.metadata)
        return pa.large_list(new_vf) if pa.types.is_large_list(dtype) else pa.list_(new_vf)
    if pa.types.is_struct(dtype):
        sub_decls = (
            {
                p["name"]: p
                for p in (decl_node.get("properties") or ())
                if isinstance(p, Mapping) and isinstance(p.get("name"), str)
            }
            if isinstance(decl_node, Mapping)
            else {}
        )
        return pa.struct([
            pa.field(
                f.name,
                _normalize_arrow_type(f.type, sub_decls.get(f.name), pa),
                nullable=f.nullable,
                metadata=f.metadata,
            )
            for f in dtype
        ])
    return dtype


def _normalize_arrow_schema(
    arrow_schema: Any,
    declaration: Mapping[str, Any],
    pa: Any,
    *,
    normalize_arrow_encodings: bool,
    check_column_order: bool,
) -> Any:
    """Apply explicit opt-in encoding normalization and/or root column reordering to an Arrow Schema."""
    fields = list(arrow_schema)
    decl_props = [
        p
        for p in (declaration.get("properties") or ())
        if isinstance(p, Mapping) and isinstance(p.get("name"), str)
    ]
    if normalize_arrow_encodings:
        decl_by_name = {p["name"]: p for p in decl_props}
        fields = [
            pa.field(
                f.name,
                _normalize_arrow_type(f.type, decl_by_name.get(f.name), pa),
                nullable=f.nullable,
                metadata=f.metadata,
            )
            for f in fields
        ]
    if not check_column_order:
        obs_names = [f.name for f in fields]
        decl_names = [p["name"] for p in decl_props]
        if (
            len(obs_names) == len(set(obs_names))
            and len(decl_names) == len(set(decl_names))
            and set(obs_names) == set(decl_names)
        ):
            by_name = {f.name: f for f in fields}
            fields = [by_name[name] for name in decl_names]
    return pa.schema(fields, metadata=arrow_schema.metadata)


def _schema_error(message: str) -> CatalogError:
    return CatalogError("CATALOG-PUBLICATION-SCHEMA", message)


def _validate_partition_keys_arg(
    partition_keys: Sequence[str], *, context: str = "partition_keys"
) -> tuple[str, ...]:
    if not partition_keys:
        return ()
    if isinstance(partition_keys, (str, bytes)):
        raise _schema_error(
            f"{context} must be a sequence of column names, not {type(partition_keys).__name__}"
        )
    keys: list[str] = []
    seen: set[str] = set()
    for raw in partition_keys:
        if not isinstance(raw, str) or not raw.strip():
            raise _schema_error(f"{context} entries must be non-empty strings, got {raw!r}")
        if raw in seen:
            raise _schema_error(f"Duplicate entry {raw!r} in {context}")
        seen.add(raw)
        keys.append(raw)
    return tuple(keys)


def _inject_missing_hive_partition_fields(
    actual_schema: Any,
    declared_specs: Sequence[tuple[str, bool]],
    partition_keys: Sequence[str],
    pa: Any,
    *,
    context: str = "partition_keys",
) -> Any:
    """Synthesize omitted string Hive partition columns at declared positions in an Arrow schema."""
    validated = _validate_partition_keys_arg(partition_keys, context=context)
    if not validated:
        return actual_schema
    pkey_set = set(validated)
    existing = set(actual_schema.names)
    fields = list(actual_schema)
    for idx, (name, nullable) in enumerate(declared_specs):
        if name in pkey_set and name not in existing:
            fields.insert(idx, pa.field(name, pa.string(), nullable=nullable))
            existing.add(name)
    return pa.schema(fields, metadata=actual_schema.metadata)


def _inject_missing_hive_partition_fields_for_declaration(
    arrow_schema: Any,
    declaration: Mapping[str, Any],
    partition_keys: Sequence[str],
    pa: Any,
) -> Any:
    decl_specs = [
        (prop["name"], not bool(prop.get("required", False)))
        for prop in (declaration.get("properties") or ())
        if isinstance(prop, Mapping) and isinstance(prop.get("name"), str)
    ]
    return _inject_missing_hive_partition_fields(arrow_schema, decl_specs, partition_keys, pa)


def _inject_missing_hive_partition_fields_for_schema(
    actual_schema: Any,
    expected_schema: Any,
    partition_keys: Sequence[str],
    pa: Any,
    *,
    context: str = "partition_keys",
) -> Any:
    exp_specs = [(field.name, field.nullable) for field in expected_schema]
    return _inject_missing_hive_partition_fields(
        actual_schema, exp_specs, partition_keys, pa, context=context
    )


def _partition_keys_by_table_from_dicts(
    tables: Sequence[Mapping[str, Any]],
) -> dict[str, tuple[str, ...]] | None:
    pkeys = {
        str(tbl["table_name"]): tuple(tbl.get("partition_keys") or ())
        for tbl in tables
        if isinstance(tbl, Mapping) and isinstance(tbl.get("table_name"), str) and tbl.get("partition_keys")
    }
    return pkeys or None


def _resolve_expected_arrow_schema(expected: Any, pa: Any, *, table_name: str | None = None):
    """Normalize a PyArrow Schema, ODCS contract/object dict, or DDK Arrow mapping into ``pa.Schema``."""
    if isinstance(expected, pa.Schema):
        return expected
    if isinstance(expected, Mapping):
        if expected.get("kind") == "DataContract" and "schema" in expected:
            expected, _ = _extract_odcs_schema_object(expected, table_name=table_name)
        if "properties" in expected:
            from .docspec_recipe_gate import UnmappedSchemaError, odcs_schema_to_pyarrow

            try:
                return odcs_schema_to_pyarrow(dict(expected), pa)
            except UnmappedSchemaError as exc:
                raise _schema_error(str(exc)) from exc
        if "fields" in expected:
            from .arrow_mapping import MappingUnavailable, pyarrow_schema

            try:
                return pyarrow_schema(dict(expected), pa)
            except MappingUnavailable as exc:
                raise _schema_error(str(exc)) from exc
    raise _schema_error(
        "Expected declared schema must be a pyarrow.Schema, ODCS object dict ('properties'), "
        "or declared Arrow schema dict ('fields')"
    )


def _resolve_actual_arrow_schema(actual: Any, pa: Any, pq: Any):
    """Read an actual ``pa.Schema`` from a PyArrow Schema, Parquet path, Parquet bytes, or Arrow IPC bytes."""
    if isinstance(actual, pa.Schema):
        return actual
    if isinstance(actual, (str, Path)):
        path = Path(actual)
        if not path.is_file():
            raise _schema_error(f"Parquet file missing for schema parity check: {path}")
        try:
            return pq.read_schema(path)
        except Exception as exc:
            raise _schema_error(f"Could not read Parquet schema from {path}: {exc}") from exc
    if isinstance(actual, (bytes, bytearray, memoryview)):
        raw = bytes(actual)
        try:
            if raw[:4] == b"PAR1":
                return pq.read_schema(pa.BufferReader(raw))
            return pa.ipc.read_schema(pa.py_buffer(raw))
        except Exception as exc:
            raise _schema_error(f"Could not read Arrow/Parquet schema from bytes: {exc}") from exc
    raise _schema_error(f"Unsupported actual schema input type: {type(actual).__name__}")


def _schema_fingerprint(schema: Any) -> str:
    canonical = [[field.name, str(field.type), bool(field.nullable)] for field in schema]
    return sha256(_canonical_json_bytes(canonical)).hexdigest()


def parquet_schema_diff(
    expected: Any,
    actual: Any,
    *,
    check_order: bool = True,
    check_nullability: bool = False,
) -> list[str]:
    """Compare an expected schema contract against an actual Parquet/Arrow schema.

    Returns a list of human-readable drift descriptions, empty when schemas match.
    """
    import pyarrow as pa
    import pyarrow.parquet as pq

    exp_schema = _resolve_expected_arrow_schema(expected, pa)
    act_schema = _resolve_actual_arrow_schema(actual, pa, pq)

    expected_fields = {f.name: f for f in exp_schema}
    actual_fields = {f.name: f for f in act_schema}
    issues: list[str] = []

    if missing := [f.name for f in exp_schema if f.name not in actual_fields]:
        issues.append(f"missing columns {missing}")
    if extra := [f.name for f in act_schema if f.name not in expected_fields]:
        issues.append(f"unexpected columns {extra}")
    if mismatched := [
        f"{f.name} (expected {expected_fields[f.name].type}, got {f.type})"
        for f in act_schema
        if f.name in expected_fields and f.type != expected_fields[f.name].type
    ]:
        issues.append(f"type mismatch on {mismatched}")
    if check_nullability:
        if null_diffs := [
            f"{f.name} (expected nullable={expected_fields[f.name].nullable}, got {f.nullable})"
            for f in act_schema
            if f.name in expected_fields and f.nullable != expected_fields[f.name].nullable
        ]:
            issues.append(f"nullability mismatch on {null_diffs}")
    if not issues and check_order and list(act_schema.names) != list(exp_schema.names):
        issues.append(f"column order differs (expected {list(exp_schema.names)}, got {list(act_schema.names)})")
    return issues


def _normalize_schema_table_map(items: Mapping[str, Any], kind: str) -> dict[str, Any]:
    normalized: dict[str, Any] = {}
    for raw_name, value in items.items():
        if not isinstance(raw_name, str) or not raw_name:
            raise _schema_error(f"{kind} table name must be a non-empty string")
        table_name = raw_name.removesuffix(".parquet")
        if table_name in normalized:
            raise _schema_error(f"Duplicate {kind} table entry after .parquet normalization: {table_name!r}")
        normalized[table_name] = value
    return normalized


def _expand_schema_candidate_items(table_name: str, candidate: Any) -> list[tuple[str, Any]]:
    if isinstance(candidate, (str, Path)):
        path = Path(candidate)
        if path.is_dir():
            files = sorted(path.rglob("*.parquet"))
            if not files:
                raise _schema_error(
                    f"Partitioned table {table_name!r} directory {path} contains no Parquet member files"
                )
            return [(p.relative_to(path).as_posix(), p) for p in files]
        if not path.is_file():
            raise _schema_error(f"Table {table_name!r} Parquet file is missing: {path}")
        return [(path.name, path)]
    if isinstance(candidate, (bytes, bytearray, memoryview)):
        return [(f"{table_name}[0]", bytes(candidate))]
    if isinstance(candidate, Sequence):
        items = list(candidate)
        if not items:
            raise _schema_error(f"Table {table_name!r} has an empty Parquet candidate sequence")
        expanded: list[tuple[str, Any]] = []
        for idx, item in enumerate(items):
            if isinstance(item, (str, Path)):
                label = str(item)
            else:
                label = f"{table_name}[{idx}]"
            expanded.append((label, item))
        return expanded
    return [(table_name, candidate)]


def _verify_batch_parquet_schema_parity(
    declared_schemas: Mapping[str, Any],
    candidates: Mapping[str, Any],
    *,
    check_order: bool = True,
    check_nullability: bool = False,
    allow_subset_tables: bool = False,
    partition_keys_by_table: Mapping[str, Sequence[str]] | None = None,
) -> dict[str, dict[str, Any]]:
    """Verify every candidate table/shard strictly matches its declared Arrow or ODCS schema."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    norm_declared = _normalize_schema_table_map(declared_schemas, "declared")
    norm_candidates = _normalize_schema_table_map(candidates, "candidate")
    norm_pkeys: dict[str, tuple[str, ...]] = {}
    if partition_keys_by_table is not None:
        raw_pkeys = _normalize_schema_table_map(partition_keys_by_table, "partition_keys")
        norm_pkeys = {
            tbl: _validate_partition_keys_arg(keys, context=f"partition_keys_by_table[{tbl!r}]")
            for tbl, keys in raw_pkeys.items()
        }

    if unexpected := sorted(set(norm_candidates) - set(norm_declared)):
        raise _schema_error(
            f"Candidate generation declares unexpected table(s) {unexpected!r}; "
            f"declared tables are {sorted(norm_declared)}"
        )
    if not allow_subset_tables:
        if missing_tables := sorted(set(norm_declared) - set(norm_candidates)):
            raise _schema_error(
                f"Candidate generation missing declared table(s): {missing_tables!r}"
            )

    summary: dict[str, dict[str, Any]] = {}
    for table_name in sorted(norm_candidates):
        expected_raw = norm_declared[table_name]
        expected_schema = _resolve_expected_arrow_schema(expected_raw, pa, table_name=table_name)
        items = _expand_schema_candidate_items(table_name, norm_candidates[table_name])
        pkeys = norm_pkeys.get(table_name, ())
        for label, item in items:
            actual_schema = _resolve_actual_arrow_schema(item, pa, pq)
            if pkeys:
                actual_schema = _inject_missing_hive_partition_fields_for_schema(
                    actual_schema,
                    expected_schema,
                    pkeys,
                    pa,
                    context=f"partition_keys_by_table[{table_name!r}]",
                )
            if issues := parquet_schema_diff(
                expected_schema,
                actual_schema,
                check_order=check_order,
                check_nullability=check_nullability,
            ):
                raise _schema_error(
                    f"Schema parity check failed for {table_name!r} ({label}): " + "; ".join(issues)
                )
        summary[table_name] = {
            "files_checked": len(items),
            "columns": list(expected_schema.names),
            "schema_sha256": _schema_fingerprint(expected_schema),
        }
    return summary


def verify_parquet_schema_parity(
    parquet_source: Any,
    odcs_contract_or_schema: Mapping[str, Any] | Path | str,
    *,
    table_name: str | None = None,
    profile: str | None = None,
    storage: Any | None = None,
    remote_key: str | None = None,
    expected_size: int | None = None,
    expected_sha256: str | None = None,
    expected_footer_sha256: str | None = None,
    expected_etag: str | None = None,
    allow_insecure_http: bool = False,
    timeout: float = 15.0,
    user_agent: str | None = None,
    raise_on_error: bool = True,
    normalize_arrow_encodings: bool = False,
    check_column_order: bool | None = None,
    check_order: bool = True,
    check_nullability: bool = False,
    allow_subset_tables: bool = False,
    partition_keys: Sequence[str] = (),
    partition_keys_by_table: Mapping[str, Sequence[str]] | None = None,
) -> dict[str, Any]:
    """Verify Parquet schema parity against ODCS v3.2.0 or declared batch Arrow schemas.

    Supports both single-table/remote-range parity verification
    ``verify_parquet_schema_parity(parquet_source, odcs_contract_or_schema, ...)``
    and batch mapping verification
    ``verify_parquet_schema_parity(declared_schemas, candidates, ...)``.
    """
    eff_check_order = check_order if check_column_order is None else check_column_order
    if (
        isinstance(parquet_source, Mapping)
        and isinstance(odcs_contract_or_schema, Mapping)
        and storage is None
        and remote_key is None
        and table_name is None
        and profile is None
        and expected_size is None
        and expected_sha256 is None
        and expected_footer_sha256 is None
        and expected_etag is None
    ):
        if partition_keys:
            raise _schema_error("Use partition_keys_by_table instead of partition_keys for batch schema parity")
        return _verify_batch_parquet_schema_parity(
            parquet_source,
            odcs_contract_or_schema,
            check_order=eff_check_order,
            check_nullability=check_nullability,
            allow_subset_tables=allow_subset_tables,
            partition_keys_by_table=partition_keys_by_table,
        )

    import pyarrow as pa
    import pyarrow.parquet as pq

    from .arrow_observation import MANAGED_SCHEMA_V3
    from .catalog_access import _HttpRangeParquetFile
    from .catalog_query import _verify_and_read_schema, compute_parquet_footer_sha256
    from .docspec_job_evidence import interpret_output_schema

    declaration, _ = _extract_odcs_schema_object(odcs_contract_or_schema, table_name=table_name)
    target_name = table_name or declaration.get("name") or "<unknown>"
    eff_profile = profile if profile is not None else (
        MANAGED_SCHEMA_V3 if _uses_managed_schema_v3(declaration) else None
    )

    observed_size: int | None = expected_size
    observed_footer_sha: str | None = None

    if isinstance(parquet_source, pa.Schema):
        arrow_schema = parquet_source
    elif storage is not None and (remote_key is not None or (
        isinstance(parquet_source, str) and not parquet_source.startswith(("http://", "https://"))
    )):
        key = remote_key if remote_key is not None else str(parquet_source)
        reader = _ObjectStorageRangeFile(storage, key, expected_sha256=expected_sha256, expected_etag=expected_etag)
        observed_size = reader.size
        if expected_size is not None and observed_size != expected_size:
            raise CatalogError(
                "CATALOG-SCHEMA-PARITY",
                f"Parquet byte size {observed_size} disagrees with expected {expected_size} for {target_name!r}",
            )
        observed_footer_sha = compute_parquet_footer_sha256(reader, reader.size)
        if expected_footer_sha256 is not None and observed_footer_sha != expected_footer_sha256:
            raise CatalogError(
                "CATALOG-SCHEMA-PARITY",
                f"Parquet footer SHA-256 {observed_footer_sha} disagrees with expected {expected_footer_sha256} for {target_name!r}",
            )
        reader.seek(0)
        arrow_schema = pq.ParquetFile(reader).schema_arrow
    elif isinstance(parquet_source, str) and parquet_source.startswith(("http://", "https://")):
        reader = _HttpRangeParquetFile(
            parquet_source,
            expected_byte_size=None,
            timeout=timeout,
            allow_insecure_http=allow_insecure_http,
            user_agent=user_agent,
            expected_sha256=expected_sha256,
            expected_etag=expected_etag,
        )
        observed_size = reader.size
        if expected_size is not None and observed_size != expected_size:
            raise CatalogError(
                "CATALOG-SCHEMA-PARITY",
                f"Parquet byte size {observed_size} disagrees with expected {expected_size} for {target_name!r}",
            )
        observed_footer_sha = compute_parquet_footer_sha256(reader, reader.size)
        if expected_footer_sha256 is not None and observed_footer_sha != expected_footer_sha256:
            raise CatalogError(
                "CATALOG-SCHEMA-PARITY",
                f"Parquet footer SHA-256 {observed_footer_sha} disagrees with expected {expected_footer_sha256} for {target_name!r}",
            )
        reader.seek(0)
        arrow_schema = pq.ParquetFile(reader).schema_arrow
    elif isinstance(parquet_source, (Path, str)):
        local_path = Path(parquet_source)
        observed_size = local_path.stat().st_size
        if expected_size is not None and observed_size != expected_size:
            raise CatalogError(
                "CATALOG-SCHEMA-PARITY",
                f"Parquet byte size {observed_size} disagrees with expected {expected_size} for {target_name!r}",
            )
        if expected_sha256 is not None or expected_footer_sha256 is not None:
            try:
                arrow_schema = _verify_and_read_schema(
                    local_path,
                    observed_size,
                    expected_sha256,
                    pq,
                    footer_sha256=expected_footer_sha256,
                )
            except CatalogError as exc:
                if exc.code == "CATALOG-LOCAL-QUERY":
                    raise CatalogError("CATALOG-SCHEMA-PARITY", str(exc)) from exc
                raise
            observed_footer_sha = compute_parquet_footer_sha256(local_path, observed_size)
        else:
            observed_footer_sha = compute_parquet_footer_sha256(local_path, observed_size)
            arrow_schema = pq.read_schema(local_path)
    else:
        raise CatalogError("CATALOG-SCHEMA-PARITY", f"Unsupported parquet_source type: {type(parquet_source).__name__}")

    if expected_size is not None and observed_size is not None and observed_size != expected_size:
        raise CatalogError(
            "CATALOG-SCHEMA-PARITY",
            f"Parquet byte size {observed_size} disagrees with expected {expected_size} for {target_name!r}",
        )
    if expected_footer_sha256 is not None and observed_footer_sha is not None and observed_footer_sha != expected_footer_sha256:
        raise CatalogError(
            "CATALOG-SCHEMA-PARITY",
            f"Parquet footer SHA-256 {observed_footer_sha} disagrees with expected {expected_footer_sha256} for {target_name!r}",
        )

    if partition_keys_by_table is not None:
        raise _schema_error("partition_keys_by_table is only supported for batch schema parity")

    if partition_keys:
        arrow_schema = _inject_missing_hive_partition_fields_for_declaration(
            arrow_schema,
            declaration,
            partition_keys,
            pa,
        )

    if normalize_arrow_encodings or not eff_check_order:
        arrow_schema = _normalize_arrow_schema(
            arrow_schema,
            declaration,
            pa,
            normalize_arrow_encodings=normalize_arrow_encodings,
            check_column_order=eff_check_order,
        )

    sink = pa.BufferOutputStream()
    writer = pa.ipc.new_stream(sink, arrow_schema)
    writer.close()
    schema_ipc_bytes = sink.getvalue().to_pybytes()

    interpreted = interpret_output_schema(schema_ipc_bytes, declaration, profile=eff_profile)
    result = {
        "table_name": target_name,
        "status": interpreted.status,
        "profile": eff_profile,
        "reasons": list(interpreted.reasons),
        "fields": list(interpreted.fields),
        "obligations": list(interpreted.obligations),
        **({"byte_size": observed_size} if observed_size is not None else {}),
        **({"footer_sha256": observed_footer_sha} if observed_footer_sha is not None else {}),
    }
    if interpreted.status != "passed" and raise_on_error:
        detail = "; ".join(interpreted.reasons) if interpreted.reasons else f"status={interpreted.status}"
        raise CatalogError(
            "CATALOG-SCHEMA-PARITY",
            f"Parquet schema parity failed for table {target_name!r} ({interpreted.status}): {detail}",
        )
    return result


def _normalize_dataset_alias(name: str) -> str:
    cleaned = re.sub(r"[^a-z0-9-]+", "-", name.strip().lower()).strip("-")
    _need(bool(cleaned) and bool(_ALIAS_SAFE.fullmatch(cleaned)),
          f"Cannot normalize table name {name!r} to a valid DDK dataset alias")
    return cleaned


_URI_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_VALID_REL_CARDINALITIES = frozenset({"one_to_one", "one_to_many", "many_to_one", "many_to_many", "unknown"})
_VALID_REL_RESOLUTIONS = frozenset({"required", "unresolved_allowed"})
_VALID_REL_NULL_POLICIES = frozenset({"skip", "reject", "match", "unknown"})
_VALID_UNRESOLVED_REASONS = frozenset({
    "scope_boundary", "design_optional", "polymorphic_key", "publisher_defect", "unmeasured",
})


def _parse_odcs_field_path(raw: str) -> list[dict[str, Any]] | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    steps: list[dict[str, Any]] = []
    for part in raw.strip().split("."):
        if not part:
            return None
        if part.endswith("[]"):
            fname = part[:-2]
            if not fname:
                return None
            steps.append({"field": fname})
            steps.append({"each": True})
        else:
            steps.append({"field": part})
    return steps or None


def _collect_disclosed_definition_paths(
    schema_obj: Mapping[str, Any],
    withheld: set[str],
) -> list[list[dict[str, Any]]]:
    """Collect all disclosed top-level, nested struct, and array item field paths."""
    paths: list[list[dict[str, Any]]] = []
    seen: set[str] = set()

    def _emit(path: list[dict[str, Any]]) -> None:
        key = json_dumps(path)
        if key not in seen:
            seen.add(key)
            paths.append(path)

    def _walk_node(node: Mapping[str, Any], prefix: list[dict[str, Any]]) -> None:
        _emit(prefix)
        if node.get("logicalType") == "array" and isinstance(node.get("items"), Mapping):
            _walk_node(node["items"], [*prefix, {"each": True}])
        raw_props = node.get("properties")
        if isinstance(raw_props, Sequence):
            counts: dict[str, int] = {}
            for child in raw_props:
                if isinstance(child, Mapping) and isinstance(child.get("name"), str) and child["name"]:
                    cname = child["name"]
                    counts[cname] = counts.get(cname, 0) + 1
            for child in raw_props:
                if isinstance(child, Mapping) and isinstance(child.get("name"), str):
                    cname = child["name"]
                    if counts.get(cname) == 1:
                        _walk_node(child, [*prefix, {"field": cname}])

    raw_top = schema_obj.get("properties")
    if isinstance(raw_top, Sequence):
        top_counts: dict[str, int] = {}
        for prop in raw_top:
            if isinstance(prop, Mapping) and isinstance(prop.get("name"), str) and prop["name"]:
                pname = prop["name"]
                top_counts[pname] = top_counts.get(pname, 0) + 1
        for prop in raw_top:
            if not isinstance(prop, Mapping) or not isinstance(prop.get("name"), str):
                continue
            pname = prop["name"]
            if pname in withheld or top_counts.get(pname) != 1:
                continue
            _walk_node(prop, [{"field": pname}])
    return paths


def _schema_pk_paths(schema_obj: Mapping[str, Any]) -> list[list[dict[str, Any]]] | None:
    try:
        names = row_identity_names(dict(schema_obj))
    except CatalogError:
        return None
    if not names:
        return None
    return [[{"field": name}] for name in names]


def _downgrade_cardinality_for_pk(
    cardinality: str,
    src_paths: list[list[dict[str, Any]]],
    tgt_paths: list[list[dict[str, Any]]],
    src_schema: Mapping[str, Any],
    tgt_schema: Mapping[str, Any],
) -> str:
    card = cardinality if cardinality in _VALID_REL_CARDINALITIES else "many_to_one"
    src_pk = _schema_pk_paths(src_schema)
    tgt_pk = _schema_pk_paths(tgt_schema)
    if src_pk is not None and src_paths != src_pk:
        if card == "one_to_one":
            card = "many_to_one"
        elif card == "one_to_many":
            card = "many_to_many"
    if tgt_pk is not None and tgt_paths != tgt_pk:
        if card == "one_to_one":
            card = "one_to_many"
        elif card == "many_to_one":
            card = "many_to_many"
    return card


def _extract_odcs_foreign_key_relationships(
    resolved_tables: Sequence["ExternalTableSpec"],
    schema_objs: Mapping[str, tuple[dict[str, Any], dict[str, Any] | None]],
    alias_by_table: Mapping[str, str],
    explicit_relationships: Sequence[Mapping[str, Any]],
    catalog_id: str,
) -> list[dict[str, Any]]:
    """Promote valid ODCS ``foreignKey`` schema relationships to DDK catalog relationships."""
    table_lookup: dict[str, tuple["ExternalTableSpec", str, dict[str, Any]]] = {}
    alias_set = set(alias_by_table.values())
    for t in resolved_tables:
        alias = alias_by_table[t.table_name]
        schema_obj, _ = schema_objs[t.table_name]
        entry = (t, alias, schema_obj)
        table_lookup.setdefault(t.table_name, entry)
        if isinstance(schema_obj.get("name"), str) and schema_obj["name"]:
            table_lookup.setdefault(schema_obj["name"], entry)
        table_lookup.setdefault(alias, entry)

    def _norm_ds(raw: Any) -> str | None:
        if not isinstance(raw, str) or not raw:
            return None
        if raw in alias_set:
            return raw
        if raw in alias_by_table:
            return alias_by_table[raw]
        return raw

    seen_ids: set[str] = set()
    seen_sigs: set[tuple[str, str, str, str]] = set()
    for rel in explicit_relationships:
        if not isinstance(rel, Mapping):
            continue
        rid = rel.get("id")
        if isinstance(rid, str) and rid:
            seen_ids.add(rid)
        src = rel.get("source")
        tgt = rel.get("target")
        if (
            isinstance(src, Mapping)
            and isinstance(tgt, Mapping)
            and "dataset" in tgt
            and "catalog" not in tgt
            and "external" not in tgt
        ):
            sds = _norm_ds(src.get("dataset"))
            tds = _norm_ds(tgt.get("dataset"))
            if sds and tds and isinstance(src.get("paths"), list) and isinstance(tgt.get("paths"), list):
                seen_sigs.add((sds, json_dumps(src["paths"]), tds, json_dumps(tgt["paths"])))

    def _parse_endpoint_refs(
        raw_ref: Any,
        *,
        default_table: str,
    ) -> tuple["ExternalTableSpec", str, dict[str, Any], list[list[dict[str, Any]]]] | None:
        if isinstance(raw_ref, str):
            items = [raw_ref]
        elif isinstance(raw_ref, Sequence) and not isinstance(raw_ref, (str, bytes)):
            items = list(raw_ref)
        else:
            return None
        if not items or not all(isinstance(x, str) and x.strip() for x in items):
            return None
        chosen_entry: tuple["ExternalTableSpec", str, dict[str, Any]] | None = None
        parsed_paths: list[list[dict[str, Any]]] = []
        for item in items:
            ref = item.strip()
            if "." in ref:
                head, tail = ref.split(".", 1)
                if head in table_lookup:
                    entry = table_lookup[head]
                    path = _parse_odcs_field_path(tail)
                else:
                    entry = table_lookup.get(default_table)
                    path = _parse_odcs_field_path(ref)
            else:
                entry = table_lookup.get(default_table)
                path = _parse_odcs_field_path(ref)
            if entry is None or path is None:
                return None
            if chosen_entry is None:
                chosen_entry = entry
            elif chosen_entry[1] != entry[1]:
                return None
            if path[0].get("field") in set(entry[0].withheld_columns):
                return None
            if field_at(entry[2], path) is None:
                return None
            parsed_paths.append(path)
        if chosen_entry is None:
            return None
        return chosen_entry[0], chosen_entry[1], chosen_entry[2], parsed_paths

    promoted: list[dict[str, Any]] = []
    for t in resolved_tables:
        schema_obj, _ = schema_objs[t.table_name]
        rels = schema_obj.get("relationships")
        if not isinstance(rels, Sequence):
            continue
        for idx, rel in enumerate(rels):
            if not isinstance(rel, Mapping):
                continue
            rel_type = rel.get("type")
            if rel_type is not None and rel_type != "foreignKey":
                continue
            if "from" not in rel or "to" not in rel:
                continue
            parsed_src = _parse_endpoint_refs(rel["from"], default_table=t.table_name)
            parsed_tgt = _parse_endpoint_refs(rel["to"], default_table=t.table_name)
            if parsed_src is None or parsed_tgt is None:
                continue
            _src_t, src_alias, src_schema, src_paths = parsed_src
            _tgt_t, tgt_alias, tgt_schema, tgt_paths = parsed_tgt
            if len(src_paths) != len(tgt_paths):
                continue

            compatible = True
            for sp, tp in zip(src_paths, tgt_paths):
                s_node = field_at(src_schema, sp)
                t_node = field_at(tgt_schema, tp)
                if s_node is None or t_node is None:
                    compatible = False
                    break
                st, tt = field_type(s_node), field_type(t_node)
                if st is not None and tt is not None and st != tt:
                    compatible = False
                    break
                if s_node.get("logicalType") == "string" and t_node.get("logicalType") == "string":
                    lopts = s_node.get("logicalTypeOptions") or {}
                    ropts = t_node.get("logicalTypeOptions") or {}
                    if (
                        ("pattern" in lopts and "pattern" in ropts and lopts["pattern"] != ropts["pattern"])
                        or ("format" in lopts and "format" in ropts and lopts["format"] != ropts["format"])
                    ):
                        compatible = False
                        break
            if not compatible:
                continue

            sig = (src_alias, json_dumps(src_paths), tgt_alias, json_dumps(tgt_paths))
            if sig in seen_sigs:
                continue
            seen_sigs.add(sig)

            cp_map: dict[str, Any] = {}
            for cp in rel.get("customProperties") or ():
                if isinstance(cp, Mapping) and isinstance(cp.get("property"), str):
                    cp_map[cp["property"]] = cp.get("value")

            raw_card = str(cp_map.get("cardinality") or "many_to_one").strip().replace("-", "_")
            cardinality = _downgrade_cardinality_for_pk(
                raw_card, src_paths, tgt_paths, src_schema, tgt_schema,
            )
            raw_res = str(cp_map.get("resolution") or "unresolved_allowed").strip()
            resolution = raw_res if raw_res in _VALID_REL_RESOLUTIONS else "unresolved_allowed"
            raw_nulls = str(cp_map.get("nulls") or "skip").strip()
            nulls = raw_nulls if raw_nulls in _VALID_REL_NULL_POLICIES else "skip"
            raw_meaning = cp_map.get("meaning")
            if isinstance(raw_meaning, str) and raw_meaning.strip():
                meaning = raw_meaning.strip()
            else:
                src_label = ".".join(p.get("field", "[]") for p in src_paths[0])
                tgt_label = ".".join(p.get("field", "[]") for p in tgt_paths[0])
                meaning = f"{src_alias}.{src_label} references {tgt_alias}.{tgt_label}"

            raw_id = rel.get("id")
            if isinstance(raw_id, str) and _URI_SCHEME_RE.match(raw_id.strip()):
                candidate_id = raw_id.strip()
            else:
                raw_slug = str(raw_id or f"{src_alias}-to-{tgt_alias}-{idx}")
                slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", raw_slug).strip("-") or f"{src_alias}-{tgt_alias}-{idx}"
                base_uri = f"{catalog_id}:relationship:{slug}"
                candidate_id = base_uri
            if candidate_id in seen_ids:
                suffix = 1
                while f"{candidate_id}-{suffix}" in seen_ids:
                    suffix += 1
                candidate_id = f"{candidate_id}-{suffix}"
            seen_ids.add(candidate_id)

            rel_doc: dict[str, Any] = {
                "id": candidate_id,
                "source": {"dataset": src_alias, "paths": src_paths},
                "target": {"dataset": tgt_alias, "paths": tgt_paths},
                "match": "equal",
                "cardinality": cardinality,
                "scope": "same_release",
                "resolution": resolution,
                "meaning": meaning,
                "nulls": nulls,
            }
            raw_reason = cp_map.get("unresolvedReason")
            if isinstance(raw_reason, str) and raw_reason in _VALID_UNRESOLVED_REASONS:
                rel_doc["unresolvedReason"] = raw_reason
            promoted.append(rel_doc)

    return promoted


def _concept_alias_for_iri(concept_iri: str, used_aliases: set[str]) -> str:
    tail = re.split(r"[:/#]+", concept_iri.strip())[-1] if concept_iri.strip() else "concept"
    slug = re.sub(r"[^a-z0-9-]+", "-", tail.lower()).strip("-") or "def"
    candidate = f"concept-{slug}"
    if not _ALIAS_SAFE.fullmatch(candidate) or candidate in used_aliases:
        digest = sha256(concept_iri.encode("utf-8")).hexdigest()[:8]
        base = candidate if _ALIAS_SAFE.fullmatch(candidate) else "concept"
        candidate = f"{base}-{digest}"
        while candidate in used_aliases:
            digest = sha256(f"{concept_iri}:{digest}".encode("utf-8")).hexdigest()[:8]
            candidate = f"{base}-{digest}"
    used_aliases.add(candidate)
    return candidate


def _collect_odcs_concept_definitions(
    resolved_tables: Sequence["ExternalTableSpec"],
    schema_objs: Mapping[str, tuple[dict[str, Any], dict[str, Any] | None]],
    reserved_aliases: set[str],
) -> list[dict[str, Any]]:
    """Synthesize standalone DDK ``kind: definition`` artifacts from ODCS ``ddk.concept`` annotations."""
    by_iri: dict[str, dict[str, Any]] = {}

    def _visit(node: Mapping[str, Any]) -> None:
        cp_concept: str | None = None
        cp_kind: str | None = None
        cp_desc: str | None = None
        cp_template: str | None = None
        cp_exact: list[str] = []
        cp_close: list[str] = []
        for cp in node.get("customProperties") or ():
            if not isinstance(cp, Mapping) or cp.get("vendor") != "ddk":
                continue
            prop_name = cp.get("property")
            val = cp.get("value")
            if prop_name == "concept" and isinstance(val, str) and val.strip():
                cp_concept = val.strip()
            elif prop_name == "conceptKind" and val in {"identifier", "attribute"}:
                cp_kind = val
            elif prop_name == "conceptDescription" and isinstance(val, str) and val.strip():
                cp_desc = val.strip()
            elif prop_name == "iriTemplate" and isinstance(val, str) and "{value}" in val:
                cp_template = val.strip()
            elif prop_name in {"exactMatch", "closeMatch"}:
                vals = [val] if isinstance(val, str) else list(val) if isinstance(val, Sequence) else []
                clean_vals = [v.strip() for v in vals if isinstance(v, str) and v.strip()]
                if prop_name == "exactMatch":
                    cp_exact.extend(clean_vals)
                else:
                    cp_close.extend(clean_vals)
        if cp_concept is not None:
            bucket = by_iri.setdefault(
                cp_concept,
                {"kinds": [], "descriptions": [], "exact": set(), "close": set(), "templates": []},
            )
            if cp_kind is not None:
                bucket["kinds"].append(cp_kind)
            if cp_desc is not None:
                bucket["descriptions"].append(cp_desc)
            bucket["exact"].update(cp_exact)
            bucket["close"].update(cp_close)
            if cp_template is not None:
                bucket["templates"].append(cp_template)

        if node.get("logicalType") == "array" and isinstance(node.get("items"), Mapping):
            _visit(node["items"])
        raw_props = node.get("properties")
        if isinstance(raw_props, Sequence):
            for child in raw_props:
                if isinstance(child, Mapping):
                    _visit(child)

    for t in resolved_tables:
        schema_obj, _ = schema_objs[t.table_name]
        withheld = set(t.withheld_columns)
        for prop in schema_obj.get("properties") or ():
            if isinstance(prop, Mapping) and prop.get("name") not in withheld:
                _visit(prop)

    used_aliases = set(reserved_aliases) | {"product"}
    synthesized: list[dict[str, Any]] = []
    for concept_iri in sorted(by_iri):
        info = by_iri[concept_iri]
        def_alias = _concept_alias_for_iri(concept_iri, used_aliases)
        kinds = info["kinds"]
        concept_kind = kinds[0] if kinds else "attribute"
        custom_props: list[dict[str, Any]] = [
            {"vendor": "ddk", "property": "concept", "value": concept_iri},
            {"vendor": "ddk", "property": "conceptKind", "value": concept_kind},
        ]
        extra_ids: set[str] = {concept_iri}
        extra_locs: set[str] = set()
        if info["exact"]:
            sorted_exact = sorted(info["exact"])
            custom_props.append({"vendor": "ddk", "property": "exactMatch", "value": sorted_exact})
            extra_ids.update(sorted_exact)
        if info["close"]:
            sorted_close = sorted(info["close"])
            custom_props.append({"vendor": "ddk", "property": "closeMatch", "value": sorted_close})
            extra_ids.update(sorted_close)
        if concept_kind == "identifier" and info["templates"]:
            tpl = info["templates"][0]
            custom_props.append({"vendor": "ddk", "property": "iriTemplate", "value": tpl})
            extra_ids.add(tpl)
            extra_locs.add(tpl)
        def_doc: dict[str, Any] = {
            **({"description": info["descriptions"][0]} if info["descriptions"] else {}),
            "customProperties": custom_props,
        }
        synthesized.append({
            "alias": def_alias,
            "concept": concept_iri,
            "conceptKind": concept_kind,
            "document": def_doc,
            "extra_ids": sorted(extra_ids),
            "extra_locations": sorted(extra_locs),
        })
    return synthesized


def _attach_concept_definition_links(
    contract_doc: dict[str, Any],
    *,
    object_name: str,
    withheld: set[str],
    concept_alias_by_iri: Mapping[str, str],
) -> None:
    """Attach relative ``../definitions/<alias>.json`` definition links on matching ODCS schema nodes."""
    if not concept_alias_by_iri:
        return

    def _walk(node: dict[str, Any]) -> None:
        concept_iri = next(
            (
                str(cp.get("value")).strip()
                for cp in (node.get("customProperties") or ())
                if isinstance(cp, Mapping)
                and cp.get("vendor") == "ddk"
                and cp.get("property") == "concept"
                and isinstance(cp.get("value"), str)
                and cp.get("value").strip()
            ),
            None,
        )
        if concept_iri and concept_iri in concept_alias_by_iri:
            rel_url = f"../definitions/{concept_alias_by_iri[concept_iri]}.json"
            existing = [
                deepcopy(link)
                for link in (node.get("authoritativeDefinitions") or ())
                if isinstance(link, Mapping)
            ]
            if not any(link.get("type") == "definition" and link.get("url") == rel_url for link in existing):
                node["authoritativeDefinitions"] = [{"type": "definition", "url": rel_url}, *existing]
        if isinstance(node.get("items"), dict):
            _walk(node["items"])
        if isinstance(node.get("properties"), list):
            for child in node["properties"]:
                if isinstance(child, dict):
                    _walk(child)

    schemas = contract_doc.get("schema")
    if not isinstance(schemas, list):
        return
    for entry in schemas:
        if not isinstance(entry, dict):
            continue
        if entry.get("name") != object_name and len(schemas) != 1:
            continue
        for prop in entry.get("properties") or ():
            if isinstance(prop, dict) and prop.get("name") not in withheld:
                _walk(prop)


@dataclass(frozen=True)
class ExternalParquetObjectSpec:
    """Descriptor for one pre-existing immutable or live external Parquet object referenced without copying."""

    table_name: str
    remote_key: str
    sha256: str | None = None
    size: int | None = None
    rows: int | None = None
    url: str | None = None
    blake3: str | None = None
    md5: str | None = None
    footer_sha256: str | None = None
    etag: str | None = None
    partition_values: Mapping[str, str] = field(default_factory=dict)
    output_name: str | None = None
    content_type: str = PARQUET_CONTENT_TYPE
    allow_insecure_http: bool = False

    def __post_init__(self):
        _need(_SAFE_KEY_PART.fullmatch(self.table_name or ""),
              f"Invalid external table_name: {self.table_name!r}")
        _safe_rel_path(self.remote_key, allow_equals=True)
        if self.sha256 is not None:
            _need(isinstance(self.sha256, str) and bool(_HEX64.fullmatch(self.sha256)),
                  f"External Parquet object {self.remote_key!r} requires 64-hex lowercase sha256")
        if self.size is not None:
            _need(isinstance(self.size, int) and not isinstance(self.size, bool) and self.size > 0,
                  f"External Parquet object {self.remote_key!r} requires positive integer size")
        if self.rows is not None:
            _need(isinstance(self.rows, int) and not isinstance(self.rows, bool) and self.rows >= 0,
                  f"External Parquet object {self.remote_key!r} requires non-negative integer rows")
        if self.url is not None:
            object.__setattr__(
                self,
                "url",
                _validate_external_http_url(self.url, allow_insecure_http=self.allow_insecure_http),
            )
        if self.blake3 is not None:
            _need(isinstance(self.blake3, str) and bool(_HEX64.fullmatch(self.blake3)),
                  f"External Parquet object {self.remote_key!r} blake3 must be 64-hex lowercase")
        if self.md5 is not None:
            _need(isinstance(self.md5, str) and bool(_HEX32.fullmatch(self.md5)),
                  f"External Parquet object {self.remote_key!r} md5 must be 32-hex lowercase")
        if self.footer_sha256 is not None:
            _need(isinstance(self.footer_sha256, str) and bool(_HEX64.fullmatch(self.footer_sha256)),
                  f"External Parquet object {self.remote_key!r} footer_sha256 must be 64-hex lowercase")
        _need(isinstance(self.partition_values, Mapping)
              and all(isinstance(k, str) and isinstance(v, str) for k, v in self.partition_values.items()),
              "Partition values must map string partition names to string values")
        object.__setattr__(self, "partition_values", MappingProxyType(dict(self.partition_values)))
        if self.output_name is not None:
            _need(isinstance(self.output_name, str) and bool(self.output_name.strip()),
                  "output_name must be a nonempty string when provided")


@dataclass(frozen=True)
class ExternalTableSpec:
    """Logical table pairing an ODCS v3.2.0 contract with pre-existing immutable or live external Parquet objects."""

    table_name: str
    contract: Mapping[str, Any] | Path | str
    members: tuple[ExternalParquetObjectSpec, ...]
    partition_keys: tuple[str, ...] = ()
    contract_object: str | None = None
    catalog_id: str | None = None
    title: str | None = None
    description: str | None = None
    withheld_columns: tuple[str, ...] = ()
    iceberg_snapshot: IcebergTableSnapshotSpec | None = None
    default_integer: str = "long"
    schema_profile: str | None = None
    normalize_arrow_encodings: bool = False
    check_column_order: bool = True
    source_mode: str = "pinned"
    role: str = "source_record"
    origin: str = "publisher"
    layer: str | None = None
    model: Mapping[str, Any] | None = None
    row_meaning: str | None = None
    series: Mapping[str, Any] | None = None

    def __post_init__(self):
        _need(_SAFE_KEY_PART.fullmatch(self.table_name or ""),
              f"Invalid external table_name: {self.table_name!r}")
        _validate_source_mode(self.source_mode, context=f"External table {self.table_name!r}")
        _need(
            isinstance(self.role, str) and self.role in _VALID_DATASET_ROLES,
            f"External table {self.table_name!r} role must be one of {sorted(_VALID_DATASET_ROLES)}, got {self.role!r}",
        )
        _need(
            isinstance(self.origin, str) and self.origin in _VALID_DATASET_ORIGINS,
            f"External table {self.table_name!r} origin must be one of {sorted(_VALID_DATASET_ORIGINS)}, got {self.origin!r}",
        )
        _need(
            self.layer is None or (isinstance(self.layer, str) and self.layer in _VALID_DATASET_LAYERS),
            f"External table {self.table_name!r} layer must be None or one of {sorted(_VALID_DATASET_LAYERS)}, got {self.layer!r}",
        )
        if self.role == "original":
            _need(
                self.origin in {"publisher", "third_party"},
                f"External table {self.table_name!r} with role='original' requires origin in ('publisher', 'third_party'), got {self.origin!r}",
            )
        if self.model is not None:
            _need(
                isinstance(self.model, Mapping),
                f"External table {self.table_name!r} model must be a mapping when provided",
            )
            _need(
                self.origin == "model",
                f"External table {self.table_name!r} declaring model requires origin='model', got {self.origin!r}",
            )
            object.__setattr__(self, "model", MappingProxyType(deepcopy(dict(self.model))))
        if self.row_meaning is not None:
            _need(
                isinstance(self.row_meaning, str) and bool(self.row_meaning.strip()),
                f"External table {self.table_name!r} row_meaning must be a non-empty string when provided",
            )
            object.__setattr__(self, "row_meaning", self.row_meaning.strip())
        if self.series is not None:
            _need(
                isinstance(self.series, Mapping),
                f"External table {self.table_name!r} series must be a mapping when provided",
            )
            s_id = self.series.get("id")
            _need(
                isinstance(s_id, str) and bool(s_id.strip()),
                f"External table {self.table_name!r} series requires a non-empty string 'id'",
            )
            object.__setattr__(self, "series", MappingProxyType(deepcopy(dict(self.series))))
        members = tuple(self.members)
        _need(bool(members), f"External table {self.table_name!r} requires at least one Parquet member")
        for m in members:
            _need(isinstance(m, ExternalParquetObjectSpec),
                  f"External table {self.table_name!r} members must be ExternalParquetObjectSpec")
            _need(m.table_name == self.table_name,
                  f"External member table_name {m.table_name!r} disagrees with {self.table_name!r}")
            if self.source_mode == "pinned":
                _need(m.etag is None or _norm_etag(m.etag) is not None,
                      f"Pinned external Parquet object {m.remote_key!r} requires a strong ETag when supplied")
                _need(isinstance(m.sha256, str) and bool(_HEX64.fullmatch(m.sha256)),
                      f"Pinned external Parquet object {m.remote_key!r} on table {self.table_name!r} requires 64-hex lowercase sha256")
                _need(isinstance(m.size, int) and not isinstance(m.size, bool) and m.size > 0,
                      f"Pinned external Parquet object {m.remote_key!r} on table {self.table_name!r} requires positive integer size")
                _need(isinstance(m.rows, int) and not isinstance(m.rows, bool) and m.rows >= 0,
                      f"Pinned external Parquet object {m.remote_key!r} on table {self.table_name!r} requires non-negative integer rows")
        keys = tuple(self.partition_keys)
        _need(len(keys) == len(set(keys)) and all(_SAFE_KEY_PART.fullmatch(k or "") for k in keys),
              f"Invalid or duplicate partition_keys on {self.table_name!r}")
        if self.iceberg_snapshot is not None:
            _need(isinstance(self.iceberg_snapshot, IcebergTableSnapshotSpec),
                  f"iceberg_snapshot on {self.table_name!r} must be IcebergTableSnapshotSpec")
        object.__setattr__(self, "members", members)
        object.__setattr__(self, "partition_keys", keys)
        object.__setattr__(self, "withheld_columns", tuple(self.withheld_columns))


@dataclass(frozen=True)
class ExternalGenerationBundle:
    """Self-contained DDK catalog + Iceberg v2 + remote CAS publication plan over external Parquet objects."""

    release_id: str
    dataset: str
    operation: str
    destination: RemoteDestination
    catalog_dir: Path
    catalog_release: FrozenCatalogRelease
    plan: RemotePublicationPlan
    tables: tuple[ExternalTableSpec, ...]
    iceberg_snapshots: tuple[IcebergTableSnapshotSpec, ...]
    schema_parity: tuple[Mapping[str, Any], ...]
    lock_sha256: str
    catalog_sha256: str
    expected_prior_release_id: Any = ...
    has_explicit_expected_pointer: bool = False


def _resolve_contract_input(
    raw_contract: Any,
    *,
    contracts_base_dir: Path | None,
) -> Mapping[str, Any] | Path:
    if isinstance(raw_contract, Mapping):
        return dict(raw_contract)
    if isinstance(raw_contract, Path):
        return raw_contract
    if isinstance(raw_contract, str):
        p = Path(raw_contract)
        if not p.is_absolute() and contracts_base_dir is not None:
            p = (contracts_base_dir / p).resolve()
        return p
    raise CatalogError("CATALOG-PUBLICATION", f"Unsupported ODCS contract reference: {raw_contract!r}")


def _format_key_template(template: str, ctx: Mapping[str, Any]) -> str:
    try:
        rendered = template.format(**ctx)
    except KeyError as exc:
        raise CatalogError("CATALOG-PUBLICATION", f"key_template {template!r} missing field {exc}") from exc
    return _safe_rel_path(rendered.lstrip("/"), allow_equals=True)


LOOKUP_KEYS_EXT = "urn:ddk:catalog:lookup-keys"
KEY_INDEXES_EXT = "urn:ddk:catalog:key-indexes"
KEY_INDEX_REFUSED = "CATALOG-KEY-INDEX"
PUBLISHER_DISCOVERY_EXT = "urn:ddk:publisher:discovery"
_VALID_LOOKUP_KEY_CARDINALITIES = frozenset({"one-to-many", "partial", "many-to-many"})


def _validate_lookup_keys(raw: Any) -> list[dict[str, Any]]:
    _need(isinstance(raw, (list, tuple)), f"{LOOKUP_KEYS_EXT} must be a list of lookup-key declarations")
    out: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw):
        _need(isinstance(entry, Mapping), f"{LOOKUP_KEYS_EXT}[{idx}] must be an object")
        ds = entry.get("dataset")
        _need(isinstance(ds, str) and bool(ds.strip()), f"{LOOKUP_KEYS_EXT}[{idx}].dataset must be a non-empty string")
        raw_fields = entry.get("fields")
        _need(
            isinstance(raw_fields, (list, tuple)) and 1 <= len(raw_fields) <= 16,
            f"{LOOKUP_KEYS_EXT}[{idx}].fields must be a list of 1 to 16 field names",
        )
        fields: list[str] = []
        for field_name in raw_fields:
            _need(
                isinstance(field_name, str) and 1 <= len(field_name.strip()) <= 128,
                f"{LOOKUP_KEYS_EXT}[{idx}].fields entries must be non-empty strings <= 128 chars",
            )
            fields.append(field_name.strip())
        _need(len(set(fields)) == len(fields), f"{LOOKUP_KEYS_EXT}[{idx}].fields must not contain duplicates")
        cardinality = entry.get("cardinality", "one-to-many")
        _need(
            isinstance(cardinality, str) and cardinality.strip() in _VALID_LOOKUP_KEY_CARDINALITIES,
            f"{LOOKUP_KEYS_EXT}[{idx}].cardinality must be one of {sorted(_VALID_LOOKUP_KEY_CARDINALITIES)}",
        )
        normalized: dict[str, Any] = {
            "dataset": ds.strip(),
            "fields": fields,
            "cardinality": cardinality.strip(),
        }
        if "meaning" in entry and entry["meaning"] is not None:
            _need(
                isinstance(entry["meaning"], str) and bool(entry["meaning"].strip()),
                f"{LOOKUP_KEYS_EXT}[{idx}].meaning must be a non-empty string when provided",
            )
            normalized["meaning"] = entry["meaning"].strip()
        out.append(normalized)
    return out


@contextmanager
def _key_index_refusal():
    """Give every refusal of this optional extension one code, so that a publisher can publish without it."""
    try:
        yield
    except ValueError as exc:
        message = str(exc) if KEY_INDEXES_EXT in str(exc) else f"{KEY_INDEXES_EXT}: {exc}"
        raise CatalogError(KEY_INDEX_REFUSED, message) from exc


_KEY_INDEX_REQUIRED = {"dataset", "columns", "url", "sha256", "byteSize", "rows", "unique"}
_KEY_INDEX_OPTIONAL = {"footerSha256", "etag"}


@_key_index_refusal()
def _validate_key_indexes(raw: Any) -> dict[str, Any] | None:
    """Check the exact shape of the index references. An empty list omits the extension."""
    _need(isinstance(raw, Mapping) and set(raw) == {"schemaVersion", "indexes"}
          and type(raw["schemaVersion"]) is int and raw["schemaVersion"] == 1,
          f"{KEY_INDEXES_EXT} must hold only schemaVersion=1 and indexes")
    _need(isinstance(raw["indexes"], (list, tuple)), f"{KEY_INDEXES_EXT}.indexes must be a list")
    out: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw["indexes"]):
        label = f"{KEY_INDEXES_EXT}[{idx}]"
        _need(isinstance(entry, Mapping)
              and _KEY_INDEX_REQUIRED <= set(entry) <= (_KEY_INDEX_REQUIRED | _KEY_INDEX_OPTIONAL),
              f"{label} must hold dataset, columns, url, sha256, byteSize, rows and unique"
              " (and optionally footerSha256, etag)")
        _need(isinstance(entry["dataset"], str) and bool(entry["dataset"].strip()),
              f"{label}.dataset must be a non-empty string")
        columns = entry["columns"]
        _need(isinstance(columns, (list, tuple)) and 1 <= len(columns) <= 8
              and all(isinstance(c, str) and c for c in columns) and len(set(columns)) == len(columns),
              f"{label}.columns must list 1 to 8 distinct column names in index order")
        _need(_validate_external_http_url(entry["url"]) == entry["url"], f"{label}.url must be an exact HTTPS URL")
        _need(isinstance(entry["sha256"], str) and bool(_HEX64.fullmatch(entry["sha256"])),
              f"{label}.sha256 must be 64-character lowercase hex")
        _need(type(entry["byteSize"]) is int and entry["byteSize"] > 0, f"{label}.byteSize must be a positive integer")
        _need(type(entry["rows"]) is int and entry["rows"] >= 0, f"{label}.rows must be a non-negative integer")
        _need(type(entry["unique"]) is bool, f"{label}.unique must be true or false")
        if "footerSha256" in entry:
            _need(isinstance(entry["footerSha256"], str) and bool(_HEX64.fullmatch(entry["footerSha256"])),
                  f"{label}.footerSha256 must be 64-character lowercase hex")
        if "etag" in entry:
            etag = entry["etag"]
            _need(
                isinstance(etag, str) and etag == etag.strip() and _norm_etag(etag) is not None,
                f"{label}.etag must be a valid strong ETag without surrounding whitespace",
            )
        out.append({**entry, "dataset": entry["dataset"].strip(), "columns": list(columns)})
    return {"schemaVersion": 1, "indexes": out} if out else None


def _external_search_extensions(raw, overrides=None):
    from .serenedb_policy import SEARCH_SOURCE_MAP, validate_search_source_map

    selected = {}
    for extensions in (raw, overrides):
        if extensions is None:
            continue
        _need(isinstance(extensions, Mapping), "External generation extensions must be an object")
        if SEARCH_SOURCE_MAP in extensions:
            selected[SEARCH_SOURCE_MAP] = validate_search_source_map(extensions[SEARCH_SOURCE_MAP])
        if LOOKUP_KEYS_EXT in extensions:
            validated_lookup = _validate_lookup_keys(extensions[LOOKUP_KEYS_EXT])
            if validated_lookup:
                selected[LOOKUP_KEYS_EXT] = validated_lookup
            else:
                selected.pop(LOOKUP_KEYS_EXT, None)
        if KEY_INDEXES_EXT in extensions:
            validated_indexes = _validate_key_indexes(extensions[KEY_INDEXES_EXT])
            if validated_indexes:
                selected[KEY_INDEXES_EXT] = validated_indexes
            else:
                selected.pop(KEY_INDEXES_EXT, None)
        if PUBLISHER_DISCOVERY_EXT in extensions:
            raw_disc = extensions[PUBLISHER_DISCOVERY_EXT]
            if raw_disc is None:
                selected.pop(PUBLISHER_DISCOVERY_EXT, None)
            else:
                schema_ver = raw_disc.get("schemaVersion") if isinstance(raw_disc, Mapping) else None
                _need(
                    isinstance(raw_disc, Mapping)
                    and isinstance(schema_ver, int)
                    and not isinstance(schema_ver, bool)
                    and schema_ver == 1,
                    f"{PUBLISHER_DISCOVERY_EXT} must be an object with schemaVersion=1",
                )
                selected[PUBLISHER_DISCOVERY_EXT] = deepcopy(dict(raw_disc))
    return selected


def _try_normalize_product_alias(name: Any) -> str | None:
    if not isinstance(name, str):
        return None
    cleaned = re.sub(r"[^a-z0-9-]+", "-", name.strip().lower()).strip("-")
    if cleaned and _ALIAS_SAFE.fullmatch(cleaned):
        return cleaned
    return None


def _normalize_product_alias(name: Any, *, context: str = "External product") -> str:
    cleaned = _try_normalize_product_alias(name)
    _need(cleaned is not None, f"{context} alias {name!r} cannot be normalized to a valid DDK artifact alias")
    return cleaned


def _normalize_external_products(raw_products: Any, *, context: str = "External generation 'products'") -> list[tuple[str, dict[str, Any]]]:
    """Normalize multi-product inputs (mapping of alias -> ODPS doc, or sequence of ODPS product specs)."""
    entries: list[tuple[str, dict[str, Any]]] = []
    seen_aliases: set[str] = set()
    if isinstance(raw_products, Mapping):
        _need(bool(raw_products), f"{context} must not be empty")
        for raw_alias, raw_doc in raw_products.items():
            _need(isinstance(raw_alias, str) and bool(raw_alias.strip()), f"{context} keys must be non-empty strings")
            alias = _normalize_product_alias(raw_alias, context=f"{context}[{raw_alias!r}]")
            _need(isinstance(raw_doc, Mapping), f"{context}[{raw_alias!r}] must be an ODPS product object")
            doc = deepcopy(dict(raw_doc))
            _need(
                isinstance(doc.get("id"), str) and bool(doc["id"].strip()),
                f"{context}[{raw_alias!r}] requires a non-empty string 'id'",
            )
            _need(alias not in seen_aliases, f"Duplicate external product alias {alias!r}")
            seen_aliases.add(alias)
            entries.append((alias, doc))
        entries.sort(key=lambda pair: pair[0])
        return entries

    if isinstance(raw_products, (list, tuple)):
        _need(bool(raw_products), f"{context} must not be empty")
        for idx, item in enumerate(raw_products):
            label = f"{context}[{idx}]"
            _need(isinstance(item, Mapping), f"{label} must be an ODPS product object")
            if "product" in item and isinstance(item["product"], Mapping) and "kind" not in item:
                unknown = set(item) - {"alias", "product"}
                _need(not unknown, f"{label} wrapper has unsupported keys: {sorted(unknown)}")
                raw_alias = item.get("alias")
                doc = deepcopy(dict(item["product"]))
            else:
                doc = deepcopy(dict(item))
                raw_alias = doc.pop("alias", None)
            _need(
                isinstance(doc.get("id"), str) and bool(doc["id"].strip()),
                f"{label} requires a non-empty string 'id'",
            )
            if raw_alias is not None:
                alias = _normalize_product_alias(raw_alias, context=label)
            else:
                alias = _try_normalize_product_alias(doc.get("name"))
                if alias is None:
                    id_parts = [part for part in re.split(r"[:/#]+", doc["id"].strip()) if part]
                    if id_parts:
                        alias = _try_normalize_product_alias(id_parts[-1])
                _need(
                    alias is not None,
                    f"{label} requires an explicit 'alias' or normalizable 'name'/'id'",
                )
            _need(alias not in seen_aliases, f"Duplicate external product alias {alias!r}")
            seen_aliases.add(alias)
            entries.append((alias, doc))
        entries.sort(key=lambda pair: pair[0])
        return entries

    raise CatalogError("CATALOG-PUBLICATION", f"{context} must be a non-empty mapping or sequence of ODPS product objects")


def _validate_raw_series(raw_series: Any, *, context: str) -> list[dict[str, Any]]:
    _need(
        isinstance(raw_series, (list, tuple)) and all(isinstance(item, Mapping) for item in raw_series),
        f"{context} must be a list of DatasetSeries objects",
    )
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_series):
        label = f"{context}[{idx}]"
        s_copy = deepcopy(dict(item))
        s_id = s_copy.get("id")
        _need(isinstance(s_id, str) and bool(s_id.strip()), f"{label} requires a non-empty string 'id'")
        members = s_copy.get("members")
        _need(
            isinstance(members, (list, tuple)) and bool(members) and all(isinstance(m, Mapping) for m in members),
            f"{label}.members must be a non-empty list of member objects",
        )
        s_copy["members"] = [deepcopy(dict(m)) for m in members]
        out.append(s_copy)
    return out


def _canonical_series_for_bundle(
    raw_series: Sequence[Mapping[str, Any]],
    *,
    alias_by_table: Mapping[str, str],
    alias_by_dataset_id: Mapping[str, str],
) -> list[dict[str, Any]]:
    """Normalize series dataset references and sort canonically while preserving conflicts/ties for resolve_series()."""
    normalized: list[dict[str, Any]] = []
    for s_entry in raw_series:
        s_copy = deepcopy(dict(s_entry))
        norm_members: list[dict[str, Any]] = []
        for m in s_copy.get("members") or ():
            m_copy = deepcopy(dict(m))
            ds_ref = m_copy.get("dataset")
            if isinstance(ds_ref, str):
                trimmed = ds_ref.strip()
                m_copy["dataset"] = alias_by_table.get(trimmed) or alias_by_dataset_id.get(trimmed) or trimmed
            norm_members.append(m_copy)
        norm_members.sort(key=lambda m: json_dumps(m, sort_keys=True))
        s_copy["members"] = norm_members
        normalized.append(s_copy)
    normalized.sort(key=lambda s: (str(s.get("id", "")), json_dumps(s, sort_keys=True)))
    return normalized


def _rebind_publisher_discovery_target(
    target: Any,
    staged_by_ref: Mapping[str, Mapping[str, str]],
    *,
    label: str,
) -> Any:
    _need(isinstance(target, Mapping), f"{PUBLISHER_DISCOVERY_EXT} {label} must be an object")

    def _resolve_target_dataset(target_kind: str) -> Mapping[str, str]:
        supplied_refs: list[tuple[str, str]] = []
        for key in ("datasetId", "dataset", "alias"):
            if key in target and target[key] is not None:
                val = target[key]
                _need(
                    isinstance(val, str) and bool(val.strip()),
                    f"{PUBLISHER_DISCOVERY_EXT} {label} {target_kind} target.{key} must be a non-empty string",
                )
                supplied_refs.append((key, val.strip()))
        _need(
            bool(supplied_refs),
            f"{PUBLISHER_DISCOVERY_EXT} {label} {target_kind} target requires a non-empty datasetId or dataset alias",
        )
        resolved: list[tuple[str, str, Mapping[str, str]]] = []
        for key, ref_val in supplied_refs:
            staged_entry = staged_by_ref.get(ref_val)
            _need(
                staged_entry is not None,
                f"{PUBLISHER_DISCOVERY_EXT} {label} targets unknown dataset {ref_val!r}",
            )
            resolved.append((key, ref_val, staged_entry))
        first_key, first_ref, first_staged = resolved[0]
        for other_key, other_ref, other_staged in resolved[1:]:
            _need(
                other_staged["datasetId"] == first_staged["datasetId"],
                f"{PUBLISHER_DISCOVERY_EXT} {label} has conflicting dataset references: "
                f"{first_key}={first_ref!r} vs {other_key}={other_ref!r}",
            )
        return first_staged

    kind = target.get("kind")
    if kind == "dataset":
        staged = _resolve_target_dataset("dataset")
        raw_def = target.get("definition")
        if raw_def is not None:
            _need(
                isinstance(raw_def, Mapping),
                f"{PUBLISHER_DISCOVERY_EXT} {label} target.definition must be an object when provided",
            )
            unknown_def_keys = set(raw_def) - {"contractId", "version", "object", "sourceSha256"}
            _need(
                not unknown_def_keys,
                f"{PUBLISHER_DISCOVERY_EXT} {label} target.definition has unsupported keys: {sorted(unknown_def_keys)}",
            )
            for field_name in ("contractId", "version", "object"):
                if field_name in raw_def and raw_def[field_name] is not None:
                    _need(
                        raw_def[field_name] == staged[field_name],
                        f"{PUBLISHER_DISCOVERY_EXT} {label} target.definition.{field_name} "
                        f"{raw_def[field_name]!r} disagrees with staged dataset {staged['alias']!r} "
                        f"({staged[field_name]!r})",
                    )
            if "sourceSha256" in raw_def and raw_def["sourceSha256"] is not None:
                _need(
                    isinstance(raw_def["sourceSha256"], str),
                    f"{PUBLISHER_DISCOVERY_EXT} {label} target.definition.sourceSha256 must be a string",
                )
        rebound = {k: deepcopy(v) for k, v in target.items() if k not in {"dataset", "alias"}}
        rebound["kind"] = "dataset"
        rebound["datasetId"] = staged["datasetId"]
        rebound["definition"] = {
            "contractId": staged["contractId"],
            "version": staged["version"],
            "object": staged["object"],
            "sourceSha256": staged["sourceSha256"],
        }
        return rebound
    if kind in {"version", "representation"}:
        staged = _resolve_target_dataset(kind)
        rebound = {k: deepcopy(v) for k, v in target.items() if k not in {"dataset", "alias"}}
        rebound["datasetId"] = staged["datasetId"]
        return rebound
    return deepcopy(dict(target))


def _rebind_publisher_discovery(
    disc: Mapping[str, Any],
    staged_by_ref: Mapping[str, Mapping[str, str]],
) -> dict[str, Any]:
    """Rebind dataset target definitions in ``urn:ddk:publisher:discovery`` to post-mutation staged ODCS contracts."""
    out = deepcopy(dict(disc))
    if "records" in out and out["records"] is not None:
        _need(isinstance(out["records"], list), f"{PUBLISHER_DISCOVERY_EXT}.records must be a list")
        for idx, rec in enumerate(out["records"]):
            _need(isinstance(rec, dict), f"{PUBLISHER_DISCOVERY_EXT}.records[{idx}] must be an object")
            if "target" in rec:
                rec["target"] = _rebind_publisher_discovery_target(
                    rec["target"], staged_by_ref, label=f"records[{idx}].target",
                )
            if "reuse" in rec and rec["reuse"] is not None:
                _need(isinstance(rec["reuse"], list), f"{PUBLISHER_DISCOVERY_EXT}.records[{idx}].reuse must be a list")
                for lidx, link in enumerate(rec["reuse"]):
                    _need(isinstance(link, dict), f"{PUBLISHER_DISCOVERY_EXT}.records[{idx}].reuse[{lidx}] must be an object")
                    if "target" in link:
                        link["target"] = _rebind_publisher_discovery_target(
                            link["target"], staged_by_ref, label=f"records[{idx}].reuse[{lidx}].target",
                        )
    if "guides" in out and out["guides"] is not None:
        _need(isinstance(out["guides"], list), f"{PUBLISHER_DISCOVERY_EXT}.guides must be a list")
        for gidx, guide in enumerate(out["guides"]):
            _need(isinstance(guide, dict), f"{PUBLISHER_DISCOVERY_EXT}.guides[{gidx}] must be an object")
            if "links" in guide and guide["links"] is not None:
                _need(isinstance(guide["links"], list), f"{PUBLISHER_DISCOVERY_EXT}.guides[{gidx}].links must be a list")
                for lidx, link in enumerate(guide["links"]):
                    _need(isinstance(link, dict), f"{PUBLISHER_DISCOVERY_EXT}.guides[{gidx}].links[{lidx}] must be an object")
                    if "target" in link:
                        link["target"] = _rebind_publisher_discovery_target(
                            link["target"], staged_by_ref, label=f"guides[{gidx}].links[{lidx}].target",
                        )
    return out


def normalize_external_generation_descriptor(
    descriptor: Mapping[str, Any] | Path | str,
    *,
    extensions: Mapping[str, Any] | None = None,
    base_url: str | None = None,
    key_template: str | None = None,
    contracts_base_dir: Path | None = None,
    allow_insecure_http: bool = False,
) -> dict[str, Any]:
    """Normalize a generic external-generation descriptor/manifest into canonical ``ExternalTableSpec`` inputs."""
    base_dir = contracts_base_dir
    if isinstance(descriptor, (Path, str)):
        desc_path = Path(descriptor).resolve()
        raw = read_json(desc_path).value
        if base_dir is None:
            base_dir = desc_path.parent
    elif isinstance(descriptor, Mapping):
        raw = deepcopy(dict(descriptor))
    else:
        raise CatalogError("CATALOG-PUBLICATION", "External generation descriptor must be a mapping or JSON file path")

    _need(isinstance(raw, dict), "External generation descriptor must be a JSON object")
    search_extensions = _external_search_extensions(raw.get("extensions"), extensions)
    eff_base_url = (base_url or raw.get("base_url") or raw.get("public_base_url") or "").rstrip("/") or None
    eff_template = key_template or raw.get("key_template")
    manifest_ctx = {
        k: v for k, v in raw.items()
        if isinstance(k, str) and isinstance(v, (str, int))
    }

    raw_tables = raw.get("tables")
    if raw_tables is None and isinstance(raw.get("files"), (Mapping, list)):
        contracts_map = raw.get("contracts") or {}
        files_val = raw["files"]
        raw_tables = []
        if isinstance(files_val, Mapping):
            for fname, entry in files_val.items():
                if not isinstance(entry, Mapping):
                    continue
                if not str(fname).endswith(".parquet") and "table_name" not in entry and "table" not in entry:
                    continue
                tname = entry.get("table_name") or entry.get("table") or PurePosixPath(str(fname)).stem
                contract_ref = entry.get("contract") or entry.get("contract_path") or contracts_map.get(tname) or contracts_map.get(str(fname))
                _need(contract_ref is not None, f"Missing ODCS contract mapping for file {fname!r}")
                raw_tables.append({
                    **dict(entry),
                    "table_name": tname,
                    "filename": PurePosixPath(str(fname)).name,
                    "contract": contract_ref,
                })
        else:
            for entry in files_val:
                if not isinstance(entry, Mapping):
                    continue
                fname = entry.get("filename") or entry.get("path") or entry.get("remote_key") or ""
                tname = entry.get("table_name") or entry.get("table") or PurePosixPath(str(fname)).stem
                contract_ref = entry.get("contract") or entry.get("contract_path") or contracts_map.get(tname)
                _need(contract_ref is not None, f"Missing ODCS contract mapping for table {tname!r}")
                raw_tables.append({**dict(entry), "table_name": tname, "contract": contract_ref})

    _need(isinstance(raw_tables, (list, Mapping)) and bool(raw_tables),
          "External generation descriptor requires nonempty 'tables' (or 'files' + 'contracts')")

    if isinstance(raw_tables, Mapping):
        table_entries = [
            {**dict(val), "table_name": val.get("table_name") or key}
            for key, val in raw_tables.items()
        ]
    else:
        table_entries = [dict(item) for item in raw_tables]

    normalized_tables: list[ExternalTableSpec] = []
    for entry in table_entries:
        table_name = entry.get("table_name") or entry.get("table") or entry.get("name")
        _need(isinstance(table_name, str) and bool(table_name), "External table entry requires table_name")
        contract_in = entry.get("contract") or entry.get("contract_path") or entry.get("odcs")
        _need(contract_in is not None, f"External table {table_name!r} requires an ODCS v3.2.0 contract")
        contract = _resolve_contract_input(contract_in, contracts_base_dir=base_dir)
        partition_keys = tuple(entry.get("partition_keys") or ())
        raw_source_mode = (
            entry.get("source_mode")
            if "source_mode" in entry
            else entry.get("sourceMode")
            if "sourceMode" in entry
            else raw.get("source_mode")
            if "source_mode" in raw
            else raw.get("sourceMode", "pinned")
        )
        _validate_source_mode(raw_source_mode, context=f"External table {table_name!r}")

        raw_members = entry.get("members") or entry.get("shards")
        if raw_members is None:
            raw_members = [entry]

        table_ctx = {
            **manifest_ctx,
            **{k: v for k, v in entry.items() if isinstance(k, str) and isinstance(v, (str, int))},
            "table": table_name,
            "table_name": table_name,
        }
        if "generation" in table_ctx and isinstance(table_ctx["generation"], str):
            table_ctx["generation_hex"] = table_ctx["generation"].removeprefix("sha256:")

        member_specs: list[ExternalParquetObjectSpec] = []
        for idx, m in enumerate(raw_members):
            m_ctx = {
                **table_ctx,
                **{k: v for k, v in m.items() if isinstance(k, str) and isinstance(v, (str, int))},
            }
            if "generation" in m_ctx and isinstance(m_ctx["generation"], str):
                m_ctx["generation_hex"] = m_ctx["generation"].removeprefix("sha256:")
            m_url = m.get("url")
            m_key = m.get("remote_key") or m.get("key") or m.get("path")
            if m_key is None and eff_template:
                m_key = _format_key_template(eff_template, m_ctx)
            if m_key is None and isinstance(m_url, str) and eff_base_url and m_url.startswith(eff_base_url + "/"):
                m_key = m_url[len(eff_base_url) + 1 :]
            _need(isinstance(m_key, str) and bool(m_key),
                  f"External member #{idx} on table {table_name!r} requires remote_key (or key_template)")
            if m_url is None and eff_base_url:
                clean_base = _validate_external_http_url(eff_base_url, allow_insecure_http=allow_insecure_http).rstrip("/")
                m_url = urljoin(clean_base + "/", m_key.lstrip("/"))
            m_sha = m.get("sha256")
            if raw_source_mode == "pinned":
                _need(
                    isinstance(m_sha, str) and bool(_HEX64.fullmatch(m_sha)),
                    f"External member #{idx} on table {table_name!r} requires 64-hex lowercase sha256",
                )
            elif m_sha is not None:
                _need(
                    isinstance(m_sha, str) and bool(_HEX64.fullmatch(m_sha)),
                    f"External member #{idx} on table {table_name!r} sha256 must be 64-hex lowercase when provided",
                )
            m_size = m.get("size") if "size" in m else (m.get("byte_size") if "byte_size" in m else (m.get("bytes") if "bytes" in m else m.get("byteSize")))
            m_rows = m.get("rows") if "rows" in m else (m.get("row_count") if "row_count" in m else m.get("rowCount"))
            out_name = m.get("output_name") or (table_name if len(raw_members) == 1 else f"{table_name}__{idx}")
            member_specs.append(
                ExternalParquetObjectSpec(
                    table_name=table_name,
                    remote_key=m_key,
                    sha256=m_sha,
                    size=m_size,
                    rows=m_rows,
                    url=m_url,
                    blake3=m.get("blake3"),
                    md5=m.get("md5"),
                    footer_sha256=m.get("footer_sha256") or m.get("footerSha256"),
                    etag=m.get("etag"),
                    partition_values=m.get("partition_values") or {},
                    output_name=out_name,
                    allow_insecure_http=allow_insecure_http,
                )
            )

        ice_snap = None
        if entry.get("iceberg_snapshot") is not None:
            raw_snap = entry["iceberg_snapshot"]
            ice_snap = raw_snap if isinstance(raw_snap, IcebergTableSnapshotSpec) else IcebergTableSnapshotSpec(**raw_snap)
        elif entry.get("iceberg_metadata") is not None:
            ice_snap = IcebergTableSnapshotSpec.from_metadata(
                entry["iceberg_metadata"],
                metadata_location=entry.get("iceberg_metadata_location"),
                table_name=table_name,
                remote_rel_key=entry.get("iceberg_remote_key"),
                include_bytes=True,
            )

        normalized_tables.append(
            ExternalTableSpec(
                table_name=table_name,
                contract=contract,
                members=tuple(member_specs),
                partition_keys=partition_keys,
                contract_object=entry.get("contract_object"),
                catalog_id=entry.get("catalog_id"),
                title=entry.get("title"),
                description=entry.get("description"),
                withheld_columns=tuple(entry.get("withheld_columns") or ()),
                iceberg_snapshot=ice_snap,
                default_integer=entry.get("default_integer", "long"),
                schema_profile=entry.get("schema_profile") or entry.get("profile") or raw.get("schema_profile") or raw.get("profile"),
                normalize_arrow_encodings=bool(
                    entry.get("normalize_arrow_encodings", raw.get("normalize_arrow_encodings", False))
                ),
                check_column_order=bool(
                    entry.get("check_column_order", raw.get("check_column_order", True))
                ),
                source_mode=raw_source_mode,
                role=entry.get("role", "source_record"),
                origin=entry.get("origin", "publisher"),
                layer=entry.get("layer"),
                model=entry.get("model"),
                row_meaning=entry["row_meaning"] if "row_meaning" in entry else entry.get("rowMeaning"),
                series=entry.get("series"),
            )
        )

    raw_identities = raw.get("identities")
    if raw_identities is not None:
        _need(
            isinstance(raw_identities, (list, tuple)) and all(isinstance(item, Mapping) for item in raw_identities),
            "External generation descriptor 'identities' must be a list of objects",
        )
    raw_product = raw.get("product")
    raw_products = raw.get("products")
    if raw_product is not None and raw_products is not None:
        raise CatalogError("CATALOG-PUBLICATION", "External generation descriptor cannot declare both 'product' and 'products'")
    if raw_product is not None:
        _need(isinstance(raw_product, Mapping), "External generation descriptor 'product' must be an object")
    normalized_products: tuple[tuple[str, dict[str, Any]], ...] | None = None
    if raw_products is not None:
        normalized_products = tuple(_normalize_external_products(raw_products, context="External generation descriptor 'products'"))
    raw_series = raw.get("series")
    normalized_series: tuple[dict[str, Any], ...] = ()
    if raw_series is not None:
        normalized_series = tuple(_validate_raw_series(raw_series, context="External generation descriptor 'series'"))

    return {
        "tables": tuple(normalized_tables),
        **({"extensions": search_extensions} if search_extensions else {}),
        "dataset": raw.get("dataset"),
        "catalog_id": raw.get("catalog_id"),
        "project_id": raw.get("project_id"),
        "version": raw.get("version"),
        "authority": raw.get("authority"),
        "purpose": raw.get("purpose"),
        "observed_at": raw.get("observed_at"),
        "source_release_id": raw.get("release_id"),
        "audience": raw.get("audience"),
        "relationships": tuple(raw.get("relationships") or ()),
        "identities": tuple(deepcopy(dict(item)) for item in (raw_identities or ())),
        "series": normalized_series,
        "product": raw.get("product"),
        "products": normalized_products,
        "base_url": eff_base_url,
        "imports": raw.get("imports"),
        "derivations": tuple(raw.get("derivations") or ()),
        "read_presets": tuple(raw.get("read_presets") or raw.get("readPresets") or ()),
    }


def _iceberg_leaf_field_ids_for_physical_columns(
    properties: Sequence[Mapping[str, Any]],
    physical_top_names: set[str] | None,
) -> tuple[int, ...]:
    """Return Iceberg leaf field IDs matching physical Parquet columns while preserving full schema IDs."""
    next_id = [0]
    leaf_ids: list[int] = []

    def _alloc_id() -> int:
        next_id[0] += 1
        return next_id[0]

    def _visit_type(prop: Mapping[str, Any], current_id: int, include: bool) -> None:
        logical = str(prop.get("logicalType") or "string").lower()
        if logical == "object":
            for sub in prop.get("properties") or ():
                if not isinstance(sub, Mapping) or "name" not in sub:
                    continue
                sub_id = _alloc_id()
                _visit_type(sub, sub_id, include)
        elif logical == "array" and isinstance(prop.get("items"), Mapping):
            elem_id = _alloc_id()
            _visit_type(prop["items"], elem_id, include)
        elif include:
            leaf_ids.append(current_id)

    for prop in properties:
        fid = _alloc_id()
        include = physical_top_names is None or str(prop.get("name")) in physical_top_names
        _visit_type(prop, fid, include)
    return tuple(leaf_ids)


def _read_member_footer_stats_for_bundle(
    table: ExternalTableSpec,
    member: ExternalParquetObjectSpec,
    properties: Sequence[Mapping[str, Any]],
    *,
    local_path: Path | None,
    storage: Any | None,
    strict_column_count: bool,
) -> ParquetFooterStats | None:
    """Zero-copy read of ParquetFooterStats for one external member when local_path or storage is available."""
    if member.size is None or (local_path is None and storage is None):
        return None
    full_leaf_ids = iceberg_leaf_field_ids(properties)
    if not table.partition_keys:
        return read_parquet_footer_stats(
            local_path=local_path,
            storage=storage,
            remote_key=member.remote_key,
            expected_size=member.size,
            leaf_field_ids=full_leaf_ids,
            strict_column_count=strict_column_count,
        )
    # Partitioned tables may either keep partition columns inside Parquet (hive_partitioning=false)
    # or omit Hive partition columns from the physical Parquet schema.
    import pyarrow.parquet as pq

    if local_path is not None and local_path.is_file():
        pf = pq.ParquetFile(local_path)
    elif storage is not None:
        reader = _ObjectStorageRangeFile(storage, member.remote_key, expected_size=member.size)
        pf = pq.ParquetFile(reader)
    else:
        raise CatalogError(
            "CATALOG-PUBLICATION",
            f"Neither an existing local_path ({local_path!r}) nor storage is available "
            f"to inspect Parquet footer for {member.remote_key!r}",
        )
    physical_top = set(pf.schema_arrow.names)
    declared_top = {str(p["name"]) for p in properties if isinstance(p, Mapping) and "name" in p}
    omitted = declared_top - physical_top
    if omitted and omitted <= set(table.partition_keys):
        eff_leaf_ids = _iceberg_leaf_field_ids_for_physical_columns(properties, physical_top)
    else:
        eff_leaf_ids = full_leaf_ids
    return read_parquet_footer_stats(
        local_path=local_path,
        storage=storage,
        remote_key=member.remote_key,
        expected_size=member.size,
        leaf_field_ids=eff_leaf_ids,
        strict_column_count=strict_column_count,
    )


def _default_iceberg_snapshot_for_table(
    table: ExternalTableSpec,
    schema_obj: Mapping[str, Any],
    *,
    catalog_id: str,
    destination: RemoteDestination,
    seed_release_key: str,
    timestamp_ms: int,
    audience: str,
    emit_avro_manifests: bool = False,
    resolved_member_urls: Mapping[tuple[str, str], str] | None = None,
    footer_stats_by_member: Mapping[tuple[str, str], ParquetFooterStats] | None = None,
) -> IcebergTableSnapshotSpec:
    public_base = (destination.properties.get("public_base_url") or "").rstrip("/")
    use_https_uris = bool(public_base) and (audience == "public" or public_base.startswith(("http://", "https://")))
    rel_meta_key = f"iceberg/{table.table_name}/metadata/{seed_release_key[:16]}.metadata.json"
    rel_manifest_key = f"iceberg/{table.table_name}/metadata/manifest-{seed_release_key[:16]}.avro"
    rel_list_key = f"iceberg/{table.table_name}/metadata/snap-{seed_release_key[:16]}.avro"
    if use_https_uris:
        table_loc = f"{public_base}/{destination.release_prefix}/{seed_release_key}/iceberg/{table.table_name}"
        meta_loc = f"{public_base}/{destination.release_prefix}/{seed_release_key}/{rel_meta_key}"
        manifest_loc = f"{table_loc}/metadata/manifest-{seed_release_key[:16]}.avro"
        manifest_list = f"{table_loc}/metadata/snap-{seed_release_key[:16]}.avro"
    else:
        table_loc = f"{destination.owned_prefix.rstrip('/')}/{destination.release_prefix}/{seed_release_key}/iceberg/{table.table_name}"
        meta_loc = f"{destination.owned_prefix.rstrip('/')}/{destination.release_prefix}/{seed_release_key}/{rel_meta_key}"
        manifest_loc = f"{table_loc}/metadata/manifest-{seed_release_key[:16]}.avro"
        manifest_list = f"{table_loc}/metadata/snap-{seed_release_key[:16]}.avro"

    table_uuid = str(uuid5(NAMESPACE_URL, f"{catalog_id}:{table.table_name}"))
    if table.source_mode == "live_external":
        snapshot_seed = {
            "table": table.table_name,
            "source_mode": table.source_mode,
            "members": [
                {
                    "remote_key": m.remote_key,
                    **({"sha256": m.sha256} if m.sha256 is not None else {}),
                    **({"size": m.size} if m.size is not None else {}),
                    **({"rows": m.rows} if m.rows is not None else {}),
                }
                for m in table.members
            ],
        }
        total_rows = sum(m.rows for m in table.members if m.rows is not None)
    else:
        snapshot_seed = {
            "table": table.table_name,
            "members": [{"remote_key": m.remote_key, "sha256": m.sha256, "size": m.size, "rows": m.rows} for m in table.members],
        }
        total_rows = sum(m.rows for m in table.members)
    snapshot_id = int.from_bytes(sha256(_canonical_json_bytes(snapshot_seed)).digest()[:8], "big") & ((1 << 63) - 1)
    if snapshot_id == 0:
        snapshot_id = 1

    data_files_arg: tuple[IcebergDataFileSpec, ...] | None = None
    if emit_avro_manifests:
        df_list: list[IcebergDataFileSpec] = []
        for m in table.members:
            _need(
                m.size is not None and m.rows is not None,
                f"emit_avro_manifests requires concrete size and rows on {table.table_name!r} member {m.remote_key!r}",
            )
            m_url = (resolved_member_urls or {}).get((table.table_name, m.remote_key)) or m.url
            if not m_url:
                if use_https_uris:
                    m_url = f"{public_base}/{m.remote_key.lstrip('/')}"
                else:
                    m_url = f"{destination.owned_prefix.rstrip('/')}/{m.remote_key.lstrip('/')}"
            df_list.append(
                IcebergDataFileSpec(
                    file_path=m_url,
                    file_size_in_bytes=m.size,
                    record_count=m.rows,
                    partition_values=m.partition_values,
                    footer_stats=(footer_stats_by_member or {}).get((table.table_name, m.remote_key)),
                )
            )
        data_files_arg = tuple(df_list)

    snap = synthesize_iceberg_v2_snapshot(
        table_name=table.table_name,
        properties=schema_obj.get("properties") or (),
        table_location=table_loc,
        metadata_location=meta_loc,
        table_uuid=table_uuid,
        snapshot_id=snapshot_id,
        timestamp_ms=timestamp_ms,
        manifest_list=manifest_list,
        partition_keys=table.partition_keys,
        summary={
            "operation": "append",
            "total-records": str(total_rows),
            "total-data-files": str(len(table.members)),
            "ddk.external-custody": "live-external" if table.source_mode == "live_external" else "immutable-zero-copy",
        },
        remote_rel_key=rel_meta_key,
        include_bytes=True,
        default_integer=table.default_integer,
        include_name_mapping=True,
        data_files=data_files_arg,
        manifest_url=manifest_loc if emit_avro_manifests else None,
        manifest_rel_key=rel_manifest_key if emit_avro_manifests else None,
        manifest_list_rel_key=rel_list_key if emit_avro_manifests else None,
    )
    if snap.avro_artifacts:
        prefix = f"{destination.release_prefix}/{seed_release_key}"
        bound_arts = tuple(
            IcebergAvroArtifact(
                table_name=art.table_name,
                kind=art.kind,
                rel_key=art.rel_key,
                url=art.url,
                data=art.data,
                sha256=art.sha256,
                remote_key=f"{prefix}/{art.rel_key}",
            )
            for art in snap.avro_artifacts
        )
        snap = IcebergTableSnapshotSpec(
            metadata_location=snap.metadata_location,
            metadata_sha256=snap.metadata_sha256,
            snapshot_id=snap.snapshot_id,
            schema_id=snap.schema_id,
            manifest_list=snap.manifest_list,
            table_name=snap.table_name,
            table_uuid=snap.table_uuid,
            metadata_bytes=snap.metadata_bytes,
            remote_rel_key=snap.remote_rel_key,
            avro_artifacts=bound_arts,
        )
    return snap


def build_external_generation_bundle(
    *,
    descriptor: Mapping[str, Any] | Path | str | None = None,
    tables: Sequence[ExternalTableSpec] | None = None,
    destination: RemoteDestination,
    output_dir: Path | str,
    bundle_dir: Path | str | None = None,
    dataset: str | None = None,
    operation: str | None = None,
    expected_pointer: ExpectedPointer | None = None,
    expected_prior_release_id: Any = ...,
    catalog_id: str | None = None,
    project_id: str | None = None,
    version: str | None = None,
    authority: str | None = None,
    purpose: str = "shadow-read",
    observed_at: str | None = None,
    audience: str = "public",
    disclosure_policy: Path | str | Mapping[str, Any] | None = None,
    relationships: Sequence[Mapping[str, Any]] = (),
    identities: Sequence[Mapping[str, Any]] = (),
    series: Sequence[Mapping[str, Any]] | None = None,
    imports: Mapping[str, Mapping[str, Any]] | None = None,
    peer_catalogs: Mapping[str, Any] | None = None,
    derivations: Sequence[Mapping[str, Any]] | None = None,
    read_presets: Sequence[Mapping[str, Any]] | None = None,
    extensions: Mapping[str, Any] | None = None,
    product: Mapping[str, Any] | None = None,
    products: Mapping[str, Mapping[str, Any]] | Sequence[Mapping[str, Any]] | None = None,
    exports: Sequence[str] = ("dcat", "graph"),
    verify_schema_parity: bool = True,
    schema_profile: str | None = None,
    normalize_arrow_encodings: bool = False,
    check_column_order: bool = True,
    synthesize_iceberg: bool = True,
    emit_iceberg_avro: bool = False,
    storage: Any | None = None,
    local_parquet_paths: Mapping[str, Path | str] | None = None,
    base_url: str | None = None,
    key_template: str | None = None,
    allow_insecure_http: bool = False,
    user_agent: str | None = None,
    compact_pointer: bool = True,
    federation_url: str | None = None,
    epoch: int = 1,
    selection_revision: int = 1,
    max_workers: int = 8,
) -> ExternalGenerationBundle:
    """Assemble a verified DDK catalog + Iceberg v2 + remote publication bundle over existing immutable Parquet objects.

    Zero Parquet payloads are copied or uploaded: ``catalog.ddk.json``, ``catalog.lock.json``,
    ``discovery.graph.jsonld``, Iceberg v2 snapshots, ``release.manifest.json``, and ``current.json``
    pin directly to the pre-existing immutable Parquet keys/URLs.
    """
    from .catalog import assemble_catalog
    from .serenedb_policy import SEARCH_SOURCE_MAP, _is_explicit_composite_field, parse_search_source_target

    _validate_max_workers(max_workers)
    _need(isinstance(destination, RemoteDestination), "destination must be a RemoteDestination")
    if storage is not None:
        _validate_bucket_scoped_keys(
            destination.owned_prefix,
            destination.release_prefix,
            destination.pointer_key,
        )
    _need(audience in {"public", "local"}, f"audience must be 'public' or 'local', got {audience!r}")
    has_explicit_exp_ptr = (expected_pointer is not None) or (expected_prior_release_id is not ...)
    if expected_pointer is not None:
        _need(isinstance(expected_pointer, ExpectedPointer), "expected_pointer must be an ExpectedPointer")
        if expected_prior_release_id is None and expected_pointer.kind != "absent":
            raise CatalogError(
                "CATALOG-REMOTE-CONFLICT",
                "Conflicting CAS preconditions: expected_prior_release_id=None disagrees with present ExpectedPointer",
            )
        if isinstance(expected_prior_release_id, str) and expected_pointer.kind != "present":
            raise CatalogError(
                "CATALOG-REMOTE-CONFLICT",
                f"Conflicting CAS preconditions: expected_prior_release_id={expected_prior_release_id!r} disagrees with absent ExpectedPointer",
            )
    elif expected_prior_release_id is None:
        expected_pointer = ExpectedPointer.absent()
    elif expected_prior_release_id is not ...:
        _need(isinstance(expected_prior_release_id, str) and bool(expected_prior_release_id),
              f"expected_prior_release_id must be a nonempty string or None, got {expected_prior_release_id!r}")
        if storage is not None:
            live_bytes, live_etag = _check_live_pointer_cas(
                storage,
                destination.pointer_key,
                expected_prior_release_id=expected_prior_release_id,
            )
            _need(isinstance(live_etag, str) and bool(live_etag),
                  f"Existing {destination.pointer_key!r} lacks ETag required for CAS ExpectedPointer")
            expected_pointer = ExpectedPointer.present(live_etag, sha256(live_bytes).hexdigest(), len(live_bytes))
        else:
            expected_pointer = ExpectedPointer.absent()
    else:
        expected_pointer = ExpectedPointer.absent()

    parsed_desc: dict[str, Any] = {}
    if descriptor is not None:
        parsed_desc = normalize_external_generation_descriptor(
            descriptor,
            extensions=extensions,
            base_url=base_url or destination.properties.get("public_base_url"),
            key_template=key_template,
            allow_insecure_http=allow_insecure_http,
        )
    search_extensions = (parsed_desc.get("extensions", {}) if descriptor is not None
                         else _external_search_extensions(None, extensions))
    resolved_tables: tuple[ExternalTableSpec, ...] = tuple(tables) if tables is not None else parsed_desc.get("tables", ())
    _need(bool(resolved_tables), "build_external_generation_bundle requires at least one external table")
    if schema_profile is not None or normalize_arrow_encodings or not check_column_order:
        resolved_tables = tuple(
            ExternalTableSpec(
                table_name=t.table_name,
                contract=t.contract,
                members=t.members,
                partition_keys=t.partition_keys,
                contract_object=t.contract_object,
                catalog_id=t.catalog_id,
                title=t.title,
                description=t.description,
                withheld_columns=t.withheld_columns,
                iceberg_snapshot=t.iceberg_snapshot,
                default_integer=t.default_integer,
                schema_profile=t.schema_profile if t.schema_profile is not None else schema_profile,
                normalize_arrow_encodings=t.normalize_arrow_encodings or normalize_arrow_encodings,
                check_column_order=t.check_column_order and check_column_order,
                source_mode=t.source_mode,
                role=t.role,
                origin=t.origin,
                layer=t.layer,
                model=t.model,
                row_meaning=t.row_meaning,
                series=t.series,
            )
            for t in resolved_tables
        )

    eff_dataset = dataset or parsed_desc.get("dataset") or "external-catalog"
    eff_version = version or parsed_desc.get("version") or "1.0.0"
    eff_catalog_id = catalog_id or parsed_desc.get("catalog_id") or f"urn:ddk:catalog:{_normalize_dataset_alias(eff_dataset)}"
    eff_project_id = project_id or parsed_desc.get("project_id") or f"urn:ddk:project:{_normalize_dataset_alias(eff_dataset)}"
    eff_authority = authority or parsed_desc.get("authority") or f"urn:ddk:authority:{_normalize_dataset_alias(eff_dataset)}"
    eff_purpose = parsed_desc.get("purpose") or purpose
    eff_observed_at = observed_at or parsed_desc.get("observed_at") or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    eff_relationships = list(relationships or parsed_desc.get("relationships") or ())
    _need(
        isinstance(identities, (list, tuple)) and all(isinstance(item, Mapping) for item in identities),
        "External generation 'identities' must be a sequence of objects",
    )
    eff_identities = [deepcopy(dict(item)) for item in (identities or parsed_desc.get("identities") or ())]
    if series is not None:
        eff_series = _validate_raw_series(series, context="External generation 'series'")
    else:
        eff_series = [deepcopy(dict(item)) for item in (parsed_desc.get("series") or ())]
    eff_imports = dict(imports if imports is not None else (parsed_desc.get("imports") or {}))
    eff_derivations = list(derivations if derivations is not None else (parsed_desc.get("derivations") or ()))
    eff_read_presets = list(read_presets if read_presets is not None else (parsed_desc.get("read_presets") or ()))
    if product is not None and products is not None:
        raise CatalogError("CATALOG-PUBLICATION", "Specify either 'product' or 'products', not both")
    if product is not None:
        _need(isinstance(product, Mapping), "External generation 'product' must be an object")
    eff_products: list[tuple[str, dict[str, Any]]] | None = None
    eff_product: Mapping[str, Any] | None = None
    if products is not None:
        eff_products = _normalize_external_products(products)
    elif product is not None:
        eff_product = product
    elif parsed_desc.get("products") is not None:
        eff_products = sorted(((alias, deepcopy(doc)) for alias, doc in parsed_desc["products"]), key=lambda pair: pair[0])
    else:
        eff_product = parsed_desc.get("product")
    eff_public_base = (base_url or parsed_desc.get("base_url") or destination.properties.get("public_base_url") or "").rstrip("/") or None

    # Validate unique table names & normalized aliases
    alias_by_table: dict[str, str] = {}
    dataset_ids_by_alias_pre: dict[str, str] = {}
    seen_aliases: set[str] = set()
    for t in resolved_tables:
        _need(t.table_name not in alias_by_table, f"Duplicate external table_name {t.table_name!r}")
        alias = _normalize_dataset_alias(t.table_name)
        _need(alias not in seen_aliases, f"Table {t.table_name!r} collides on normalized alias {alias!r}")
        seen_aliases.add(alias)
        alias_by_table[t.table_name] = alias
        dataset_ids_by_alias_pre[alias] = t.catalog_id or f"urn:ddk:dataset:{alias}"
    alias_by_dataset_id_pre = {ds_id: alias for alias, ds_id in dataset_ids_by_alias_pre.items()}
    canonical_series = (
        _canonical_series_for_bundle(
            eff_series,
            alias_by_table=alias_by_table,
            alias_by_dataset_id=alias_by_dataset_id_pre,
        )
        if eff_series
        else []
    )

    # Resolve public URLs for every member and verify schema parity before building catalog
    resolved_member_urls: dict[tuple[str, str], str] = {}
    schema_objs: dict[str, tuple[dict[str, Any], dict[str, Any] | None]] = {}
    parity_tasks: list[tuple[ExternalTableSpec, ExternalParquetObjectSpec, dict[str, Any], Any, Any, str | None]] = []
    parity_reports: list[dict[str, Any]] = []
    local_paths = dict(local_parquet_paths or {})

    for t in resolved_tables:
        schema_obj, contract_doc = _extract_odcs_schema_object(
            t.contract, table_name=t.contract_object or t.table_name,
        )
        schema_objs[t.table_name] = (schema_obj, contract_doc)
        for m in t.members:
            url = m.url or (f"{eff_public_base}/{m.remote_key.lstrip('/')}" if eff_public_base else None)
            if url is not None and url.startswith(("http://", "https://")):
                url = _validate_external_http_url(url, allow_insecure_http=allow_insecure_http)
            if url is None:
                url = f"{destination.owned_prefix.rstrip('/')}/{m.remote_key.lstrip('/')}"
            resolved_member_urls[(t.table_name, m.remote_key)] = url

            if verify_schema_parity:
                if m.remote_key in local_paths:
                    pq_src = Path(local_paths[m.remote_key])
                    r_storage = None
                    r_key = None
                elif _member_uses_external_http_origin(
                    url,
                    is_live=(t.source_mode == "live_external"),
                    pub_base=eff_public_base,
                ):
                    pq_src = url
                    r_storage = None
                    r_key = None
                elif storage is not None:
                    pq_src = m.remote_key
                    r_storage = storage
                    r_key = m.remote_key
                else:
                    _need(url.startswith(("http://", "https://")),
                          f"Schema parity requires storage, local_parquet_paths, or HTTP(S) URL for {m.remote_key!r}")
                    pq_src = url
                    r_storage = None
                    r_key = None
                parity_tasks.append((t, m, schema_obj, pq_src, r_storage, r_key))

    if parity_tasks:
        all_parity_thread_safe = all(
            r_storage is None or _callable_is_thread_safe(r_storage)
            for _t, _m, _schema_obj, _pq_src, r_storage, _r_key in parity_tasks
        )
        parity_workers = max_workers if all_parity_thread_safe else 1
        if parity_workers > 1 and len(parity_tasks) >= 2:
            import pyarrow as _pa  # noqa: F401
            import pyarrow.parquet as _pq  # noqa: F401

        def _verify_bundle_member_parity(
            task: tuple[ExternalTableSpec, ExternalParquetObjectSpec, dict[str, Any], Any, Any, str | None],
        ) -> dict[str, Any]:
            t, m, schema_obj, pq_src, r_storage, r_key = task
            is_live = t.source_mode == "live_external"
            parity = verify_parquet_schema_parity(
                pq_src,
                schema_obj,
                table_name=t.table_name,
                profile=t.schema_profile,
                storage=r_storage,
                remote_key=r_key,
                expected_size=None if is_live else m.size,
                expected_sha256=None if is_live else m.sha256,
                expected_etag=None if is_live else m.etag,
                expected_footer_sha256=None if is_live else m.footer_sha256,
                allow_insecure_http=allow_insecure_http,
                user_agent=user_agent,
                normalize_arrow_encodings=t.normalize_arrow_encodings,
                check_column_order=t.check_column_order,
                partition_keys=t.partition_keys,
            )
            return {"remote_key": m.remote_key, **parity}

        parity_reports = _run_ordered_member_tasks(
            parity_tasks,
            _verify_bundle_member_parity,
            max_workers=parity_workers,
        )

    promoted_relationships = _extract_odcs_foreign_key_relationships(
        resolved_tables,
        schema_objs,
        alias_by_table,
        eff_relationships,
        eff_catalog_id,
    )
    if promoted_relationships:
        eff_relationships = [*eff_relationships, *promoted_relationships]
    synthesized_concepts = _collect_odcs_concept_definitions(
        resolved_tables,
        schema_objs,
        set(alias_by_table.values()),
    )
    concept_alias_by_iri = {c["concept"]: c["alias"] for c in synthesized_concepts}

    policy_digest: str | None = None
    policy_bytes: bytes | None = None
    resolved_policy: Mapping[str, Any] | None = None
    if isinstance(disclosure_policy, Mapping):
        resolved_policy = deepcopy(dict(disclosure_policy))
        policy_digest = sha256(_canonical_json_bytes(dict(resolved_policy))).hexdigest()
        policy_bytes = (json_dumps(dict(resolved_policy)) + "\n").encode("utf-8")
    elif disclosure_policy is not None:
        try:
            policy_document = read_json(disclosure_policy)
        except (OSError, ValueError) as exc:
            raise CatalogError("CATALOG-DISCLOSURE", f"Cannot read disclosure policy: {exc}") from exc
        if not isinstance(policy_document.value, Mapping):
            raise CatalogError("CATALOG-DISCLOSURE", "Disclosure policy must be a JSON object.")
        resolved_policy = policy_document.value
        policy_digest = policy_document.sha256
        policy_bytes = policy_document.data

    raw_lookup_keys = search_extensions.get(LOOKUP_KEYS_EXT)
    raw_key_indexes = search_extensions.get(KEY_INDEXES_EXT)
    if eff_read_presets or eff_derivations or raw_lookup_keys or raw_key_indexes:
        from .catalog_query import defined_column_kind
        bundle_table_by_ref: dict[str, tuple[str, set[str], set[str]]] = {}
        for t in resolved_tables:
            t_alias = alias_by_table[t.table_name]
            t_schema_obj, _ = schema_objs[t.table_name]
            t_withheld = set(t.withheld_columns)
            disclosed_top_cols = {
                str(p["name"])
                for p in (t_schema_obj.get("properties") or ())
                if isinstance(p, Mapping) and isinstance(p.get("name"), str) and p["name"] not in t_withheld
            }
            if audience == "public" and resolved_policy is not None:
                ds_id_ref = t.catalog_id or f"urn:ddk:dataset:{t_alias}"
                definition_fields = resolved_policy.get("definitionFields")
                policy_fields = definition_fields.get(ds_id_ref) if isinstance(definition_fields, Mapping) else None
                policy_top = {
                    path[0]["field"]
                    for path in (policy_fields if isinstance(policy_fields, (list, tuple)) else ())
                    if isinstance(path, (list, tuple)) and len(path) == 1
                    and isinstance(path[0], Mapping) and isinstance(path[0].get("field"), str)
                }
                disclosed_top_cols &= policy_top
            composite_cols = {
                p["name"] for p in (t_schema_obj.get("properties") or ())
                if isinstance(p, Mapping) and isinstance(p.get("name"), str)
                and defined_column_kind(p) in {"composite", "scalar-list"}
            }
            t_entry = (t_alias, disclosed_top_cols, composite_cols)
            for ref_key in (
                t_alias,
                t.table_name,
                _normalize_dataset_alias(t.table_name),
                t.catalog_id or f"urn:ddk:dataset:{t_alias}",
            ):
                bundle_table_by_ref[ref_key] = t_entry

        valid_preset_ops = {"eq", "ne", "lt", "lte", "gt", "gte", "in"}
        for index, preset in enumerate(eff_read_presets):
            if not isinstance(preset, Mapping):
                raise CatalogError("CATALOG-PRESET-INVALID", "Each read preset entry must be an object.")
            p_id = preset.get("id")
            p_ds = preset.get("dataset")
            p_title = preset.get("title")
            if not (isinstance(p_id, str) and p_id.strip() and isinstance(p_ds, str) and p_ds.strip() and isinstance(p_title, str) and p_title.strip()):
                raise CatalogError("CATALOG-PRESET-INVALID", "Read preset requires non-empty string id, dataset, and title.")
            p_id_s = p_id.strip()
            p_ds_s = p_ds.strip()
            target_info = bundle_table_by_ref.get(p_ds_s)
            if target_info is None:
                err_code = "CATALOG-DISCLOSURE" if audience == "public" else "CATALOG-PRESET-INVALID"
                raise CatalogError(err_code, f"Read preset {p_id_s!r} references unknown or undisclosed dataset {p_ds_s!r}.")
            target_alias, disclosed_top_cols, composite_cols = target_info

            def _check_preset_col(col: Any, section: str) -> str:
                if not isinstance(col, str) or not 1 <= len(col.strip().encode("utf-16-le")) // 2 <= 128:
                    raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} {section} requires column names of 1 to 128 characters.")
                col_s = col.strip()
                if audience == "public" and col_s not in disclosed_top_cols:
                    raise CatalogError(
                        "CATALOG-DISCLOSURE",
                        f"Public read preset {p_id_s!r} references withheld or undisclosed column {col_s!r} on {target_alias!r} ({section}).",
                    )
                if section in {"filters", "sort"} and col_s in composite_cols:
                    raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} requires scalar {section} columns.")
                return col_s

            normalized_preset = {**preset, "dataset": target_alias}
            if "columns" in preset:
                cols = preset["columns"]
                if not isinstance(cols, (list, tuple)) or not 1 <= len(cols) <= 256:
                    raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} must specify 1 to 256 columns.")
                normalized_columns = [_check_preset_col(col, "columns") for col in cols]
                if len(set(normalized_columns)) != len(normalized_columns):
                    raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} has duplicate columns.")
                normalized_preset["columns"] = normalized_columns

            if "filters" in preset:
                p_filters = preset["filters"]
                if not isinstance(p_filters, (list, tuple)) or len(p_filters) > 32:
                    raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} allows at most 32 filters.")
                filters_out = []
                for flt in p_filters:
                    if not isinstance(flt, Mapping):
                        raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} filter entry must be an object.")
                    column = _check_preset_col(flt.get("column"), "filters")
                    op = flt.get("op")
                    if not isinstance(op, str) or op not in valid_preset_ops or "value" not in flt:
                        raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} filter has invalid op or missing value.")
                    if op == "in" and (not isinstance(flt["value"], (list, tuple)) or not 1 <= len(flt["value"]) <= 256):
                        raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} 'in' filter needs 1 to 256 values.")
                    if _preset_wire_bytes(flt["value"]) > _READ_PRESET_VALUE_BYTES:
                        raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} exceeds the filter value byte budget.")
                    filters_out.append({"column": column, "op": op, "value": flt["value"]})
                normalized_preset["filters"] = filters_out

            if "sort" in preset:
                p_sort = preset["sort"]
                if not isinstance(p_sort, (list, tuple)) or not 1 <= len(p_sort) <= 8:
                    raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} must specify 1 to 8 sort keys.")
                sort_out = []
                for srt in p_sort:
                    if not isinstance(srt, Mapping):
                        raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} sort entry must be an object.")
                    column = _check_preset_col(srt.get("column"), "sort")
                    if srt.get("direction") not in ("asc", "desc"):
                        raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} sort direction must be 'asc' or 'desc'.")
                    sort_out.append({"column": column, "direction": srt["direction"]})
                normalized_preset["sort"] = sort_out

            if "limit" in preset:
                lim = preset["limit"]
                if isinstance(lim, bool) or not isinstance(lim, int) or not (1 <= lim <= 100):
                    raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} limit must be an integer between 1 and 100.")

            read_options = {
                key: normalized_preset[key]
                for key in ("columns", "filters", "sort", "limit") if key in normalized_preset
            }
            if _preset_wire_bytes(read_options) > _READ_PRESET_BYTES:
                raise CatalogError("CATALOG-PRESET-INVALID", f"Read preset {p_id_s!r} exceeds the request options byte budget.")
            eff_read_presets[index] = normalized_preset

        for index, drv in enumerate(eff_derivations):
            if not isinstance(drv, Mapping):
                raise CatalogError("CATALOG-LINEAGE-INVALID", "Each derivation entry must be an object.")
            up_ref = drv.get("upstream")
            down_ref = drv.get("downstream")
            if not (isinstance(up_ref, str) and up_ref.strip() and isinstance(down_ref, str) and down_ref.strip()):
                raise CatalogError("CATALOG-LINEAGE-INVALID", "Each derivation requires non-empty string upstream and downstream.")
            upstream = bundle_table_by_ref.get(up_ref.strip())
            downstream = bundle_table_by_ref.get(down_ref.strip())
            if upstream is None or downstream is None:
                code = "CATALOG-DISCLOSURE" if audience == "public" else "CATALOG-LINEAGE-INVALID"
                raise CatalogError(code, f"Derivation references an unknown or undisclosed dataset ({up_ref!r} -> {down_ref!r}).")
            eff_derivations[index] = {**drv, "upstream": upstream[0], "downstream": downstream[0]}

        def _disclosed_alias(label: str, ds_ref: str, columns: Sequence[str]) -> str:
            """Resolve one dataset and refuse any column that this catalog does not disclose."""
            code = "CATALOG-DISCLOSURE" if audience == "public" else "CATALOG-PUBLICATION"
            target_info = bundle_table_by_ref.get(ds_ref)
            if target_info is None:
                raise CatalogError(code, f"{label} references unknown or undisclosed dataset {ds_ref!r}.")
            target_alias, disclosed_top_cols, _ = target_info
            for col_name in columns:
                if col_name not in disclosed_top_cols:
                    raise CatalogError(
                        code, f"{label} references unknown or withheld column {col_name!r} on {target_alias!r}.")
            return target_alias

        if raw_lookup_keys:
            search_extensions = {**search_extensions, LOOKUP_KEYS_EXT: [
                {**entry, "dataset": _disclosed_alias(f"{LOOKUP_KEYS_EXT}[{idx}]", entry["dataset"], entry["fields"])}
                for idx, entry in enumerate(raw_lookup_keys)
            ]}
        if raw_key_indexes:
            from .catalog import LOCAL_LEAK_SUBSTRINGS, URL_CREDENTIAL_PATTERN

            table_by_alias = {alias_by_table[t.table_name]: t for t in resolved_tables}
            normalized_indexes: dict[tuple, dict[str, Any]] = {}
            with _key_index_refusal():
                for idx, entry in enumerate(raw_key_indexes["indexes"]):
                    label = f"{KEY_INDEXES_EXT}[{idx}]"
                    target_alias = _disclosed_alias(label, entry["dataset"], entry["columns"])
                    table = table_by_alias[target_alias]
                    kinds = {p["name"]: defined_column_kind(p) for p in schema_objs[table.table_name][0]["properties"]}
                    for col_name in entry["columns"]:
                        _need(kinds[col_name] == "scalar", f"{label} requires scalar columns, got {col_name!r}")
                    # Row positions only mean something against the exact files this release pins.
                    _need(table.source_mode == "pinned"
                          and all(type(m.rows) is int and m.rows >= 0 for m in table.members)
                          and entry["rows"] == sum(m.rows for m in table.members),
                          f"{label} does not cover the rows this release pins for {target_alias!r}")
                    _need(audience != "public" or not (any(part in entry["url"] for part in LOCAL_LEAK_SUBSTRINGS)
                                                       or URL_CREDENTIAL_PATTERN.search(entry["url"])),
                          f"{label}.url looks like a private storage path or holds credentials")
                    key = target_alias, tuple(entry["columns"])
                    _need(key not in normalized_indexes, f"{label} repeats an index on {target_alias!r}")
                    normalized_indexes[key] = {**entry, "dataset": target_alias}
            search_extensions = {**search_extensions, KEY_INDEXES_EXT: {
                "schemaVersion": 1, "indexes": list(normalized_indexes.values())}}

    # Compute deterministic generation seed before assembling Iceberg metadata + catalog.
    # Commit to every release-shaping input so release_id=seed_hex avoids hash cycles while
    # matching Iceberg metadataLocation == f"{public_base}/{remote_key}" identically.
    eff_exports = tuple(dict.fromkeys(exports))

    seed_basis = []
    for t in resolved_tables:
        schema_obj, contract_doc = schema_objs[t.table_name]
        contract_digest = sha256(
            _canonical_json_bytes(contract_doc if contract_doc is not None else schema_obj)
        ).hexdigest()
        seed_basis.append({
            "table_name": t.table_name,
            "alias": alias_by_table[t.table_name],
            "catalog_id": t.catalog_id,
            "contract_object": t.contract_object,
            "contract_sha256": contract_digest,
            "partition_keys": list(t.partition_keys),
            "withheld_columns": list(t.withheld_columns),
            "default_integer": t.default_integer,
            **({"source_mode": t.source_mode} if t.source_mode != "pinned" else {}),
            **({"role": t.role} if t.role != "source_record" else {}),
            **({"origin": t.origin} if t.origin != "publisher" else {}),
            **({"layer": t.layer} if t.layer is not None else {}),
            **({"model": deepcopy(dict(t.model))} if t.model is not None else {}),
            **({"row_meaning": t.row_meaning} if t.row_meaning is not None else {}),
            **({"series": deepcopy(dict(t.series))} if t.series is not None else {}),
            **({"iceberg_snapshot": t.iceberg_snapshot.to_manifest_dict()} if t.iceberg_snapshot is not None else {}),
            "members": [
                {
                    "remote_key": m.remote_key,
                    "url": resolved_member_urls[(t.table_name, m.remote_key)],
                    **({"sha256": m.sha256} if m.sha256 is not None else {}),
                    **({"size": m.size} if m.size is not None else {}),
                    **({"rows": m.rows} if m.rows is not None else {}),
                    **({"blake3": m.blake3} if m.blake3 else {}),
                    **({"md5": m.md5} if m.md5 else {}),
                    **({"footer_sha256": m.footer_sha256} if m.footer_sha256 else {}),
                    **({"etag": m.etag} if t.source_mode == "pinned" and m.etag is not None else {}),
                    "partition_values": dict(m.partition_values),
                    "output_name": m.output_name,
                    "content_type": m.content_type,
                }
                for m in t.members
            ],
        })
    seed_payload = {
        "dataset": eff_dataset,
        "catalog_id": eff_catalog_id,
        "project_id": eff_project_id,
        "version": eff_version,
        "authority": eff_authority,
        "purpose": eff_purpose,
        "observed_at": eff_observed_at,
        "audience": audience,
        "exports": list(eff_exports),
        "relationships": eff_relationships,
        **({"identities": deepcopy(eff_identities)} if eff_identities else {}),
        **({"series": deepcopy(canonical_series)} if canonical_series else {}),
        "product": dict(eff_product) if isinstance(eff_product, Mapping) else eff_product,
        **(
            {"products": [{"alias": p_alias, "product": deepcopy(p_doc)} for p_alias, p_doc in eff_products]}
            if eff_products is not None
            else {}
        ),
        "source_release_id": parsed_desc.get("source_release_id"),
        "disclosure_policy_sha256": policy_digest,
        "synthesize_iceberg": synthesize_iceberg,
        **({"emit_iceberg_avro": True} if emit_iceberg_avro else {}),
        "owned_prefix": destination.owned_prefix,
        "release_prefix": destination.release_prefix,
        "pointer_key": destination.pointer_key,
        "public_base_url": destination.properties.get("public_base_url"),
        "epoch": epoch,
        "selection_revision": selection_revision,
        **({"operation": operation} if operation is not None else {}),
        **({"imports": deepcopy(eff_imports)} if eff_imports else {}),
        **({"derivations": deepcopy(eff_derivations)} if eff_derivations else {}),
        **({"read_presets": deepcopy(eff_read_presets)} if eff_read_presets else {}),
        **({"extensions": search_extensions} if search_extensions else {}),
        **(
            {
                "synthesized_concepts": [
                    {"alias": c["alias"], "document": c["document"]}
                    for c in synthesized_concepts
                ]
            }
            if synthesized_concepts
            else {}
        ),
        "tables": seed_basis,
    }
    seed_hex = sha256(_canonical_json_bytes(seed_payload)).hexdigest()
    eff_operation = operation or f"external-{seed_hex[:16]}"
    ts_ms = int(datetime.fromisoformat(eff_observed_at.replace("Z", "+00:00")).timestamp() * 1000)

    footer_stats_by_member: dict[tuple[str, str], ParquetFooterStats] = {}
    if emit_iceberg_avro and synthesize_iceberg:
        for t in resolved_tables:
            if t.iceberg_snapshot is not None:
                continue
            schema_obj, _ = schema_objs[t.table_name]
            props = schema_obj.get("properties") or ()
            for m in t.members:
                lpath = Path(local_paths[m.remote_key]) if m.remote_key in local_paths else None
                fstats = _read_member_footer_stats_for_bundle(
                    t,
                    m,
                    props,
                    local_path=lpath,
                    storage=storage,
                    strict_column_count=verify_schema_parity,
                )
                if fstats is not None:
                    footer_stats_by_member[(t.table_name, m.remote_key)] = fstats

    iceberg_specs: list[IcebergTableSnapshotSpec] = []
    iceberg_by_table: dict[str, IcebergTableSnapshotSpec] = {}
    for t in resolved_tables:
        if t.iceberg_snapshot is not None:
            snap = t.iceberg_snapshot
            if snap.table_name is None:
                snap = IcebergTableSnapshotSpec(
                    metadata_location=snap.metadata_location,
                    metadata_sha256=snap.metadata_sha256,
                    snapshot_id=snap.snapshot_id,
                    schema_id=snap.schema_id,
                    manifest_list=snap.manifest_list,
                    table_name=t.table_name,
                    table_uuid=snap.table_uuid,
                    metadata_bytes=snap.metadata_bytes,
                    remote_rel_key=snap.remote_rel_key,
                    avro_artifacts=snap.avro_artifacts,
                )
            iceberg_specs.append(snap)
            iceberg_by_table[t.table_name] = snap
        elif synthesize_iceberg:
            schema_obj, _ = schema_objs[t.table_name]
            snap = _default_iceberg_snapshot_for_table(
                t,
                schema_obj,
                catalog_id=eff_catalog_id,
                destination=destination,
                seed_release_key=seed_hex,
                timestamp_ms=ts_ms,
                audience=audience,
                emit_avro_manifests=emit_iceberg_avro,
                resolved_member_urls=resolved_member_urls,
                footer_stats_by_member=footer_stats_by_member,
            )
            iceberg_specs.append(snap)
            iceberg_by_table[t.table_name] = snap

    cat_dir = Path(output_dir).resolve()
    cat_dir.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="ddk-ext-bridge-") as tmp_dir:
        stage = Path(tmp_dir)
        contracts_dir = stage / "contracts"
        contracts_dir.mkdir(parents=True, exist_ok=True)

        artifacts_cfg: dict[str, Any] = {}
        output_ports: list[dict[str, Any]] = []
        catalog_ports: list[dict[str, Any]] = []
        dataset_ids_by_alias: dict[str, str] = {}
        table_fields_by_alias: dict[str, set[str]] = {}
        table_props_by_alias: dict[str, dict[str, Mapping[str, Any]]] = {}
        withheld_by_alias: dict[str, set[str]] = {}

        if synthesized_concepts:
            defs_dir = stage / "definitions"
            defs_dir.mkdir(parents=True, exist_ok=True)
            for concept_spec in synthesized_concepts:
                def_rel = f"definitions/{concept_spec['alias']}.json"
                (stage / def_rel).write_text(json_dumps(concept_spec["document"]) + "\n", encoding="utf-8")
                artifacts_cfg[concept_spec["alias"]] = {"kind": "definition", "path": def_rel}

        tables_by_contract: dict[tuple[str, str], list[str]] = {}
        staged_contracts_by_ref: dict[str, dict[str, str]] = {}
        for t in resolved_tables:
            alias = alias_by_table[t.table_name]
            schema_obj, contract_doc = schema_objs[t.table_name]
            contract_id = (
                contract_doc.get("id")
                if isinstance(contract_doc, Mapping) and isinstance(contract_doc.get("id"), str)
                else f"urn:ddk:contract:{alias}"
            )
            contract_version = (
                contract_doc.get("version")
                if isinstance(contract_doc, Mapping) and isinstance(contract_doc.get("version"), str)
                else eff_version
            )
            full_contract = (
                deepcopy(contract_doc)
                if contract_doc is not None
                else {
                    "apiVersion": "v3.2.0",
                    "kind": "DataContract",
                    "id": contract_id,
                    "version": contract_version,
                    "status": "active",
                    "schema": [deepcopy(schema_obj)],
                }
            )
            if t.layer is not None or t.row_meaning is not None:
                target_tag = f"layer:{t.layer}" if t.layer is not None else None
                updated_schemas = []
                for entry in full_contract.get("schema") or ():
                    if isinstance(entry, Mapping) and entry.get("name") == schema_obj["name"]:
                        entry_copy = deepcopy(dict(entry))
                        if target_tag is not None:
                            existing_tags = [
                                str(tag)
                                for tag in (entry_copy.get("tags") or ())
                                if isinstance(tag, str) and not tag.startswith("layer:")
                            ]
                            entry_copy["tags"] = [*existing_tags, target_tag]
                        if t.row_meaning is not None:
                            entry_copy["dataGranularityDescription"] = t.row_meaning
                        updated_schemas.append(entry_copy)
                    else:
                        updated_schemas.append(entry)
                full_contract["schema"] = updated_schemas
            if concept_alias_by_iri:
                _attach_concept_definition_links(
                    full_contract,
                    object_name=schema_obj["name"],
                    withheld=set(t.withheld_columns),
                    concept_alias_by_iri=concept_alias_by_iri,
                )
            contract_rel = f"contracts/{alias}.odcs.json"
            contract_bytes = (json_dumps(full_contract) + "\n").encode("utf-8")
            (stage / contract_rel).write_bytes(contract_bytes)
            staged_contract_sha256 = sha256(contract_bytes).hexdigest()

            ds_catalog_id = dataset_ids_by_alias_pre[alias]
            dataset_ids_by_alias[alias] = ds_catalog_id
            staged_object = (
                schema_obj["id"]
                if isinstance(schema_obj.get("id"), str) and schema_obj["id"]
                else schema_obj["name"]
            )
            staged_info = {
                "datasetId": ds_catalog_id,
                "alias": alias,
                "contractId": contract_id,
                "version": contract_version,
                "object": staged_object,
                "sourceSha256": staged_contract_sha256,
            }
            for ref_key in (ds_catalog_id, alias, t.table_name):
                staged_contracts_by_ref[ref_key] = staged_info
            table_props_by_alias[alias] = {
                p["name"]: p
                for p in (schema_obj.get("properties") or ())
                if isinstance(p, Mapping) and isinstance(p.get("name"), str)
            }
            table_fields_by_alias[alias] = set(table_props_by_alias[alias])
            withheld_by_alias[alias] = set(t.withheld_columns)
            artifacts_cfg[alias] = {
                "kind": "dataset",
                "path": contract_rel,
                "object": staged_object,
                "catalogId": ds_catalog_id,
                "role": t.role,
                "origin": t.origin,
                **({"model": deepcopy(dict(t.model))} if t.model is not None else {}),
                **({"series": deepcopy(dict(t.series))} if t.series is not None else {}),
            }
            output_ports.append({
                "name": alias,
                "version": contract_version,
                "contractId": contract_id,
            })
            tables_by_contract.setdefault((contract_id, contract_version), []).append(alias)

        def _append_product_ports(prod_alias: str, prod_doc: Mapping[str, Any]) -> None:
            for direction in ("input", "output"):
                for port in prod_doc.get(f"{direction}Ports") or ():
                    if not isinstance(port, Mapping):
                        continue
                    if not port.get("contractId") and not port.get("version"):
                        continue
                    port_name = port.get("name")
                    port_cid = port.get("contractId")
                    port_ver = port.get("version")
                    if not (isinstance(port_name, str) and port_name.strip() and isinstance(port_cid, str) and isinstance(port_ver, str)):
                        continue
                    candidates = tables_by_contract.get((port_cid, port_ver), ())
                    target_alias: str | None = None
                    if len(candidates) == 1:
                        target_alias = candidates[0]
                    elif len(candidates) > 1:
                        try:
                            norm_port = _normalize_dataset_alias(port_name)
                        except CatalogError:
                            norm_port = None
                        matched = [c for c in candidates if c == port_name or (norm_port is not None and c == norm_port)]
                        if len(matched) == 1:
                            target_alias = matched[0]
                    if target_alias is not None:
                        catalog_ports.append({
                            "product": prod_alias,
                            "direction": direction,
                            "port": port_name,
                            "version": port_ver,
                            "dataset": target_alias,
                        })

        product_ids: list[str] = []
        product_aliases: list[str] = []
        if eff_products is not None:
            products_dir = stage / "products"
            products_dir.mkdir(parents=True, exist_ok=True)
            for p_alias, p_doc in eff_products:
                _need(
                    p_alias not in artifacts_cfg,
                    f"External product alias {p_alias!r} collides with another staged artifact alias",
                )
                product_rel = f"products/{p_alias}.odps.json"
                (stage / product_rel).write_text(json_dumps(p_doc) + "\n", encoding="utf-8")
                artifacts_cfg[p_alias] = {"kind": "product", "path": product_rel}
                product_aliases.append(p_alias)
                product_ids.append(p_doc["id"])
                _append_product_ports(p_alias, p_doc)
        else:
            if eff_product is not None:
                _append_product_ports("product", eff_product)
            else:
                for port_entry in output_ports:
                    catalog_ports.append({
                        "product": "product",
                        "direction": "output",
                        "port": port_entry["name"],
                        "version": port_entry["version"],
                        "dataset": port_entry["name"],
                    })
            product_id = (
                eff_product.get("id")
                if isinstance(eff_product, Mapping) and isinstance(eff_product.get("id"), str)
                else f"urn:ddk:product:{_normalize_dataset_alias(eff_dataset)}"
            )
            product_doc = (
                deepcopy(dict(eff_product))
                if eff_product is not None
                else {
                    "apiVersion": "v1.1.0",
                    "kind": "DataProduct",
                    "id": product_id,
                    "version": eff_version,
                    "name": eff_dataset,
                    "status": "active",
                    "outputPorts": output_ports,
                }
            )
            _need(
                "product" not in artifacts_cfg,
                "Default product alias 'product' collides with another staged artifact alias",
            )
            (stage / "product.odps.json").write_text(json_dumps(product_doc) + "\n", encoding="utf-8")
            artifacts_cfg["product"] = {"kind": "product", "path": "product.odps.json"}
            product_aliases.append("product")
            product_ids.append(product_id)

        alias_by_dataset_id = {ds_id: alias for alias, ds_id in dataset_ids_by_alias.items()}
        normalized_search_map: dict[str, Any] = {}
        for source_id, raw_target in search_extensions.get(SEARCH_SOURCE_MAP, {}).items():
            parsed_target = parse_search_source_target(raw_target)
            _need(parsed_target is not None, f"Invalid {SEARCH_SOURCE_MAP} entry for {source_id!r}")
            target = parsed_target["dataset"].strip()
            target_alias = (
                target
                if target in dataset_ids_by_alias
                else alias_by_table.get(target) or alias_by_dataset_id.get(target)
            )
            _need(target_alias is not None, f"Search source {source_id!r} names unknown dataset {target!r}")
            known_fields = table_fields_by_alias.get(target_alias, set())
            known_props = table_props_by_alias.get(target_alias, {})
            withheld_fields = withheld_by_alias.get(target_alias, set())
            source_url_field = parsed_target.get("sourceUrlField")
            snippet_source_fields = parsed_target.get("snippetSourceFields")
            derived_field_sources = parsed_target.get("derivedFieldSources")
            referenced_fields: list[str] = [
                *parsed_target.get("keyFields", ()),
                *parsed_target.get("directTextFields", ()),
                *([source_url_field.strip()] if isinstance(source_url_field, str) else ()),
                *(col.strip() for cols in (snippet_source_fields or {}).values() for col in cols),
                *(col.strip() for cols in (derived_field_sources or {}).values() for col in cols),
            ]
            for field_name in referenced_fields:
                if known_fields:
                    _need(
                        field_name in known_fields,
                        f"Search source {source_id!r} references unknown field {field_name!r} on dataset {target_alias!r}",
                    )
                if audience == "public":
                    _need(
                        field_name not in withheld_fields,
                        f"Public search source {source_id!r} cannot reference withheld field {field_name!r} on dataset {target_alias!r}",
                    )
            for map_label, mapping in (
                ("snippetSourceFields", snippet_source_fields),
                ("derivedFieldSources", derived_field_sources),
            ):
                if not isinstance(mapping, Mapping):
                    continue
                for out_key, cols in mapping.items():
                    clean_out = out_key.strip()
                    if audience == "public":
                        _need(
                            clean_out not in withheld_fields,
                            f"Public search source {source_id!r} {map_label} key {clean_out!r} collides with withheld column on dataset {target_alias!r}",
                        )
                    for col in cols:
                        clean_col = col.strip()
                        prop = known_props.get(clean_col)
                        _need(
                            not _is_explicit_composite_field(prop),
                            f"Search source {source_id!r} {map_label}[{clean_out!r}] references composite ODCS column {clean_col!r} on dataset {target_alias!r}",
                        )
            for field_name in parsed_target.get("allowSnippetFields", ()):
                if known_fields and field_name != "body":
                    _need(
                        field_name in known_fields,
                        f"Search source {source_id!r} references unknown field {field_name!r} on dataset {target_alias!r}",
                    )
                if audience == "public":
                    _need(
                        field_name not in withheld_fields,
                        f"Public search source {source_id!r} cannot reference withheld field {field_name!r} on dataset {target_alias!r}",
                    )
            for col_name in parsed_target.get("allowPageOffsetColumns", ()):
                if audience == "public":
                    _need(
                        col_name not in withheld_fields,
                        f"Public search source {source_id!r} cannot reference withheld page offset column {col_name!r} on dataset {target_alias!r}",
                    )
            normalized_derived = (
                {k.strip(): list(dict.fromkeys(c.strip() for c in cols)) for k, cols in derived_field_sources.items()}
                if isinstance(derived_field_sources, Mapping)
                else None
            )
            normalized_search_map[source_id] = (
                target_alias
                if isinstance(raw_target, str)
                else {
                    **deepcopy(parsed_target),
                    "dataset": target_alias,
                    **({"sourceUrlField": source_url_field.strip()} if isinstance(source_url_field, str) else {}),
                    **({"derivedFieldSources": normalized_derived} if normalized_derived is not None else {}),
                }
            )
        if normalized_search_map:
            search_extensions = {**search_extensions, SEARCH_SOURCE_MAP: normalized_search_map}
        for idx, lk_entry in enumerate(search_extensions.get(LOOKUP_KEYS_EXT, ())):
            target = lk_entry["dataset"].strip()
            target_alias = target if target in dataset_ids_by_alias else alias_by_dataset_id.get(target)
            _need(target_alias is not None, f"{LOOKUP_KEYS_EXT}[{idx}] names unknown dataset {target!r}")
            known_fields = table_fields_by_alias.get(target_alias, set())
            withheld_fields = withheld_by_alias.get(target_alias, set())
            for field_name in lk_entry["fields"]:
                if known_fields:
                    _need(
                        field_name in known_fields,
                        f"{LOOKUP_KEYS_EXT}[{idx}] references unknown field {field_name!r} on dataset {target_alias!r}",
                    )
                if audience == "public":
                    _need(
                        field_name not in withheld_fields,
                        f"Public {LOOKUP_KEYS_EXT}[{idx}] cannot reference withheld field {field_name!r} on dataset {target_alias!r}",
                    )
        project_extensions: dict[str, Any] = deepcopy(search_extensions)
        if PUBLISHER_DISCOVERY_EXT in project_extensions:
            project_extensions[PUBLISHER_DISCOVERY_EXT] = _rebind_publisher_discovery(
                project_extensions[PUBLISHER_DISCOVERY_EXT],
                staged_contracts_by_ref,
            )
        if eff_derivations:
            project_extensions["urn:ddk:lineage:derivations"] = deepcopy(eff_derivations)
        if eff_read_presets:
            project_extensions["urn:ddk:read-presets"] = deepcopy(eff_read_presets)

        normalized_identities: list[dict[str, Any]] = []
        for ident in eff_identities:
            ident_copy = deepcopy(ident)
            ds_ref = ident_copy.get("dataset")
            if isinstance(ds_ref, str):
                trimmed = ds_ref.strip()
                ident_copy["dataset"] = alias_by_table.get(trimmed) or alias_by_dataset_id.get(trimmed) or trimmed
            normalized_identities.append(ident_copy)

        project_doc: dict[str, Any] = {
            "specVersion": "0.1",
            "kind": "project",
            "id": eff_project_id,
            "version": eff_version,
            **({"extensions": project_extensions} if project_extensions else {}),
            "artifacts": artifacts_cfg,
            "imports": {},
            "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
            "catalog": {
                "id": eff_catalog_id,
                **({"imports": deepcopy(eff_imports)} if eff_imports else {}),
                "ports": catalog_ports,
                **({"identities": normalized_identities} if normalized_identities else {}),
                **({"relationships": eff_relationships} if eff_relationships else {}),
                **({"series": deepcopy(canonical_series)} if canonical_series else {}),
            },
        }
        project_path = stage / "project.ddk.json"
        project_path.write_text(json_dumps(project_doc) + "\n", encoding="utf-8")

        meta_path = stage / "metadata.json"
        meta_rec = {"uri": f"urn:ddk:external-metadata:{seed_hex}"}
        meta_versions: list[dict[str, Any]] = []
        meta_representations: list[dict[str, Any]] = []
        version_ids: list[str] = []
        rep_ids: list[str] = []
        granted_locations: list[str] = []

        for t in resolved_tables:
            alias = alias_by_table[t.table_name]
            is_live = t.source_mode == "live_external"
            total_size = sum(m.size for m in t.members) if all(m.size is not None for m in t.members) else None
            total_rows = sum(m.rows for m in t.members) if all(m.rows is not None for m in t.members) else None
            single = len(t.members) == 1
            if single:
                m0 = t.members[0]
                loc = resolved_member_urls[(t.table_name, m0.remote_key)]
                if is_live:
                    ver_digest = sha256(
                        _canonical_json_bytes({
                            "source_mode": t.source_mode,
                            "remote_key": m0.remote_key,
                            "location": loc,
                            **({"sha256": m0.sha256} if m0.sha256 is not None else {}),
                            **({"size": m0.size} if m0.size is not None else {}),
                            **({"rows": m0.rows} if m0.rows is not None else {}),
                        })
                    ).hexdigest()
                    ref_val: dict[str, Any] = {
                        "location": loc,
                        "remoteKey": m0.remote_key,
                        "sourceMode": t.source_mode,
                        **({"sha256": m0.sha256} if m0.sha256 is not None else {}),
                    }
                else:
                    ver_digest = m0.sha256
                    ref_val = {
                        "location": loc,
                        "sha256": m0.sha256,
                        "remoteKey": m0.remote_key,
                        **({"footerSha256": m0.footer_sha256} if m0.footer_sha256 else {}),
                        **({"etag": m0.etag} if m0.etag is not None else {}),
                    }
            else:
                # Multi-shard external table: bind manifest digest of shard inventory
                shard_inv = [[m.remote_key, m.sha256, m.size, m.rows] for m in t.members]
                if is_live:
                    ver_digest = sha256(
                        _canonical_json_bytes({"source_mode": t.source_mode, "members": shard_inv})
                    ).hexdigest()
                    member_urls = [resolved_member_urls[(t.table_name, m.remote_key)] for m in t.members]
                    loc = _common_http_origin(member_urls) or eff_public_base or destination.owned_prefix
                    ref_val = {"location": loc, "sourceMode": t.source_mode, "digest": ver_digest}
                else:
                    ver_digest = sha256(_canonical_json_bytes(shard_inv)).hexdigest()
                    loc = eff_public_base or destination.owned_prefix
                    ref_val = {"location": loc, "sha256": ver_digest}
                    # Bind each optional validator to its own location, independent of shard order.
                    member_etags = {
                        resolved_member_urls[(t.table_name, m.remote_key)]: m.etag
                        for m in t.members if m.etag is not None
                    }
                    if member_etags:
                        _need(len(member_etags) == sum(m.etag is not None for m in t.members),
                              f"Duplicate pinned member URL in {t.table_name!r}")
                        ref_val["memberEtags"] = member_etags

            granted_locations.append(loc)
            ver_id = f"urn:ddk:version:external:{alias}:{ver_digest[:16]}"
            rep_id = f"urn:ddk:rep:external:{alias}:{ver_digest[:16]}"
            version_ids.append(ver_id)
            rep_ids.append(rep_id)
            meta_versions.append({
                "id": ver_id,
                "dataset": alias,
                "reference": {
                    "scheme": "urn:ddk:version:external-parquet-live" if is_live else "urn:ddk:version:external-parquet-sha256",
                    "authority": eff_authority,
                    "value": ref_val,
                },
                "retention": "present",
                "scope": (
                    f"External live Parquet generation for {t.table_name}"
                    if is_live
                    else f"External immutable Parquet generation for {t.table_name}"
                ),
                "record": meta_rec,
                "sources": [],
            })
            rep_entry: dict[str, Any] = {
                "id": rep_id,
                "version": ver_id,
                "kind": "table" if t.table_name in iceberg_by_table else "file",
                "availability": "available",
                "location": loc,
                "mediaType": PARQUET_CONTENT_TYPE,
                **({"sourceMode": t.source_mode} if is_live else {}),
                **({"byteSize": total_size} if total_size is not None else {}),
                **({"rowCount": total_rows} if total_rows is not None else {}),
                "record": meta_rec,
            }
            if not is_live and single and t.members[0].footer_sha256:
                rep_entry["footerSha256"] = t.members[0].footer_sha256
            if not single or any(m.partition_values for m in t.members):
                rep_entry["members"] = [
                    {
                        "path": resolved_member_urls[(t.table_name, m.remote_key)],
                        **({"sha256": m.sha256} if m.sha256 is not None else {}),
                        **({"byteSize": m.size} if m.size is not None else {}),
                        **({"rowCount": m.rows} if m.rows is not None else {}),
                        **({"footerSha256": m.footer_sha256} if (not is_live and m.footer_sha256) else {}),
                        **({"partitionValues": dict(m.partition_values)} if m.partition_values else {}),
                    }
                    for m in t.members
                ]
            if t.table_name in iceberg_by_table:
                rep_entry["icebergSnapshot"] = iceberg_by_table[t.table_name].to_catalog_dict()
            meta_representations.append(rep_entry)

        ext_release_id = f"urn:ddk:release:external:{seed_hex[:24]}"
        metadata_doc = {
            "versions": meta_versions,
            "representations": meta_representations,
            "releases": [{
                "id": ext_release_id,
                "reference": {
                    "scheme": "urn:ddk:external-release",
                    "authority": eff_authority,
                    "value": parsed_desc.get("source_release_id") or seed_hex,
                },
                "members": sorted(version_ids),
                "membership": "complete",
                "record": meta_rec,
            }],
            "selections": [{
                "authority": eff_authority,
                "purpose": eff_purpose,
                "release": ext_release_id,
                "observedAt": eff_observed_at,
                "record": meta_rec,
            }],
        }
        meta_path.write_text(json_dumps(metadata_doc) + "\n", encoding="utf-8")

        policy_path: Path | None = None
        if policy_bytes is not None:
            policy_path = stage / "disclosure.policy.json"
            policy_path.write_bytes(policy_bytes)
        elif audience == "public":
            # Synthesize an explicit public disclosure policy granting only disclosed columns & HTTPS locations
            disclosed_defs: dict[str, list[list[dict[str, Any]]]] = {}
            extra_aliases: set[str] = set()
            extra_ids: set[str] = set()
            extra_locations: set[str] = set()
            for t in resolved_tables:
                alias = alias_by_table[t.table_name]
                schema_obj, contract_doc = schema_objs[t.table_name]
                staged_object = (
                    schema_obj["id"]
                    if isinstance(schema_obj.get("id"), str) and schema_obj["id"]
                    else schema_obj["name"]
                )
                extra_aliases.update((alias, schema_obj["name"], staged_object))
                if isinstance(contract_doc, Mapping) and isinstance(contract_doc.get("id"), str):
                    extra_ids.add(contract_doc["id"])
                else:
                    extra_ids.add(f"urn:ddk:contract:{alias}")
                if t.series is not None and isinstance(t.series.get("id"), str) and t.series["id"].strip():
                    extra_ids.add(t.series["id"].strip())
                for cp in schema_obj.get("customProperties") or ():
                    if isinstance(cp, Mapping) and cp.get("vendor") == "ddk" and cp.get("property") == "series":
                        s_val = cp.get("value")
                        if isinstance(s_val, str) and s_val.strip():
                            extra_ids.add(s_val.strip())
                        elif isinstance(s_val, Mapping) and isinstance(s_val.get("id"), str) and s_val["id"].strip():
                            extra_ids.add(s_val["id"].strip())
                disclosed_defs[dataset_ids_by_alias[alias]] = _collect_disclosed_definition_paths(
                    schema_obj, set(t.withheld_columns),
                )
            extra_aliases.update(product_aliases)
            for port_entry in catalog_ports:
                port_alias = port_entry.get("port")
                if isinstance(port_alias, str) and port_alias:
                    extra_aliases.add(port_alias)
            for s_entry in canonical_series:
                s_id = s_entry.get("id")
                if isinstance(s_id, str) and s_id.strip():
                    extra_ids.add(s_id.strip())
            for rel in eff_relationships:
                if not isinstance(rel, Mapping):
                    continue
                if isinstance(rel.get("id"), str):
                    extra_ids.add(rel["id"])
                rule = rel.get("rule")
                if isinstance(rule, Mapping) and isinstance(rule.get("id"), str):
                    extra_ids.add(rule["id"])
                tgt = rel.get("target")
                if isinstance(tgt, Mapping) and isinstance(tgt.get("external"), str):
                    extra_ids.add(tgt["external"])
            for _imp_alias, imp in eff_imports.items():
                if isinstance(imp, Mapping) and isinstance(imp.get("id"), str):
                    extra_ids.add(imp["id"])
            for concept_spec in synthesized_concepts:
                extra_aliases.add(concept_spec["alias"])
                extra_ids.update(concept_spec["extra_ids"])
                extra_locations.update(concept_spec["extra_locations"])
            policy_doc = {
                "identifiers": sorted({
                    eff_catalog_id,
                    eff_project_id,
                    *product_ids,
                    eff_authority,
                    ext_release_id,
                    *dataset_ids_by_alias.values(),
                    *version_ids,
                    *rep_ids,
                    *extra_ids,
                }),
                "aliases": sorted(extra_aliases),
                "locations": sorted({*granted_locations, *extra_locations}),
                "nativeReferences": sorted({*version_ids, ext_release_id}),
                "definitionFields": disclosed_defs,
                "descriptions": True,
                **(
                    {
                        "projectExtensions": [
                            {
                                "project": {"id": eff_project_id, "version": eff_version},
                                "extensions": sorted(project_extensions),
                            }
                        ]
                    }
                    if project_extensions
                    else {}
                ),
            }
            policy_path = stage / "disclosure.policy.json"
            policy_path.write_text(json_dumps(policy_doc) + "\n", encoding="utf-8")

        peer_roots: list[Path] = []
        if peer_catalogs:
            for val in peer_catalogs.values():
                if isinstance(val, (str, Path)):
                    peer_roots.append(Path(val).resolve())
                elif isinstance(val, Mapping):
                    for sub in val.values():
                        if isinstance(sub, (str, Path)):
                            peer_roots.append(Path(sub).resolve())
                elif isinstance(val, (tuple, list)):
                    for sub in val:
                        if isinstance(sub, (str, Path)):
                            peer_roots.append(Path(sub).resolve())

        has_selection_export = bool({"dcat", "graph", "catalog.dcat", "catalog.graph", "rml", "catalog.rml"} & set(eff_exports))
        assembled = assemble_catalog(
            project_path,
            metadata=meta_path,
            metadata_adapter="local",
            exports=eff_exports,
            output=cat_dir,
            current_selection=(eff_authority, eff_purpose) if has_selection_export else None,
            audience=audience,
            disclosure_policy=policy_path,
            permitted_roots=(stage, *((policy_path.parent,) if policy_path is not None else ()), *peer_roots),
            peer_catalogs=peer_catalogs,
        )
        if assembled.report.get("decision") != "passed":
            codes = {item["code"] for check in assembled.report["checks"] for item in check["diagnostics"]
                     if check["status"] != "passed"}
            code, cause = ((KEY_INDEX_REFUSED, f" because of {KEY_INDEXES_EXT}") if codes == {KEY_INDEX_REFUSED}
                           else ("CATALOG-PUBLICATION", ""))
            raise CatalogError(code, f"External-generation catalog assembly failed{cause}: {json_dumps(assembled.report)}")

    if iceberg_specs:
        orig_lock_bytes = (cat_dir / "catalog.lock.json").read_bytes()
        bound_lock_bytes = bind_iceberg_snapshots_to_lock(orig_lock_bytes, iceberg_specs)
        (cat_dir / "catalog.lock.json").write_bytes(bound_lock_bytes)

    frozen_release = export_frozen_catalog_release(cat_dir)

    completed_outputs: dict[str, dict[str, Any]] = {}
    logical_tables: list[LogicalTableSpec] = []
    for t in resolved_tables:
        is_live = t.source_mode == "live_external"
        member_specs: list[LogicalTableMemberSpec] = []
        for idx, m in enumerate(t.members):
            out_name = m.output_name or (t.table_name if len(t.members) == 1 else f"{t.table_name}__{idx}")
            _need(out_name not in completed_outputs, f"Duplicate external output_name {out_name!r}")
            completed_outputs[out_name] = {
                **({"etag": m.etag} if not is_live and m.etag is not None else {}),
                **({"sha256": m.sha256} if m.sha256 is not None else {}),
                **({"size": m.size} if m.size is not None else {}),
                **({"rows": m.rows} if m.rows is not None else {}),
                **({"blake3": m.blake3} if m.blake3 else {}),
                **({"md5": m.md5} if m.md5 else {}),
            }
            resolved_url = resolved_member_urls[(t.table_name, m.remote_key)]
            member_specs.append(
                LogicalTableMemberSpec(
                    output_name=out_name,
                    partition_values=m.partition_values,
                    remote_rel_key=m.remote_key,
                    content_type=m.content_type,
                    external_url=resolved_url if resolved_url.startswith(("http://", "https://")) else None,
                    preserve_remote_key=True,
                    footer_sha256=None if is_live else m.footer_sha256,
                    allow_insecure_http=allow_insecure_http,
                )
            )
        logical_tables.append(
            LogicalTableSpec(
                table_name=t.table_name,
                partition_keys=t.partition_keys,
                members=tuple(member_specs),
                iceberg_snapshot=iceberg_by_table.get(t.table_name),
                source_mode=t.source_mode,
            )
        )

    job_inputs = {
        "dataset": eff_dataset,
        "operation": eff_operation,
        "expected_epoch": epoch,
        "expected_selection_revision": selection_revision,
        "job_request_digest": seed_hex,
        "policy_id": "urn:ddk:policy:external-generation-bridge:1",
        "candidate": {"manifest": {"digest": seed_hex}},
        "accepted_qualification": {"status": "passed", "mode": "external-generation-bridge"},
        "completed_outputs": completed_outputs,
    }
    plan = build_remote_publication_plan(
        job_inputs=job_inputs,
        catalog_release=frozen_release,
        logical_tables=logical_tables,
        destination=destination,
        operation=eff_operation,
        expected_pointer=expected_pointer,
        release_id=seed_hex,
        compact_pointer=compact_pointer,
        federation_url=federation_url,
    )

    if bundle_dir is not None:
        bdir = Path(bundle_dir).resolve()
        bdir.mkdir(parents=True, exist_ok=True)
        (bdir / "current.json").write_bytes(plan.pointer_bytes)
        (bdir / "release.manifest.json").write_bytes(plan.manifest_bytes)
        for snap in iceberg_specs:
            if snap.metadata_bytes is not None and snap.remote_rel_key:
                snap_path = bdir / snap.remote_rel_key
                snap_path.parent.mkdir(parents=True, exist_ok=True)
                snap_path.write_bytes(snap.metadata_bytes)
            for art in snap.avro_artifacts:
                art_path = bdir / art.rel_key
                art_path.parent.mkdir(parents=True, exist_ok=True)
                art_path.write_bytes(art.data)

    return ExternalGenerationBundle(
        release_id=plan.release_id,
        dataset=eff_dataset,
        operation=eff_operation,
        destination=destination,
        catalog_dir=cat_dir,
        catalog_release=frozen_release,
        plan=plan,
        tables=resolved_tables,
        iceberg_snapshots=tuple(iceberg_specs),
        schema_parity=tuple(parity_reports),
        lock_sha256=frozen_release.lock_sha256,
        catalog_sha256=frozen_release.catalog_sha256,
        expected_prior_release_id=expected_prior_release_id,
        has_explicit_expected_pointer=has_explicit_exp_ptr,
    )


def _check_live_pointer_cas(
    storage: Any,
    pointer_key: str,
    *,
    expected_pointer: ExpectedPointer | None = None,
    expected_prior_release_id: Any = ...,
) -> tuple[bytes | None, str | None]:
    """Read live CAS pointer and enforce expected_prior_release_id / ExpectedPointer preconditions."""
    try:
        head = storage.head_object(pointer_key)
        live_bytes = storage.get_bytes(pointer_key)
        live_etag = head.get("etag")
    except CatalogError as exc:
        if exc.code == "CATALOG-OBJECT-MISSING":
            live_bytes, live_etag = None, None
        else:
            raise

    if expected_prior_release_id is not ...:
        if expected_prior_release_id is None:
            if live_bytes is not None:
                raise CatalogError(
                    "CATALOG-REMOTE-CONFLICT",
                    f"CAS precondition failed: {pointer_key!r} already exists while expected_prior_release_id is None",
                )
        else:
            if live_bytes is None:
                raise CatalogError(
                    "CATALOG-REMOTE-CONFLICT",
                    f"CAS precondition failed: {pointer_key!r} is absent while expected_prior_release_id={expected_prior_release_id!r}",
                )
            live_doc = parse_json(live_bytes)
            live_rel = live_doc.get("release_id") if isinstance(live_doc, dict) else None
            if live_rel != expected_prior_release_id:
                raise CatalogError(
                    "CATALOG-REMOTE-CONFLICT",
                    f"CAS precondition failed: live release_id {live_rel!r} differs from expected {expected_prior_release_id!r}",
                )

    if expected_pointer is not None:
        if expected_pointer.kind == "absent":
            if live_bytes is not None:
                raise CatalogError(
                    "CATALOG-REMOTE-CONFLICT",
                    f"CAS precondition failed: {pointer_key!r} already exists",
                )
        elif expected_pointer.kind == "present":
            if live_bytes is None:
                raise CatalogError(
                    "CATALOG-REMOTE-CONFLICT",
                    f"CAS precondition failed: {pointer_key!r} is absent",
                )
            if (not _strong_etags_match(live_etag, expected_pointer.etag)
                    or len(live_bytes) != expected_pointer.size
                    or sha256(live_bytes).hexdigest() != expected_pointer.sha256):
                raise CatalogError(
                    "CATALOG-REMOTE-CONFLICT",
                    f"CAS precondition failed: live {pointer_key!r} disagrees with expected_pointer",
                )

    return live_bytes, live_etag


def _resolve_cas_preconditions(
    plan: RemotePublicationPlan,
    bundle: ExternalGenerationBundle | None,
    expected_prior_release_id: Any,
) -> tuple[ExpectedPointer | None, Any]:
    """Reconcile ExpectedPointer and expected_prior_release_id without silently dropping either precondition."""
    expected_ptr_cfg = plan.publish_command["expected_pointer"]
    exp_ptr = (
        ExpectedPointer.absent()
        if expected_ptr_cfg["kind"] == "absent"
        else ExpectedPointer.present(expected_ptr_cfg["etag"], expected_ptr_cfg["sha256"], expected_ptr_cfg["size"])
    )
    bundle_prior = bundle.expected_prior_release_id if bundle is not None else ...
    if bundle_prior is not ... and expected_prior_release_id is not ... and expected_prior_release_id != bundle_prior:
        raise CatalogError(
            "CATALOG-REMOTE-CONFLICT",
            f"Conflicting CAS preconditions: caller expected_prior_release_id={expected_prior_release_id!r} disagrees with bundle {bundle_prior!r}",
        )
    eff_prior = bundle_prior if expected_prior_release_id is ... else expected_prior_release_id

    if bundle is None:
        return exp_ptr, eff_prior

    if exp_ptr.kind == "present":
        if eff_prior is None:
            raise CatalogError(
                "CATALOG-REMOTE-CONFLICT",
                "Conflicting CAS preconditions: present ExpectedPointer disagrees with expected_prior_release_id=None",
            )
        return exp_ptr, eff_prior

    # exp_ptr.kind == "absent"
    if bundle.has_explicit_expected_pointer:
        if bundle.expected_prior_release_id is None:
            if isinstance(eff_prior, str):
                raise CatalogError(
                    "CATALOG-REMOTE-CONFLICT",
                    f"Conflicting CAS preconditions: absent ExpectedPointer disagrees with expected_prior_release_id={eff_prior!r}",
                )
            return exp_ptr, eff_prior
        # Bundle had a string expected_prior_release_id resolved offline without storage
        return None, eff_prior

    if eff_prior is not ...:
        return (exp_ptr if eff_prior is None else None), eff_prior
    return exp_ptr, ...


def _build_anonymous_http_fetcher(
    public_base_url: str,
    *,
    allow_insecure_http: bool = False,
    timeout: float = 15.0,
    user_agent: str | None = None,
):
    clean_base = _validate_external_http_url(
        public_base_url,
        allow_insecure_http=allow_insecure_http,
        allow_query=False,
    ).rstrip("/")
    eff_user_agent = (user_agent or "").strip() or DEFAULT_HTTP_USER_AGENT

    def _fetch(rel_key: str) -> tuple[bytes, str | None]:
        clean_rel = rel_key.lstrip("/")
        _safe_rel_path(clean_rel, allow_equals=True)
        base_with_slash = clean_base + "/"
        url = urljoin(base_with_slash, clean_rel)
        _need(url.startswith(base_with_slash), f"Resolved URL {url!r} escaped base {clean_base!r}")
        return _no_redirect_http_get(
            url,
            allow_insecure_http=allow_insecure_http,
            timeout=timeout,
            user_agent=eff_user_agent,
        )

    def _fetch_url(full_url: str) -> tuple[bytes, str | None]:
        return _no_redirect_http_get(
            full_url,
            allow_insecure_http=allow_insecure_http,
            timeout=timeout,
            user_agent=eff_user_agent,
        )

    def _head(rel_key: str) -> dict[str, Any]:
        clean_rel = rel_key.lstrip("/")
        _safe_rel_path(clean_rel, allow_equals=True)
        base_with_slash = clean_base + "/"
        url = urljoin(base_with_slash, clean_rel)
        _need(url.startswith(base_with_slash), f"Resolved URL {url!r} escaped base {clean_base!r}")
        return _no_redirect_http_head(
            url,
            allow_insecure_http=allow_insecure_http,
            timeout=timeout,
            user_agent=eff_user_agent,
        )

    def _head_url(full_url: str) -> dict[str, Any]:
        return _no_redirect_http_head(
            full_url,
            allow_insecure_http=allow_insecure_http,
            timeout=timeout,
            user_agent=eff_user_agent,
        )

    setattr(_fetch, "fetch_url", _fetch_url)
    setattr(_fetch, "head_object", _head)
    setattr(_fetch, "head_url", _head_url)
    setattr(_fetch, "user_agent", eff_user_agent)
    setattr(_fetch, "thread_safe", True)
    setattr(_fetch_url, "thread_safe", True)
    setattr(_head, "thread_safe", True)
    setattr(_head_url, "thread_safe", True)
    return _fetch


def _verify_bundle_tables_schema_parity(
    bundle: ExternalGenerationBundle,
    *,
    storage: Any,
    allow_insecure_http: bool = False,
    user_agent: str | None = None,
    normalize_arrow_encodings: bool = False,
    check_column_order: bool = True,
    max_workers: int = 8,
) -> list[dict[str, Any]]:
    """Verify Parquet schema parity for all tables/members in an ``ExternalGenerationBundle``."""
    _validate_max_workers(max_workers)
    pub_base = (bundle.destination.properties.get("public_base_url") or "").rstrip("/")
    schemas_by_table = {
        t.table_name: _extract_odcs_schema_object(t.contract, table_name=t.contract_object or t.table_name)[0]
        for t in bundle.tables
    }
    tasks: list[tuple[ExternalTableSpec, ExternalParquetObjectSpec, dict[str, Any], bool]] = [
        (
            t,
            m,
            schemas_by_table[t.table_name],
            _member_uses_external_http_origin(
                m.url,
                is_live=(t.source_mode == "live_external"),
                pub_base=pub_base,
            ),
        )
        for t in bundle.tables
        for m in t.members
    ]
    all_direct_http = all(use_http for _, _, _, use_http in tasks)
    eff_workers = max_workers if (all_direct_http or _callable_is_thread_safe(storage)) else 1
    if eff_workers > 1 and len(tasks) >= 2:
        import pyarrow as _pa  # noqa: F401
        import pyarrow.parquet as _pq  # noqa: F401

    def _check_member(task: tuple[ExternalTableSpec, ExternalParquetObjectSpec, dict[str, Any], bool]) -> dict[str, Any]:
        t, m, schema_obj, use_http = task
        is_live = t.source_mode == "live_external"
        return verify_parquet_schema_parity(
            m.url if use_http else m.remote_key,
            schema_obj,
            table_name=t.table_name,
            profile=t.schema_profile,
            storage=None if use_http else storage,
            remote_key=None if use_http else m.remote_key,
            expected_size=None if is_live else m.size,
            expected_sha256=None if is_live else m.sha256,
            expected_etag=None if is_live else m.etag,
            expected_footer_sha256=None if is_live else m.footer_sha256,
            allow_insecure_http=allow_insecure_http,
            user_agent=user_agent,
            normalize_arrow_encodings=t.normalize_arrow_encodings or normalize_arrow_encodings,
            check_column_order=t.check_column_order and check_column_order,
            partition_keys=t.partition_keys,
        )

    return _run_ordered_member_tasks(tasks, _check_member, max_workers=eff_workers)


def _plan_has_live_external(plan: RemotePublicationPlan) -> bool:
    return any(
        t.get("source_mode") == "live_external"
        for t in (plan.publish_command.get("logical_tables") or ())
    )


def _verify_external_storage_members_head(
    plan: RemotePublicationPlan,
    storage: Any,
    *,
    non_external_msg_prefix: str,
    allow_insecure_http: bool = False,
    user_agent: str | None = None,
    max_workers: int = 8,
) -> list[str]:
    """Verify pre-existing external Parquet objects exist in storage or live external HTTP URLs."""
    external_set = set(plan.external_member_keys)
    pub_base = ((plan.publish_command.get("destination") or {}).get("properties") or {}).get("public_base_url") or ""
    tasks: list[tuple[Mapping[str, Any], bool, str | None]] = []
    for table in plan.publish_command["logical_tables"]:
        is_live = table.get("source_mode") == "live_external"
        for member in table["members"]:
            rkey = member["remote_key"]
            _need(rkey in external_set, f"{non_external_msg_prefix} {rkey!r}")
            m_url = member.get("url")
            use_http = _member_uses_external_http_origin(m_url, is_live=is_live, pub_base=pub_base)
            tasks.append((member, is_live, m_url if use_http else None))

    all_direct_http = all(ext_url is not None for _, _, ext_url in tasks)
    eff_workers = max_workers if (all_direct_http or _callable_is_thread_safe(storage)) else 1

    def _head_member(task: tuple[Mapping[str, Any], bool, str | None]) -> str:
        member, is_live, ext_url = task
        rkey = member["remote_key"]
        expected_size = None if is_live else member["size"]
        expected_etag = None if is_live else member.get("etag")
        if ext_url is not None:
            head = _no_redirect_http_head(
                ext_url,
                allow_insecure_http=allow_insecure_http,
                user_agent=user_agent,
            )
        else:
            head = storage.head_object(rkey)
        obs_size = head.get("size")
        if expected_etag is not None and not _strong_etags_match(head.get("etag"), expected_etag):
            raise CatalogError("CATALOG-REMOTE-INTEGRITY", f"Remote Parquet object {rkey!r} HEAD ETag differs from pinned ETag")
        if is_live:
            if not isinstance(obs_size, int) or isinstance(obs_size, bool) or obs_size < 12:
                raise CatalogError(
                    "CATALOG-REMOTE-INTEGRITY",
                    f"Live external Parquet object {rkey!r} HEAD missing valid byte size (>= 12): {obs_size!r}",
                )
        elif isinstance(obs_size, int) and not isinstance(obs_size, bool) and obs_size != expected_size:
            raise CatalogError(
                "CATALOG-REMOTE-INTEGRITY",
                f"Existing immutable Parquet object {rkey!r} size {obs_size} disagrees with expected {expected_size}",
            )
        return rkey

    return _run_ordered_member_tasks(tasks, _head_member, max_workers=eff_workers)


class DryRunObjectStore:
    """Credential-free scratch disk store simulating S3/R2 conditional CAS writes for dry runs."""

    def __init__(self, root: Path):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self._objects: dict[str, dict[str, Any]] = {}
        self._calls: list[dict[str, Any]] = []
        self._seq = 0

    def _next_etag(self) -> str:
        self._seq += 1
        return f'"dryrun-etag-{self._seq}"'

    def _resolve_key_path(self, remote_key: str) -> Path:
        _safe_rel_path(remote_key, allow_equals=True)
        target = (self.root / PurePosixPath(remote_key)).resolve()
        try:
            target.relative_to(self.root)
        except ValueError as exc:
            raise CatalogError("CATALOG-PUBLICATION", f"Dry-run key escapes scratch root: {remote_key!r}") from exc
        return target

    @property
    def calls(self) -> tuple[dict[str, Any], ...]:
        return tuple(dict(entry) for entry in self._calls)

    def seed(
        self,
        remote_key: str,
        data: bytes,
        *,
        etag: str | None = None,
        content_type: str = "application/octet-stream",
        cache_control: str | None = None,
    ) -> dict[str, Any]:
        """Seed pre-existing state (e.g. a live CAS pointer) before recording publication writes."""
        raw = bytes(data)
        path = self._resolve_key_path(remote_key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        assigned_etag = etag or self._next_etag()
        meta = {
            "remote_key": remote_key,
            "path": path,
            "size": len(raw),
            "sha256": sha256(raw).hexdigest(),
            "etag": assigned_etag,
            "content_type": content_type,
            "cache_control": cache_control,
        }
        self._objects[remote_key] = meta
        self._calls.append({"method": "seed", "key": remote_key, "bytes": len(raw), "etag": assigned_etag})
        return dict(meta)

    def put(
        self,
        remote_key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        cache_control: str | None = None,
        if_none_match: bool = False,
        if_match: str | None = None,
    ) -> dict[str, Any]:
        """Write an object with S3/R2 ``If-None-Match`` / ``If-Match`` CAS semantics."""
        path = self._resolve_key_path(remote_key)
        existing = self._objects.get(remote_key)
        if if_none_match and existing is not None:
            raise CatalogError(
                "CATALOG-PUBLICATION-PRECONDITION",
                f"Dry-run CAS precondition failed for {remote_key!r}: expected absent, found ETag {existing['etag']!r}",
            )
        if if_match is not None:
            if existing is None or not _strong_etags_match(if_match, existing["etag"]):
                raise CatalogError(
                    "CATALOG-PUBLICATION-PRECONDITION",
                    f"Dry-run CAS precondition failed for {remote_key!r}: expected ETag {if_match!r}, "
                    f"found {existing['etag'] if existing else None!r}",
                )
        raw = bytes(data)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        etag = self._next_etag()
        meta = {
            "remote_key": remote_key,
            "path": path,
            "size": len(raw),
            "sha256": sha256(raw).hexdigest(),
            "etag": etag,
            "content_type": content_type,
            "cache_control": cache_control,
        }
        self._objects[remote_key] = meta
        self._calls.append({"method": "put", "key": remote_key, "bytes": len(raw), "etag": etag})
        return dict(meta)

    def put_file(
        self,
        remote_key: str,
        source_path: Path | str,
        *,
        sha256_hex: str | None = None,
        etag: str | None = None,
        content_type: str = "application/octet-stream",
        cache_control: str | None = None,
        if_none_match: bool = False,
        if_match: str | None = None,
    ) -> dict[str, Any]:
        """Stream-copy a local file into scratch storage with S3/R2 CAS semantics (O(1) RAM)."""
        path = self._resolve_key_path(remote_key)
        existing = self._objects.get(remote_key)
        if if_none_match and existing is not None:
            raise CatalogError(
                "CATALOG-PUBLICATION-PRECONDITION",
                f"Dry-run CAS precondition failed for {remote_key!r}: expected absent, found ETag {existing['etag']!r}",
            )
        if if_match is not None:
            if existing is None or not _strong_etags_match(if_match, existing["etag"]):
                raise CatalogError(
                    "CATALOG-PUBLICATION-PRECONDITION",
                    f"Dry-run CAS precondition failed for {remote_key!r}: expected ETag {if_match!r}, "
                    f"found {existing['etag'] if existing else None!r}",
                )
        src = Path(source_path)
        size = src.stat().st_size
        digest = sha256_hex if sha256_hex is not None else _file_sha256(src)
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, path)
        etag = etag or self._next_etag()
        meta = {
            "remote_key": remote_key,
            "path": path,
            "size": size,
            "sha256": digest,
            "etag": etag,
            "content_type": content_type,
            "cache_control": cache_control,
        }
        self._objects[remote_key] = meta
        self._calls.append({"method": "put", "key": remote_key, "bytes": size, "etag": etag})
        return dict(meta)

    def head_object(self, remote_key: str) -> dict[str, Any]:
        meta = self._objects.get(remote_key)
        if meta is None:
            raise FileNotFoundError(remote_key)
        return {
            "status": 200,
            "size": int(meta["size"]),
            "etag": str(meta["etag"]),
            "content_type": str(meta["content_type"]),
        }

    def get(self, remote_key: str) -> tuple[bytes, str]:
        meta = self._objects.get(remote_key)
        if meta is None:
            raise FileNotFoundError(remote_key)
        return Path(meta["path"]).read_bytes(), str(meta["etag"])

    def fetch_object(self, remote_key: str) -> tuple[bytes, str]:
        return self.get(remote_key)

    def headers(self, remote_key: str) -> tuple[str, str | None] | None:
        meta = self._objects.get(remote_key)
        if meta is None:
            return None
        return str(meta["content_type"]), meta["cache_control"]


def _verify_expected_prior(
    live_pointer_bytes: bytes | None,
    live_pointer_etag: str | None,
    *,
    expected_prior_release_id: str | None = None,
    expected_prior_etag: str | None = None,
    expected_pointer_spec: Mapping[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Refuse when the live CAS pointer disagrees with declared prior release or CAS preconditions."""
    if expected_pointer_spec is not None:
        kind = expected_pointer_spec.get("kind")
        if kind == "absent" and live_pointer_bytes is not None:
            raise CatalogError(
                "CATALOG-PUBLICATION-PRECONDITION",
                f"Expected absent live CAS pointer, but found live pointer with ETag {live_pointer_etag!r}",
            )
        if kind == "present":
            if live_pointer_bytes is None:
                raise CatalogError(
                    "CATALOG-PUBLICATION-PRECONDITION",
                    "Expected present live CAS pointer, but live pointer is absent",
                )
            exp_etag = expected_pointer_spec.get("etag")
            if exp_etag is not None and not _strong_etags_match(live_pointer_etag, exp_etag):
                raise CatalogError(
                    "CATALOG-PUBLICATION-PRECONDITION",
                    f"Live CAS pointer ETag {live_pointer_etag!r} differs from plan precondition {exp_etag!r}",
                )
            live_sha = sha256(live_pointer_bytes).hexdigest()
            exp_sha = expected_pointer_spec.get("sha256")
            if exp_sha is not None and live_sha != exp_sha:
                raise CatalogError(
                    "CATALOG-PUBLICATION-PRECONDITION",
                    f"Live CAS pointer SHA-256 {live_sha!r} differs from plan precondition {exp_sha!r}",
                )
            exp_size = expected_pointer_spec.get("size")
            if exp_size is not None and len(live_pointer_bytes) != exp_size:
                raise CatalogError(
                    "CATALOG-PUBLICATION-PRECONDITION",
                    f"Live CAS pointer size {len(live_pointer_bytes)} differs from plan precondition {exp_size}",
                )

    live_doc = None
    live_release_id = None
    if live_pointer_bytes is not None:
        try:
            live_doc = parse_json(live_pointer_bytes)
        except Exception as exc:
            raise CatalogError("CATALOG-PUBLICATION-PRIOR", f"Live CAS pointer is invalid JSON: {exc}") from exc
        if isinstance(live_doc, Mapping) and isinstance(live_doc.get("release_id"), str):
            live_release_id = live_doc["release_id"]

    if expected_prior_release_id is not None:
        wanted = str(expected_prior_release_id).strip().lower().removeprefix("sha256:")
        if not re.fullmatch(r"[0-9a-f]{8,64}", wanted):
            raise CatalogError(
                "CATALOG-PUBLICATION-PRIOR",
                "expected_prior_release_id must be 8..64 lowercase hexadecimal characters",
            )
        if live_release_id is None or not live_release_id.lower().startswith(wanted):
            raise CatalogError(
                "CATALOG-PUBLICATION-PRIOR",
                f"Live release_id is {live_release_id or 'absent'}, not expected prior {wanted}; "
                "re-read live state before publishing",
            )

    if expected_prior_etag is not None:
        if live_pointer_bytes is None or not _strong_etags_match(live_pointer_etag, expected_prior_etag):
            raise CatalogError(
                "CATALOG-PUBLICATION-PRIOR",
                f"Live ETag is {live_pointer_etag or 'absent'}, not expected prior {expected_prior_etag!r}",
            )

    if live_pointer_bytes is None:
        return None
    return {
        "release_id": live_release_id,
        "etag": live_pointer_etag,
        "sha256": sha256(live_pointer_bytes).hexdigest(),
        "size": len(live_pointer_bytes),
    }


def _try_resolve_plan_member_path(
    member_cmd: Mapping[str, Any],
    member_paths: Mapping[str, Path | str] | None,
) -> Path | None:
    output_name = str(member_cmd["output_name"])
    remote_key = str(member_cmd["remote_key"])
    if member_paths is not None:
        if output_name in member_paths:
            return Path(member_paths[output_name])
        if remote_key in member_paths:
            return Path(member_paths[remote_key])
    obj = member_cmd.get("object")
    if isinstance(obj, Mapping):
        cand = obj.get("path") or obj.get("locator")
        if isinstance(cand, (str, Path)) and Path(cand).is_file():
            return Path(cand)
    return None


def _resolve_plan_member_path_verified(
    member_cmd: Mapping[str, Any],
    member_paths: Mapping[str, Path | str] | None = None,
) -> Path:
    output_name = str(member_cmd["output_name"])
    path = _try_resolve_plan_member_path(member_cmd, member_paths)
    if path is None or not path.is_file():
        raise CatalogError(
            "CATALOG-PUBLICATION",
            f"Local Parquet member file missing for {output_name!r}; supply member_paths",
        )
    _verify_local_file_digests(
        path,
        expected_size=member_cmd["size"],
        expected_sha256=member_cmd["sha256"],
        expected_blake3=member_cmd.get("blake3"),
        expected_md5=member_cmd.get("md5"),
        label=f"Local Parquet member {output_name!r} ({path})",
    )
    return path


def _resolve_plan_member_bytes(
    member_cmd: Mapping[str, Any],
    member_paths: Mapping[str, Path | str] | None = None,
) -> bytes:
    path = _resolve_plan_member_path_verified(member_cmd, member_paths)
    return path.read_bytes()


def _load_plan_catalog_artifact_bytes(art_cmd: Mapping[str, Any]) -> bytes:
    if "bytes_base64" in art_cmd:
        raw = base64.b64decode(art_cmd["bytes_base64"])
    elif "path" in art_cmd:
        raw = Path(art_cmd["path"]).read_bytes()
    else:
        raise CatalogError("CATALOG-PUBLICATION", f"Staged artifact {art_cmd.get('name')!r} lacks bytes or path")
    if (
        len(raw) != art_cmd["size"]
        or sha256(raw).hexdigest() != art_cmd["sha256"]
        or blake3(raw).hexdigest() != art_cmd["blake3"]
    ):
        raise CatalogError(
            "CATALOG-PUBLICATION",
            f"Staged artifact {art_cmd.get('name')!r} failed digest/size verification against plan",
        )
    return raw


def _extract_plan_lock_sha256(plan: RemotePublicationPlan) -> str:
    for art_cmd in plan.publish_command.get("catalog_artifacts", ()):
        if art_cmd.get("name") == "catalog.lock.json":
            return str(art_cmd["sha256"])
    raise CatalogError("CATALOG-PUBLICATION", "Publication plan is missing catalog.lock.json artifact")


def _write_receipt_once(receipt_out_dir: Path | str, filename: str, receipt: Mapping[str, Any]) -> None:
    out_dir = Path(receipt_out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / filename).write_text(json.dumps(receipt, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _read_live_pointer_for_publish(
    pointer_key: str,
    *,
    fetch_public_object: Callable[[str], tuple[bytes, str | None]],
    fetch_live_pointer: Callable[[str], tuple[bytes, str | None] | None] | None,
) -> tuple[bytes | None, str | None]:
    if fetch_live_pointer is not None:
        fetched = fetch_live_pointer(pointer_key)
        if fetched is None:
            return None, None
        return bytes(fetched[0]), fetched[1]
    try:
        raw, etag = fetch_public_object(pointer_key)
        return bytes(raw), etag
    except (FileNotFoundError, KeyError):
        return None, None
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None, None
        raise


def dry_run_remote_publication(
    plan_or_bundle: RemotePublicationPlan | ExternalGenerationBundle,
    *,
    storage: Any = None,
    destination: RemoteDestination | None = None,
    live_pointer_bytes: bytes | None = None,
    live_pointer_etag: str | None = None,
    fetch_live_pointer: Callable[[str], tuple[bytes, str | None] | None] | None = None,
    expected_prior_release_id: Any = ...,
    expected_prior_etag: str | None = None,
    member_paths: Mapping[str, Path | str] | None = None,
    declared_schemas: Mapping[str, Any] | None = None,
    schema_check_order: bool = True,
    schema_check_nullability: bool = False,
    verify_schema_parity: bool = True,
    verify_member_bytes: bool = True,
    receipt_out_dir: Path | None = None,
    allow_insecure_http: bool = False,
    user_agent: str | None = None,
    normalize_arrow_encodings: bool = False,
    check_column_order: bool = True,
    max_workers: int = 8,
) -> dict[str, Any]:
    """Rehearse guarded publication against either an ``ObjectStoragePort`` or an isolated scratch disk store."""
    _validate_max_workers(max_workers)
    bundle = plan_or_bundle if isinstance(plan_or_bundle, ExternalGenerationBundle) else None
    plan = bundle.plan if bundle is not None else plan_or_bundle
    _need(isinstance(plan, RemotePublicationPlan), "Expected RemotePublicationPlan or ExternalGenerationBundle")

    if storage is not None:
        dest_cfg = plan.publish_command["destination"]
        _validate_bucket_scoped_keys(
            dest_cfg["owned_prefix"],
            dest_cfg["release_prefix"],
            dest_cfg["pointer_key"],
            artifact_keys=[art["remote_key"] for art in plan.publish_command.get("catalog_artifacts", ())],
        )
        pointer_key = dest_cfg["pointer_key"]
        use_exp_ptr, eff_prior = _resolve_cas_preconditions(plan, bundle, expected_prior_release_id)
        live_bytes, live_etag = _check_live_pointer_cas(
            storage,
            pointer_key,
            expected_pointer=use_exp_ptr,
            expected_prior_release_id=eff_prior,
        )

        parity_results: list[dict[str, Any]] = []
        if bundle is not None and verify_schema_parity:
            parity_results = _verify_bundle_tables_schema_parity(
                bundle,
                storage=storage,
                allow_insecure_http=allow_insecure_http,
                user_agent=user_agent,
                normalize_arrow_encodings=normalize_arrow_encodings,
                check_column_order=check_column_order,
                max_workers=max_workers,
            )

        parquet_referenced = _verify_external_storage_members_head(
            plan,
            storage,
            non_external_msg_prefix="Non-external Parquet upload requires DocSpec RemotePublisher for",
            allow_insecure_http=allow_insecure_http,
            user_agent=user_agent,
            max_workers=max_workers,
        )

        catalog_uploads: list[str] = []
        catalog_reused: list[str] = []
        for art in plan.publish_command["catalog_artifacts"]:
            rkey = art["remote_key"]
            try:
                head = storage.head_object(rkey)
                if head.get("size") == art["size"]:
                    catalog_reused.append(rkey)
                    continue
            except CatalogError as exc:
                if exc.code != "CATALOG-OBJECT-MISSING":
                    raise
            catalog_uploads.append(rkey)

        return {
            "action": "dry_run",
            "status": "ok",
            "release_id": plan.release_id,
            "pointer_key": pointer_key,
            "live_pointer_present": live_bytes is not None,
            "live_etag": live_etag,
            "expected_prior_release_id": None if expected_prior_release_id is ... else expected_prior_release_id,
            "catalog_uploads": catalog_uploads,
            "catalog_reused": catalog_reused,
            "parquet_uploads": [],
            "parquet_upload_count": 0,
            "parquet_referenced": parquet_referenced,
            "schema_parity": parity_results,
        }

    eff_destination = destination
    if eff_destination is None:
        raise CatalogError("CATALOG-PUBLICATION", "destination must be a RemoteDestination (or supply storage=)")
    _need(isinstance(eff_destination, RemoteDestination), "destination must be a RemoteDestination")
    if verify_member_bytes and _plan_has_live_external(plan):
        raise ValueError("verify_member_bytes=True is not supported for live_external representations")
    if declared_schemas is not None and not verify_member_bytes:
        raise ValueError("verify_member_bytes=True is required when declared_schemas is supplied")
    if receipt_out_dir is not None and Path(receipt_out_dir).exists():
        raise CatalogError(
            "CATALOG-PUBLICATION",
            f"Dry-run receipt output directory already exists: {receipt_out_dir}",
        )

    eff_prior_id = None if expected_prior_release_id is ... else expected_prior_release_id
    if live_pointer_bytes is None and fetch_live_pointer is not None:
        fetched = fetch_live_pointer(eff_destination.pointer_key)
        if fetched is not None:
            live_pointer_bytes, live_pointer_etag = bytes(fetched[0]), fetched[1]

    prior_info = _verify_expected_prior(
        live_pointer_bytes,
        live_pointer_etag,
        expected_prior_release_id=eff_prior_id,
        expected_prior_etag=expected_prior_etag,
        expected_pointer_spec=plan.publish_command["expected_pointer"],
    )

    member_files_list: list[tuple[dict[str, Any], Path]] = []
    member_paths_by_table: dict[str, list[Path]] = {}
    has_iceberg_only = False
    if verify_member_bytes:
        for table_cmd in plan.publish_command.get("logical_tables", ()):
            members = table_cmd.get("members", ())
            if not members:
                has_iceberg_only = True
                continue
            tbl_list = member_paths_by_table.setdefault(table_cmd["table_name"], [])
            for member_cmd in members:
                m_path = _resolve_plan_member_path_verified(member_cmd, member_paths)
                member_files_list.append((member_cmd, m_path))
                tbl_list.append(m_path)

    pre_schema_parity = None
    if declared_schemas is not None:
        pre_schema_parity = verify_parquet_schema_parity(
            declared_schemas,
            member_paths_by_table,
            check_order=schema_check_order and check_column_order,
            check_nullability=schema_check_nullability,
            allow_subset_tables=has_iceberg_only,
            partition_keys_by_table=_partition_keys_by_table_from_dicts(
                plan.publish_command.get("logical_tables", ())
            ),
        )

    temp_parent = Path(receipt_out_dir).resolve().parent if receipt_out_dir is not None else None
    if temp_parent is not None:
        temp_parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=temp_parent, prefix=".ddk-dry-run-store-") as scratch:
        store = DryRunObjectStore(Path(scratch) / "store")
        if live_pointer_bytes is not None:
            store.seed(
                eff_destination.pointer_key,
                live_pointer_bytes,
                etag=live_pointer_etag,
                content_type=JSON_CONTENT_TYPE,
            )
        seed_count = len(store.calls)

        for art_cmd in plan.publish_command.get("catalog_artifacts", ()):
            raw_art = _load_plan_catalog_artifact_bytes(art_cmd)
            store.put(
                art_cmd["remote_key"],
                raw_art,
                content_type=art_cmd.get("content_type", JSON_CONTENT_TYPE),
                cache_control="public, max-age=31536000, immutable",
            )

        for member_cmd, member_path in member_files_list:
            store.put_file(
                member_cmd["remote_key"],
                member_path,
                sha256_hex=member_cmd["sha256"],
                # Simulate the publisher's validator only after checking the local file's digest.
                etag=member_cmd.get("etag"),
                content_type=member_cmd.get("content_type", PARQUET_CONTENT_TYPE),
                cache_control="public, max-age=31536000, immutable",
            )

        exp_ptr = plan.publish_command["expected_pointer"]
        ptr_cmd = plan.publish_command["pointer"]
        ptr_meta = store.put(
            eff_destination.pointer_key,
            plan.pointer_bytes,
            content_type=ptr_cmd.get("content_type", JSON_CONTENT_TYPE),
            cache_control=ptr_cmd.get("cache_control", DEFAULT_POINTER_CACHE_CONTROL),
            if_none_match=exp_ptr.get("kind") == "absent",
            if_match=exp_ptr.get("etag") if exp_ptr.get("kind") == "present" else None,
        )

        readback = verify_http_consumer_readback(
            store.fetch_object,
            eff_destination,
            expected_etag=ptr_meta["etag"],
            expected_release_id=plan.release_id,
            expected_lock_sha256=_extract_plan_lock_sha256(plan),
            verify_member_bytes=verify_member_bytes,
            verify_member_head=verify_member_bytes,
            allow_insecure_http=allow_insecure_http,
            declared_schemas=declared_schemas,
            schema_check_order=schema_check_order and check_column_order,
            schema_check_nullability=schema_check_nullability,
            max_workers=max_workers,
        )

        writes = store.calls[seed_count:]
        receipt = {
            "status": "dry_run_accepted",
            "observed_at": datetime.now(UTC).isoformat(),
            "release_id": plan.release_id,
            "dataset": plan.publish_command["dataset"],
            "operation": plan.publish_command["operation"],
            "pointer_key": eff_destination.pointer_key,
            "pointer_sha256": plan.pointer_sha256,
            "pointer_size": plan.pointer_size,
            "prior": prior_info,
            "schema_parity": readback.get("verified_schemas") or pre_schema_parity,
            "objects_written": len(writes),
            "bytes_written": sum(call["bytes"] for call in writes),
            "lock_sha256": readback["lock_sha256"],
            "verified_members": readback["verified_members"],
            "verified_iceberg_snapshots": readback["verified_iceberg_snapshots"],
            "readback_bytes": readback["public_bytes_read"],
        }

    if receipt_out_dir is not None:
        _write_receipt_once(receipt_out_dir, "dry-run.json", receipt)
    return receipt


def _decode_staged_artifact_bytes(entry: Mapping[str, Any]) -> bytes:
    if "bytes_base64" in entry:
        return base64.b64decode(entry["bytes_base64"])
    if "path" in entry:
        return Path(entry["path"]).read_bytes()
    raise CatalogError("CATALOG-PUBLICATION", f"Staged artifact {entry.get('name')!r} lacks bytes_base64 or path")


def publish_and_verify_remote_publication(
    plan_or_bundle: RemotePublicationPlan | ExternalGenerationBundle,
    *,
    storage: Any = None,
    destination: RemoteDestination | None = None,
    fetch_public_object: Callable[[str], tuple[bytes, str | None]] | None = None,
    publisher: RemotePublisher | None = None,
    publish_fn: Callable[[RemotePublicationPlan], Mapping[str, Any]] | None = None,
    fetch_live_pointer: Callable[[str], tuple[bytes, str | None] | None] | None = None,
    secret_env: Mapping[str, str] | None = None,
    expected_prior_release_id: Any = ...,
    expected_prior_etag: str | None = None,
    require_prior_when_live: bool = True,
    member_paths: Mapping[str, Path | str] | None = None,
    declared_schemas: Mapping[str, Any] | None = None,
    schema_check_order: bool = True,
    schema_check_nullability: bool = False,
    schema_readback_mode: str = "auto",
    anonymous_fetch: Any = None,
    verify_schema_parity: bool = True,
    verify_member_bytes: bool = False,
    run_native_readback: bool = True,
    cancel_event: Any = None,
    receipt_out_dir: Path | None = None,
    allow_insecure_http: bool = False,
    allow_authenticated_readback: bool = False,
    normalize_arrow_encodings: bool = False,
    check_column_order: bool = True,
    user_agent: str | None = None,
    max_workers: int = 8,
) -> dict[str, Any]:
    """Execute guarded CAS publication, enforce schema parity & anonymous HTTP readback before advancing current.json."""
    _validate_max_workers(max_workers)
    if schema_readback_mode not in {"auto", "full", "range"}:
        raise ValueError(
            f"schema_readback_mode must be 'auto', 'full', or 'range', got {schema_readback_mode!r}"
        )
    if declared_schemas is not None and not verify_member_bytes and schema_readback_mode == "full":
        raise ValueError("verify_member_bytes=True is required when schema_readback_mode='full'")
    bundle = plan_or_bundle if isinstance(plan_or_bundle, ExternalGenerationBundle) else None
    plan = bundle.plan if bundle is not None else plan_or_bundle
    _need(isinstance(plan, RemotePublicationPlan), "Expected RemotePublicationPlan or ExternalGenerationBundle")
    if verify_member_bytes and _plan_has_live_external(plan):
        raise ValueError("verify_member_bytes=True is not supported for live_external representations")

    has_external_members = bool(plan.external_member_keys) or any(
        m.get("external")
        for t in (plan.publish_command.get("logical_tables") or ())
        for m in (t.get("members") or ())
    )
    if publisher is not None and has_external_members:
        raise CatalogError(
            "CATALOG-EXTERNAL-PUBLISHER",
            "External-generation plans cannot run through DocSpec RemotePublisher",
        )

    if storage is not None:
        if publisher is not None or publish_fn is not None:
            raise CatalogError(
                "CATALOG-PUBLICATION",
                "Supply either storage= or publisher=/publish_fn=, not both",
            )
        dest_cfg = plan.publish_command["destination"]
        _validate_bucket_scoped_keys(
            dest_cfg["owned_prefix"],
            dest_cfg["release_prefix"],
            dest_cfg["pointer_key"],
            artifact_keys=[art["remote_key"] for art in plan.publish_command.get("catalog_artifacts", ())],
        )
        pointer_key = dest_cfg["pointer_key"]
        use_exp_ptr, eff_prior = _resolve_cas_preconditions(plan, bundle, expected_prior_release_id)

        # 1. Enforce CAS precondition against live current.json before touching anything
        live_bytes, live_etag = _check_live_pointer_cas(
            storage,
            pointer_key,
            expected_pointer=use_exp_ptr,
            expected_prior_release_id=eff_prior,
        )

        # 2. Enforce Parquet schema parity against ODCS contracts
        parity_results: list[dict[str, Any]] = []
        if bundle is not None and verify_schema_parity:
            parity_results = _verify_bundle_tables_schema_parity(
                bundle,
                storage=storage,
                allow_insecure_http=allow_insecure_http,
                user_agent=user_agent,
                normalize_arrow_encodings=normalize_arrow_encodings,
                check_column_order=check_column_order,
                max_workers=max_workers,
            )

        # 3. Verify pre-existing immutable Parquet objects exist remotely — ZERO Parquet uploads!
        referenced_parquet_keys = _verify_external_storage_members_head(
            plan,
            storage,
            non_external_msg_prefix="External publication refuses to upload Parquet object",
            allow_insecure_http=allow_insecure_http,
            user_agent=user_agent,
            max_workers=max_workers,
        )

        # 4. Upload immutable DDK catalog, Iceberg metadata, and release.manifest.json objects
        uploaded_keys: list[str] = []
        reused_keys: list[str] = []
        for art in plan.publish_command["catalog_artifacts"]:
            rkey = art["remote_key"]
            raw = _decode_staged_artifact_bytes(art)
            _need(len(raw) == art["size"] and sha256(raw).hexdigest() == art["sha256"],
                  f"Staged catalog artifact {rkey!r} failed local digest check")
            try:
                storage.put_bytes(rkey, raw, content_type=art["content_type"], if_none_match=True)
                uploaded_keys.append(rkey)
            except CatalogError as exc:
                if exc.code != "CATALOG-REMOTE-CONFLICT":
                    raise
                existing = storage.get_bytes(rkey)
                if len(existing) != art["size"] or sha256(existing).hexdigest() != art["sha256"]:
                    raise CatalogError(
                        "CATALOG-REMOTE-CONFLICT",
                        f"Immutable catalog artifact {rkey!r} already exists with different bytes",
                    ) from exc
                reused_keys.append(rkey)

        # 5. Build/select anonymous readback fetcher
        eff_fetch = anonymous_fetch if anonymous_fetch is not None else fetch_public_object
        if eff_fetch is None:
            pub_url = (dest_cfg.get("properties") or {}).get("public_base_url")
            if pub_url:
                eff_fetch = _build_anonymous_http_fetcher(
                    pub_url,
                    allow_insecure_http=allow_insecure_http,
                    user_agent=user_agent,
                )
            else:
                eff_audience = bundle.catalog_release.catalog.get("audience") if bundle is not None else "public"
                if eff_audience == "public" and not allow_authenticated_readback:
                    raise CatalogError(
                        "CATALOG-PUBLICATION",
                        "Public audience publication requires public_base_url or anonymous_fetch (refusing silent authenticated storage fallback)",
                    )

                def _storage_fetch(key: str) -> tuple[bytes, str | None]:
                    return storage.get_bytes(key), storage.head_object(key).get("etag")

                setattr(_storage_fetch, "head_object", storage.head_object)
                if _callable_is_thread_safe(storage):
                    setattr(_storage_fetch, "thread_safe", True)
                eff_fetch = _storage_fetch

        expected_lock_sha = bundle.lock_sha256 if bundle is not None else None
        eff_order = schema_check_order and check_column_order

        # 6. Pre-commit anonymous HTTP consumer readback BEFORE advancing current.json
        #    When verify_member_bytes=False (default), verify JSON manifests/lock/Iceberg metadata
        #    pre-commit (Parquets were already HEAD-checked via storage in step 3 and will be
        #    anonymous-HEAD-verified once post-commit in step 8; Range schema checks still run if
        #    declared_schemas was supplied).
        verify_http_consumer_readback(
            eff_fetch,
            dest_cfg,
            expected_release_id=plan.release_id,
            expected_lock_sha256=expected_lock_sha,
            verify_member_bytes=verify_member_bytes,
            verify_member_head=False,
            staged_pointer_bytes=plan.pointer_bytes,
            allow_insecure_http=allow_insecure_http,
            declared_schemas=declared_schemas,
            schema_check_order=eff_order,
            schema_check_nullability=schema_check_nullability,
            schema_readback_mode=schema_readback_mode,
            user_agent=user_agent,
            max_workers=max_workers,
        )

        # 7. Atomically advance current.json via CAS precondition
        if live_bytes is None:
            put_res = storage.put_bytes(
                pointer_key,
                plan.pointer_bytes,
                content_type=JSON_CONTENT_TYPE,
                if_none_match=True,
            )
        else:
            _need(isinstance(live_etag, str) and bool(live_etag),
                  f"Existing {pointer_key!r} lacks ETag required for CAS update")
            put_res = storage.put_bytes(
                pointer_key,
                plan.pointer_bytes,
                content_type=JSON_CONTENT_TYPE,
                if_match=live_etag,
            )
        committed_etag = put_res.get("etag")

        # 8. Post-commit anonymous HTTP consumer readback against live current.json
        live_readback = verify_http_consumer_readback(
            eff_fetch,
            dest_cfg,
            expected_etag=committed_etag,
            expected_release_id=plan.release_id,
            expected_lock_sha256=expected_lock_sha,
            verify_member_bytes=verify_member_bytes,
            verify_member_head=True,
            allow_insecure_http=allow_insecure_http,
            declared_schemas=declared_schemas,
            schema_check_order=eff_order,
            schema_check_nullability=schema_check_nullability,
            schema_readback_mode=schema_readback_mode,
            user_agent=user_agent,
            max_workers=max_workers,
        )

        return {
            "action": "publish",
            "status": "committed",
            "release_id": plan.release_id,
            "pointer_key": pointer_key,
            "committed_etag": committed_etag,
            "uploaded_keys": uploaded_keys,
            "reused_keys": reused_keys,
            "parquet_uploads": [],
            "parquet_upload_count": 0,
            "parquet_referenced": referenced_parquet_keys,
            "schema_parity": parity_results,
            "readback": live_readback,
            "lock_sha256": live_readback["lock_sha256"],
        }

    eff_destination = (
        destination
        if destination is not None
        else RemoteDestination(**plan.publish_command["destination"])
    )
    _need(isinstance(eff_destination, RemoteDestination), "destination must be a RemoteDestination")
    if (publisher is None) == (publish_fn is None):
        raise CatalogError("CATALOG-PUBLICATION", "Supply exactly one of publisher or publish_fn (or supply storage=)")
    eff_fetch_public = fetch_public_object if fetch_public_object is not None else anonymous_fetch
    if eff_fetch_public is None:
        raise CatalogError(
            "CATALOG-PUBLICATION",
            "publish_and_verify_remote_publication requires fetch_public_object or anonymous_fetch",
        )
    if declared_schemas is not None and not verify_member_bytes and schema_readback_mode == "full":
        raise ValueError("verify_member_bytes=True is required when schema_readback_mode='full'")
    if receipt_out_dir is not None and Path(receipt_out_dir).exists():
        raise CatalogError(
            "CATALOG-PUBLICATION",
            f"Publication receipt output directory already exists: {receipt_out_dir}",
        )

    eff_prior_id = None if expected_prior_release_id is ... else expected_prior_release_id
    eff_order = schema_check_order and check_column_order

    pre_schema_parity = None
    if declared_schemas is not None:
        local_candidates: dict[str, list[Path]] = {}
        has_iceberg_only = False
        all_local = True
        for table_cmd in plan.publish_command.get("logical_tables", ()):
            members = table_cmd.get("members", ())
            if not members:
                has_iceberg_only = True
                continue
            tbl_paths: list[Path] = []
            for member_cmd in members:
                path = _try_resolve_plan_member_path(member_cmd, member_paths)
                if path is None:
                    all_local = False
                    if member_paths is not None:
                        raise _schema_error(
                            f"Missing local Parquet path for {member_cmd['output_name']!r} in member_paths"
                        )
                    break
                tbl_paths.append(path)
            if not all_local:
                break
            local_candidates[table_cmd["table_name"]] = tbl_paths
        if all_local and (local_candidates or declared_schemas):
            pre_schema_parity = verify_parquet_schema_parity(
                declared_schemas,
                local_candidates,
                check_order=eff_order,
                check_nullability=schema_check_nullability,
                allow_subset_tables=has_iceberg_only,
                partition_keys_by_table=_partition_keys_by_table_from_dicts(
                    plan.publish_command.get("logical_tables", ())
                ),
            )

    live_bytes, live_etag = _read_live_pointer_for_publish(
        eff_destination.pointer_key,
        fetch_public_object=eff_fetch_public,
        fetch_live_pointer=fetch_live_pointer,
    )
    already_live = False
    if live_bytes is not None:
        try:
            live_doc = parse_json(live_bytes)
        except Exception:
            live_doc = None
        if (
            isinstance(live_doc, Mapping)
            and live_doc.get("release_id") == plan.release_id
            and sha256(live_bytes).hexdigest() == plan.pointer_sha256
        ):
            already_live = True

    wrote = not already_live
    prior_info = None
    committed_etag = live_etag

    if wrote:
        if (
            live_bytes is not None
            and require_prior_when_live
            and eff_prior_id is None
            and expected_prior_etag is None
            and plan.publish_command["expected_pointer"].get("kind") != "present"
        ):
            raise CatalogError(
                "CATALOG-PUBLICATION-PRIOR",
                "Live release already exists: pass expected_prior_release_id, expected_prior_etag, "
                "or ExpectedPointer.present(...) before replacing it",
            )
        prior_info = _verify_expected_prior(
            live_bytes,
            live_etag,
            expected_prior_release_id=eff_prior_id,
            expected_prior_etag=expected_prior_etag,
            expected_pointer_spec=plan.publish_command["expected_pointer"],
        )

        if publisher is not None:
            pub_res = publisher.publish(plan, secret_env=secret_env, cancel_event=cancel_event)
        else:
            pub_res = publish_fn(plan)  # type: ignore[misc]
        if isinstance(pub_res, Mapping):
            inner = pub_res.get("result")
            if isinstance(inner, Mapping) and "committed_etag" in inner:
                committed_etag = inner["committed_etag"]
            elif "committed_etag" in pub_res:
                committed_etag = pub_res["committed_etag"]

        if publisher is not None and run_native_readback:
            publisher.verify_readback(
                eff_destination,
                expected_etag=committed_etag,
                expected_release_id=plan.release_id,
                secret_env=secret_env,
                cancel_event=cancel_event,
            )

    readback = verify_http_consumer_readback(
        eff_fetch_public,
        eff_destination,
        expected_etag=committed_etag,
        expected_release_id=plan.release_id,
        expected_lock_sha256=_extract_plan_lock_sha256(plan),
        verify_member_bytes=verify_member_bytes,
        allow_insecure_http=allow_insecure_http,
        declared_schemas=declared_schemas,
        schema_check_order=eff_order,
        schema_check_nullability=schema_check_nullability,
        schema_readback_mode=schema_readback_mode,
        user_agent=user_agent,
        max_workers=max_workers,
    )

    receipt = {
        "status": "published_public_readback" if wrote else "already_published_public_readback",
        "observed_at": datetime.now(UTC).isoformat(),
        "dataset": plan.publish_command["dataset"],
        "operation": plan.publish_command["operation"],
        "release_id": plan.release_id,
        "pointer_key": eff_destination.pointer_key,
        "pointer_sha256": plan.pointer_sha256,
        "pointer_size": plan.pointer_size,
        "etag": readback["etag"],
        "prior": prior_info,
        "wrote": wrote,
        "lock_sha256": readback["lock_sha256"],
        "verified_members": readback["verified_members"],
        "verified_iceberg_snapshots": readback["verified_iceberg_snapshots"],
        "schema_parity": readback.get("verified_schemas") or pre_schema_parity,
        "public_bytes_read": readback["public_bytes_read"],
    }
    if receipt_out_dir is not None:
        _write_receipt_once(receipt_out_dir, "receipt.json", receipt)
    return receipt


from .external_descriptor import (  # noqa: E402, F401
    LocalPreflightResult,
    ParquetCoverage,
    PreflightFileSpec,
    PublicLineageProjection,
    RemoteHttpResponse,
    RemoteObjectCheck,
    RemoteTransportError,
    RemoteVerificationResult,
    ResolvedUrlOverride,
    StdlibHttpTransport,
    assert_dag_tarjan,
    build_verified_external_descriptor,
    normalize_strong_etag,
    observe_parquet_coverage,
    parse_hive_partition_values,
    preflight_local_catalog,
    project_public_lineage,
    resolve_url_overrides,
    scrub_hidden_contract_relationships,
    verify_remote_objects,
    verify_remote_parquet_object,
)

