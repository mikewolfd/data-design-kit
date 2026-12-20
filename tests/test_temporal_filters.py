"""The reader compares the dates, timestamps and decimals it returns, exactly and in UTC."""

from datetime import date, datetime, timezone
from decimal import Decimal

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.catalog_access import CatalogError
from round_four_fixture import ASSEMBLY, public_catalog, write_catalog

AT = 1_700_000_000  # 2023-11-14T22:13:20Z
ZONE = "America/New_York"


def day(days):
    return {"type": "date", "days": {"$number": str(days)}}


def stamp(unit, ticks):
    return {"type": "timestamp", "unit": unit, "value": {"$number": str(ticks)}}


@pytest.fixture(params=[1, 4])
def server(request, tmp_path):
    table = pa.table({
        "row": ["0", "1", "2", "3"],
        "number": ["a", "a", "b", None],
        "day": pa.array([date(2026, 3, 9), date(1969, 12, 30), date(2026, 3, 10), None]),
        "ms": pa.array([AT * 10**3 + 123, -1, 0, None], pa.timestamp("ms", ZONE)),
        "us": pa.array([AT * 10**6 + 123_456, -1, 0, None], pa.timestamp("us")),
        "ns": pa.array([AT * 10**9 + 123_456_000, -1000, 0, None], pa.timestamp("ns", "UTC")),
        "amount": pa.array([Decimal("35327941.68"), Decimal("-1.51"), Decimal("-1.50"), None], pa.decimal128(10, 2)),
        "seq": [1, 2, 2, 2],
    })
    path = tmp_path / "observations.parquet"
    # Alone in its row group, a row is also pruned by statistics. Together, only the filter can tell rows apart.
    pq.write_table(table, path, row_group_size=request.param)
    catalog = public_catalog(parquet=path)
    assembly = catalog["extensions"][ASSEMBLY]
    types = {"day": "date", "ms": "timestamp", "us": "timestamp", "ns": "timestamp", "amount": "number", "seq": "integer"}
    assembly["datasetDefinitions"]["observations"]["properties"] = [
        {"name": name, "logicalType": types.get(name, "string")} for name in table.column_names
    ]
    assembly["disclosedDefinitionPaths"]["observations"] = [[{"field": name}] for name in table.column_names]
    catalog["identities"] = [{
        "dataset": "observations", "kind": "key", "scope": "dataset_version", "meaning": "One observation",
        "fields": [{"path": [{"field": name}], "virtual": False, "physicalType": types.get(name, "string")}
                   for name in ("number", "day", "us")],
    }]
    catalog["relationships"] = [{
        "id": "urn:test:rel:" + name, "match": "equal", "cardinality": "unknown", "scope": "same_release",
        "resolution": "unresolved_allowed", "nulls": "skip", "meaning": "Same time",
        "source": {"dataset": "observations", "paths": [[{"field": source}]], **when},
        "target": {"dataset": "observations", "paths": [[{"field": target}]], **when},
    } for name, source, target, when in (
        ("finer", "us", "ns", {}), ("coarser", "us", "ms", {}), ("day", "day", "day", {}),
        ("amount", "amount", "amount", {}),
        ("when", "number", "number", {"when": {"all": [
            {"field": "day", "equals": "1969-12-30"}, {"field": "us", "equals": "1969-12-31T23:59:59.999999Z"},
            {"field": "seq", "equals": 2},
        ]}}),
    )]
    return write_catalog(tmp_path / "bundle", catalog, permitted_roots=(tmp_path,))


@pytest.mark.parametrize(("column", "op", "value", "expected"), [
    ("day", "eq", day(20521), "0"),
    ("day", "eq", "2026-03-09", "0"),
    ("day", "lte", day(-2), "1"),
    ("day", "in", [day(-2), "2026-03-10"], "12"),
    ("ms", "eq", stamp("ns", AT * 10**9 + 123_000_000), "0"),
    ("ms", "eq", stamp("us", AT * 10**6 + 123_456), ""),
    ("ms", "ne", stamp("us", AT * 10**6 + 123_456), "0123"),
    ("us", "eq", stamp("us", -1), "1"),
    ("us", "eq", datetime(2023, 11, 14, 22, 13, 20, 123456, timezone.utc), "0"),
    ("us", "eq", "2023-11-14T17:13:20.123456-05:00", "0"),
    ("us", "eq", "2023-11-14 22:13:20.123456", "0"),
    ("us", "eq", "2023-11-14T22:13:20.1234561Z", ""),
    ("us", "eq", "2023-11-14T22:13:20,123456", "0"),
    ("us", "gt", "2023-11-14T22:13:20.1234559Z", "0"),
    ("us", "gte", "2023-11-14T22:13:20.1234561Z", ""),
    ("us", "lt", "1969-12-31T23:59:59.9999991Z", "1"),
    ("us", "in", ["2023-11-14T22:13:20.1234561Z"], ""),
    ("ns", "eq", "1969-12-31T23:59:59.999999000Z", "1"),
    ("ns", "eq", "1969-12-31T23:59:59.999999001Z", ""),
    ("ns", "in", [stamp("s", 0), None], "23"),
    ("amount", "eq", {"$number": "35327941.6800"}, "0"),
    ("amount", "eq", {"$number": "-1.505"}, ""),
    ("amount", "ne", "-1.505", "0123"),
    ("amount", "gt", "35327941.675", "0"),
    ("amount", "gte", "35327941.685", ""),
    ("amount", "lt", "-1.505", "1"),
    ("amount", "lte", "-1.515", ""),
    ("amount", "gte", "-1.505", "02"),
    ("amount", "in", ["-1.505", "-1.51"], "1"),
    ("amount", "in", ["-1.505"], ""),
])
def test_filters_compare_exact_values(server, column, op, value, expected):
    page = server.call_tool("catalog_read", {
        "dataset": "observations", "columns": ["row"], "filters": [{"column": column, "op": op, "value": value}],
    })
    assert "".join(row["row"] for row in page["rows"]) == expected


@pytest.mark.parametrize("column", ["day", "us", "amount"])
def test_an_unreadable_value_is_refused(server, column):
    for value in ("soon", {"type": "date", "days": {"$number": "9" * 12}}, stamp("weeks", 1)):
        with pytest.raises(CatalogError) as error:
            server.call_tool("catalog_read", {
                "dataset": "observations", "filters": [{"column": column, "op": "eq", "value": value}],
            })
        assert error.value.code == "CATALOG-INVALID-FILTER"


def test_a_client_can_look_up_and_follow_a_row_with_the_values_it_was_given(server):
    rows = server.call_tool("catalog_read", {"dataset": "observations"})["exactRows"]
    found = server.call_tool("catalog_row_action", {"dataset": "observations", "action": "inspect_row", "row": rows[1]})
    assert found["actionStatus"] == "singular" and found["exactRows"] == [rows[1]]
    for name, expected in (("finer", ["0", "1", "2", ""]), ("coarser", ["", "", "2", ""]), ("day", ["0", "1", "2", ""]),
                           ("amount", ["0", "1", "2", ""]), ("when", ["", "1", "", ""])):
        for row, match in zip(rows, expected, strict=True):
            result = server.call_tool("catalog_row_action", {
                "action": "follow_relationship", "relationshipId": "urn:test:rel:" + name, "row": row,
            })
            assert "".join(r["row"] for r in result["rows"]) == match


def test_same_value_and_empty_fraction_timestamp_guards():
    from ddk.catalog_access import _same_value, _timestamp_ticks

    assert _same_value(date(2026, 3, 9), "not-a-date") is False
    assert _same_value(datetime(2026, 3, 9, tzinfo=timezone.utc), "not-a-timestamp") is False
    assert _same_value({"$number": "not-a-number"}, Decimal("1.5")) is False
    assert _same_value({"$number": "NaN"}, Decimal("1.5")) is False

    for bad_ts in (
        "2024-01-01T00:00:00.",
        "2024-01-01T00:00:00.Z",
        "2024-01-01T00:00:00,",
        "2024-01-01T00:00:00.123.456Z",
        "2024-01-01T00:00:00,123,456Z",
        "2026-03-09T17:00:00[America/New_York]",
    ):
        with pytest.raises(CatalogError) as exc:
            _timestamp_ticks(bad_ts, "us")
        assert exc.value.code == "CATALOG-INVALID-FILTER"

    expected_utc = _timestamp_ticks("2026-03-09T21:00:00Z", "us")
    assert _timestamp_ticks("2026-03-09T17:00:00-04:00[America/New_York]", "us") == expected_utc
    assert _timestamp_ticks("2026-03-09T17:00:00-04:00 [America/New_York]", "us") == expected_utc


def test_row_group_pruner_preserves_nulls_for_in_filters(tmp_path):
    import hashlib
    from ddk.catalog_access import serve_catalog_read

    table = pa.table(
        {
            "row": ["0", "1", "2", "3", "4"],
            "grp": pa.array([1, 2, None, 10, 20], pa.int64()),
        }
    )
    path = tmp_path / "null_in.parquet"
    # Row group 0 has [1, 2, None] (mixed non-null + NULL); row group 1 has [10, 20] (no NULLs).
    pq.write_table(table, path, row_group_size=3)
    catalog = public_catalog(parquet=path)
    assembly = catalog["extensions"][ASSEMBLY]
    assembly["datasetDefinitions"]["observations"]["properties"] = [
        {"name": "row", "logicalType": "string"},
        {"name": "grp", "logicalType": "integer"},
    ]
    assembly["disclosedDefinitionPaths"]["observations"] = [[{"field": "row"}], [{"field": "grp"}]]
    catalog["identities"] = []
    catalog["relationships"] = []
    bundle_dir = tmp_path / "bundle"
    server = write_catalog(bundle_dir, catalog, permitted_roots=(tmp_path,))
    lock_sha256 = hashlib.sha256((bundle_dir / "catalog.lock.json").read_bytes()).hexdigest()

    for vals in ([None], [999, None]):
        page = server.call_tool("catalog_read", {
            "dataset": "observations",
            "columns": ["row"],
            "filters": [{"column": "grp", "op": "in", "value": vals}],
        })
        assert [row["row"] for row in page["rows"]] == ["2"]

    only_non_null = serve_catalog_read(
        bundle_dir,
        expected_lock_sha256=lock_sha256,
        dataset_id=catalog["datasets"][0]["id"],
        version_id=catalog["versions"][0]["id"],
        representation_id=catalog["representations"][0]["id"],
        permitted_roots=(tmp_path,),
        columns=["row"],
        filters=[{"column": "grp", "op": "in", "value": [None]}],
    )
    assert [row["row"] for row in only_non_null["rows"]] == ["2"]
    assert only_non_null["telemetry"]["rowGroupsPruned"] == 1
    assert only_non_null["telemetry"]["rowGroupsScanned"] == 1
