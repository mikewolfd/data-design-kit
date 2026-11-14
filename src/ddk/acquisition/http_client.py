"""Stdlib bounded HTTP client with conditional validation, byte-range resume, and outcome classification."""

from __future__ import annotations

import http.client
import ssl
from collections.abc import Mapping
from dataclasses import dataclass
from urllib.parse import urljoin, urlparse

_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
_UNAVAILABLE_STATUSES = frozenset({429, 502, 503, 504})
_DELETED_STATUSES = frozenset({404, 410})
_DEFAULT_CHUNK_BYTES = 65536
_SENSITIVE_AUTH_HEADERS = frozenset({"authorization", "cookie", "proxy-authorization"})


@dataclass(frozen=True)
class HttpResponse:
    """Bounded HTTP response with structural integrity and cache-validator metadata."""

    url: str
    status: int
    headers: dict[str, str]
    body: bytes
    expected_length: int | None
    etag: str | None
    last_modified: str | None
    content_range: tuple[int, int, int | None] | None
    bytes_received: int
    truncated: bool = False
    exceeded_max_bytes: bool = False
    retry_after_seconds: float | None = None


def parse_content_range(value: str | None) -> tuple[int, int, int | None] | None:
    """Parse an HTTP `Content-Range: bytes start-end/total` header into integer bounds."""
    if not value:
        return None
    text = value.strip()
    if not text.lower().startswith("bytes "):
        return None
    rest = text[6:].strip()
    if "/" not in rest:
        return None
    span_part, total_part = rest.split("/", 1)
    if "-" not in span_part:
        return None
    start_s, end_s = span_part.split("-", 1)
    try:
        start = int(start_s.strip())
        end = int(end_s.strip())
        total = None if total_part.strip() == "*" else int(total_part.strip())
    except ValueError:
        return None
    if start < 0 or end < start:
        return None
    return start, end, total


def _parse_retry_after(value: str | None) -> float | None:
    if not value:
        return None
    try:
        return max(0.0, float(value.strip()))
    except ValueError:
        return None


def classify_http_status(
    status: int,
    *,
    truncated: bool = False,
    exceeded_max_bytes: bool = False,
) -> tuple[str, str | None, str | None, str | None]:
    """Map HTTP status and transfer state to `(outcome, error_code, error_message, tombstone_reason)`."""
    if status == 304:
        return "unchanged", None, None, None
    if status in (200, 206):
        if exceeded_max_bytes:
            return "failed", "ACQ-MAX-BYTES", "HTTP response exceeded configured max_bytes cap", None
        if truncated:
            return "incomplete", "ACQ-HTTP-TRUNCATED", "HTTP response stream truncated before expected length", None
        return "retained", None, None, None
    if status in _DELETED_STATUSES:
        return "deleted", f"HTTP-{status}", f"Upstream returned deletion status {status}", f"http_{status}"
    if status in _UNAVAILABLE_STATUSES:
        return "unavailable", f"HTTP-{status}", f"Upstream temporarily unavailable ({status})", None
    if status == 416:
        return "failed", "HTTP-416", "Requested byte range not satisfiable", None
    return "failed", f"HTTP-{status}", f"Upstream returned unexpected HTTP status {status}", None


class BoundedHttpClient:
    """Stdlib HTTP client enforcing read caps, conditional headers, and truncation detection."""

    def __init__(
        self,
        *,
        timeout_seconds: float = 10.0,
        user_agent: str = "ddk-acquisition/1.0",
        max_redirects: int = 5,
    ) -> None:
        self.timeout_seconds = float(timeout_seconds)
        self.user_agent = user_agent
        self.max_redirects = int(max_redirects)

    def get(
        self,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        etag: str | None = None,
        last_modified: str | None = None,
        range_start: int | None = None,
        if_range: str | None = None,
        max_bytes: int | None = None,
        timeout_seconds: float | None = None,
    ) -> HttpResponse:
        """Perform a bounded HTTP GET with optional conditional or Range resumption headers."""
        timeout = self.timeout_seconds if timeout_seconds is None else float(timeout_seconds)
        current_url = url
        req_headers = {"User-Agent": self.user_agent, "Accept-Encoding": "identity"}
        if headers:
            for key, value in headers.items():
                req_headers[str(key)] = str(value)
        if etag and range_start is None:
            req_headers["If-None-Match"] = etag
        if last_modified and range_start is None:
            req_headers["If-Modified-Since"] = last_modified
        if range_start is not None and range_start > 0:
            req_headers["Range"] = f"bytes={range_start}-"
            if if_range:
                req_headers["If-Range"] = if_range

        for _ in range(self.max_redirects + 1):
            parsed = urlparse(current_url)
            if parsed.scheme not in ("http", "https"):
                raise ValueError(f"Unsupported URL scheme {parsed.scheme!r} for {current_url!r}")
            if not parsed.hostname:
                raise ValueError(f"Invalid HTTP URL missing host: {current_url!r}")
            path = parsed.path or "/"
            if parsed.query:
                path = f"{path}?{parsed.query}"
            conn_cls = (
                http.client.HTTPSConnection
                if parsed.scheme == "https"
                else http.client.HTTPConnection
            )
            conn_kwargs: dict[str, object] = {"timeout": timeout}
            if parsed.scheme == "https":
                conn_kwargs["context"] = ssl.create_default_context()
            conn = conn_cls(parsed.hostname, parsed.port, **conn_kwargs)
            try:
                conn.request("GET", path, headers=req_headers)
                resp = conn.getresponse()
                resp_headers = {k.lower(): v for k, v in resp.getheaders()}
                status = int(resp.status)
                if status in _REDIRECT_STATUSES and "location" in resp_headers:
                    resp.read(0)
                    next_url = urljoin(current_url, resp_headers["location"])
                    next_parsed = urlparse(next_url)

                    def _effective_port(p):
                        if p.port is not None:
                            return p.port
                        return 443 if p.scheme == "https" else 80

                    is_cross_origin = (
                        parsed.scheme != next_parsed.scheme
                        or (parsed.hostname or "").lower() != (next_parsed.hostname or "").lower()
                        or _effective_port(parsed) != _effective_port(next_parsed)
                    )
                    if is_cross_origin:
                        req_headers = {
                            k: v for k, v in req_headers.items()
                            if k.lower() not in _SENSITIVE_AUTH_HEADERS
                        }
                    current_url = next_url
                    continue
                return self._consume_response(
                    url=current_url,
                    status=status,
                    headers=resp_headers,
                    resp=resp,
                    max_bytes=max_bytes,
                )
            except (TimeoutError, ConnectionError, OSError):
                return HttpResponse(
                    url=current_url,
                    status=503,
                    headers={},
                    body=b"",
                    expected_length=None,
                    etag=None,
                    last_modified=None,
                    content_range=None,
                    bytes_received=0,
                    truncated=True,
                    exceeded_max_bytes=False,
                    retry_after_seconds=None,
                )
            finally:
                conn.close()
        raise RuntimeError(f"Exceeded max_redirects ({self.max_redirects}) fetching {url}")

    @staticmethod
    def _consume_response(
        *,
        url: str,
        status: int,
        headers: dict[str, str],
        resp: http.client.HTTPResponse,
        max_bytes: int | None,
    ) -> HttpResponse:
        expected_len: int | None = None
        if "content-length" in headers:
            try:
                expected_len = int(headers["content-length"].strip())
            except ValueError:
                expected_len = None

        chunks: list[bytes] = []
        total = 0
        truncated = False
        exceeded = False

        if status not in (204, 304):
            while True:
                to_read = _DEFAULT_CHUNK_BYTES
                if max_bytes is not None:
                    remaining_cap = (max_bytes - total) + 1
                    if remaining_cap <= 0:
                        exceeded = True
                        break
                    to_read = min(to_read, remaining_cap)
                try:
                    chunk = resp.read(to_read)
                except http.client.IncompleteRead as exc:
                    if exc.partial:
                        chunks.append(exc.partial)
                        total += len(exc.partial)
                    truncated = True
                    break
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
                if max_bytes is not None and total > max_bytes:
                    exceeded = True
                    break

        body = b"".join(chunks)
        if max_bytes is not None and len(body) > max_bytes:
            exceeded = True
            body = body[:max_bytes]
        if (
            status in (200, 206)
            and not exceeded
            and expected_len is not None
            and len(body) < expected_len
        ):
            truncated = True

        return HttpResponse(
            url=url,
            status=status,
            headers=headers,
            body=body,
            expected_length=expected_len,
            etag=headers.get("etag"),
            last_modified=headers.get("last-modified"),
            content_range=parse_content_range(headers.get("content-range")),
            bytes_received=total,
            truncated=truncated,
            exceeded_max_bytes=exceeded,
            retry_after_seconds=_parse_retry_after(headers.get("retry-after")),
        )


__all__ = [
    "BoundedHttpClient",
    "HttpResponse",
    "classify_http_status",
    "parse_content_range",
]
