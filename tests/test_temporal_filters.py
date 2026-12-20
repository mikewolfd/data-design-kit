"""The reader compares the date and timestamp values it returns, exactly and in UTC."""

from datetime import date, datetime, timezone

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


@pytest.fixture
def server(tmp_path):
    table = pa.table({
        "row": ["0", "1", "2", "3"],
        "number": ["a", "a", "b", None],
        "day": pa.array([date(2026, 3, 9), date(1969, 12, 30), date(2026, 3, 10), None]),
        "ms": pa.array([AT * 10**3 + 123, -1, 0, None], pa.timestamp("ms", ZONE)),
        "us": pa.array([AT * 10**6 + 123_456, -1, 0, None], pa.timestamp("us")),
        "ns": pa.array([AT * 10**9 + 123_456_000, -1000, 0, None], pa.timestamp("ns", "UTC")),
    })
    path = tmp_path / "observations.parquet"
    pq.write_table(table, path, row_group_size=1)  # Every filter also has to prune by statistics.
    catalog = public_catalog(parquet=path)
    assembly = catalog["extensions"][ASSEMBLY]
    types = {"day": "date", "ms": "timestamp", "us": "timestamp", "ns": "timestamp"}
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
        "source": {"dataset": "observations", "paths": [[{"field": source}]]},
        "target": {"dataset": "observations", "paths": [[{"field": target}]]},
    } for name, source, target in (("finer", "us", "ns"), ("coarser", "us", "ms"), ("day", "day", "day"))]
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
    ("us", "gt", "2023-11-14T22:13:20.1234559Z", "0"),
    ("us", "gte", "2023-11-14T22:13:20.1234561Z", ""),
    ("us", "lt", "1969-12-31T23:59:59.9999991Z", "1"),
    ("us", "in", ["2023-11-14T22:13:20.1234561Z"], ""),
    ("ns", "eq", "1969-12-31T23:59:59.999999000Z", "1"),
    ("ns", "eq", "1969-12-31T23:59:59.999999001Z", ""),
    ("ns", "in", [stamp("s", 0), None], "23"),
])
def test_filters_compare_exact_dates_and_timestamps(server, column, op, value, expected):
    page = server.call_tool("catalog_read", {
        "dataset": "observations", "columns": ["row"], "filters": [{"column": column, "op": op, "value": value}],
    })
    assert "".join(row["row"] for row in page["rows"]) == expected


@pytest.mark.parametrize("column", ["day", "us"])
def test_an_unreadable_date_or_timestamp_is_refused(server, column):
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
    for name, expected in (("finer", ["0", "1", "2", ""]), ("coarser", ["", "", "2", ""]), ("day", ["0", "1", "2", ""])):
        for row, match in zip(rows, expected, strict=True):
            result = server.call_tool("catalog_row_action", {
                "action": "follow_relationship", "relationshipId": "urn:test:rel:" + name, "row": row,
            })
            assert "".join(r["row"] for r in result["rows"]) == match
