"""The published quickstart has to work as written: see examples/quickstart/README.md."""

import functools
import hashlib
import http.server
import json
import re
import threading
from datetime import date
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.cli import main

ROOT = Path(__file__).resolve().parents[1]
EXAMPLE = ROOT / "examples/quickstart/permits.json"


class _Site(http.server.BaseHTTPRequestHandler):
    """An ordinary web server: whole files, parts of files, and an ETag."""

    def __init__(self, folder, *args):
        self.folder = folder
        super().__init__(*args)

    def log_message(self, *args):
        pass

    def _answer(self, *, body):
        path = self.folder / self.path.split("?")[0].lstrip("/")
        if not path.is_file():
            self.send_error(404)
            return
        data, status, part = path.read_bytes(), 200, None
        tag = hashlib.sha256(data).hexdigest()
        if asked := re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", "")):
            first, last = int(asked[1]), min(int(asked[2] or len(data) - 1), len(data) - 1)
            data, status, part = data[first:last + 1], 206, f"bytes {first}-{last}/{len(data)}"
        self.send_response(status)
        self.send_header("ETag", f'"{tag}"')
        self.send_header("Content-Length", str(len(data)))
        if part:
            self.send_header("Content-Range", part)
        self.end_headers()
        if body:
            self.wfile.write(data)

    def do_GET(self):
        self._answer(body=True)

    def do_HEAD(self):
        self._answer(body=False)


@pytest.fixture
def site(tmp_path):
    folder = tmp_path / "site"
    (folder / "ddk").mkdir(parents=True)
    pq.write_table(pa.table({
        "permit_id": ["P-1", "P-2"],
        "issued": pa.array([date(2026, 1, 5), date(2026, 1, 6)], pa.date32()),
        "fee": pa.array([120.5, None], pa.float64()),
    }), folder / "permits.parquet")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(_Site, folder))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield folder, f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


@pytest.fixture
def run(site, tmp_path, capsys, monkeypatch):
    """Run the quickstart command on the example, with its address pointed at the local site."""
    folder, address = site
    monkeypatch.setenv("NO_PROXY", "*")

    def command(*extra, change=lambda text: text):
        described = tmp_path / "permits.json"
        described.write_text(change(EXAMPLE.read_text(encoding="utf-8")).replace("https://data.example.org", address),
                             encoding="utf-8")
        code = main(["publish-external", str(described), "--output", str(tmp_path / "catalog"),
                     "--allow-insecure-http", "--format", "json", *extra])
        return code, json.loads(capsys.readouterr().out)

    return command


def _message(report):
    return json.dumps(report["checks"])


def test_the_quickstart_checks_publishes_and_updates(run, site):
    folder, _ = site
    code, report = run()
    assert (code, report["decision"]) == (0, "passed")
    assert not list((folder / "ddk").iterdir()), "checking must not publish"

    publish = ("--storage-root", str(folder / "ddk"), "--publish")
    code, _ = run(*publish)
    pointer = json.loads((folder / "ddk/current.json").read_text())
    assert code == 0 and pointer["schema_version"] == "ddk-remote-pointer-v1"
    assert not list((folder / "ddk").rglob("*.parquet")), "the data file must stay where it is"

    def reword(text):
        return text.replace("since 2019", "since 2018")

    code, report = run(*publish, change=reword)
    assert code == 1 and "already exists" in _message(report)
    code, _ = run(*publish, "--expected-prior-release-id", pointer["release_id"], change=reword)
    assert code == 0
    assert json.loads((folder / "ddk/current.json").read_text())["release_id"] != pointer["release_id"]


@pytest.mark.parametrize(("change", "says"), [
    (("double", "int64"), "different explicit physical type"),
    (("double", "decimal"), "outside the selected Arrow mapping profile"),
    (("org/permits.parquet", "org/moved.parquet"), "HTTP 404"),
])
def test_the_quickstart_names_what_does_not_match(run, change, says):
    code, report = run(change=lambda text: text.replace(*change))
    assert code == 1 and says in _message(report)


def test_the_example_shows_what_one_row_is(run, tmp_path):
    run()
    dataset = json.loads((tmp_path / "catalog/catalog.ddk.json").read_text())["datasets"][0]
    assert (dataset["title"], dataset["rowMeaning"]) == ("Building permits", "One building permit")


def test_the_page_and_the_guide_give_the_same_commands():
    guide = (ROOT / "examples/quickstart/README.md").read_text(encoding="utf-8")
    page = (ROOT / "viewer/style-guide/src/data/join.ts").read_text(encoding="utf-8")
    for command in ("ddk publish-external permits.json --output catalog --format human",
                    "--storage-root /var/www/html/ddk --publish",
                    "print(pq.read_schema('permits.parquet'))"):
        assert command in guide and command in page
    form = (ROOT / ".github/ISSUE_TEMPLATE/add-data.yml").name
    assert f"template={form}" in guide and f"template={form}" in page
