"""Serve the hard-case catalog with rows, on this computer only.

With a command, runs it with the settings that make the viewer read this catalog. Without one, prints
those settings as a line of JSON and waits for standard input to close.
Real rows come from examples/hard-cases/rows. Every other table is made up here and its title says so.
"""

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import copytree
from threading import Thread
from urllib.parse import unquote

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from ddk.catalog import build_catalog

HARD_CASES = Path(__file__).resolve().parents[2] / "examples/hard-cases"
NS = "urn:example:hard-cases"
WORDS = "The river gauge stopped reporting after the storm and nobody wrote down why. "


def real_rows(name: str) -> pa.Table:
    """An unchanged excerpt, except that empty text in a declared number column is a missing number."""
    source = json.loads((HARD_CASES / "rows" / f"{name}.json").read_text())
    contract = json.loads((HARD_CASES / "datasets" / f"{name}.odcs.json").read_text())
    declared = {p["name"]: p["logicalType"] for p in contract["schema"][0].get("properties", [])}
    columns = {}
    for at, column in enumerate(source["columns"]):
        values = [row[at] for row in source["rows"]]
        if declared.get(column) == "integer":
            values = [None if value in ("", None) else int(value) for value in values]
        elif declared.get(column) == "date":
            values = [date.fromisoformat(value) for value in values]
        elif any(isinstance(value, float) for value in values):
            values = [None if value is None else float(value) for value in values]
        columns[column] = pa.array(values)
    return pa.table(columns)


def blanks() -> pa.Table:
    said = [None, "", " ", "\t", "\u200b", "N/A", "null", "NULL", "-", "0", "none", "Known"]
    n = 60
    return pa.table({
        "id": range(n),
        "note": [said[i % len(said)] for i in range(n)],
        "never filled in": pa.nulls(n, pa.string()),
        "always the same": ["same"] * n,
        "mostly missing amount": pa.array([i * 1.5 if i % 10 == 0 else None for i in range(n)]),
        "answer": [(True, False, None)[i % 3] for i in range(n)],
        "tags": pa.array([(None, [], [None], [""], ["a", None])[i % 5] for i in range(n)], pa.list_(pa.string())),
    })


def long_text(size: int, rows: int) -> pa.Table:
    return pa.table({
        "title": [f"Report {i}: " + WORDS * 8 for i in range(rows)],
        "body": [(WORDS * (size // len(WORDS) + 1))[:size] for _ in range(rows)],
        "one long word": ["x" * 5_000 for _ in range(rows)],
        "lines": ["\n".join(f"line {n}" for n in range(200)) for _ in range(rows)],
        "amount": [i * 3 for i in range(rows)],
    })


def odd_dates() -> pa.Table:
    n = 60
    days = [date(2024, 1, 1) + timedelta(days=9 * i) for i in range(n)]
    days[7], days[20], days[41] = date(9999, 12, 31), date(1900, 1, 1), date(1, 1, 1)
    text = ["0000-00-00", "2026-02-30", "12/31/99", "31/12/1999", "Feb 2026", "2026", "2026-W03", "-0044-03-15",
            "20260105", "2026-01-05T24:00:00", "2026-01-05T10:00:00-05:00", "Jan 5th", "", None, "TBD"]
    return pa.table({
        "event": [f"Event {i}" for i in range(n)],
        "day": days,
        "date as typed": [text[i % len(text)] for i in range(n)],
        "logged at": pa.array([datetime(2026, 3, 8, tzinfo=UTC) + timedelta(hours=i) for i in range(n)],
                              pa.timestamp("ns", "America/New_York")),
        "seconds since 1970": [1_700_000_000 + i * 86_400 for i in range(n)],
        "visitors": [(i * 37) % 101 for i in range(n)],
    })


def odd_numbers() -> pa.Table:
    n = 60
    size = [float(i % 13) for i in range(n)]
    size[3:7] = [-0.0, 1e308, 5e-324, None]
    return pa.table({
        "reading": [f"Reading {i}" for i in range(n)],
        "size": pa.array(size, pa.float64()),
        "outlier": [10**12 if i == 30 else i for i in range(n)],
        "exact integer": pa.array([2**63 - 1 - i for i in range(n)], pa.int64()),
        "largest unsigned": pa.array([2**64 - 1 - i for i in range(n)], pa.uint64()),
        "exact decimal": pa.array([Decimal(f"{12345678901234567890 + i}.123456789012345678") for i in range(n)],
                                  pa.decimal128(38, 18)),
        "number as text": [("1,234.50", "(500)", "$1.2M", "12%", "1e5", "007")[i % 6] for i in range(n)],
    })


def not_numbers() -> pa.Table:
    return pa.table({"reading": [f"Reading {i}" for i in range(30)],
                     "size": [math.nan, math.inf, -math.inf] + [float(i) for i in range(27)]})


def odd_text() -> pa.Table:
    said = [
        "<script>document.title = 'broken'</script>", "<img src=x onerror=\"document.title='broken'\">",
        "&lt;b&gt; &amp;amp;", "=HYPERLINK(\"https://example.invalid\")", "مرحبا بالعالم", "\u202egnp.exe",
        "e\u0301 and é", "👩‍👩‍👧‍👦 family", "Z" + "\u0300\u0301\u0302\u0303\u0304" * 20, "tab\there", "bell\x07 null\x00 end",
        "Same name", "Same name", "same name", "same name ", "00042", "constructor", "__proto__",
    ]
    links = ["javascript:document.title='broken'", "https://example.invalid/" + "a" * 3_000,
             "https://example.invalid/a b", "HTTPS://EXAMPLE.INVALID/", "//example.invalid"]
    n = len(said) * 3
    return pa.table({
        "name": [said[i % len(said)] for i in range(n)],
        "Name": [str(i) for i in range(n)],
        "link": [links[i % len(links)] for i in range(n)],
        "__proto__": ["own column"] * n,
        "constructor": [i % 4 for i in range(n)],
        "<b>bold</b>": ["a", "b"] * (n // 2),
        "a.b": [i / 7 for i in range(n)],
        "A column name that " + "goes on " * 25 + "and ends": ["short"] * n,
    })


def nested() -> pa.Table:
    deep: object = "bottom"
    kind = pa.string()
    for _ in range(8):
        deep, kind = {"in": deep}, pa.struct([("in", kind)])
    n = 30
    return pa.table({
        "id": range(n),
        "people": pa.array([[{"name": f"Person {p}", "age": None if p % 3 else p} for p in range(i * 20)]
                            for i in range(n)], pa.list_(pa.struct([("name", pa.string()), ("age", pa.int64())]))),
        "eight levels": pa.array([deep] * n, kind),
        "bytes": pa.array([bytes(range(i, i + 40)) for i in range(n)], pa.binary()),
    })


def raw_values() -> pa.Table:
    """What a computer writes and a person has to read: long codes, long decimals, and JSON kept as text."""
    n = 60
    code = [sha256(str(i).encode()).hexdigest() for i in range(n)]
    office = [{"name": f"Office {i % 7}", "address": {"city": "Boston", "state": "MA"}, "open": i % 2 == 0} for i in range(n)]
    return pa.table({
        "record_id": code,
        "source_uuid": [f"{c[:8]}-{c[8:12]}-{c[12:16]}-{c[16:20]}-{c[20:32]}" for c in code],
        "docket": [f"EPA-HQ-OAR-2021-{i:04}-00000000001234" for i in range(n)],
        "average_cost": [1000 / 7 * (i + 1) for i in range(n)],
        "error_rate": [0.00123456 * (i + 1) for i in range(n)],
        "latitude": [38.8894840000003 + i / 1000 for i in range(n)],
        "office": [json.dumps(item) for item in office],
        "staff": [json.dumps([{"name": f"Person {p}", "grade": p} for p in range(i % 4)]) for i in range(n)],
    })


def wide() -> pa.Table:
    return pa.table({f"measure_{c:03}": [None if (r + c) % 4 else r * c for r in range(120)] for c in range(500)})


def many(rows: int) -> pa.Table:
    """`rare` appears early and again in the last row, so only a search of the whole table finds both."""
    at = pa.array(range(rows), pa.int64())
    kinds = pa.array(["open", "closed", "waiting"]).take(pc.subtract(at, pc.multiply(pc.divide(at, 3), 3)))
    rare = pc.or_(pc.equal(at, 40), pc.equal(at, rows - 1))
    return pa.table({
        "row_id": at,
        "status": pc.if_else(rare, "rare", kinds),
        "day": pc.add(pa.scalar(datetime(1990, 1, 1), pa.timestamp("s")),
                      pc.multiply(pc.divide(at, 300), 86_400).cast(pa.duration("s"))),
        "amount": pc.divide(pc.multiply(at, 7919).cast(pa.float64()), 1000.0),
        "label": pc.binary_join_element_wise("Record", at.cast(pa.string()), " "),
    })


def made_up(rows: int) -> dict[str, tuple[str, str, pa.Table]]:
    return {
        "made-up-blanks": ("blank values", "one record with a different kind of blank", blanks()),
        "made-up-long-text": ("long text", "one report with 40,000 characters of text", long_text(40_000, 120)),
        "made-up-huge-text": ("huge text", "one report with 3 million characters of text", long_text(3_000_000, 6)),
        "made-up-odd-dates": ("odd dates", "one event, some with impossible or placeholder dates", odd_dates()),
        "made-up-odd-numbers": ("odd numbers", "one reading, some too large to draw or to hold exactly", odd_numbers()),
        "made-up-not-a-number": ("not a number", "one reading, three of them NaN or infinite", not_numbers()),
        "made-up-odd-text": ("odd text", "one name that could break a page or change its layout", odd_text()),
        "made-up-nested": ("nested values", "one record that holds lists and groups", nested()),
        "made-up-raw-values": ("raw values", "one record with long codes, long decimals and JSON", raw_values()),
        "made-up-500-columns": ("500 columns", "one set of measures, mostly blank", wide()),
        "made-up-same-rows": ("identical rows", "one copy of the same record", pa.table({"a": ["same"] * 100, "b": [1] * 100})),
        "made-up-one-row": ("one row", "the only record", pa.table({"name": ["Only one"], "amount": [5]})),
        "made-up-no-rows": ("no rows", "nothing, because the table is empty", blanks().slice(0, 0)),
        "made-up-missing-file": ("missing file", "unknown, because the file is gone", one := pa.table({"name": ["x"]})),
        "made-up-damaged-file": ("damaged file", "unknown, because the file is cut short", one),
        "made-up-many-rows": ("millions of rows", "one record", many(rows)),
    }


def missing_records() -> dict:
    """What a publisher would write down about gaps. Each count was worked out by hand from `blanks`."""
    seen = {"observationTime": "2026-12-03T00:00:00Z"}

    def gap(alias: str, period: str, reason: str, expected: int | None, observed: int, **more: object) -> dict:
        return {"sourceId": f"{NS}:source:{alias}", "editionOrPeriod": period, "reason": reason, "units": "records",
                "expectedCount": expected, "observedCount": observed, "expectationSource": "Made-up list of what should be here",
                "scope": {"dataset": alias}, "isValidEmpty": False, "isDenominatorUnknown": False, **seen, **more}

    def filled(name: str, placed: int, **why: int) -> dict:
        return {"fieldName": name, "totalRows": 60, "placedRows": placed, "unplacedRows": 60 - placed, **why}

    fields = [
        filled("id", 60), filled("note", 50, nullValueCount=5, emptyTextCount=5),
        filled("never filled in", 0, nullValueCount=60), filled("always the same", 60),
        filled("mostly missing amount", 6, nullValueCount=54), filled("answer", 40, nullValueCount=20),
    ]
    return {
        "urn:ddk:source-gaps": [
            gap("made-up-blanks", "2025", "incomplete_acquisition", 100, 60),
            gap("made-up-blanks", "2024", "valid_empty", 0, 0, isValidEmpty=True),
            gap("made-up-blanks", "Before 2024", "not_selected", None, 0, isDenominatorUnknown=True),
            gap("made-up-many-rows", "2024", "not_requested", 12, 0),
        ],
        "urn:ddk:availability": {
            f"{NS}:version:made-up-blanks": {
                "sourceVersion": f"{NS}:version:made-up-blanks", "totalRows": 60, **seen,
                "fieldAvailability": {field["fieldName"]: field for field in fields},
            },
        },
    }


def declared(name: str, kind: pa.DataType) -> dict:
    out = {"name": name, "physicalType": str(kind)}
    if pa.types.is_list(kind):
        return {"name": name, "logicalType": "array", "items": declared("item", kind.value_type)}
    if pa.types.is_struct(kind):
        return {"name": name, "logicalType": "object", "properties": [declared(f.name, f.type) for f in kind]}
    logical = (
        "integer" if pa.types.is_integer(kind) else "boolean" if pa.types.is_boolean(kind)
        else "number" if pa.types.is_floating(kind) or pa.types.is_decimal(kind)
        else "date" if pa.types.is_date(kind) else "timestamp" if pa.types.is_timestamp(kind) else "string"
    )
    return {**out, "logicalType": logical}


def paths(field: dict, at: tuple = ()) -> list[list[dict]]:
    here = (*at, {"field": field["name"]}) if "name" in field else at
    found = [list(here)]
    for child in field.get("properties", []):
        found += paths(child, here)
    if "items" in field:
        inner = {k: v for k, v in field["items"].items() if k != "name"}
        found += paths(inner, (*here, {"each": True}))
    return found


def build(root: Path, base: str, rows: int) -> str:
    """Write the catalog and its Parquet files under `root`, and return the lock digest."""
    source = copytree(HARD_CASES, root / "source")
    project = json.loads((source / "project.ddk.json").read_text())
    policy = json.loads((source / "disclosure.json").read_text())
    tables = {name: real_rows(name) for name in ("budget", "birdstrikes", "earthquakes")}
    # The publisher lists no columns for this file. The viewer needs their names before it may show rows.
    quakes = source / "datasets/earthquakes.odcs.json"
    before = quakes.read_bytes()
    contract = json.loads(before)
    contract["schema"][0]["properties"] = [declared(field.name, field.type) for field in tables["earthquakes"].schema]
    quakes.write_text(json.dumps(contract))
    pins = [sha256(data).hexdigest() for data in (before, quakes.read_bytes())]
    project = json.loads(json.dumps(project).replace(*pins))
    policy["definitionFields"][f"{NS}:dataset:earthquakes"] = [[]] + [[{"field": name}] for name in tables["earthquakes"].column_names]
    for alias, (title, row, table) in made_up(rows).items():
        tables[alias] = table
        contract = {
            "apiVersion": "v3.2.0", "kind": "DataContract", "id": f"{NS}:contract:{alias}", "version": "1.0.0",
            "status": "active", "name": f"Made-up: {title}",
            "schema": [{
                "name": alias, "logicalType": "object", "businessName": f"Made-up: {title}",
                "description": "Made-up rows for testing pages. They describe nothing real.",
                "dataGranularityDescription": f"Each row is {row}.",
                "properties": [declared(field.name, field.type) for field in table.schema],
            }],
        }
        (source / "datasets" / f"{alias}.odcs.json").write_text(json.dumps(contract))
        project["artifacts"][alias] = {
            "kind": "dataset", "path": f"datasets/{alias}.odcs.json", "object": alias,
            "catalogId": f"{NS}:dataset:{alias}", "role": "application", "origin": "rule",
        }
        policy["aliases"].append(alias)
        policy["identifiers"] += [f"{NS}:dataset:{alias}", f"{NS}:contract:{alias}"]
        policy["definitionFields"][f"{NS}:dataset:{alias}"] = [[]] + [
            path for field in contract["schema"][0]["properties"] for path in paths(field)
        ]

    (root / "data").mkdir()
    record = {"uri": f"{NS}:rows"}
    versions, representations = [], []
    for alias, table in tables.items():
        file = root / "data" / f"{alias}.parquet"
        pq.write_table(table, file, row_group_size=100_000)
        version, location = f"{NS}:version:{alias}", f"{base}/data/{alias}.parquet"
        reference = {"scheme": f"{NS}:sha256", "authority": NS, "value": sha256(file.read_bytes()).hexdigest()}
        versions.append({"id": version, "dataset": alias, "reference": reference, "retention": "present",
                         "scope": "The rows served for testing", "record": record, "sources": []})
        representations.append({
            "id": f"{version}:parquet", "version": version, "kind": "file", "availability": "available",
            "mediaType": "application/vnd.apache.parquet", "location": location, "record": record,
            "byteSize": file.stat().st_size, "rowCount": table.num_rows,
        })
        policy["identifiers"] += [version, f"{version}:parquet", reference["scheme"], NS]
        policy.setdefault("locations", []).append(location)
        policy.setdefault("nativeReferences", []).append(version)
    policy["evidence"] = [record["uri"]]
    policy["identifiers"] = sorted(set(policy["identifiers"]))
    (root / "data/made-up-missing-file.parquet").unlink()
    damaged = root / "data/made-up-damaged-file.parquet"
    damaged.write_bytes(damaged.read_bytes()[:-40])

    records = missing_records()
    project["extensions"].update(records)
    policy["projectExtensions"][0]["extensions"] += records
    (source / "project.ddk.json").write_text(json.dumps(project))
    metadata = source / "metadata.json"
    metadata.write_text(json.dumps({"illustrative": True, "versions": versions, "representations": representations}))
    (source / "disclosure.json").write_text(json.dumps(policy))
    report = build_catalog(source / "project.ddk.json", output=root / "catalog", metadata=metadata,
                           metadata_adapter="example", disclosure_policy=source / "disclosure.json")
    if report["decision"] != "passed":
        raise SystemExit(json.dumps([c for c in report["checks"] if c["status"] != "passed"], indent=1))
    return sha256((root / "catalog/catalog.lock.json").read_bytes()).hexdigest()


class Files(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    root: Path

    def log_message(self, format: str, *args: object) -> None:
        pass

    def do_HEAD(self) -> None:
        self.answer(body=False)

    def do_GET(self) -> None:
        self.answer(body=True)

    def answer(self, body: bool) -> None:
        path = (self.root / unquote(self.path).lstrip("/")).resolve()
        if not path.is_relative_to(self.root) or not path.is_file():
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        size = path.stat().st_size
        start, end, asked = 0, size - 1, self.headers.get("Range")
        if asked:
            first, last = asked.removeprefix("bytes=").split("-")
            start, end = (int(first), min(int(last or end), end)) if first else (max(0, size - int(last)), end)
        self.send_response(206 if asked else 200)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("ETag", f'"{size}"')
        self.send_header("Content-Length", str(end - start + 1))
        if asked:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if body:
            with path.open("rb") as file:
                file.seek(start)
                self.wfile.write(file.read(end - start + 1))


def main() -> None:
    options = argparse.ArgumentParser(description=__doc__)
    options.add_argument("--rows", type=int, default=3_000_000, help="rows in the table with millions of rows")
    options.add_argument("command", nargs=argparse.REMAINDER, help="a viewer to start, such as: node dist/server/entry.mjs")
    chosen = options.parse_args()
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder).resolve()
        server = ThreadingHTTPServer(("127.0.0.1", 0), type("Served", (Files,), {"root": root}))
        base = f"http://127.0.0.1:{server.server_port}"
        lock = build(root, base, chosen.rows)
        Thread(target=server.serve_forever, daemon=True).start()
        registration = {
            "id": "hard-rows", "catalogId": f"{NS}:catalog", "prefix": "catalog", "lockSha256": lock,
            "publicBaseUrl": base, "navigationLabel": "Hard-case examples with rows",
            "allowInsecureRemoteHttp": True,
        }
        settings = {"DDK_PLATFORM": "cloudflare", "DDK_CATALOG_REGISTRATIONS": json.dumps([registration])}
        if chosen.command:
            subprocess.run(chosen.command, env={**os.environ, **settings}, check=False)
        else:
            print(json.dumps(settings), flush=True)
            sys.stdin.read()
        server.shutdown()


if __name__ == "__main__":
    main()
