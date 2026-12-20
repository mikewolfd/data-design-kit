"""Declared joins over ordered Parquet members. No network or production records."""

from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk import indexed_view as view
from ddk.cli import main
from ddk.federation import build_federation
from ddk.indexed_join import read_pairs, resolve_joins
from ddk.platform import LocalFilesystemStorageAdapter
from ddk.publication import (
    ExternalParquetObjectSpec,
    ExternalTableSpec,
    RemoteDestination,
    build_external_generation_bundle,
)

BASE = "https://example.org/"
BIG = 9007199254740993
REL = "urn:test:order-items"


class Files:
    def __init__(self):
        self.data = {}
        self.calls = []
        self.tags = {}

    def head(self, url):
        return {"etag": self.tags.get(url, '"first"'), "size": len(self.data[url])}

    def open(self, source):
        url = source["location"]
        self.calls.append(url)
        stream = BytesIO(self.data[url])
        stream.status = 200
        stream.headers = {"ETag": self.head(url)["etag"]}
        return stream


@pytest.fixture
def split(tmp_path, monkeypatch):
    files = Files()
    monkeypatch.setattr(view, "PublicFiles", lambda: files)
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    tables = []
    for table, title in [("orders", "order"), ("items", "item")]:
        members = []
        for part in range(2):
            # The region is virtual. Each partition contains one matching row,
            # a row filtered on its own side and one distinct, adjacent integer.
            rows = pa.table(
                {
                    "id": [BIG, BIG, BIG - 1, None],
                    "active": [True, False, True, True],
                    "label": [title + str(part), "inactive", "neighbor", "null"],
                    "extra": ["omit"] * 4,
                }
            )
            raw = pa.BufferOutputStream()
            pq.write_table(rows, raw)
            data = raw.getvalue().to_pybytes()
            path = f"sales/{table}/region=01/shard={part}/file-{part}.parquet"
            files.data[BASE + path] = data
            store.put_bytes(path, data)
            members.append(
                ExternalParquetObjectSpec(
                    table_name=table,
                    remote_key=path,
                    sha256=sha256(data).hexdigest(),
                    size=len(data),
                    rows=4,
                    partition_values={"region": "01", "shard": str(part)},
                    output_name=f"{table}_{part}",
                )
            )
        types = dict(
            region="string", shard="string", id="integer", active="boolean", label="string", extra="string"
        )
        contract = {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "status": "active",
            "id": "urn:test:" + table,
            "name": table,
            "version": "1.0.0",
            "schema": [
                {
                    "name": table,
                    "physicalName": table,
                    "physicalType": "table",
                    "properties": [
                        {"name": col, "logicalType": kind, "required": col != "id"}
                        for col, kind in types.items()
                    ],
                }
            ],
        }
        tables.append(
            ExternalTableSpec(
                table_name=table,
                contract=contract,
                members=tuple(members),
                partition_keys=("region", "shard"),
            )
        )
    peer = tmp_path / "sales"
    bundle = build_external_generation_bundle(
        tables=tables,
        destination=RemoteDestination(
            owned_prefix="s3://bucket/sales",
            release_prefix="sales/releases",
            pointer_key="sales/current.json",
            properties={"public_base_url": BASE.rstrip("/")},
        ),
        catalog_id="urn:test:sales",
        output_dir=peer,
        storage=store,
    )
    endpoint = dict(
        catalog="sales", fields=["region", "id"], select=["label"], when={"field": "active", "equals": True}
    )
    profile = {
        "id": BASE + "federation/",
        "title": "Sales",
        "catalogs": {
            "sales": {
                "id": "urn:test:sales",
                "title": "Sales",
                "lockSha256": bundle.lock_sha256,
                "url": BASE + "sales/catalog.ddk.json",
                "current": BASE + "sales/current.json",
            }
        },
        "relationships": [
            {
                "id": REL,
                "source": dict(endpoint, dataset="orders"),
                "target": dict(endpoint, dataset="items"),
            }
        ],
    }
    return profile, {"sales": peer}, files


def test_cli_builds_declared_indexes_and_pages_pairs(split, tmp_path, capsys, monkeypatch):
    profile, peers, files = split
    assert "current.json" in build_federation(profile, peers)
    assert files.calls == []
    monkeypatch.setattr(view, "_GROUP", 3)
    path = tmp_path / "profile.json"
    path.write_text(json.dumps(profile))
    args = [
        "indexed-read",
        str(path),
        "--peer-catalog",
        "sales=" + str(peers["sales"]),
        "--output",
        str(tmp_path / "indexes"),
    ]
    assert main(args + ["--all"]) == 0
    (first,) = json.loads(capsys.readouterr().out)
    # Two keys. For each, two source rows by two target rows.
    assert first["rebuilt"] and first["counts"]["pairs"] == 8
    assert first["counts"]["source_skipped_null"] == 2
    assert first["counts"]["target_filtered"] == 2
    assert len(files.calls) == len(set(files.calls)) == 4
    doc = json.loads((Path(first["output"]) / "current.json").read_text())
    assert doc["index"]["rows"] == 8
    assert len(doc["index"]["ends"]) == 3
    args += ["--relationship", REL, "--values", json.dumps(["01", BIG]), "--limit", "3"]
    assert main(args) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["total"] == 4 and result["nextOffset"] == 3
    assert not result["rebuilt"] and len(files.calls) == 4
    assert main(args + ["--offset", "3", "--version", result["version"]]) == 0
    tail = json.loads(capsys.readouterr().out)
    assert tail["nextOffset"] is None
    pairs = result["rows"] + tail["rows"]
    assert [(p["source"]["member"], p["target"]["member"]) for p in pairs] == [
        (0, 0),
        (0, 1),
        (1, 0),
        (1, 1),
    ]
    for pair in pairs:
        for side, title in (("source", "order"), ("target", "item")):
            item = pair[side]
            assert item["row"] == 0
            assert item["record"] == dict(
                region="01", id=BIG, active=True, label=title + str(item["member"])
            )
    assert read_pairs(first["output"], doc, ["1", BIG])["rows"] == []
    with pytest.raises(ValueError, match="integer"):
        read_pairs(first["output"], doc, ["01", str(BIG)])


def test_modified_member_or_projection_never_reuses_old_result(split, tmp_path):
    profile, peers, files = split
    (join,) = resolve_joins(profile, peers, REL)
    dest = tmp_path / join.name
    doc, _ = view.prepare_index(profile, peers, join, dest)
    profile["relationships"][0]["target"]["select"] = ["extra"]
    (changed,) = resolve_joins(profile, peers, REL)
    url = files.calls[-1]
    data = files.data[url]
    files.data[url] = bytes(len(data))
    with pytest.raises(ValueError, match="digest"):
        view.prepare_index(profile, peers, changed, dest)
    assert view._manifest(dest) == doc and not list(dest.glob(".ddk-index-*"))
    files.data[url] = data
    new, rebuilt = view.prepare_index(profile, peers, changed, dest)
    assert rebuilt
    with pytest.raises(ValueError, match="Index changed"):
        read_pairs(dest, new, ["01", BIG], offset=1, version=doc["version"])
    assert read_pairs(dest, new, ["01", BIG])["rows"][0]["target"]["record"]["extra"] == "omit"


def test_every_live_member_is_pinned_and_null_policies_are_distinct(split, tmp_path):
    profile, peers, files = split
    (join,) = resolve_joins(profile, peers, REL)
    for src in join.sources.values():
        for part in src["members"]:
            del part["sha256"]
    join.join["nulls"] = "match"
    dest = tmp_path / join.name
    doc, _ = view.prepare_index(profile, peers, join, dest)
    assert read_pairs(dest, doc, ["01", None])["total"] == 4
    files.tags[files.calls[-1]] = '"same-size-new-tag"'
    updated, rebuilt = view.prepare_index(profile, peers, join, dest)
    assert rebuilt and updated["version"] != doc["version"]
    join.join["nulls"] = "reject"
    with pytest.raises(ValueError, match="Null key"):
        join.validate(["01", None])
    with pytest.raises(ValueError, match="Null key"):
        view.prepare_index(profile, peers, join, dest)
    assert view._manifest(dest) == updated


def test_rejects_undeclared_fields_before_reading(split):
    profile, peers, files = split
    profile["relationships"][0]["target"]["select"] = ["hidden"]
    with pytest.raises(ValueError, match="undisclosed"):
        resolve_joins(profile, peers, REL)
    assert files.calls == []


def test_timestamp_equality_is_exact_across_zones_and_units(tmp_path):
    from ddk.indexed_join import _key, _records

    endpoint = dict(fields=["k"], columns={"k": "timestamp"})

    def key(ticks, unit, zone):
        path = tmp_path / "part.parquet"
        pq.write_table(pa.table({"k": pa.array([ticks], type=pa.timestamp(unit, tz=zone))}), path)
        ((_, _, row),) = _records([(0, path, {})], endpoint["columns"])
        return _key([row["k"]], endpoint, "skip")

    expected = key(-1, "us", "UTC")
    assert key(-1000, "ns", "America/New_York") == expected
    assert key(-999, "ns", "UTC") != expected
    assert _key(["1969-12-31T18:59:59.999999000-05:00"], endpoint, "skip") == expected
