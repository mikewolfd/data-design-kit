"""The indexes behind row search, on small made-up tables. A stand-in for the search engine keeps the documents it is given."""

from datetime import date
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json
import sys
from types import ModuleType

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk import row_search
from ddk.documents import CodedError
from ddk.federation import build_federation
from ddk.federation_offers import resolve_row_search
from test_federation import federation  # noqa: F401

SHIPS = {"dataset": "ships", "title": "name", "text": ["port", "note"], "date": "seen", "link": "page"}
PORTS = {"dataset": "ports", "title": "name", "text": []}
ENTRY = {"catalog": "sea", "url": "https://rows.example/sea", "tables": [SHIPS, PORTS]}


def _parquet(**columns):
    out = pa.BufferOutputStream()
    pq.write_table(pa.table(columns), out)
    return out.getvalue().to_pybytes()


class Files:
    def __init__(self):
        self.data = {
            "ships": _parquet(code=["IMO-9074729", "B2"], name=["Élan  Vital", "Swift"], port=["Brest", None],
                              note=["", "x" * 9000], seen=["2026-01-02", None], page=[None, "https://ships.example/B2"]),
            "ports": _parquet(id=[7], name=["Brest"]),
        }

    def head(self, url):
        return dict(etag='"a"', size=len(self.data[url]))

    def open(self, source):
        body = BytesIO(self.data[source["location"]])
        body.status, body.headers = 200, {"ETag": '"a"'}
        return body


@pytest.fixture
def sea(monkeypatch, tmp_path):
    """Builds the catalog's indexes and returns what the command prints. `packed` holds each index that was made."""
    files, packed = Files(), []
    keys = {"ships": ["code"], "ports": ["id"]}
    release = {"catalog": "a"}

    def index(*_):
        identities = [{"dataset": d, "kind": "key", "scope": "dataset_version",
                       "fields": [{"path": [{"field": f}]} for f in fields]} for d, fields in keys.items()]
        tables = {("sea", d): ({"alias": d, "location": d, "sha256": sha256(data).hexdigest(),
                                "byteSize": len(data), "catalogSha256": release["catalog"],
                                "binding": {"datasetId": f"urn:{d}", "versionId": sha256(data).hexdigest()[:8]}},
                               dict.fromkeys(pq.read_schema(BytesIO(data)).names))
                  for d, data in files.data.items()}
        return {"sea": {"id": "urn:sea", "identities": identities}}, None, tables

    def pack(documents, output):
        output.mkdir()
        (output / "documents.json").write_text(json.dumps(documents))
        packed.append([json.loads(d) for d in documents])

    monkeypatch.setattr(row_search, "_catalog_index", index)

    def build(entry=ENTRY, **options):
        profile = {"catalogs": {}, "rowSearch": [entry]}
        return row_search.build_row_search(profile, {"sea": tmp_path}, "sea", tmp_path / "out",
                                           files=files, pack=pack, **options)

    build.files, build.packed, build.keys, build.release, build.out = files, packed, keys, release, tmp_path / "out/sea"
    return build


def test_a_row_keeps_its_key_and_what_a_reader_may_type(sea):
    doc = sea()
    ships, ports = sea.packed
    assert ships[0] == [["IMO-9074729"], "Élan Vital", "Brest", "2026-01-02", "", "imo9074729 elan"]
    assert ports == [[[7], "Brest", "", "", "", ""]]
    assert ships[1][4] == "https://ships.example/B2"
    assert len(ships[1][1]) + len(ships[1][2]) == 8000
    assert [(t["dataset"], t["key"], t["rows"], t["long"]) for t in doc["tables"]] == [
        ("ships", ["code"], 2, 1), ("ports", ["id"], 1, 0)]
    saved = json.loads((sea.out / "current.json").read_bytes())
    assert {**saved, "rebuilt": ["ships", "ports"]} == doc
    assert all((sea.out / t["index"] / "documents.json").is_file() for t in saved["tables"])


def test_only_a_table_that_changed_is_built_again(sea):
    first = sea()
    sea.release["catalog"] = "b"
    assert sea()["rebuilt"] == [] and len(sea.packed) == 2
    sea.files.data["ports"] = _parquet(id=[7, 8], name=["Brest", "Lorient"])
    after = sea()
    assert after["rebuilt"] == ["ports"]
    assert after["tables"][0] == first["tables"][0]
    assert after["tables"][1]["index"] != first["tables"][1]["index"]
    assert (sea.out / first["tables"][1]["index"]).is_dir()


@pytest.mark.parametrize("change, message", [
    (lambda sea: sea.keys.pop("ships"), "no public key"),
    (lambda sea: sea.files.data.update(ports=_parquet(id=[1.5], name=["Brest"])), "needs keys that are"),
    (lambda sea: sea.files.data.update(ports=_parquet(id=[1], name=[["Brest"]])), "reads text, numbers and dates"),
    (lambda sea: sea.files.data.update(ports=_parquet(id=pa.array([], pa.int64()), name=pa.array([], pa.string()))),
     "ports has no rows"),
    (lambda sea: sea.files.data.pop("ports"), "no public table sea/ports"),
])
def test_a_table_that_cannot_be_searched_is_refused_and_the_old_index_stays(sea, change, message):
    sea()
    before = (sea.out / "current.json").read_bytes()
    change(sea)
    with pytest.raises(CodedError, match=message) as refused:
        sea()
    assert refused.value.code == "CATALOG-ROW-SEARCH"
    assert (sea.out / "current.json").read_bytes() == before
    assert not list(sea.out.glob(".building-*"))


def test_too_many_rows_are_refused(sea):
    with pytest.raises(CodedError, match="more than 1 rows"):
        sea(max_rows=1)
    assert not (sea.out / "current.json").exists()


def test_an_engine_is_a_module_with_pack(monkeypatch):
    engine = ModuleType("made_up_engine")
    monkeypatch.setitem(sys.modules, "made_up_engine", engine)
    with pytest.raises(CodedError, match="has no pack") as refused:
        row_search.load_engine("made_up_engine")
    assert refused.value.code == "DDK-ROW-SEARCH-ENGINE"
    engine.pack = lambda documents, folder: None
    assert row_search.load_engine("made_up_engine") is engine.pack
    with pytest.raises(CodedError, match="PYTHONPATH") as refused:
        row_search.load_engine("no_such_engine")
    assert refused.value.code == "DDK-ROW-SEARCH-ENGINE"


@pytest.mark.parametrize("change", [
    {"url": "http://rows.example/sea"}, {"url": "https://rows.example"}, {"url": "https://rows.example/sea?key=1"},
    {"tables": []}, {"tables": [PORTS, PORTS]}, {"tables": [{**PORTS, "dataset": str(n)} for n in range(25)]},
    {"tables": [{**PORTS, "text": "name"}]}, {"tables": [{**PORTS, "rank": 1}]}, {"any": 1},
])
def test_a_misshapen_row_search_is_refused(change):
    with pytest.raises(ValueError):
        resolve_row_search([{**ENTRY, **change}], {})


def test_a_row_search_loses_only_the_tables_that_are_not_public():
    tables = {("sea", "ships"): ({"alias": "ships"}, dict.fromkeys(["name", "port", "seen", "page"])),
              ("sea", "ports"): ({"alias": "ports"}, {"name": {}})}
    kept, missing = resolve_row_search([ENTRY], tables)
    assert kept == [{**ENTRY, "tables": [PORTS]}]
    assert missing == ["row search: sea/ships has no public column note"]
    with pytest.raises(ValueError, match="Repeated"):
        resolve_row_search([ENTRY, ENTRY], tables)


def test_a_published_list_carries_the_row_search(federation):  # noqa: F811
    profile, peers, _ = federation
    entry = {"catalog": "works", "url": "https://rows.example/works",
             "tables": [{"dataset": "works", "title": "code", "text": ["kind"]}]}
    for given in ({}, {"rowSearch": [entry]}):
        files = build_federation({**profile, **given}, peers)
        manifest = json.loads(next(v for k, v in files.items() if k.endswith("/federation.json")))
        assert manifest.get("rowSearch") == given.get("rowSearch")


def test_official_codes_and_flat_lists_reach_both_index_formats():
    row = {"id": 7, "name": "Notice", "tags": [" CMS-2442-F ", "", "  "], "ref": "0938-AU68"}
    table = {"title": "name", "text": ["tags"], "identifiers": ["tags", "ref"]}
    spec = row_search.SearchTableSpec("sea", "ships", "urn:ships", "v1", ("id",), "name", ("tags",),
                                     identifiers=("tags", "ref"))
    record = row_search._search_row_record(row, spec)
    assert record.text == "CMS-2442-F"
    assert record.identifiers == ("CMS-2442-F", "0938-AU68")
    assert set(record.spellings.split()) == {"cms2442", "cms2442f", "0938au68", "CMS-2442-F", "0938-AU68"}
    doc, long = row_search._document(row, table, ["id"])
    assert not long
    assert json.loads(doc)[6] == ["CMS-2442-F", "0938-AU68"]
    assert "cms2442" in json.loads(doc)[5].split()
    assert len(json.loads(row_search._document({**row, "tags": [], "ref": None}, table, ["id"])[0])) == 6
    assert row_search._text(["a", "", 2, 3.5]) == "a 2 3.5"
    assert row_search.other_spellings("word-part-A-2-B") == "wordparta2 wordparta2b"
    assert row_search.other_spellings("A-1-" + "B" * 63) == "a1"


def test_nullable_parquet_list_items_are_absent_from_text_and_identifiers(tmp_path):
    path = tmp_path / "rows.parquet"
    path.write_bytes(_parquet(id=[1, 2], name=["First", "Second"], tags=[["CMS-2442-F", None], [None]]))
    rows = row_search._rows(path, ["id", "name", "tags"], {})
    spec = row_search.SearchTableSpec("sea", "ships", "urn:ships", "v1", ("id",), "name", ("tags",),
                                     identifiers=("tags",))
    first, second = (row_search._search_row_record(row, spec) for row in rows)
    assert first.text == "CMS-2442-F"
    assert first.identifiers == ("CMS-2442-F",)
    assert first.spellings == "cms2442 cms2442f CMS-2442-F"
    assert (second.text, second.identifiers, second.spellings) == ("", (), "")


def test_decimal_and_date_identifiers_preserve_their_scalar_text():
    table = {"title": "name", "text": [], "identifiers": ["number", "day"]}
    row = {"id": 1, "name": "First", "number": Decimal("123.40"), "day": date(2024, 2, 29)}
    doc, _ = row_search._document(row, table, ["id"])
    assert json.loads(doc)[6] == ["123.40", "2024-02-29"]


@pytest.mark.parametrize("bad", [[{"code": "A-2"}], [["A-2"]], [b"A-2"], [True], {"code": "A-2"}, b"A-2", True])
def test_no_nested_binary_or_boolean_search_values(bad):
    with pytest.raises(CodedError):
        row_search._text(bad)
    with pytest.raises(CodedError):
        tuple(row_search._values(bad))


def test_only_whole_public_list_columns_can_supply_body_text_and_identifiers():
    columns = {("sea", "ships"): ({"alias": "ships"}, {"name": {}, "id": {}})}
    lists = {"sea": {"ships": {"codes"}}}
    table = {"dataset": "ships", "title": "name", "text": ["codes"], "identifiers": ["codes"]}
    offer = {**ENTRY, "tables": [table]}
    assert resolve_row_search([offer], columns, lists) == ([offer], [])
    for change in ({"identifiers": ["private"]}, {"title": "codes"}, {"facets": ["codes"]},
                   {"date": "codes"}, {"group_by": "codes"}, {"metadataFields": ["codes"]}):
        kept, missing = resolve_row_search([{**offer, "tables": [{**table, **change}]}], columns, lists)
        assert not kept and missing
    assert not resolve_row_search([offer], columns)[0]


def test_html_markup_stripped_while_math_comparisons_preserved():
    table = {"title": "name", "text": ["body"], "identifiers": ["code"], "link": "url"}
    spec = row_search.SearchTableSpec(
        "sea", "reports", "urn:reports", "v1", ("id",), "name", ("body",),
        identifiers=("code",), link="url",
    )
    html_row = {
        "id": 1,
        "name": "<p>CRS <strong>Report</strong> &amp; Analysis</p>",
        "body": (
            '<div>Line1</div><br/><p>See <a href="https://example.com?a=1&b=2" title="x > y">details</a> '
            'in <table><tr><td>col</td></tr></table><ul><li>item</li></ul>'
            '<span>where x &lt; 10 and y &gt; 5</span>'
            '<script>alert("bad")</script><!-- hidden note -->'
            '&lt;p&gt;Escaped &amp; clean&lt;/p&gt;</p>'
        ),
        "code": "IR10000",
        "url": "https://example.com/r?x=1&y=2",
    }
    rec = row_search._search_row_record(html_row, spec)
    assert rec.title == "CRS Report & Analysis"
    assert "<" not in rec.title and ">" not in rec.title
    assert "Line1" in rec.text and "See details" in rec.text and "col" in rec.text and "item" in rec.text
    assert "Escaped & clean" in rec.text
    assert "x < 10 and y > 5" in rec.text
    for forbidden in ("<div>", "</div>", "<br", "<p>", "<a ", "href=", "<table>", "<li>", "alert", "hidden note", "&lt;", "&gt;"):
        assert forbidden not in rec.text, forbidden
    assert rec.link == "https://example.com/r?x=1&y=2"

    doc, _ = row_search._document(html_row, table, ["id"])
    parsed = json.loads(doc)
    assert parsed[1] == rec.title
    assert parsed[2] == rec.text
    assert parsed[4] == "https://example.com/r?x=1&y=2"

    math_row = {
        "id": 2,
        "name": "Threshold check: a < b and c > d",
        "body": "x < 10 and y > 5; score <= 0.5 or count >= 100",
        "code": "IN12342",
        "url": "https://example.com/math",
    }
    math_rec = row_search._search_row_record(math_row, spec)
    assert math_rec.title == "Threshold check: a < b and c > d"
    assert math_rec.text == "x < 10 and y > 5; score <= 0.5 or count >= 100"


@pytest.mark.parametrize(
    ("raw_title", "identifiers", "key", "expected"),
    [
        (None, ["1946-001", "12"], ["1946-001"], "1946-001"),
        ("   ", ["NULL", "24-100"], [99], "24-100"),
        ("NULL", [None, "NULL"], [42], "42"),
        ("<p>  </p>", [], ["PK-7"], "PK-7"),
        (None, [], ["A", 2], "A"),
        (None, [], ["NULL"], ""),
        ("NULL", ["NULL"], ["NULL", "NULL"], ""),
    ],
)
def test_null_blank_and_sentinel_title_fall_back_safely(raw_title, identifiers, key, expected):
    row = {"k": key[0], "name": raw_title, "body": "summary", "ids": identifiers}
    spec = row_search.SearchTableSpec("sea", "cases", "urn:cases", "v1", tuple(f"k{i}" for i in range(len(key))),
                                      "name", ("body",), identifiers=("ids",))
    for i, val in enumerate(key):
        row[f"k{i}"] = val
    rec = row_search._search_row_record(row, spec)
    assert rec.title == expected
    assert rec.title != "NULL"
    doc, _ = row_search._document(row, {"title": "name", "text": ["body"], "identifiers": ["ids"]},
                                  [f"k{i}" for i in range(len(key))])
    assert json.loads(doc)[1] == expected


def test_strip_html_linear_time_and_adversarial_edge_cases():
    import time

    assert row_search._strip_html("<p>ok</p><script>var secret = 1;") == "ok"
    assert row_search._strip_html("<p title='<!--'>visible</p><!-- comment -->") == "visible"
    assert row_search._strip_html("<p data-flag>text</p>") == "text"
    assert row_search._strip_html("foo <b disabled class='x'>bar</b>") == "foo bar"
    assert row_search._strip_html("Section 5 < 10 and > 2") == "Section 5 < 10 and > 2"
    assert row_search._strip_html("a < b and c > d") == "a < b and c > d"
    assert row_search._strip_html("AT&T &amp; Co") == "AT&T &amp; Co"
    assert row_search._strip_html("ok <!-- unclosed comment") == "ok"
    assert row_search._strip_html("<p>ok</p><script>bad</style>still bad</script>after") == "ok after"

    for payload in ("<script>" * 2000, "<style>" * 2000, "<!--" * 2000 + "<p>x</p>"):
        t0 = time.perf_counter()
        result = row_search._strip_html(payload)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert result == ""
        assert elapsed_ms < 250.0, f"Slow HTML stripping ({elapsed_ms:.1f} ms) on {payload[:24]!r}"


def test_rfc4122_uuids_skip_cumulative_prefix_explosion():
    uuid = "a1b2c3d4-e5f6-4789-abcd-0123456789ef"
    assert row_search.other_spellings(uuid) == ""
    assert row_search.other_spellings(f"({uuid.upper()}).") == ""
    assert row_search.other_spellings(f'"{uuid}",') == ""
    assert row_search.other_spellings(f"106-hr-3244 {uuid} word-part-A-2-B") == "106hr 106hr3244 wordparta2 wordparta2b"
    assert row_search.other_spellings("EPA-HQ-OLEM-2019-0341") == "epahqolem2019 epahqolem20190341"

    row = {"filing_uuid": uuid, "client_name": "Acme Corp", "note": "Filing on 106-hr-3244"}
    title, body, spellings, identifiers, long = row_search._search_content(
        row, [uuid], "client_name", ["note"], (),
    )
    assert (title, body, identifiers, long) == ("Acme Corp", "Filing on 106-hr-3244", (), False)
    assert spellings == "106hr 106hr3244"
    assert "a1b2c3d4e5f6" not in spellings
    assert "a1b2c3d4" not in spellings
