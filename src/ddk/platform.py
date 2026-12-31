"""Dependency Injection (DI) Ports and Cloudflare-Default Platform Container (ADR-009).

Defaults infrastructure bindings to **Cloudflare** (Cloudflare R2 object storage +
Cloudflare R2 Data Catalog Iceberg REST) and **SereneDB** (``spicyengine`` running on
a remote VM such as a DigitalOcean Droplet behind HTTPS / Cloudflare Tunnel), while
allowing callers and tests to inject local filesystem or mock implementations cleanly
at the composition root.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
import fcntl
from hashlib import file_digest, sha256
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any, Callable, Protocol, runtime_checkable
import urllib.error
from urllib.parse import quote, urlsplit
import urllib.request

from .catalog_access import CatalogError, _strong_etags_match
from .documents import json_dumps, parse_json
from .publication import IcebergTableSnapshotSpec, inspect_iceberg_table_metadata
from .serenedb import HttpTransport, SereneDbConfig, SereneDbSearchAdapter, default_serenedb_http_transport


@runtime_checkable
class ObjectStoragePort(Protocol):
    """Port for reading and conditionally writing immutable/pointer objects."""

    def get_bytes(
        self,
        key: str,
        *,
        byte_range: tuple[int, int] | None = None,
        if_match: str | None = None,
    ) -> bytes: ...

    def head_object(self, key: str) -> dict[str, Any]: ...

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        if_match: str | None = None,
        if_none_match: bool = False,
    ) -> dict[str, Any]: ...


@runtime_checkable
class IcebergCatalogPort(Protocol):
    """Port for resolving Apache Iceberg v2 table snapshots."""

    def list_tables(self, namespace: str) -> list[str]: ...

    def load_table_snapshot(self, namespace: str, table: str) -> IcebergTableSnapshotSpec: ...


@runtime_checkable
class SearchEnginePort(Protocol):
    """Port for full-text / BM25 + hybrid search (default: SereneDB / ``spicyengine``)."""

    def catalogs(self, *, collection: str | None = None) -> dict[str, Any]: ...

    def search(
        self,
        request: dict[str, Any],
        *,
        catalog: dict[str, Any] | None = None,
        audience: str = "public",
        collection: str | None = None,
    ) -> dict[str, Any]: ...

    def facets(
        self,
        request: dict[str, Any],
        *,
        catalog: dict[str, Any] | None = None,
        audience: str = "public",
        collection: str | None = None,
    ) -> dict[str, Any]: ...

    def record(
        self,
        record_id: str,
        *,
        catalog: dict[str, Any] | None = None,
        audience: str = "public",
        collection: str | None = None,
    ) -> dict[str, Any]: ...


@runtime_checkable
class SearchHostPort(Protocol):
    """Port for the compute/VM host running SereneDB (default: DigitalOcean Droplet)."""

    provider: str

    def describe_host(self) -> dict[str, Any]: ...

    def resolve_endpoint(self) -> str | None: ...

    def build_rollout_plan(
        self,
        serenedb_export: dict[str, Any],
        *,
        lock_sha256: str,
        rebuild: bool = False,
    ) -> dict[str, Any]: ...


def cloudflare_r2_endpoint(account_id: str) -> str:
    acct = (account_id or "").strip()
    if not acct or "/" in acct or " " in acct:
        raise CatalogError("CATALOG-CLOUDFLARE-CONFIG", "Cloudflare account_id must be a valid non-empty identifier.")
    return f"https://{acct}.r2.cloudflarestorage.com"


def cloudflare_r2_data_catalog_uri(account_id: str, warehouse: str) -> str:
    acct = (account_id or "").strip()
    wh = (warehouse or "").strip().strip("/")
    if not acct or not wh:
        raise CatalogError("CATALOG-CLOUDFLARE-CONFIG", "Cloudflare R2 Data Catalog requires account_id and warehouse.")
    return f"https://catalog.cloudflarestorage.com/{quote(acct, safe='')}/{quote(wh, safe='_-')}"


def _validate_storage_key(key: str) -> str:
    if (
        not isinstance(key, str)
        or not key
        or "\\" in key
        or "?" in key
        or "#" in key
        or "//" in key
        or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in key)
    ):
        raise CatalogError("CATALOG-STORAGE-KEY", f"Invalid storage object key {key!r}")
    clean_key = key.lstrip("/")
    if not clean_key or any(part in {"", ".", ".."} for part in clean_key.split("/")):
        raise CatalogError("CATALOG-STORAGE-KEY", f"Invalid storage object key {key!r}")
    return clean_key


def _validate_storage_base_url(url: str, *, field_name: str) -> str:
    if (
        not isinstance(url, str)
        or not url
        or "?" in url
        or "#" in url
        or "\\" in url
        or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in url)
    ):
        raise CatalogError(
            "CATALOG-CLOUDFLARE-CONFIG",
            f"{field_name} must be a valid http:// or https:// URL without query, fragment, backslash, or control characters",
        )
    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        _ = parsed.port
    except ValueError as exc:
        raise CatalogError("CATALOG-CLOUDFLARE-CONFIG", f"{field_name} must be http:// or https://") from exc
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or not host:
        raise CatalogError("CATALOG-CLOUDFLARE-CONFIG", f"{field_name} must be http:// or https://")
    if "@" in parsed.netloc or parsed.username is not None or parsed.password is not None:
        raise CatalogError("CATALOG-CLOUDFLARE-CONFIG", f"{field_name} must not embed userinfo")
    if parsed.query or parsed.fragment:
        raise CatalogError("CATALOG-CLOUDFLARE-CONFIG", f"{field_name} must not include query or fragment")
    return url.rstrip("/")


class CloudflareR2StorageAdapter:
    """Default ``ObjectStoragePort`` targeting Cloudflare R2 (HTTPS / S3-compatible / public custom domain)."""

    def __init__(
        self,
        *,
        bucket: str,
        account_id: str | None = None,
        public_base_url: str | None = None,
        bearer_token: str | None = None,
        timeout_seconds: float = 15.0,
        http_transport: HttpTransport | None = None,
    ) -> None:
        if not bucket or "/" in bucket:
            raise CatalogError("CATALOG-CLOUDFLARE-CONFIG", f"Invalid Cloudflare R2 bucket name {bucket!r}.")
        self.bucket = bucket
        self.account_id = account_id or os.environ.get("CLOUDFLARE_ACCOUNT_ID") or "cloudflare-r2"
        if public_base_url:
            self.base_url = _validate_storage_base_url(public_base_url, field_name="public_base_url")
        else:
            self.base_url = f"{cloudflare_r2_endpoint(self.account_id)}/{quote(bucket, safe='')}"
        self._bearer_token = bearer_token or os.environ.get("CLOUDFLARE_R2_BEARER_TOKEN")
        self._timeout = timeout_seconds
        self._transport = http_transport or default_serenedb_http_transport

    def _url_for(self, key: str) -> str:
        clean_key = _validate_storage_key(key)
        return f"{self.base_url}/{quote(clean_key, safe='/-_.=')}"

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        h: dict[str, str] = {}
        if self._bearer_token:
            h["Authorization"] = f"Bearer {self._bearer_token}"
        if extra:
            h.update(extra)
        return h

    def get_bytes(
        self,
        key: str,
        *,
        byte_range: tuple[int, int] | None = None,
        if_match: str | None = None,
    ) -> bytes:
        extra: dict[str, str] = {}
        if byte_range is not None:
            start, end_inclusive = byte_range
            if start < 0 or end_inclusive < start:
                raise CatalogError("CATALOG-STORAGE-RANGE", f"Invalid byte_range {byte_range!r}")
            extra["Range"] = f"bytes={start}-{end_inclusive}"
        if if_match:
            extra["If-Match"] = if_match
        status, headers, body = self._transport("GET", self._url_for(key), self._headers(extra), None, self._timeout)
        if status == 412:
            raise CatalogError("CATALOG-UPSTREAM-MUTATED", f"R2 object {key!r} ETag precondition failed (HTTP 412).")
        if status == 404:
            raise CatalogError("CATALOG-OBJECT-MISSING", f"R2 object {key!r} not found (HTTP 404).")
        if status not in {200, 206}:
            raise CatalogError("CATALOG-STORAGE-IO", f"Cloudflare R2 GET {key!r} failed with HTTP {status}.")
        if if_match and not _strong_etags_match(headers.get("etag"), if_match):
            raise CatalogError("CATALOG-REMOTE-INTEGRITY", f"R2 object {key!r} GET ETag differs from If-Match")
        return body

    def head_object(self, key: str) -> dict[str, Any]:
        status, headers, _ = self._transport("HEAD", self._url_for(key), self._headers(), None, self._timeout)
        if status == 404:
            raise CatalogError("CATALOG-OBJECT-MISSING", f"R2 object {key!r} not found (HTTP 404).")
        if status != 200:
            raise CatalogError("CATALOG-STORAGE-IO", f"Cloudflare R2 HEAD {key!r} failed with HTTP {status}.")
        return {
            "key": key,
            "etag": headers.get("etag"),
            "size": int(headers["content-length"]) if "content-length" in headers else None,
            "contentType": headers.get("content-type"),
        }

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        if_match: str | None = None,
        if_none_match: bool = False,
        cache_control: str | None = None,
    ) -> dict[str, Any]:
        extra = {"Content-Type": content_type}
        if cache_control is not None:
            extra["Cache-Control"] = cache_control
        if if_match is not None:
            extra["If-Match"] = if_match
        if if_none_match:
            extra["If-None-Match"] = "*"
        status, headers, _ = self._transport("PUT", self._url_for(key), self._headers(extra), data, self._timeout)
        if status == 412:
            raise CatalogError("CATALOG-REMOTE-CONFLICT", f"Cloudflare R2 conditional PUT conflict on {key!r} (HTTP 412).")
        if status not in {200, 201, 204}:
            raise CatalogError("CATALOG-STORAGE-IO", f"Cloudflare R2 PUT {key!r} failed with HTTP {status}.")
        return {
            "key": key,
            "etag": headers.get("etag"),
            "sha256": sha256(data).hexdigest(),
            "bytes": len(data),
        }

    def put_file(
        self,
        key: str,
        path: Path | str,
        *,
        content_type: str = "application/octet-stream",
        if_none_match: bool = False,
        cache_control: str | None = None,
    ) -> dict[str, Any]:
        file_path = Path(path)
        size = file_path.stat().st_size
        if size > (300 << 20):
            raise CatalogError(
                "CATALOG-STORAGE-IO",
                f"CloudflareR2StorageAdapter single-PUT limit exceeded for {key!r} ({size} bytes); use R2S3StorageAdapter for multipart upload.",
            )
        return self.put_bytes(
            key,
            file_path.read_bytes(),
            content_type=content_type,
            if_none_match=if_none_match,
            cache_control=cache_control,
        )

    def delete_object(self, key: str) -> None:
        status, _, _ = self._transport("DELETE", self._url_for(key), self._headers(), None, self._timeout)
        if status not in {200, 204, 404}:
            raise CatalogError("CATALOG-STORAGE-IO", f"Cloudflare R2 DELETE {key!r} failed with HTTP {status}.")


class R2S3StorageAdapter:
    """SigV4 S3 API ``ObjectStoragePort`` for Cloudflare R2 (uses optional ``boto3``)."""

    def __init__(
        self,
        *,
        bucket: str,
        account_id: str | None = None,
        endpoint_url: str | None = None,
        access_key_id: str | None = None,
        secret_access_key: str | None = None,
        region_name: str = "auto",
        timeout_seconds: float = 15.0,
        client: Any | None = None,
    ) -> None:
        if not bucket or "/" in bucket:
            raise CatalogError("CATALOG-CLOUDFLARE-CONFIG", f"Invalid Cloudflare R2 bucket name {bucket!r}.")
        self.bucket = bucket
        self.account_id = account_id or os.environ.get("CLOUDFLARE_ACCOUNT_ID")
        if endpoint_url:
            self.endpoint_url = _validate_storage_base_url(endpoint_url, field_name="endpoint_url")
        elif self.account_id:
            self.endpoint_url = cloudflare_r2_endpoint(self.account_id)
        else:
            self.endpoint_url = None
        self._access_key_id = (
            access_key_id or os.environ.get("R2_ACCESS_KEY_ID") or os.environ.get("AWS_ACCESS_KEY_ID")
        )
        self._secret_access_key = (
            secret_access_key or os.environ.get("R2_SECRET_ACCESS_KEY") or os.environ.get("AWS_SECRET_ACCESS_KEY")
        )
        self._region_name = region_name
        self._timeout = timeout_seconds
        self._client = client

    def _clean_key(self, key: str) -> str:
        return _validate_storage_key(key)

    def _require_client(self) -> Any:
        if self._client is not None:
            return self._client
        if not self.endpoint_url:
            raise CatalogError("CATALOG-CLOUDFLARE-CONFIG", "R2S3StorageAdapter requires account_id or endpoint_url.")
        try:
            import boto3
            from botocore.config import Config
            from botocore.handlers import add_expect_header
        except ImportError as exc:
            raise ImportError(
                "R2S3StorageAdapter requires the optional 's3' extra (`boto3`). "
                "Install it with: pip install 'data-design-kit[s3]'"
            ) from exc
        cfg = Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
            connect_timeout=self._timeout,
            read_timeout=self._timeout,
            retries={"max_attempts": 1},
        )
        client = boto3.client(
            "s3",
            endpoint_url=self.endpoint_url,
            aws_access_key_id=self._access_key_id,
            aws_secret_access_key=self._secret_access_key,
            region_name=self._region_name,
            config=cfg,
        )
        client.meta.events.unregister("before-call.s3", add_expect_header)
        self._client = client
        return self._client

    @staticmethod
    def _error_details(exc: Exception) -> tuple[int | None, str | None]:
        response = getattr(exc, "response", None)
        if isinstance(response, dict):
            meta = response.get("ResponseMetadata")
            err = response.get("Error")
            status = meta.get("HTTPStatusCode") if isinstance(meta, dict) else None
            code = err.get("Code") if isinstance(err, dict) else None
            return (status if isinstance(status, int) else None, str(code) if code is not None else None)
        return (None, None)

    def head_object(self, key: str) -> dict[str, Any]:
        clean_key = self._clean_key(key)
        client = self._require_client()
        try:
            resp = client.head_object(Bucket=self.bucket, Key=clean_key)
        except Exception as exc:
            status, code = self._error_details(exc)
            if status == 404 or code in {"404", "NoSuchKey", "NotFound"}:
                raise CatalogError("CATALOG-OBJECT-MISSING", f"R2 object {key!r} not found.") from exc
            raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 HEAD {key!r} failed: {exc}") from exc
        size = resp.get("ContentLength")
        return {
            "key": key,
            "etag": resp.get("ETag"),
            "size": int(size) if size is not None else None,
            "contentType": resp.get("ContentType"),
        }

    def get_bytes(
        self,
        key: str,
        *,
        byte_range: tuple[int, int] | None = None,
        if_match: str | None = None,
    ) -> bytes:
        clean_key = self._clean_key(key)
        kwargs: dict[str, Any] = {"Bucket": self.bucket, "Key": clean_key}
        if byte_range is not None:
            start, end_inclusive = byte_range
            if start < 0 or end_inclusive < start:
                raise CatalogError("CATALOG-STORAGE-RANGE", f"Invalid byte_range {byte_range!r}")
            kwargs["Range"] = f"bytes={start}-{end_inclusive}"
        if if_match is not None:
            if not isinstance(if_match, str) or not if_match.strip():
                raise CatalogError("CATALOG-STORAGE-PRECONDITION", "if_match precondition must be a non-empty ETag string.")
            kwargs["IfMatch"] = if_match
        client = self._require_client()
        try:
            resp = client.get_object(**kwargs)
        except Exception as exc:
            status, code = self._error_details(exc)
            if status == 412 or code in {"412", "PreconditionFailed"}:
                raise CatalogError("CATALOG-UPSTREAM-MUTATED", f"R2 object {key!r} ETag precondition failed.") from exc
            if status == 404 or code in {"404", "NoSuchKey", "NotFound"}:
                raise CatalogError("CATALOG-OBJECT-MISSING", f"R2 object {key!r} not found.") from exc
            raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 GET {key!r} failed: {exc}") from exc
        stream = resp.get("Body")
        try:
            etag = resp.get("ETag")
            if if_match is not None and not _strong_etags_match(etag, if_match):
                raise CatalogError("CATALOG-REMOTE-INTEGRITY", f"R2 object {key!r} GET ETag differs from If-Match")
            if stream is None:
                raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 GET {key!r} returned no response body.")
            try:
                return bytes(stream.read())
            except Exception as exc:
                raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 GET {key!r} stream read failed: {exc}") from exc
        finally:
            close = getattr(stream, "close", None)
            if callable(close):
                close()

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        if_match: str | None = None,
        if_none_match: bool = False,
        cache_control: str | None = None,
    ) -> dict[str, Any]:
        if if_match is not None:
            if not isinstance(if_match, str) or not if_match.strip():
                raise CatalogError("CATALOG-STORAGE-PRECONDITION", "if_match precondition must be a non-empty ETag string.")
        if if_match is not None and if_none_match:
            raise CatalogError("CATALOG-STORAGE-PRECONDITION", "Cannot specify both if_match and if_none_match.")
        clean_key = self._clean_key(key)
        kwargs: dict[str, Any] = {
            "Bucket": self.bucket,
            "Key": clean_key,
            "Body": data,
            "ContentType": content_type,
        }
        if cache_control is not None:
            kwargs["CacheControl"] = cache_control
        elif clean_key == "current.json" or clean_key.endswith("/current.json"):
            kwargs["CacheControl"] = "no-store"
        elif clean_key.startswith("objects/") or "/objects/" in clean_key:
            kwargs["CacheControl"] = "public, max-age=31536000, immutable"
        if if_match is not None:
            kwargs["IfMatch"] = if_match
        if if_none_match:
            kwargs["IfNoneMatch"] = "*"
        client = self._require_client()
        try:
            resp = client.put_object(**kwargs)
        except Exception as exc:
            status, code = self._error_details(exc)
            if (
                status in {409, 412}
                or code in {"409", "412", "PreconditionFailed", "ConditionalRequestConflict"}
                or (if_match is not None and (code == "NoSuchKey" or (status == 404 and code != "NoSuchBucket")))
            ):
                raise CatalogError("CATALOG-REMOTE-CONFLICT", f"R2 S3 conditional PUT conflict on {key!r}.") from exc
            raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 PUT {key!r} failed: {exc}") from exc
        return {
            "key": key,
            "etag": resp.get("ETag"),
            "sha256": sha256(data).hexdigest(),
            "bytes": len(data),
        }

    def put_file(
        self,
        key: str,
        path: Path | str,
        *,
        content_type: str = "application/octet-stream",
        if_none_match: bool = False,
        cache_control: str | None = None,
    ) -> dict[str, Any]:
        clean_key = self._clean_key(key)
        if if_none_match:
            try:
                self.head_object(key)
            except CatalogError as exc:
                if exc.code != "CATALOG-OBJECT-MISSING":
                    raise
            else:
                raise CatalogError("CATALOG-REMOTE-CONFLICT", f"Object {key!r} already exists.")
        file_path = Path(path)
        extra_args: dict[str, Any] = {"ContentType": content_type}
        if cache_control is not None:
            extra_args["CacheControl"] = cache_control
        client = self._require_client()
        try:
            client.upload_file(str(file_path), self.bucket, clean_key, ExtraArgs=extra_args)
        except Exception as exc:
            raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 multipart upload {key!r} failed: {exc}") from exc
        with file_path.open("rb") as fh:
            digest = file_digest(fh, "sha256").hexdigest()
        return {
            "key": key,
            "etag": None,
            "sha256": digest,
            "bytes": file_path.stat().st_size,
        }

    def list_keys(self, prefix: str = "", *, max_pages: int = 1000) -> list[str]:
        if type(max_pages) is not int or max_pages < 1:
            raise CatalogError("CATALOG-STORAGE-IO", "max_pages must be a positive integer.")
        clean_prefix = prefix.lstrip("/")
        if clean_prefix and (
            "\\" in clean_prefix
            or "?" in clean_prefix
            or "#" in clean_prefix
            or "//" in clean_prefix
            or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in clean_prefix)
            or any(part in {".", ".."} for part in clean_prefix.rstrip("/").split("/"))
        ):
            raise CatalogError("CATALOG-STORAGE-KEY", f"Invalid storage list prefix {prefix!r}")
        client = self._require_client()
        keys: list[str] = []
        token: str | None = None
        seen_tokens: set[str] = set()
        for _ in range(max_pages):
            kwargs: dict[str, Any] = {"Bucket": self.bucket, "Prefix": clean_prefix}
            if token is not None:
                kwargs["ContinuationToken"] = token
            try:
                resp = client.list_objects_v2(**kwargs)
            except Exception as exc:
                raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 LIST {prefix!r} failed: {exc}") from exc
            for item in resp.get("Contents") or ():
                if isinstance(item, dict) and isinstance(item.get("Key"), str):
                    keys.append(item["Key"])
            if not resp.get("IsTruncated"):
                return sorted(keys)
            next_token = resp.get("NextContinuationToken")
            if not isinstance(next_token, str) or not next_token or next_token in seen_tokens:
                raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 LIST {prefix!r} returned an invalid continuation token.")
            seen_tokens.add(next_token)
            token = next_token
        raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 LIST {prefix!r} exceeded max_pages={max_pages}.")

    def delete_object(self, key: str) -> None:
        clean_key = self._clean_key(key)
        client = self._require_client()
        try:
            client.delete_object(Bucket=self.bucket, Key=clean_key)
        except Exception as exc:
            status, code = self._error_details(exc)
            if status == 404 or code in {"404", "NoSuchKey", "NotFound"}:
                return
            raise CatalogError("CATALOG-STORAGE-IO", f"R2 S3 DELETE {key!r} failed: {exc}") from exc


class CloudflareR2DataCatalogAdapter:
    """Default ``IcebergCatalogPort`` speaking Cloudflare R2 Data Catalog's Apache Iceberg REST v1 API."""

    def __init__(
        self,
        *,
        account_id: str | None = None,
        warehouse: str = "default",
        catalog_uri: str | None = None,
        prefix: str = "",
        bearer_token: str | None = None,
        timeout_seconds: float = 15.0,
        http_transport: HttpTransport | None = None,
    ) -> None:
        acct = account_id or os.environ.get("CLOUDFLARE_ACCOUNT_ID") or "cloudflare-r2"
        self.catalog_uri = (catalog_uri or cloudflare_r2_data_catalog_uri(acct, warehouse)).rstrip("/")
        self.prefix = prefix.strip("/")
        self._token = bearer_token or os.environ.get("CLOUDFLARE_R2_CATALOG_TOKEN") or os.environ.get("CLOUDFLARE_API_TOKEN")
        self._timeout = timeout_seconds
        self._transport = http_transport or default_serenedb_http_transport

    def _v1_path(self, suffix: str) -> str:
        pfx = f"/{quote(self.prefix, safe='_-')}" if self.prefix else ""
        return f"{self.catalog_uri}/v1{pfx}/{suffix.lstrip('/')}"

    def _headers(self) -> dict[str, str]:
        h = {"Accept": "application/json"}
        if self._token:
            h["Authorization"] = f"Bearer {self._token}"
        return h

    def list_tables(self, namespace: str) -> list[str]:
        url = self._v1_path(f"namespaces/{quote(namespace, safe='')}/tables")
        status, _, raw = self._transport("GET", url, self._headers(), None, self._timeout)
        if status != 200:
            raise CatalogError("CATALOG-ICEBERG-REST", f"R2 Data Catalog list_tables({namespace!r}) returned HTTP {status}.")
        doc = parse_json(raw)
        return [item["name"] for item in (doc.get("identifiers") or ()) if isinstance(item, dict) and "name" in item]

    def load_table_snapshot(self, namespace: str, table: str) -> IcebergTableSnapshotSpec:
        url = self._v1_path(f"namespaces/{quote(namespace, safe='')}/tables/{quote(table, safe='')}")
        status, _, raw = self._transport("GET", url, self._headers(), None, self._timeout)
        if status == 404:
            raise CatalogError("CATALOG-ICEBERG-MISSING", f"Iceberg table {namespace}.{table} not found in R2 Data Catalog.")
        if status != 200:
            raise CatalogError("CATALOG-ICEBERG-REST", f"R2 Data Catalog load_table({namespace}.{table}) returned HTTP {status}.")
        doc = parse_json(raw)
        meta_loc = doc.get("metadata-location") or doc.get("metadataLocation")
        metadata = doc.get("metadata")
        if not isinstance(meta_loc, str) or not isinstance(metadata, dict):
            raise CatalogError("CATALOG-ICEBERG-REST", "Iceberg REST response missing metadata-location or metadata object.")
        meta_bytes = json_dumps(metadata, sort_keys=True).encode("utf-8")
        return IcebergTableSnapshotSpec.from_metadata(
            meta_bytes,
            metadata_location=meta_loc,
            table_name=f"{namespace}.{table}",
        )


class LocalFilesystemStorageAdapter:
    """Injectable local-disk ``ObjectStoragePort`` for offline development and unit tests."""

    def __init__(self, root: Path | str) -> None:
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self._etags: dict[str, str] = {}
        self.cache_controls: dict[str, str] = {}

    def _resolve(self, key: str) -> Path:
        clean = _validate_storage_key(key)
        candidate = (self.root / clean).resolve()
        if candidate == self.root or not candidate.is_relative_to(self.root):
            raise CatalogError("CATALOG-STORAGE-KEY", f"Local storage key escapes root: {key!r}")
        return candidate

    def _etag(self, path: Path) -> str:
        with path.open("rb") as fh:
            return f'"{file_digest(fh, "sha256").hexdigest()}"'

    def get_bytes(
        self,
        key: str,
        *,
        byte_range: tuple[int, int] | None = None,
        if_match: str | None = None,
    ) -> bytes:
        path = self._resolve(key)
        if not path.is_file():
            raise CatalogError("CATALOG-OBJECT-MISSING", f"Local object {key!r} not found.")
        # Honor the adapter's ETag scheme while preventing a pointer swap between check and read.
        lock = self._directory_lock(path.parent, fcntl.LOCK_SH) if if_match is not None else nullcontext()
        with lock, path.open("rb") as fh:
            if if_match is not None and self._etag(path) != if_match:
                raise CatalogError("CATALOG-UPSTREAM-MUTATED", f"Local object {key!r} ETag mismatch.")
            if byte_range is None:
                return fh.read()
            start, end_inclusive = byte_range
            if start < 0 or end_inclusive < start:
                raise CatalogError("CATALOG-STORAGE-RANGE", f"Invalid byte_range {byte_range!r}")
            fh.seek(start)
            return fh.read(end_inclusive - start + 1)

    @staticmethod
    @contextmanager
    def _directory_lock(directory: Path, mode: int) -> Iterator[None]:
        descriptor = os.open(directory, os.O_RDONLY)
        try:
            fcntl.flock(descriptor, mode)
            yield
        finally:
            os.close(descriptor)

    def _install(self, key: str, dest: Path, staged: Path, if_match: str | None, if_none_match: bool) -> None:
        # Serialize the precondition check and rename across independent local publishers.
        with self._directory_lock(dest.parent, fcntl.LOCK_EX):
            exists = dest.is_file()
            if if_none_match and exists:
                raise CatalogError("CATALOG-REMOTE-CONFLICT", f"Object {key!r} already exists.")
            if if_match is not None and (not exists or self._etag(dest) != if_match):
                raise CatalogError("CATALOG-REMOTE-CONFLICT", f"ETag mismatch writing {key!r}.")
            os.replace(staged, dest)

    def head_object(self, key: str) -> dict[str, Any]:
        path = self._resolve(key)
        if not path.is_file():
            raise CatalogError("CATALOG-OBJECT-MISSING", f"Local object {key!r} not found.")
        return {"key": key, "etag": self._etag(path), "size": path.stat().st_size, "contentType": "application/octet-stream"}

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        if_match: str | None = None,
        if_none_match: bool = False,
        cache_control: str | None = None,
    ) -> dict[str, Any]:
        path = self._resolve(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=path.parent, prefix=".put-", delete=False) as tmp:
            staged = Path(tmp.name)
            try:
                tmp.write(data)
                tmp.flush()
                os.fsync(tmp.fileno())
                self._install(key, path, staged, if_match, if_none_match)
            finally:
                staged.unlink(missing_ok=True)
        if cache_control is not None:
            self.cache_controls[_validate_storage_key(key)] = cache_control
        etag = f'"{sha256(data).hexdigest()}"'
        return {"key": key, "etag": etag, "sha256": sha256(data).hexdigest(), "bytes": len(data)}

    def put_file(
        self,
        key: str,
        path: Path | str,
        *,
        content_type: str = "application/octet-stream",
        if_none_match: bool = False,
        cache_control: str | None = None,
    ) -> dict[str, Any]:
        dest = self._resolve(key)
        if if_none_match and dest.is_file():
            raise CatalogError("CATALOG-REMOTE-CONFLICT", f"Object {key!r} already exists.")
        dest.parent.mkdir(parents=True, exist_ok=True)
        src = Path(path)
        digest = sha256()
        total = 0
        tmp_path: Path | None = None
        try:
            with src.open("rb") as reader, NamedTemporaryFile(dir=dest.parent, prefix=".put-", delete=False) as tmp:
                tmp_path = Path(tmp.name)
                while chunk := reader.read(1 << 20):
                    tmp.write(chunk)
                    digest.update(chunk)
                    total += len(chunk)
                tmp.flush()
                os.fsync(tmp.fileno())
            self._install(key, dest, tmp_path, None, if_none_match)
        except Exception:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)
            raise
        hex_digest = digest.hexdigest()
        if cache_control is not None:
            self.cache_controls[_validate_storage_key(key)] = cache_control
        return {"key": key, "etag": f'"{hex_digest}"', "sha256": hex_digest, "bytes": total}

    def list_keys(self, prefix: str = "") -> list[str]:
        clean_prefix = prefix.lstrip("/")
        if not clean_prefix:
            return sorted(p.relative_to(self.root).as_posix() for p in self.root.rglob("*") if p.is_file())
        return sorted(
            rel
            for p in self.root.rglob("*")
            if p.is_file() and (rel := p.relative_to(self.root).as_posix()).startswith(clean_prefix)
        )

    def delete_object(self, key: str) -> None:
        path = self._resolve(key)
        if path.is_file():
            with self._directory_lock(path.parent, fcntl.LOCK_EX):
                path.unlink(missing_ok=True)
                self.cache_controls.pop(_validate_storage_key(key), None)


class DigitalOceanDropletSearchHostAdapter:
    """Default search-compute host adapter managing a SereneDB DigitalOcean Droplet via DO API v2."""

    provider = "digitalocean"

    def __init__(
        self,
        *,
        droplet_id: int | str | None = None,
        droplet_tag: str | None = None,
        api_token: str | None = None,
        explicit_url: str | None = None,
        network_scope: str | None = None,
        scheme: str | None = None,
        port: int | None = None,
        state_dir: str = "/var/lib/spicyengine/runtime",
        data_mount_dir: str = "/var/lib/spicyengine/data",
        api_base_url: str = "https://api.digitalocean.com/v2",
        timeout_seconds: float = 10.0,
        http_transport: HttpTransport | None = None,
    ) -> None:
        raw_id = droplet_id if droplet_id is not None else os.environ.get("DO_DROPLET_ID")
        self.droplet_id = str(raw_id).strip() if raw_id is not None and str(raw_id).strip() else None
        self.droplet_tag = (droplet_tag or os.environ.get("DO_DROPLET_TAG") or "ddk-serenedb").strip()
        self.api_token = (api_token or os.environ.get("DIGITALOCEAN_TOKEN") or "").strip() or None
        self.explicit_url = (
            explicit_url
            or os.environ.get("DDK_SERENEDB_URL")
            or os.environ.get("SERENEDB_URL")
            or ""
        ).strip().rstrip("/") or None
        self.network_scope = (network_scope or os.environ.get("DO_NETWORK_SCOPE") or "public").strip().lower()
        if self.network_scope not in {"public", "private"}:
            raise CatalogError("CATALOG-DO-CONFIG", f"DO_NETWORK_SCOPE must be 'public' or 'private', got {self.network_scope!r}.")
        self.scheme = (scheme or os.environ.get("DO_SERENEDB_SCHEME") or "https").strip().lower()
        if self.scheme not in {"http", "https"}:
            raise CatalogError("CATALOG-DO-CONFIG", f"DO_SERENEDB_SCHEME must be 'http' or 'https', got {self.scheme!r}.")
        raw_port = port if port is not None else os.environ.get("DO_SERENEDB_PORT")
        self.port = int(raw_port) if raw_port is not None and str(raw_port).strip() else (443 if self.scheme == "https" else 8090)
        self.state_dir = state_dir
        self.data_mount_dir = data_mount_dir
        self.api_base_url = api_base_url.rstrip("/")
        self.timeout_seconds = timeout_seconds
        self._transport = http_transport or default_serenedb_http_transport

    def _scrub(self, text: str) -> str:
        if self.api_token and self.api_token in text:
            return text.replace(self.api_token, "[REDACTED]")
        return text

    def describe_host(self) -> dict[str, Any]:
        if not self.api_token:
            return {
                "provider": "digitalocean",
                "configured": False,
                "dropletId": self.droplet_id,
                "dropletTag": self.droplet_tag,
                "explicitEndpoint": self.explicit_url,
            }
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {self.api_token}",
        }
        path = (
            f"/droplets/{quote(self.droplet_id, safe='')}"
            if self.droplet_id
            else f"/droplets?tag_name={quote(self.droplet_tag, safe='')}&per_page=20"
        )
        url = f"{self.api_base_url}{path}"
        try:
            status, _, raw = self._transport("GET", url, headers, None, self.timeout_seconds)
        except Exception as exc:
            raise CatalogError(
                "CATALOG-DO-UNAVAILABLE",
                f"DigitalOcean API v2 request failed: {self._scrub(str(exc))}",
            ) from exc
        if status == 404:
            raise CatalogError("CATALOG-DO-NOT-FOUND", "DigitalOcean Droplet was not found.")
        if status != 200:
            raise CatalogError("CATALOG-DO-ERROR", f"DigitalOcean API v2 returned HTTP {status}.")
        payload = parse_json(raw)
        if not isinstance(payload, dict):
            raise CatalogError("CATALOG-DO-ERROR", "DigitalOcean API v2 returned invalid JSON.")
        if self.droplet_id:
            droplet = payload.get("droplet")
        else:
            droplets = payload.get("droplets")
            active = [d for d in (droplets or []) if isinstance(d, dict) and d.get("status") == "active"]
            droplet = active[0] if active else ((droplets or [None])[0])
        if not isinstance(droplet, dict):
            raise CatalogError("CATALOG-DO-NOT-FOUND", f"No DigitalOcean Droplet matched tag {self.droplet_tag!r}.")

        v4_entries = (droplet.get("networks") or {}).get("v4") or []
        public_ipv4 = next((n.get("ip_address") for n in v4_entries if isinstance(n, dict) and n.get("type") == "public"), None)
        private_ipv4 = next((n.get("ip_address") for n in v4_entries if isinstance(n, dict) and n.get("type") == "private"), None)
        region = droplet.get("region")
        return {
            "provider": "digitalocean",
            "configured": True,
            "dropletId": str(droplet.get("id")),
            "name": droplet.get("name"),
            "status": droplet.get("status"),
            "region": region.get("slug") if isinstance(region, dict) else region,
            "sizeSlug": droplet.get("size_slug"),
            "publicIpv4": public_ipv4,
            "privateIpv4": private_ipv4,
            "tags": list(droplet.get("tags") or []),
        }

    def resolve_endpoint(self) -> str | None:
        if self.explicit_url:
            return self.explicit_url
        if not self.api_token:
            return None
        info = self.describe_host()
        ip = info.get("privateIpv4") if self.network_scope == "private" else info.get("publicIpv4")
        if not ip:
            return None
        default_port = (self.scheme == "https" and self.port == 443) or (self.scheme == "http" and self.port == 80)
        return f"{self.scheme}://{ip}" if default_port else f"{self.scheme}://{ip}:{self.port}"

    def build_rollout_plan(
        self,
        serenedb_export: dict[str, Any],
        *,
        lock_sha256: str,
        rebuild: bool = False,
    ) -> dict[str, Any]:
        datasets = serenedb_export.get("datasets") if isinstance(serenedb_export, dict) else []
        publish_flag = " --rebuild" if rebuild else ""
        return {
            "provider": "digitalocean",
            "lockSha256": lock_sha256,
            "dropletId": self.droplet_id,
            "dropletTag": self.droplet_tag,
            "stateDir": self.state_dir,
            "dataMountDir": self.data_mount_dir,
            "datasetCount": len(datasets) if isinstance(datasets, list) else 0,
            "commands": [
                f"spicyengine start --mount {self.data_mount_dir}",
                f"spicyengine publish {self.state_dir}/dataset.json{publish_flag}",
                "spicyengine status",
            ],
            "readinessProbe": "/v1/catalogs",
            "egressModel": "cloudflare-r2-zero-egress",
        }


class LocalSearchHostAdapter:
    """Local DI search-host adapter for laptop preview and CI container tests."""

    provider = "local"

    def __init__(
        self,
        *,
        host: str = "127.0.0.1",
        port: int = 8090,
        state_dir: Path | str = "/tmp/spicyengine-local",
        data_mount_dir: Path | str | None = None,
        explicit_url: str | None = None,
    ) -> None:
        self.host = host
        self.port = port
        self.state_dir = str(state_dir)
        self.data_mount_dir = str(data_mount_dir) if data_mount_dir else f"{self.state_dir}/data"
        self.explicit_url = explicit_url.rstrip("/") if explicit_url else None

    def describe_host(self) -> dict[str, Any]:
        return {
            "provider": "local",
            "configured": True,
            "host": self.host,
            "port": self.port,
            "stateDir": self.state_dir,
        }

    def resolve_endpoint(self) -> str | None:
        return self.explicit_url or f"http://{self.host}:{self.port}"

    def build_rollout_plan(
        self,
        serenedb_export: dict[str, Any],
        *,
        lock_sha256: str,
        rebuild: bool = False,
    ) -> dict[str, Any]:
        datasets = serenedb_export.get("datasets") if isinstance(serenedb_export, dict) else []
        publish_flag = " --rebuild" if rebuild else ""
        return {
            "provider": "local",
            "lockSha256": lock_sha256,
            "stateDir": self.state_dir,
            "dataMountDir": self.data_mount_dir,
            "datasetCount": len(datasets) if isinstance(datasets, list) else 0,
            "commands": [
                f"spicyengine start --mount {self.data_mount_dir}",
                f"spicyengine publish {self.state_dir}/dataset.json{publish_flag}",
                f"spicyengine serve --port {self.port}",
            ],
            "readinessProbe": "/v1/catalogs",
        }


@dataclass(frozen=True)
class PlatformContainer:
    """Composition-root container holding injected ports (defaults: Cloudflare storage/edge + DigitalOcean SereneDB)."""

    provider: str
    storage: ObjectStoragePort
    search_host_provider: str = "digitalocean"
    search_host: SearchHostPort | None = None
    iceberg_catalog: IcebergCatalogPort | None = None
    search_engine: SearchEnginePort | None = None


def create_platform_container(
    *,
    provider: str | None = None,
    search_host_provider: str | None = None,
    account_id: str | None = None,
    bucket: str = "ddk-catalog",
    warehouse: str = "default",
    public_base_url: str | None = None,
    local_root: Path | str | None = None,
    droplet_id: int | str | None = None,
    droplet_tag: str | None = None,
    digitalocean_token: str | None = None,
    serenedb_url: str | None = None,
    serenedb_config: SereneDbConfig | None = None,
    storage: ObjectStoragePort | None = None,
    search_host: SearchHostPort | None = None,
    iceberg_catalog: IcebergCatalogPort | None = None,
    search_engine: SearchEnginePort | None = None,
    http_transport: HttpTransport | None = None,
) -> PlatformContainer:
    """Composition root constructing platform ports, **defaulting to Cloudflare + DigitalOcean SereneDB**."""
    selected = (provider or os.environ.get("DDK_PLATFORM") or "cloudflare").strip().lower()
    if selected not in {"cloudflare", "local"}:
        raise CatalogError("CATALOG-PLATFORM-UNKNOWN", f"Unsupported platform provider {selected!r}; expected 'cloudflare' or 'local'.")

    default_host = "local" if selected == "local" else "digitalocean"
    selected_host = (search_host_provider or os.environ.get("DDK_SEARCH_HOST") or default_host).strip().lower()
    if selected_host not in {"digitalocean", "local"}:
        raise CatalogError(
            "CATALOG-SEARCH-HOST-UNKNOWN",
            f"Unsupported search_host_provider {selected_host!r}; expected 'digitalocean' or 'local'.",
        )

    if storage is None:
        if selected == "local":
            if local_root is None:
                raise CatalogError("CATALOG-PLATFORM-CONFIG", "local platform provider requires local_root or an explicit storage adapter.")
            storage = LocalFilesystemStorageAdapter(local_root)
        else:
            storage = CloudflareR2StorageAdapter(
                bucket=bucket,
                account_id=account_id,
                public_base_url=public_base_url,
                http_transport=http_transport,
            )

    if search_host is None:
        if selected_host == "local":
            search_host = LocalSearchHostAdapter(
                state_dir=(Path(local_root) / "serenedb") if local_root else "/tmp/spicyengine-local",
                explicit_url=serenedb_url,
            )
        else:
            search_host = DigitalOceanDropletSearchHostAdapter(
                droplet_id=droplet_id,
                droplet_tag=droplet_tag,
                api_token=digitalocean_token,
                explicit_url=serenedb_url,
                http_transport=http_transport,
            )

    if iceberg_catalog is None and selected == "cloudflare":
        iceberg_catalog = CloudflareR2DataCatalogAdapter(
            account_id=account_id,
            warehouse=warehouse,
            http_transport=http_transport,
        )

    if search_engine is None:
        effective_url = serenedb_url
        if effective_url is None and selected_host == "digitalocean":
            # Resolve explicit URL or DigitalOcean API v2 Droplet IP when token + droplet are provided
            effective_url = search_host.resolve_endpoint()
        cfg = serenedb_config or SereneDbConfig.from_env(effective_url)
        if cfg is not None:
            search_engine = SereneDbSearchAdapter(cfg, http_transport=http_transport)

    return PlatformContainer(
        provider=selected,
        storage=storage,
        search_host_provider=selected_host,
        search_host=search_host,
        iceberg_catalog=iceberg_catalog,
        search_engine=search_engine,
    )


from .index_ports import (  # noqa: E402,F401
    ExactKeyPackerPort,
    ExactKeyRecord,
    ExactKeyTableSpec,
    GraphEdgeSpec,
    GraphEdgeStreamItem,
    GraphIndexPackerPort,
    GraphNodeRecord,
    GraphNodeTableSpec,
    LookupIndexSpec,
    SearchIndexPackerPort,
    SearchRowRecord,
    SearchTableSpec,
    canonical_encode_key,
    exact_key_shard_id,
    load_index_engine,
)
