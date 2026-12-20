"""Serve public Parquet URLs from a loopback HTTP server, through the real range reader."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import unquote, urlsplit
from zlib import crc32

from ddk.indexed_view import PublicFiles


class RangeFiles(PublicFiles):
    """Only the address differs from a public read. `alter(request, response)` can spoil any response."""

    def __init__(self, port, read):
        self.port, self.read = port, read
        self.requests, self.connections = [], set()
        self.alter = lambda request, response: None

    def ranges(self, source, **limits):
        local = f"http://127.0.0.1:{self.port}{urlsplit(source['location']).path}"
        return super().ranges({**source, "location": local}, allow_insecure_http=True, **limits)

    def head(self, url):
        return {"etag": self.tag(self.read(url)), "size": len(self.read(url))}

    @staticmethod
    def tag(data):
        return f'"{len(data)}-{crc32(data)}"'

    def ranges_of(self, name):
        return [r["range"] for r in self.requests if r["path"].endswith(name) and r["method"] == "GET"]


@contextmanager
def serve(read, base="https://data.example.org"):
    """`read(url)` returns the bytes published at one URL under `base`."""
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def do_GET(self):
            data = files.read(base + unquote(self.path))
            start, end = 0, len(data) - 1
            if "Range" in self.headers:
                start, end = map(int, self.headers["Range"].removeprefix("bytes=").split("-"))
            tag = files.tag(data)
            response = {"status": 206 if "Range" in self.headers else 200, "body": data[start:end + 1], "headers": {
                "ETag": tag, "Content-Length": str(end - start + 1), "Content-Range": f"bytes {start}-{end}/{len(data)}"}}
            request = {"method": self.command, "path": self.path, "range": (start, end),
                       "if_match": self.headers.get("If-Match"), "nth": len(files.requests)}
            files.requests.append(request)
            files.connections.add(self.client_address)
            files.alter(request, response)
            if response.get("chunked"):
                del response["headers"]["Content-Length"]
                response["headers"]["Transfer-Encoding"] = "chunked"
            self.send_response(response["status"])
            for name, value in response["headers"].items():
                self.send_header(name, value)
            self.end_headers()
            if self.command == "GET":
                body = response["body"]
                if response.get("chunked"):
                    body = f"{len(body):x}\r\n".encode() + body + b"\r\n0\r\n\r\n"
                self.wfile.write(body)
            self.close_connection = response.get("close", False)

        do_HEAD = do_GET

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        files = RangeFiles(server.server_port, read)
        Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
        try:
            yield files
        finally:
            server.shutdown()
