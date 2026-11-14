"""Self-contained local HTTP mock/fixture server for deterministic acquisition tests."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable, Mapping
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Self
from urllib.parse import urlparse


class RouteSpec:
    """Mutable route definition supporting static bytes, dynamic callbacks, and fault injection."""

    def __init__(
        self,
        *,
        body: bytes = b"",
        status: int = 200,
        etag: str | None = None,
        last_modified: str | None = None,
        content_type: str = "application/octet-stream",
        truncate_at: int | None = None,
        handler: Callable[[str, Mapping[str, str]], tuple[int, dict[str, str], bytes]] | None = None,
    ) -> None:
        self.body = body
        self.status = status
        self.etag = etag
        self.last_modified = last_modified
        self.content_type = content_type
        self.truncate_at = truncate_at
        self.handler = handler


class LocalFixtureServer:
    """Thread-safe local loopback HTTP server tracking exact requests for acquisition tests."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.routes: dict[str, RouteSpec] = {}
        self.requests: list[dict[str, Any]] = []
        server_ref = self

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                server_ref._handle_get(self)

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    @property
    def base_url(self) -> str:
        """Return base `http://127.0.0.1:<port>` URL."""
        host, port = self._httpd.server_address
        return f"http://{host}:{port}"

    def url_for(self, path: str) -> str:
        """Return full URL for a path on this fixture server."""
        if not path.startswith("/"):
            path = f"/{path}"
        return f"{self.base_url}{path}"

    def __enter__(self) -> Self:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=3)

    def clear_requests(self) -> None:
        """Reset recorded HTTP request telemetry."""
        with self._lock:
            self.requests.clear()

    def set_route(
        self,
        path: str,
        *,
        body: bytes = b"",
        status: int = 200,
        etag: str | None = None,
        last_modified: str | None = None,
        content_type: str = "application/octet-stream",
        truncate_at: int | None = None,
        handler: Callable[[str, Mapping[str, str]], tuple[int, dict[str, str], bytes]] | None = None,
    ) -> None:
        """Register or replace a route handler cleanly."""
        with self._lock:
            self.routes[path] = RouteSpec(
                body=body,
                status=status,
                etag=etag,
                last_modified=last_modified,
                content_type=content_type,
                truncate_at=truncate_at,
                handler=handler,
            )

    def set_json(
        self,
        path: str,
        payload: Any,
        *,
        status: int = 200,
        etag: str | None = None,
        last_modified: str | None = None,
    ) -> None:
        """Register a JSON payload route."""
        self.set_route(
            path,
            body=json.dumps(payload, sort_keys=True).encode("utf-8"),
            status=status,
            etag=etag,
            last_modified=last_modified,
            content_type="application/json",
        )

    def _handle_get(self, req: BaseHTTPRequestHandler) -> None:
        parsed = urlparse(req.path)
        hdrs = {k.lower(): v for k, v in req.headers.items()}
        with self._lock:
            self.requests.append({"target": req.path, "path": parsed.path, "query": parsed.query, "headers": dict(hdrs)})
            route = self.routes.get(req.path) or self.routes.get(parsed.path)

        if route is None:
            self._write_simple(req, 404, {"Content-Type": "text/plain"}, b"not found")
            return

        if route.handler is not None:
            status, extra_hdrs, body = route.handler(req.path, hdrs)
            self._write_simple(req, status, extra_hdrs, body)
            return

        if route.status != 200:
            extra: dict[str, str] = {"Content-Type": route.content_type}
            if route.etag:
                extra["ETag"] = route.etag
            if route.status in (429, 503):
                extra["Retry-After"] = "1"
            self._write_simple(req, route.status, extra, route.body)
            return

        if_none_match = hdrs.get("if-none-match")
        if_modified_since = hdrs.get("if-modified-since")
        if route.etag and if_none_match == route.etag and "range" not in hdrs:
            self._write_simple(req, 304, {"ETag": route.etag}, b"")
            return
        if route.last_modified and if_modified_since == route.last_modified and not route.etag and "range" not in hdrs:
            self._write_simple(req, 304, {"Last-Modified": route.last_modified}, b"")
            return

        range_hdr = hdrs.get("range")
        if_range = hdrs.get("if-range")
        if range_hdr and range_hdr.startswith("bytes="):
            if if_range and route.etag and if_range != route.etag:
                pass  # ETag changed: fall through to send full 200 replacement
            else:
                spec = range_hdr[6:].split("-", 1)[0]
                start = int(spec or 0)
                total = len(route.body)
                if start >= total:
                    self._write_simple(req, 416, {"Content-Range": f"bytes */{total}"}, b"")
                    return
                slice_bytes = route.body[start:]
                resp_hdrs = {
                    "Content-Type": route.content_type,
                    "Content-Range": f"bytes {start}-{total - 1}/{total}",
                    "Connection": "close",
                }
                if route.etag:
                    resp_hdrs["ETag"] = route.etag
                if route.last_modified:
                    resp_hdrs["Last-Modified"] = route.last_modified
                self._write_simple(req, 206, resp_hdrs, slice_bytes)
                return

        resp_hdrs = {"Content-Type": route.content_type, "Connection": "close"}
        if route.etag:
            resp_hdrs["ETag"] = route.etag
        if route.last_modified:
            resp_hdrs["Last-Modified"] = route.last_modified

        if route.truncate_at is not None and route.truncate_at < len(route.body):
            req.send_response(200)
            req.send_header("Content-Length", str(len(route.body)))
            for k, v in resp_hdrs.items():
                req.send_header(k, v)
            req.end_headers()
            req.wfile.write(route.body[: route.truncate_at])
            req.wfile.flush()
            req.close_connection = True
            return

        self._write_simple(req, 200, resp_hdrs, route.body)

    @staticmethod
    def _write_simple(req: BaseHTTPRequestHandler, status: int, headers: Mapping[str, str], body: bytes) -> None:
        req.send_response(status)
        if status not in (204, 304):
            req.send_header("Content-Length", str(len(body)))
        for k, v in headers.items():
            if k.lower() != "content-length":
                req.send_header(k, v)
        if "connection" not in {k.lower() for k in headers}:
            req.send_header("Connection", "close")
        req.end_headers()
        if status not in (204, 304) and body:
            req.wfile.write(body)
        req.wfile.flush()
        req.close_connection = True
