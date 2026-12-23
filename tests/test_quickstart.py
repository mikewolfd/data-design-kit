"""The published quickstart has to work as written: see examples/quickstart/README.md."""

import functools
import hashlib
import http.server
import json
import re
import threading
from datetime import date
from pathlib import Path
from urllib.parse import unquote

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.cli import main

ROOT = Path(__file__).resolve().parents[1]
EXAMPLE = ROOT / "examples/quickstart/permits.json"


class _Site(http.server.BaseHTTPRequestHandler):
    """An ordinary web server: whole files, parts of files, and an ETag."""

    open_to_browsers = False
    head_in_parts = True
    answers_left = None

    def __init__(self, folder, *args):
        self.folder = folder
        super().__init__(*args)

    def log_message(self, *args):
        pass

    def _answer(self, *, body):
        if self.answers_left is not None:
            if not self.answers_left:
                self.send_error(503)
                return
            self.answers_left.pop()
        path = self.folder / unquote(self.path).lstrip("/")
        if not path.is_file():
            self.send_error(404)
            return
        data, status, part = path.read_bytes(), 200, None
        tag = hashlib.sha256(data).hexdigest()
        wanted = self.headers.get("Range", "") if body or self.head_in_parts else ""
        if asked := re.fullmatch(r"bytes=(\d+)-(\d*)", wanted):
            first, last = int(asked[1]), min(int(asked[2] or len(data) - 1), len(data) - 1)
            data, status, part = data[first:last + 1], 206, f"bytes {first}-{last}/{len(data)}"
        self.send_response(status)
        self.send_header("ETag", f'"{tag}"')
        self.send_header("Content-Length", str(len(data)))
        if part:
            self.send_header("Content-Range", part)
        if self.open_to_browsers:
            self.send_header("Access-Control-Allow-Origin", "*")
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
    (("org/permits.parquet", "org/moved.parquet"), "HTTP 404"),
])
def test_the_quickstart_names_what_does_not_match(run, change, says):
    code, report = run(change=lambda text: text.replace(*change))
    assert code == 1 and says in _message(report)


@pytest.fixture
def describe(site, tmp_path, capsys, monkeypatch):
    """Run the quickstart's describe command against the local site."""
    _, address = site
    monkeypatch.setenv("NO_PROXY", "*")

    def command(*files, output=tmp_path / "drafted.json"):
        code = main(["describe", *(f"{address}/{file}" for file in files), "--output", str(output),
                     "--allow-insecure-http", "--format", "json"])
        return code, json.loads(capsys.readouterr().out), output

    return command


def _publish(described, tmp_path, capsys):
    code = main(["publish-external", str(described), "--output", str(tmp_path / "drafted-catalog"),
                 "--allow-insecure-http", "--format", "json"])
    return code, json.loads(capsys.readouterr().out)


def _fill_in(described):
    text = described.read_text(encoding="utf-8")
    described.write_text(re.sub(r'"FILL IN: [^"]*"', '"Written by a person"', text), encoding="utf-8")


def test_the_draft_has_the_columns_of_the_example(describe, site):
    _, address = site
    code, report, described = describe("permits.parquet")
    assert (code, report["decision"]) == (0, "passed")
    draft, example = json.loads(described.read_text()), json.loads(EXAMPLE.read_text())
    table, wanted = draft["tables"][0], example["tables"][0]
    assert (draft["public_base_url"], table["url"]) == (f"{address}/ddk", f"{address}/permits.parquet")
    for name in ("table_name", "remote_key"):
        assert table[name] == wanted[name]
    columns = table["contract"]["schema"][0]["properties"]
    assert columns == [{key: item[key] for key in ("name", "logicalType", "physicalType")}
                       for item in wanted["contract"]["schema"][0]["properties"]]
    assert len(described.read_text().splitlines()) > 20, "people edit this file by hand"


def test_a_draft_is_published_only_after_a_person_writes_its_texts(describe, tmp_path, capsys):
    _, report, described = describe("permits.parquet")
    assert len(report["metadata"]["describe"]["fillIn"]) == 2
    code, report = _publish(described, tmp_path, capsys)
    assert (code, report["decision"]) == (1, "failed")
    assert "CATALOG-DESCRIPTOR-UNFINISHED" in _message(report) and "what one row is" in _message(report)
    assert not (tmp_path / "drafted-catalog").exists()

    _fill_in(described)
    code, report = _publish(described, tmp_path, capsys)
    assert (code, report["decision"]) == (0, "passed")


def test_the_messages_a_person_reads(site, tmp_path, capsys, monkeypatch):
    monkeypatch.setenv("NO_PROXY", "*")
    described = tmp_path / "drafted.json"
    assert main(["describe", f"{site[1]}/permits.parquet", "--output", str(described)]) == 0
    said = capsys.readouterr().out
    assert "send Access-Control-Allow-Origin: *" in said
    assert "permits: 3 columns" in said and "dataGranularityDescription: what one row is" in said
    assert main(["publish-external", str(described), "--output", str(tmp_path / "out"), "--format", "human"]) == 1
    said = capsys.readouterr().out
    assert said.startswith("DDK failed") and "drafted.json still needs your words" in said


@pytest.mark.parametrize(("open_to_browsers", "head_in_parts", "access"), [
    (True, True, "allowed"), (False, True, "other-sites-refused"), (True, False, "parts-refused"),
])
def test_a_draft_says_whether_visitors_browsers_can_read_the_file(
    describe, monkeypatch, open_to_browsers, head_in_parts, access,
):
    monkeypatch.setattr(_Site, "open_to_browsers", open_to_browsers)
    monkeypatch.setattr(_Site, "head_in_parts", head_in_parts)
    code, report, described = describe("permits.parquet")
    assert (code, report["decision"]) == (0, "passed") and described.exists()
    assert report["metadata"]["describe"]["browserAccess"] == {"permits": access}


def test_a_draft_is_kept_when_the_browser_check_cannot_be_made(describe, monkeypatch):
    # Reading the columns of this small file takes one HEAD and one GET. Every later request fails.
    monkeypatch.setattr(_Site, "answers_left", ["HEAD", "GET"])
    code, report, described = describe("permits.parquet")
    assert (code, report["decision"]) == (0, "passed") and described.exists()
    assert report["metadata"]["describe"]["browserAccess"] == {"permits": "unknown"}


def test_a_second_draft_never_replaces_the_first(describe):
    _, _, described = describe("permits.parquet")
    _fill_in(described)
    before = described.read_bytes()
    code, report, _ = describe("permits.parquet")
    assert code == 64 and "already exists" in report["operationalErrors"][0]["message"]
    assert described.read_bytes() == before


def test_common_column_types_can_be_described_and_published(describe, site, tmp_path, capsys):
    folder, _ = site
    pq.write_table(pa.schema([
        ("fee", pa.decimal128(12, 2)), ("count", pa.int32()), ("share", pa.float32()), ("open", pa.bool_()),
        ("day", pa.date32()), ("local", pa.timestamp("ms")), ("updated", pa.timestamp("us", "UTC")),
        ("kind", pa.dictionary(pa.int32(), pa.string())), ("note", pa.large_string()), ("photo", pa.binary()),
        ("tags", pa.list_(pa.string())), ("place", pa.struct([("lat", pa.float64()), ("name", pa.string())])),
    ]).empty_table(), folder / "City Data 2026.parquet")
    code, report, described = describe("City%20Data%202026.parquet", "permits.parquet")
    assert (code, report["metadata"]["describe"]["tables"]) == (0, {"city_data_2026": 12, "permits": 3})
    schema = json.loads(described.read_text())["tables"][0]["contract"]["schema"][0]
    assert schema["businessName"] == "City data 2026"
    assert schema["properties"][0] == {"name": "fee", "logicalType": "number", "physicalType": "decimal(12,2)"}
    _fill_in(described)
    code, report = _publish(described, tmp_path, capsys)
    assert (code, report["decision"]) == (0, "passed"), _message(report)


def test_a_different_decimal_is_refused(describe, site, tmp_path, capsys):
    folder, _ = site
    pq.write_table(pa.table({"fee": pa.array([], pa.decimal128(12, 2))}), folder / "fees.parquet")
    _, _, described = describe("fees.parquet")
    _fill_in(described)
    described.write_text(described.read_text().replace("decimal(12,2)", "decimal(12,3)"))
    code, report = _publish(described, tmp_path, capsys)
    assert (code, report["decision"]) == (1, "failed") and "different explicit physical type" in _message(report)


def test_a_file_that_cannot_be_described_says_why(describe, site):
    folder, _ = site
    (folder / "permits.csv").write_text("permit_id,fee\nP-1,120.5\n")
    pq.write_table(pa.table({"opens": pa.array([], pa.time64("us")), "empty": pa.nulls(0)}), folder / "hours.parquet")
    for file, error, says in (("permits.csv", "CATALOG-DESCRIBE-FORMAT", "Save the data as Parquet"),
                              ("hours.parquet", "CATALOG-DESCRIBE-COLUMNS", "opens (time64[us]), empty (null)"),
                              ("moved.parquet", "CATALOG-REMOTE-INCOMPLETE", "HTTP 404")):
        code, report, described = describe(file)
        assert (code, report["decision"]) == (1, "failed")
        assert error in _message(report) and says in _message(report)
        assert not described.exists()


def test_the_example_shows_what_one_row_is(run, tmp_path):
    run()
    dataset = json.loads((tmp_path / "catalog/catalog.ddk.json").read_text())["datasets"][0]
    assert (dataset["title"], dataset["rowMeaning"]) == ("Building permits", "One building permit")


def test_the_page_and_the_guide_give_the_same_commands():
    guide = (ROOT / "examples/quickstart/README.md").read_text(encoding="utf-8")
    page = (ROOT / "viewer/style-guide/src/data/join.ts").read_text(encoding="utf-8")
    for command in ("ddk publish-external permits.json --output catalog --format human",
                    "--storage-root /var/www/html/ddk --publish",
                    "ddk describe https://data.example.org/permits.parquet --output permits.json"):
        assert command in guide and command in page
    form = (ROOT / ".github/ISSUE_TEMPLATE/add-data.yml").name
    assert f"template={form}" in guide and f"template={form}" in page
