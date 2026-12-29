"""Exact literal and physical expectations, independent of the declaration mapper."""
from copy import deepcopy
from decimal import Decimal, localcontext

import pytest

from ddk.arrow_mapping import DECLARATION_PROFILE, EXACT_PROFILE, MappingUnavailable, map_declaration, pyarrow_schema
from ddk.arrow_observation import MANAGED_SCHEMA_V3
from ddk.docspec_job_evidence import JobEvidenceError, interpret_output_schema

pa = pytest.importorskip("pyarrow")


def decimal(physical="decimal128(38,18)", **extra):
    return {"name": "amount", "logicalType": "number", "physicalType": physical, **extra}


def binary(physical="fixed[4]", **extra):
    return {"name": "digest", "logicalType": "string", "physicalType": physical,
            "logicalTypeOptions": {"format": "binary"}, **extra}


def dataset(*fields):
    return {"name": "exact", "logicalType": "object", "properties": list(fields)}


def observe(schema, declaration):
    return interpret_output_schema(schema.serialize().to_pybytes(), declaration, profile=MANAGED_SCHEMA_V3)


def test_exact_decimal_and_binary_nested_parquet_round_trip(tmp_path):
    import pyarrow.parquet as pq
    declaration = dataset(decimal(required=True), binary(),
        {"name": "repeated", "logicalType": "array", "items": {
            "logicalType": "object", "properties": [decimal("decimal128(38,2)"), binary("binary")]}})
    original = deepcopy(declaration)
    mapping = map_declaration(declaration, profile=EXACT_PROFILE)
    rows = [{"amount": Decimal("12345678901234567890.123456789012345678"), "digest": b"\x00\xffAB",
             "repeated": [{"amount": Decimal("9007199254740993.01"), "digest": b""},
                          {"amount": Decimal("9007199254740993.01"), "digest": b""}, None]},
            {"amount": Decimal("-0.000000000000000001"), "digest": None, "repeated": []}]
    expected = pa.schema([pa.field("amount", pa.decimal128(38, 18), nullable=False), pa.field("digest", pa.binary(4)),
                          pa.field("repeated", pa.list_(pa.field("element", pa.struct([
                              pa.field("amount", pa.decimal128(38, 2)), pa.field("digest", pa.binary())]))))])
    with localcontext() as context:
        context.prec = 6  # Fixture conversion must not depend on ambient decimal arithmetic.
        actual = pa.Table.from_pylist(mapping.rows(rows), schema=pyarrow_schema(mapping.schema, pa))
    assert actual.schema == expected
    assert actual.to_pylist() == rows
    path = tmp_path / "exact.parquet"
    pq.write_table(actual, path)
    retained = pq.read_table(path)
    assert retained.schema == expected and retained.to_pylist() == rows
    result = observe(retained.schema, declaration)
    assert (result.status, result.obligations) == ("passed", ())
    assert declaration == original


@pytest.mark.parametrize("value", [Decimal("1.001"), Decimal("1000"), 1000, 1.25, "1.25", True,
                                   Decimal("NaN"), Decimal("Infinity"), Decimal("-0"), Decimal("1e1000000")])
def test_decimal_rounding_overflow_and_implicit_coercions_refuse(value):
    mapping = map_declaration(dataset(decimal("decimal128(5,2)")), profile=EXACT_PROFILE)
    with pytest.raises(MappingUnavailable):
        mapping.rows([{"amount": value}])


@pytest.mark.parametrize("physical,dtype", [("decimal128(38,2)", pa.decimal128(38,2)),
    ("decimal128(38,6)", pa.decimal128(38,6)), ("decimal128(38,9)", pa.decimal128(38,9)),
    ("decimal128(38,12)", pa.decimal128(38,12)), ("decimal128(38,18)", pa.decimal128(38,18)),
    ("decimal256(76,0)", pa.decimal256(76,0))])
def test_actual_declared_precisions_and_scales_are_not_float_defaults(physical, dtype):
    declaration = dataset(decimal(physical))
    mapping = map_declaration(declaration, profile=EXACT_PROFILE)
    assert pyarrow_schema(mapping.schema, pa) == pa.schema([pa.field("amount", dtype)])
    assert observe(pa.schema([pa.field("amount", dtype)]), declaration).status == "passed"
    for wrong in (pa.float64(), pa.decimal128(20,0), pa.string()):
        assert observe(pa.schema([pa.field("amount", wrong)]), declaration).status == "failed"


@pytest.mark.parametrize("physical,dtype,value", [("binary", pa.binary(), b""),
    ("large_binary", pa.large_binary(), b"\x00\xff"), ("fixed[4]", pa.binary(4), b"\x00\xffAB")])
def test_binary_bytes_are_exact_without_text_encoding(physical, dtype, value):
    declaration = dataset(binary(physical))
    mapping = map_declaration(declaration, profile=EXACT_PROFILE)
    assert pyarrow_schema(mapping.schema, pa) == pa.schema([pa.field("digest", dtype)])
    assert mapping.rows([{"digest": value}]) == [{"digest": value}]
    assert observe(pa.schema([pa.field("digest", dtype)]), declaration).status == "passed"
    assert observe(pa.schema([pa.field("digest", pa.string())]), declaration).status == "failed"
    for wrong in ("AP9BQg==", "00ff4142", bytearray(value), 1):
        with pytest.raises(MappingUnavailable):
            mapping.rows([{"digest": wrong}])


def test_fixed_width_and_decimal_scale_changes_fail():
    declaration = dataset(decimal("decimal128(20,2)"), binary("fixed[4]"))
    for fields in [(pa.decimal128(20,3), pa.binary(4)), (pa.decimal128(21,2), pa.binary(4)),
                   (pa.decimal128(20,2), pa.binary(8)), (pa.decimal128(20,2), pa.binary())]:
        assert observe(pa.schema([pa.field("amount", fields[0]), pa.field("digest", fields[1])]), declaration).status == "failed"
    with pytest.raises(MappingUnavailable):
        map_declaration(dataset(binary()), profile=EXACT_PROFILE).rows([{"digest": b"abc"}])


@pytest.mark.parametrize("prop", [decimal("DECIMAL(38,2)"), decimal("decimal128(39,2)"),
    decimal("decimal128(10,11)"), decimal("decimal128(10,-1)"), decimal("decimal128(010,2)"),
    decimal("decimal128(10,2)", logicalTypeOptions={"format":"f64"}),
    binary("fixed[0]"), binary("fixed[65537]"), binary("fixed[04]"),
    {"name":"digest", "logicalType":"string", "logicalTypeOptions":{"format":"binary"}},
    {"name":"digest", "logicalType":"string", "physicalType":"binary", "logicalTypeOptions":{"format":"byte"}}])
def test_ambiguous_or_unsupported_physical_meaning_stays_unknown(prop):
    mapping = map_declaration(dataset(prop), profile=EXACT_PROFILE)
    with pytest.raises(MappingUnavailable):
        mapping.require_physical()


def test_version_two_and_default_do_not_gain_new_mapping():
    for field in (decimal(), binary()):
        with pytest.raises(MappingUnavailable):
            map_declaration(dataset(field), profile=DECLARATION_PROFILE).require_physical()
    value = dataset(decimal(logicalTypeOptions={"minimum": 10}), binary(required=True))
    result = observe(pa.schema([pa.field("amount", pa.decimal128(38,18)), pa.field("digest", pa.binary(4))]), value)
    assert result.status == "passed"
    assert {row["facet"] for row in result.obligations} == {"logicalTypeOptions/minimum", "required"}


@pytest.mark.parametrize("profile", [{}, [], True, "unregistered"])
def test_malformed_profile_refuses_through_the_supported_error(profile):
    with pytest.raises(MappingUnavailable):
        map_declaration(dataset(decimal()), profile=profile)
    with pytest.raises(JobEvidenceError, match="profile"):
        interpret_output_schema(pa.schema([pa.field("amount", pa.decimal128(38,18))]).serialize().to_pybytes(),
                                dataset(decimal()), profile=profile)


def test_exact_large_offsets_and_null_survive_nested_parquet(tmp_path):
    import pyarrow.parquet as pq
    from ddk.adapters.native_intake import fixture_files

    declaration = dataset(
        {"name": "notes", "logicalType": "array", "physicalType": "large_list",
         "items": {"logicalType": "object", "properties": [
             {"name": "text", "logicalType": "string", "physicalType": "large_string", "required": True},
             {"name": "blank", "physicalType": "null"}]}})
    rows = [{"notes": [{"text": "café", "blank": None}, None]}, {"notes": []}, {"notes": None}]
    expected_item = pa.field("element", pa.struct([
        pa.field("text", pa.large_string(), nullable=False), pa.field("blank", pa.null())]))
    expected = pa.schema([("notes", pa.large_list(expected_item))])
    result = fixture_files({"mappingProfile": EXACT_PROFILE,
                            "inputs": {"records": {"dataset": declaration, "rows": rows}}}, tmp_path)
    table = pq.read_table(tmp_path / "records.parquet")
    assert result["dataValidation"] == "not_run"
    assert table.schema == expected and table.to_pylist() == rows
    observed = observe(expected, declaration)
    assert (observed.status, observed.obligations) == ("passed", ())
    assert observed.fields[-1]["logicalPath"] == [{"field": "notes"}, {"each": True}, {"field": "blank"}]
    for wrong in (pa.list_(expected_item), pa.large_list(pa.field("item", expected_item.type)),
                  pa.large_list(pa.field("element", pa.struct([("text", pa.string()), ("blank", pa.null())])))):
        assert observe(pa.schema([("notes", wrong)]), declaration).status == "failed"
    with pytest.raises(MappingUnavailable):
        map_declaration(declaration, profile=DECLARATION_PROFILE).require_physical()


@pytest.mark.parametrize("prop,value", [
    ({"physicalType": "null"}, 0),
    ({"logicalType": "string", "physicalType": "large_string"}, b"bytes"),
    ({"logicalType": "array", "physicalType": "large_list", "items": {"logicalType": "boolean"}}, "[]"),
])
def test_exact_fixtures_refuse_wrong_literal_types(prop, value):
    mapping = map_declaration(dataset({"name": "value", **prop}), profile=EXACT_PROFILE)
    mapping.require_physical()
    with pytest.raises(ValueError) as caught:
        mapping.rows([{"value": value}])
    assert caught.value.code == "DATA-FIXTURE-INVALID"


@pytest.mark.parametrize("unit,fraction", [("s", ""), ("ms", ".999"), ("us", ".999999"), ("ns", ".999999999")])
def test_explicit_timestamp_units_preserve_pre_epoch_values_and_utc(unit, fraction, tmp_path):
    import pyarrow.parquet as pq
    from ddk.adapters.native_intake import fixture_files

    fmt = "yyyy-MM-dd HH:mm:ss" + (("." + "S" * (len(fraction) - 1)) if fraction else "") + "XXX"
    declaration = dataset({"name": "at", "logicalType": "timestamp", "physicalType": f"timestamp[{unit}]",
                           "logicalTypeOptions": {"format": fmt, "timezone": True, "defaultTimezone": "UTC"}})
    rows = [{"at": f"1969-12-31 23:59:59{fraction}Z"}]
    mapping = map_declaration(declaration, profile=EXACT_PROFILE)
    assert mapping.rows(rows) == [{"at": -1}]
    expected = pa.schema([("at", pa.timestamp(unit, "UTC"))])
    assert pyarrow_schema(mapping.schema, pa) == expected
    assert observe(expected, declaration).status == "passed"
    assert observe(pa.schema([("at", pa.timestamp(unit))]), declaration).status == "failed"
    other = "ms" if unit == "s" else "s"
    assert observe(pa.schema([("at", pa.timestamp(other, "UTC"))]), declaration).status == "failed"
    request = {"mappingProfile": EXACT_PROFILE, "inputs": {"events": {"dataset": declaration, "rows": rows}}}
    if unit == "s":
        with pytest.raises(MappingUnavailable, match=r"at.*Parquet.*timestamp\[ms\]") as caught:
            fixture_files(request, tmp_path)
        assert caught.value.code == "DATA-ARROW-UNSUPPORTED"
        assert not (tmp_path / "events.parquet").exists()
    else:
        fixture_files(request, tmp_path)
        table = pq.read_table(tmp_path / "events.parquet")
        assert table.schema == expected and table["at"].cast(pa.int64()).to_pylist() == [-1]


@pytest.mark.parametrize("prop,fix", [
    ({"logicalType": "timestamp", "physicalType": "Timestamp",
      "logicalTypeOptions": {"format": "yyyy-MM-dd HH:mm:ss", "timezone": False}}, "omit physicalType"),
    ({"logicalType": "time", "physicalType": "Time64",
      "logicalTypeOptions": {"format": "HH:mm:ss", "timezone": False}}, "omit physicalType"),
    ({"logicalType": "array", "physicalType": "List", "items": {"logicalType": "string"}}, "omit physicalType"),
    ({"logicalType": "object", "physicalType": "Struct",
      "properties": [{"name": "code", "logicalType": "boolean"}]}, "omit physicalType"),
    ({"logicalType": "timestamp", "physicalType": "timestamp[ms]",
      "logicalTypeOptions": {"format": "yyyy-MM-dd HH:mm:ss.SSSSSS", "timezone": False}}, "timestamp[us]"),
    ({"physicalType": "null", "required": True}, "required"),
    ({"logicalType": "string", "physicalType": "null"}, "logicalType"),
    ({"logicalType": "string", "physicalType": "LargeUtf8"}, "large_string"),
    ({"logicalType": "array", "physicalType": "LargeList", "items": {"logicalType": "string"}}, "large_list"),
])
def test_unsupported_physical_type_names_the_nested_field_and_remedy(prop, fix):
    declaration = dataset({"name": "events", "logicalType": "array", "items": {
        "logicalType": "object", "properties": [{"name": "detail", **prop}]}})
    mapping = map_declaration(declaration, profile=EXACT_PROFILE)
    problem, = [entry for entry in mapping.coverage if entry["facet"] == "physicalType"]
    assert problem["path"] == [{"field": "events"}, {"each": True}, {"field": "detail"}]
    assert (problem["status"], problem["value"]) == ("unsupported", prop["physicalType"])
    with pytest.raises(MappingUnavailable) as caught:
        mapping.rows([])
    assert caught.value.code == "DATA-ARROW-UNSUPPORTED"
    assert all(part in str(caught.value) for part in ("events", "detail", "physicalType", fix))
    result = observe(pa.schema([]), declaration)
    assert result.status == "unknown" and problem["reason"] in result.reasons
    assert all(part in problem["reason"] for part in ("events", "detail", "physicalType", fix))


def test_exact_temporal_defaults_stay_explicit_and_do_not_guess_zones():
    fields = [{"name": "at", "logicalType": "timestamp",
               "logicalTypeOptions": {"format": "yyyy-MM-dd HH:mm:ss.SSS", "timezone": False}},
              {"name": "clock", "logicalType": "time",
               "logicalTypeOptions": {"format": "HH:mm:ss.SSSSSSSSS", "timezone": False}}]
    expected = pa.schema([("at", pa.timestamp("us")), ("clock", pa.time64("ns"))])
    assert observe(expected, dataset(*fields)).status == "passed"
    missing_zone = {"name": "at", "logicalType": "timestamp", "physicalType": "timestamp[ms]",
                    "logicalTypeOptions": {"format": "yyyy-MM-dd HH:mm:ss.SSS"}}
    result = observe(pa.schema([("at", pa.timestamp("ms"))]), dataset(missing_zone))
    assert result.status == "unknown" and any("at" in msg and "timezone" in msg for msg in result.reasons)


@pytest.mark.parametrize("extra", [{"properties": [{"name": "code", "logicalType": "string"}]},
                                    {"items": {"logicalType": "boolean"}}])
def test_null_does_not_erase_declared_children(extra):
    declaration = dataset({"name": "blank", "physicalType": "null", **extra})
    with pytest.raises(MappingUnavailable, match="blank.*physicalType") as caught:
        map_declaration(declaration, profile=EXACT_PROFILE).require_physical()
    assert caught.value.code == "DATA-ARROW-UNSUPPORTED"
    assert observe(pa.schema([("blank", pa.null())]), declaration).status == "unknown"


def test_null_is_a_physical_spelling_only():
    with pytest.raises(MappingUnavailable, match="blank.*logicalType.*physicalType 'null'") as caught:
        map_declaration(dataset({"name": "blank", "logicalType": "null"}), profile=EXACT_PROFILE)
    assert caught.value.code == "DATA-ARROW-UNSUPPORTED"
