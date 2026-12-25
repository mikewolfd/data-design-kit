"""Independent FCC examples with real Parquet and a replaceable public file transport."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
from io import BytesIO
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk import indexed_view as view
from ddk.cli import main
from ddk.combined_view import CombinedView, combined_view

PROFILE = json.loads((Path(__file__).parents[1] / "deploy/spicygov/federation.json").read_bytes())
fcc = combined_view(PROFILE, "fcc-filings")


def parquet(**columns):
    out = pa.BufferOutputStream()
    pq.write_table(pa.table(columns), out)
    return out.getvalue().to_pybytes()


def submission(ids, **columns):
    return parquet(id_submission=ids, date_received=["2026-07-31T00:00:00.000Z"] * len(ids),
                   submission_type=["COMMENT"] * len(ids), **columns)


class Files:
    etag = '"a"'
    opened = 0

    def __init__(self):
        self.data = {
            "spicygov/fcc-proceedings": parquet(name=["00-1", "00-2"], id_proceeding=["9", "9"]),
            "spicyregs/fcc-proceedings": parquet(name=["00-1", "00-2"], id_proceeding=["9", "8"]),
            "spicygov/fcc-filings": submission(["010", "009", "002"], proceedings=[
                [{"name": "00-1", "id_proceeding": "9"}, {"name": "00-1", "id_proceeding": "09"},
                 {"name": "00-2", "id_proceeding": None}],
                [{"name": "00-1", "id_proceeding": "9"}],
                [],
            ]),
            "spicyregs/fcc-filings": submission(["010", "011", "009", "999"], proceeding_names_json=[
                '["00-1", "00-2"]', '["00-1","00-1"]', '["00-2"]', '["01-1"]',
            ]),
        }

    def sources(self, *_):
        return {k: {"location": k, **({"sha256": hashlib.sha256(v).hexdigest()}
                                       if k.startswith("spicygov/") else {})} for k, v in self.data.items()}

    def head(self, url):
        return dict(etag=self.etag, size=len(self.data[url]))

    def open(self, source):
        self.opened += 1
        body = BytesIO(self.data[source["location"]])
        body.status = 200
        body.headers = {"ETag": self.etag}
        return body


@pytest.fixture
def files(monkeypatch):
    files = Files()
    monkeypatch.setattr(view, "_sources", files.sources)
    monkeypatch.setattr(view, "PublicFiles", lambda: files)
    return files


def build(folder):
    return view.prepare_index({}, {}, fcc, folder)


def test_membership_keeps_disputes_and_counts_repeats(tmp_path, files, monkeypatch):
    monkeypatch.setattr(view, "_GROUP", 2)
    doc, rebuilt = build(tmp_path)
    assert rebuilt and doc["index"]["rows"] == 6
    assert doc["index"]["counts"]["spicygov_unlinked"] == 1
    assert doc["index"]["counts"]["shared_pairs"] == 2
    page = view.read_index(tmp_path, doc, "00-1", limit=1)
    assert page["total"] == 3 and page["nextOffset"] == 1
    first, = page["rows"]
    assert first["id_submission"] == "009" and first["spicyregs_row"] is None
    assert first["note"] == "Sources list different proceedings"
    tail = view.read_index(tmp_path, doc, "00-1", offset=1, limit=100, version=page["version"])
    assert tail["nextOffset"] is None
    both, regs = tail["rows"]
    assert (both["id_submission"], both["spicygov_row"], both["spicyregs_row"]) == ("010", 0, 0)
    assert json.loads(both["inline_ids_json"]) == ["9", "09"]
    assert both["spicygov_occurrences"] == 2 and "IDs differ" in both["note"]
    assert regs["id_submission"] == "011" and regs["spicyregs_occurrences"] == 2
    other = view.read_index(tmp_path, doc, "00-2")["rows"]
    assert [r["id_submission"] for r in other] == ["009", "010"]
    assert other[0]["spicygov_row"] is None and other[0]["spicyregs_row"] == 2
    assert "Directories disagree" in other[1]["note"]
    assert "Missing" in view.read_index(tmp_path, doc, "01-1")["rows"][0]["note"]
    assert view.read_index(tmp_path, doc, "0-1")["total"] == 0
    with pytest.raises(ValueError, match="outside"):
        view.read_index(tmp_path, doc, "00-1", offset=3, version=page["version"])


def test_cli_builds_once_and_rejects_old_pages(tmp_path, files, capsys):
    path = tmp_path / "profile.json"
    path.write_text(json.dumps(PROFILE))
    args = ["indexed-read", str(path), "--view", "fcc-filings", "--peer-catalog", "sample=.",
            "--output", str(tmp_path / "index"), "--key", "00-1", "--limit", "1"]
    assert main(args) == 0
    first = json.loads(capsys.readouterr().out)
    assert first["rebuilt"] and first["total"] == 3
    tail = args + ["--offset", "1", "--version", first["version"]]
    assert main(tail) == 0
    assert not json.loads(capsys.readouterr().out)["rebuilt"] and files.opened == 4
    files.etag = '"b"'
    assert main(tail) != 0
    assert "Index changed" in capsys.readouterr().out
    assert files.opened == 8


def test_two_builders_share_one_completed_index(tmp_path, files):
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(build, [tmp_path, tmp_path]))
    assert sorted(rebuilt for _, rebuilt in results) == [False, True]
    assert results[0][0] == results[1][0] and files.opened == 4


def test_movement_or_interruption_preserves_previous_selection(tmp_path, files, monkeypatch):
    doc, _ = build(tmp_path)
    files.etag = '"b"'
    original = files.open
    def change(source):
        files.etag = '"c"'
        return original(source)
    with monkeypatch.context() as patch:
        patch.setattr(files, "open", change)
        with pytest.raises(ValueError, match="version changed"):
            build(tmp_path)
    def interrupt(*args):
        raise OSError("interrupted")
    monkeypatch.setattr(view, "write_json_atomic", interrupt)
    with pytest.raises(OSError, match="interrupted"):
        build(tmp_path)
    assert view._manifest(tmp_path) == doc
    assert view.read_index(tmp_path, doc, "00-1")["total"] == 3


def test_bad_cache_cannot_masquerade_as_no_results(tmp_path, files):
    doc, _ = build(tmp_path)
    path = tmp_path / (doc["index"]["sha256"] + ".parquet")
    path.write_bytes(b"truncated")
    with pytest.raises(ValueError, match="size changed"):
        build(tmp_path)
    doc["index"]["ranges"].clear()
    (tmp_path / "current.json").write_text(json.dumps(doc))
    with pytest.raises(ValueError, match="Invalid index manifest"):
        build(tmp_path)


@pytest.mark.parametrize("bad", ["[", "null", '[""]', '[1]', '{"name":"00-1"}'])
def test_malformed_names_stop_the_build(tmp_path, files, bad):
    files.data["spicyregs/fcc-filings"] = submission(["1"], proceeding_names_json=[bad])
    with pytest.raises(ValueError):
        build(tmp_path)
    assert not (tmp_path / "current.json").exists()


def test_ambiguous_filings_and_unpinned_versions_are_refused(tmp_path, files):
    files.data["spicyregs/fcc-filings"] = submission(["1", "1"], proceeding_names_json=["[]", "[]"])
    with pytest.raises(ValueError, match="Duplicate"):
        build(tmp_path)
    files.etag = 'W/"old"'
    with pytest.raises(ValueError, match="strong file version"):
        build(tmp_path)
    with pytest.raises(ValueError, match="digest"):
        view._capture(files, {"location": "spicygov/fcc-filings", "sha256": "0" * 64}, tmp_path / "bad")


def test_impossible_calendar_date_is_refused(tmp_path, files):
    files.data["spicyregs/fcc-filings"] = parquet(
        id_submission=["1"], date_received=["2026-02-30T00:00:00.000Z"],
        submission_type=["COMMENT"], proceeding_names_json=['["00-1"]'])
    with pytest.raises(ValueError, match="Invalid date_received"):
        build(tmp_path)


def test_cache_without_block_digests_is_rebuilt(tmp_path, files):
    doc, _ = build(tmp_path)
    old = dict(doc["index"])
    old.pop("blocks")
    previous = dict(doc, index=old, version=hashlib.sha256(view._bytes(old)).hexdigest())
    (tmp_path / "current.json").write_text(json.dumps(previous))
    assert build(tmp_path) == (doc, True)
    assert build(tmp_path) == (doc, False)


def test_filing_locations_are_local_to_each_partition(tmp_path, files, monkeypatch):
    sources = {}
    for name, data in list(files.data.items()):
        table = pq.read_table(pa.BufferReader(data))
        parts = []
        for i, rows in enumerate((table.slice(0, 1), table.slice(1))):
            url = f"{name}/part-{i}"
            raw = pa.BufferOutputStream()
            pq.write_table(rows, raw)
            files.data[url] = raw.getvalue().to_pybytes()
            parts.append(files.sources()[url])
        sources[name] = dict(members=parts)
    monkeypatch.setattr(view, "_sources", lambda *_: sources)
    doc, _ = build(tmp_path)
    assert doc["index"]["rows"] == 6 and files.opened == 8
    rows = view.read_index(tmp_path, doc, "00-1")["rows"]
    assert [(r["id_submission"], r["spicygov_member"], r["spicygov_row"],
             r["spicyregs_member"], r["spicyregs_row"]) for r in rows] == [
        ("009", 1, 0, None, None), ("010", 0, 0, 0, 0), ("011", None, None, 1, 0),
    ]
