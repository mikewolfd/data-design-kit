"""Independent checks of DDK-CATALOG-015 record probes: key columns only, over real HTTP ranges."""

from collections import Counter
from hashlib import sha256
import os

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

import ddk.federation_probe as probe
from range_fixture import serve

pytest.importorskip("duckdb")
BASE = "https://data.example.org"
LINK = "urn:test:link"


def parquet(columns, **options):
    out = pa.BufferOutputStream()
    pq.write_table(columns if isinstance(columns, pa.Table) else pa.table(columns), out, **options)
    return out.getvalue().to_pybytes()


def noise(rows, size=4096):
    """Incompressible filler, so that a whole-file read is easy to tell from a key column read."""
    return pa.array([os.urandom(size) for _ in range(rows)], pa.binary())


def key_read(request, path="/a.parquet"):
    """The read of the key column, which follows the HEAD and the footer read at the end of the file."""
    return request["path"] == path and request["method"] == "GET" and request["range"][0] < 10_000


class Case:
    """Two catalogs, one link, and the public files behind them."""

    def __init__(self, files):
        self.files, self.data = files, {}
        self.nodes, self.profile = [], {"catalogs": {"a": {"current": BASE + "/current.json"}}}
        self.source, self.target = {"node": 0, "fields": ["id"]}, {"node": 1, "fields": ["ref"]}

    def table(self, catalog, *members, hive=None, **pins):
        entries = []
        for path, data in members:
            self.data[f"{BASE}/{path}"] = data
            entries.append({"path": f"{BASE}/{path}", "byteSize": len(data), "sha256": sha256(data).hexdigest(), **pins})
        node = {"catalogId": catalog, "alias": catalog}
        if hive or len(entries) > 1:
            node.update(members=entries, hiveTypes=hive or {})
        else:
            entries[0]["location"] = entries[0].pop("path")
            node.update(entries[0])
        self.nodes.append(node)

    def run(self):
        edges = [{"id": LINK, "origin": "federation", "nulls": "skip", "source": self.source, "target": self.target}]
        return probe.probe_records({"nodes": self.nodes, "edges": edges}, self.profile, self.files)


@pytest.fixture
def case(monkeypatch):
    monkeypatch.setattr(probe, "_RETRY_SECONDS", 0)
    data = {}
    with serve(data.__getitem__) as files:
        result = Case(files)
        result.data = data
        yield result


def pair(case, source=("1", "2"), target=("2", "3"), **pins):
    case.table("a", ("a.parquet", parquet({"id": list(source), "fill": noise(len(source), 90_000)})), **pins)
    case.table("b", ("b.parquet", parquet({"ref": list(target), "fill": noise(len(target), 90_000)})))


def test_link_reads_only_key_and_condition_columns_of_a_file_above_the_old_limit(case):
    rows = 136
    big = parquet({"fill": noise(rows, 1 << 20), "id": [str(i) for i in range(rows)], "kind": ["person"] * rows,
                   "other": noise(rows, 1 << 16)}, row_group_size=34, compression="none")
    assert len(big) > 128 << 20
    case.table("a", ("big.parquet", big))
    case.table("b", ("b.parquet", parquet({"ref": ["7", "9"]})))
    case.source["when"] = {"field": "kind", "equals": "person"}
    result = case.run()
    assert result["links"][LINK] == {"sourceKeys": 136, "targetKeys": 2, "sharedKeys": 2,
                                     "sourceOverlap": 0.014706, "targetOverlap": 1.0,
                                     "maxSourceRowsPerKey": 1, "maxTargetRowsPerKey": 1}
    assert result["reads"]["files"] == 2 and result["reads"]["bytesFetched"] < 200_000
    meta = pq.read_metadata(pa.BufferReader(big))
    chunks = [meta.row_group(g).column(i) for g in range(4) for i in (1, 2)]
    small = pq.read_metadata(pa.BufferReader(case.data[BASE + "/b.parquet"])).row_group(0).column(0)
    assert result["reads"]["keyColumnBytes"] == sum(c.total_compressed_size for c in [*chunks, small])


def test_receipt_states_which_pins_were_compared(case):
    pair(case)
    result = case.run()
    assert "not a digest check" in result["integrity"]
    seen = result["pinnedObservations"]
    assert result["liveObservations"] == {} and seen.keys() == case.data.keys()
    for url, item in seen.items():
        assert item == {"etag": case.files.tag(case.data[url]), "byteSize": len(case.data[url]), "checked": ["byteSize"]}
    assert {r["if_match"] for r in case.files.requests if r["path"] == "/a.parquet" and r["method"] == "GET"} == {
        case.files.tag(case.data[BASE + "/a.parquet"])}
    assert len(case.files.connections) == 2  # One connection serves every range of a file.


def test_small_file_is_still_checked_against_its_digest(case):
    case.table("a", ("a.parquet", parquet({"id": ["1"]})))
    case.table("b", ("b.parquet", parquet({"ref": ["1"]})))
    assert case.run()["pinnedObservations"][BASE + "/a.parquet"]["checked"] == ["byteSize", "sha256"]
    case.data[BASE + "/a.parquet"] = parquet({"id": ["2"]})
    assert len(case.data[BASE + "/a.parquet"]) == case.nodes[0]["byteSize"]
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        case.run()


def test_catalog_footer_and_entity_tag_pins_are_enforced(case):
    pair(case)
    data = case.data[BASE + "/a.parquet"]
    size = int.from_bytes(data[-8:-4], "little")
    case.nodes[0].update(footerSha256=sha256(data[-8 - size:-8]).hexdigest(), etag=case.files.tag(data))
    assert case.run()["pinnedObservations"][BASE + "/a.parquet"]["checked"] == ["byteSize", "etag", "footerSha256"]
    case.nodes[0]["footerSha256"] = "0" * 64
    with pytest.raises(ValueError, match="footer digest mismatch"):
        case.run()
    case.nodes[0].update(etag='"older"')
    with pytest.raises(ValueError, match="ETag differs from pinned"):
        case.run()


def test_mutable_file_records_the_version_that_was_read(case):
    pair(case)
    url = BASE + "/a.parquet"
    for pin in ("sha256", "byteSize"):
        del case.nodes[0][pin]
    case.nodes[0].update(sourceMode="live_external", observedByteSize=1)
    result = case.run()
    assert result["liveObservations"] == {
        url: {"etag": case.files.tag(case.data[url]), "byteSize": len(case.data[url]), "checked": []}}
    assert url not in result["pinnedObservations"]


@pytest.mark.parametrize("honours_if_match", [True, False])
def test_file_replaced_during_the_read_fails(case, honours_if_match):
    pair(case)

    def replace(request, response):
        if key_read(request):
            response["headers"]["ETag"] = '"newer"'
            if honours_if_match:
                response.update(status=412, body=b"", headers={"Content-Length": "0"})
    case.files.alter = replace
    with pytest.raises(ValueError, match="ETag precondition failed" if honours_if_match else "ETag changed mid-read"):
        case.run()


def once(files, when, change):
    """Spoil the first matching response only."""
    hits = []

    def alter(request, response):
        if when(request) and not hits:
            hits.append(request)
            change(response)
    files.alter = alter
    return hits


def failure(response):
    response.update(status=503, body=b"", headers={"Content-Length": "0"})


def cut(response):
    response.update(body=response["body"][:-1], close=True)


def head(request):
    return request["path"] == "/a.parquet" and request["method"] == "HEAD"


def footer(request):
    return request["path"] == "/a.parquet" and request["method"] == "GET" and request["range"][0] > 10_000


@pytest.mark.parametrize(("when", "change"), [
    (head, failure), (footer, failure), (footer, cut), (key_read, failure), (key_read, cut)])
def test_interrupted_file_read_starts_again_once(case, when, change):
    pair(case)
    clean = case.run()
    case.files.requests.clear()
    assert clean["reads"]["repeatedFiles"] == 0
    hits = once(case.files, when, change)
    result = case.run()
    assert hits and result["reads"]["repeatedFiles"] == 1
    assert result["links"] == clean["links"] and result["pinnedObservations"] == clean["pinnedObservations"]
    assert result["reads"]["keyColumnBytes"] == clean["reads"]["keyColumnBytes"]  # One plan for each file.
    assert result["reads"]["requests"] == len(case.files.requests) > clean["reads"]["requests"]


def test_second_interruption_fails(case):
    pair(case)
    case.files.alter = lambda request, response: failure(response) if key_read(request) else None
    with pytest.raises(ValueError, match="HTTP 503"):
        case.run()
    assert sum(map(head, case.files.requests)) == 2


@pytest.mark.parametrize(("when", "change", "message"), [
    (head, lambda r: r["headers"].update({"Content-Length": "999"}), "pinned byteSize"),
    (head, lambda r: r.update(status=302, headers={"Location": "/b.parquet", "Content-Length": "0"}), "redirects"),
    (key_read, lambda r: r.update(status=302, headers={"Location": "/b", "Content-Length": "0"}, body=b""), "redirects"),
    (key_read, lambda r: r.update(status=412, headers={"Content-Length": "0"}, body=b""), "precondition failed"),
    (key_read, lambda r: r["headers"].update({"ETag": '"newer"'}), "ETag changed"),
    (key_read, lambda r: (r["headers"].update({"ETag": '"newer"'}), cut(r)), "ETag changed"),
    (key_read, lambda r: (r["headers"].update({"Content-Range": "bytes 4-9/10"}), cut(r)), "Content-Range"),
    (key_read, lambda r: r.update(status=404), "HTTP 404"),
])
def test_wrong_version_seen_once_is_not_read_again(case, when, change, message):
    """The next attempt would have passed, so only a refusal to repeat can explain the failure."""
    pair(case)
    hits = once(case.files, when, change)
    with pytest.raises(ValueError, match=message):
        case.run()
    assert hits and sum(map(head, case.files.requests)) == 1


@pytest.mark.parametrize("when", [footer, key_read])
def test_repeated_read_keeps_the_version_already_seen(case, when):
    """A live file has no pin, so only the first attempt knows which version the read began with."""
    pair(case)
    for pin in ("sha256", "byteSize"):
        del case.nodes[0][pin]
    case.nodes[0]["sourceMode"] = "live_external"
    url, newer = BASE + "/a.parquet", parquet({"id": ["2", "5"], "fill": noise(2, 90_000)})
    once(case.files, when, lambda response: (failure(response), case.data.update({url: newer})))
    with pytest.raises(ValueError, match="ETag differs"):
        case.run()


def test_file_that_one_catalog_calls_live_keeps_its_pins_and_its_final_recheck(case):
    pair(case)
    live = {k: v for k, v in case.nodes[0].items() if k not in ("sha256", "byteSize")}
    case.nodes[1] = {**live, "catalogId": "b", "sourceMode": "live_external"}
    case.target["fields"] = ["id"]
    for _ in range(2):  # In either order.
        result = case.run()
        assert result["liveObservations"][BASE + "/a.parquet"]["checked"] == ["byteSize"]
        assert result["pinnedObservations"] == {}
        case.nodes.reverse()


def test_chunked_range_leaves_nothing_for_the_next_response(case):
    """The end of a chunked body stays unread, so that connection cannot serve another range."""
    case.table("a", ("a.parquet", parquet({"id": [str(i) for i in range(40)], "fill": noise(40, 9_000)},
                                          row_group_size=10)))
    case.table("b", ("b.parquet", parquet({"ref": ["7"]})))
    case.files.alter = lambda request, response: response.update(chunked=True) if request["method"] == "GET" else None
    result = case.run()
    assert result["links"][LINK]["sourceKeys"] == 40 and result["reads"]["repeatedFiles"] == 0


def test_read_holds_one_row_group_of_ranges_at_most(case, monkeypatch):
    case.table("a", ("a.parquet", parquet({"id": noise(64, 8_192), "fill": noise(64, 90_000)}, row_group_size=4,
                                          use_dictionary=False, compression="none")))
    case.table("b", ("b.parquet", parquet({"ref": ["7"]})))
    readers, held = [], []
    original = type(case.files).ranges
    monkeypatch.setattr(type(case.files), "ranges",
                        lambda *args, **limits: readers.append(original(*args, **limits)) or readers[-1])
    case.files.alter = lambda request, response: held.append(
        sum(len(data) for reader in readers for *_, data in reader._spans)) if request["path"] == "/a.parquet" else None
    with pytest.raises(ValueError, match="Text and numeric|No matching"):
        case.run()
    assert len(held) >= 16 and max(held) < 3 * 65_536 < 64 * 8_192


def test_damaged_key_page_fails_its_checksum(case):
    """Same size, one consistent ETag and a readable page: only the page checksum shows the damage."""
    case.table("a", ("a.parquet", parquet({"id": ["needle-1", "needle-2"], "fill": noise(2, 90_000)},
                                          compression="none", use_dictionary=False, write_page_checksum=True)))
    case.table("b", ("b.parquet", parquet({"ref": ["needle-1", "needle-9"]})))
    assert case.run()["links"][LINK]["sharedKeys"] == 1
    url = BASE + "/a.parquet"
    at = case.data[url].index(b"\x08\0\0\0needle-2") + 11  # The plain value, not the statistics that repeat it.
    case.data[url] = case.data[url][:at] + b"9" + case.data[url][at + 1:]
    with pytest.raises(OSError, match="CRC checksum"):
        case.run()


def test_key_that_does_not_equal_itself_has_no_return_path(case):
    """DuckDB joins NaN to NaN, but such a key cannot lead back to the record that it came from."""
    case.table("a", ("a.parquet", parquet({"id": [float("nan")]})))
    case.table("b", ("b.parquet", parquet({"ref": [float("nan")]})))
    with pytest.raises(ValueError, match="No return path"):
        case.run()


@pytest.mark.parametrize(("change", "message"), [
    (lambda r: r.update(body=r["body"][:-1], close=True), "Truncated"),
    (lambda r: r.update(status=302, headers={"Location": "/b.parquet", "Content-Length": "0"}, body=b""), "redirects"),
    (lambda r: r["headers"].update({"Content-Range": "bytes 0-1/2"}), "Content-Range"),
    (lambda r: r["headers"].update({"ETag": 'W/"weak"'}), "ETag changed"),
    (lambda r: r.update(status=500), "HTTP 500"),
])
def test_bad_range_response_fails(case, change, message):
    pair(case)
    case.files.alter = lambda request, response: change(response) if key_read(request) else None
    with pytest.raises(ValueError, match=message):
        case.run()


@pytest.mark.parametrize(("change", "message"), [
    (lambda r: r.update(status=301, headers={"Location": "/b.parquet", "Content-Length": "0"}), "redirects"),
    (lambda r: r["headers"].update({"ETag": 'W/"weak"'}), "strong ETag"),
    (lambda r: r["headers"].pop("ETag"), "strong ETag"),
    (lambda r: r["headers"].update({"Content-Length": "999"}), "pinned byteSize"),
])
def test_file_without_the_pinned_size_and_a_strong_version_is_refused(case, change, message):
    pair(case)
    case.files.alter = lambda request, response: change(response) if request["method"] == "HEAD" else None
    with pytest.raises(ValueError, match=message):
        case.run()
    assert not case.files.ranges_of("a.parquet")


def test_connection_closed_while_idle_is_reopened_once(case):
    pair(case)
    dropped = Counter()

    def drop(request, response):
        # The server ends the connection without announcing it, as a proxy does after an idle period.
        if request["path"] == "/a.parquet" and request["method"] == "HEAD":
            dropped["head"] += 1
            response["close"] = True
    case.files.alter = drop
    assert case.run()["links"][LINK]["sharedKeys"] == 1
    assert dropped["head"] == 1 and len(case.files.connections) == 3


def test_unregistered_origin_and_missing_digest_are_refused_before_any_request(case):
    pair(case)
    case.nodes[1]["location"] = "https://elsewhere.example.org/b.parquet"
    with pytest.raises(ValueError, match="Unregistered Parquet origin"):
        case.run()
    case.nodes[1]["location"] = BASE + "/b.parquet"
    for pin in ("sha256", "byteSize"):  # Only a file declared live may lack either one.
        value = case.nodes[1].pop(pin)
        with pytest.raises(ValueError, match="Missing file digest or size"):
            case.run()
        case.nodes[1][pin] = value
    assert case.files.requests == []


def test_every_pin_that_any_catalog_gives_a_file_is_enforced(case):
    """Two catalogs can list one file, and only one of them may pin its footer or ETag."""
    pair(case)
    url, data = BASE + "/a.parquet", case.data[BASE + "/a.parquet"]
    size, tag = int.from_bytes(data[-8:-4], "little"), case.files.tag(data)
    case.nodes[1] = {**case.nodes[0], "catalogId": "b", "etag": tag.strip('"'),
                     "footerSha256": sha256(data[-8 - size:-8]).hexdigest()}
    case.target["fields"] = ["id"]
    assert case.run()["pinnedObservations"][url]["checked"] == ["byteSize", "etag", "footerSha256"]
    case.nodes[0]["etag"] = tag  # The same version, quoted.
    assert case.run()["links"][LINK]["sharedKeys"] == 2
    case.nodes[0]["etag"] = '"other"'
    with pytest.raises(ValueError, match="Inconsistent etag"):
        case.run()
    del case.nodes[0]["etag"]
    case.nodes[1]["footerSha256"] = "0" * 64
    with pytest.raises(ValueError, match="footer digest mismatch"):
        case.run()
    case.nodes[1].update(sha256="0" * 64)
    with pytest.raises(ValueError, match="Inconsistent sha256"):
        case.run()


def test_partition_column_found_only_in_the_path_needs_no_column_bytes(case):
    parts = [(f"year={y}/p.parquet", parquet({"name": names, "fill": noise(len(names), 90_000)}))
             for y, names in ((2020, ["x"]), (2021, ["x", "y", "y"]))]
    case.table("a", *parts, hive={"year": "BIGINT"})
    case.table("b", ("b.parquet", parquet({"ref": [2021, 2022]})))
    case.source["fields"] = ["year"]
    result = case.run()
    assert result["links"][LINK] == {"sourceKeys": 2, "targetKeys": 2, "sharedKeys": 1,
                                     "sourceOverlap": 0.5, "targetOverlap": 0.5,
                                     "maxSourceRowsPerKey": 3, "maxTargetRowsPerKey": 1}
    assert all(len(case.files.ranges_of(f"year={y}/p.parquet")) == 1 for y in (2020, 2021))  # The footer only.
    # A composite key can take one column from the path and another from the file.
    case.nodes.pop()
    case.table("b", ("b.parquet", parquet({"ref": [2021], "who": ["y"]})))
    case.source["fields"], case.target["fields"] = ["year", "name"], ["ref", "who"]
    assert case.run()["links"][LINK] == {"sourceKeys": 3, "targetKeys": 1, "sharedKeys": 1,
                                         "sourceOverlap": 0.333333, "targetOverlap": 1.0,
                                         "maxSourceRowsPerKey": 2, "maxTargetRowsPerKey": 1}


def test_missing_key_column_fails(case):
    pair(case)
    case.source["fields"] = ["absent"]
    with pytest.raises(ValueError, match=r"Missing key columns \['absent'\]"):
        case.run()


def test_link_with_no_shared_key_fails(case):
    pair(case, target=("3", "4"))
    with pytest.raises(ValueError, match="No matching records for " + LINK):
        case.run()


def test_text_and_numeric_keys_do_not_match_by_casting(case):
    case.table("a", ("a.parquet", parquet({"id": ["007", "8"]})))
    case.table("b", ("b.parquet", parquet({"ref": [7, 8]})))
    with pytest.raises(ValueError, match="Text and numeric keys"):
        case.run()
    # Integer widths are the same number. Text keeps its leading zero.
    case.nodes.clear()
    case.table("a", ("a.parquet", parquet({"id": pa.array([7, 8], pa.int32())})))
    case.table("b", ("b.parquet", parquet({"ref": pa.array([7, 9], pa.int64())})))
    assert case.run()["links"][LINK]["sharedKeys"] == 1
    case.nodes.clear()
    case.table("a", ("a.parquet", parquet({"id": ["007", "8"]})))
    case.table("b", ("b.parquet", parquet({"ref": ["7", "8"]})))
    assert case.run()["links"][LINK]["sharedKeys"] == 1


def test_counts_cover_joinable_rows_only(case):
    case.table("a", ("a.parquet", parquet({
        "id": ["p", "p", "q", None, "r", "s", "s", "s"], "n": [1, 1, 1, 1, None, 2, 3, 2],
        "kind": ["yes"] * 7 + ["no"]})))
    case.table("b", ("b.parquet", parquet({"ref": ["p", "p", "p", "q", "s", "z"], "m": [1, 1, 2, 9, 3, 1]})))
    case.source.update(fields=["id", "n"], when={"all": [{"field": "kind", "equals": "yes"}]})
    case.target["fields"] = ["ref", "m"]
    # Source keys: (p,1)x2 (q,1) (s,2) (s,3). Target keys: (p,1)x2 (p,2) (q,9) (s,3) (z,1).
    assert case.run()["links"][LINK] == {"sourceKeys": 4, "targetKeys": 5, "sharedKeys": 2,
                                         "sourceOverlap": 0.5, "targetOverlap": 0.4,
                                         "maxSourceRowsPerKey": 2, "maxTargetRowsPerKey": 2}


def test_key_column_budget_is_checked_from_the_footer(case, monkeypatch):
    pair(case)
    planned = case.run()["reads"]["keyColumnBytes"]
    for name, value, pattern in (
        ("_MAX_KEY_BYTES", planned - 1, r"budget"),
        ("_MAX_REQUESTS", 5, r"budget \(keyColumnBytes=\d+/\d+, plannedRequests=\d+/5\)"),
    ):
        with monkeypatch.context() as patch:
            case.files.requests.clear()
            patch.setattr(probe, name, value)
            with pytest.raises(ValueError, match=pattern):
                case.run()
    with monkeypatch.context() as patch:  # Two requests for each file are certain before any footer is read.
        case.files.requests.clear()
        patch.setattr(probe, "_MAX_REQUESTS", 3)
        with pytest.raises(ValueError, match=r"budget \(keyColumnBytes=0/\d+, plannedRequests=4/3\)"):
            case.run()
        assert case.files.requests == []


def test_physical_parquet_column_takes_precedence_over_hive_types(case):
    parts = [
        ("year=2020/p.parquet", parquet({"year": [1999, 1999], "name": ["x", "y"]})),
        ("year=2021/p.parquet", parquet({"year": [1998], "name": ["z"]})),
    ]
    case.table("a", *parts, hive={"year": "BIGINT"})
    case.table("b", ("b.parquet", parquet({"ref": [1999, 2020]})))
    case.source["fields"] = ["year"]
    result = case.run()
    # Physical column value 1999 must win over the Hive directory path value 2020.
    assert result["links"][LINK] == {
        "sourceKeys": 2,
        "targetKeys": 2,
        "sharedKeys": 1,
        "sourceOverlap": 0.5,
        "targetOverlap": 0.5,
        "maxSourceRowsPerKey": 2,
        "maxTargetRowsPerKey": 1,
    }


def test_composite_key_mixes_physical_override_and_virtual_hive_partition(case):
    parts = [
        ("year=2020/state=VA/p.parquet", parquet({"year": [1999, 1999], "v": [1, 2]})),
    ]
    case.table("a", *parts, hive={"year": "BIGINT", "state": "VARCHAR"})
    case.table("b", ("b.parquet", parquet({"y": [1999, 2020], "st": ["VA", "VA"]})))
    case.source["fields"] = ["year", "state"]
    case.target["fields"] = ["y", "st"]
    result = case.run()
    assert result["links"][LINK] == {
        "sourceKeys": 1,
        "targetKeys": 2,
        "sharedKeys": 1,
        "sourceOverlap": 1.0,
        "targetOverlap": 0.5,
        "maxSourceRowsPerKey": 2,
        "maxTargetRowsPerKey": 1,
    }


def test_undeclared_kv_directory_never_overwrites_physical_column_when_hive_types_present(case):
    parts = [
        ("year=2024/state=VA/p.parquet", parquet({"year": [2025, 2025], "v": [1, 2]})),
    ]
    case.table("a", *parts, hive={"state": "VARCHAR"})
    case.table("b", ("b.parquet", parquet({"y": [2025, 2024], "st": ["VA", "VA"]})))
    case.source["fields"] = ["year", "state"]
    case.target["fields"] = ["y", "st"]
    result = case.run()
    # DuckDB must see physical year=2025 alongside virtual state='VA', not path year=2024.
    assert result["links"][LINK] == {
        "sourceKeys": 1,
        "targetKeys": 2,
        "sharedKeys": 1,
        "sourceOverlap": 1.0,
        "targetOverlap": 0.5,
        "maxSourceRowsPerKey": 2,
        "maxTargetRowsPerKey": 1,
    }


def test_zero_byte_size_fails_closed_in_sources_and_pin_descriptor(case):
    from ddk.federation_probe import _file_pin_descriptor

    pair(case)
    case.nodes[0]["byteSize"] = 0
    with pytest.raises(ValueError, match="Missing file digest or size"):
        case.run()
    assert _file_pin_descriptor(
        {"location": BASE + "/a.parquet", "sha256": "a" * 64, "byteSize": 0},
        "location",
        set(),
    ) is None
    assert _file_pin_descriptor(
        {"location": BASE + "/a.parquet", "sha256": "a" * 64, "byteSize": -5},
        "location",
        set(),
    ) is None
