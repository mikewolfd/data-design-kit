"""Apache Iceberg v2 Avro OCF manifests, Parquet footer leaf-ID stats, and name mappings.

Pure-Python, deterministic Iceberg v2 Avro Object Container File (OCF) encoder/decoder,
zero-copy Parquet footer statistics reader keyed by Iceberg leaf field IDs, and
``schema.name-mapping.default`` builder/validator for zero-copy Parquet tables.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import struct
from typing import Any, Literal

from .catalog_access import CatalogError
from .documents import json_dumps

AVRO_CONTENT_TYPE = "application/avro"
_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_EPOCH_DATE = date(1970, 1, 1)
_EPOCH_DT = datetime(1970, 1, 1, tzinfo=UTC)
_INT32_MIN = -(1 << 31)
_INT32_MAX = (1 << 31) - 1
_INT64_MIN = -(1 << 63)
_INT64_MAX = (1 << 63) - 1


def _err(message: str) -> CatalogError:
    return CatalogError("CATALOG-PUBLICATION", message)


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


@dataclass(frozen=True, slots=True)
class ParquetFooterStats:
    """Real Parquet row-group and column metrics extracted zero-copy from a Parquet footer."""

    byte_size: int
    footer_sha256: str
    num_rows: int
    num_row_groups: int
    split_offsets: tuple[int, ...]
    column_sizes: Mapping[int, int]       # keyed by Iceberg LEAF field-id
    value_counts: Mapping[int, int]       # keyed by Iceberg LEAF field-id
    null_value_counts: Mapping[int, int]  # keyed by Iceberg LEAF field-id


@dataclass(frozen=True, slots=True)
class IcebergAvroArtifact:
    """One deterministic Iceberg v2 Avro OCF manifest or manifest-list artifact."""

    table_name: str
    kind: Literal["manifest", "manifest_list"]
    rel_key: str            # relative to release prefix: iceberg/<table>/metadata/{manifest,snap}-<hex16>.avro
    url: str                # absolute HTTPS or s3:// URI matching metadata.json / manifest-list
    data: bytes
    sha256: str
    remote_key: str | None = None  # populated as f"{prefix}/{rel_key}" by build_remote_publication_plan()

    def __post_init__(self) -> None:
        if not isinstance(self.table_name, str) or not self.table_name.strip():
            raise _err(f"IcebergAvroArtifact requires nonempty table_name, got {self.table_name!r}")
        if self.kind not in {"manifest", "manifest_list"}:
            raise _err(f"IcebergAvroArtifact kind must be 'manifest' or 'manifest_list', got {self.kind!r}")
        if not isinstance(self.rel_key, str) or not self.rel_key.strip():
            raise _err(f"IcebergAvroArtifact requires nonempty rel_key, got {self.rel_key!r}")
        if not isinstance(self.url, str) or not self.url.strip():
            raise _err(f"IcebergAvroArtifact requires nonempty url, got {self.url!r}")
        if not isinstance(self.data, (bytes, bytearray, memoryview)):
            raise _err("IcebergAvroArtifact data must be bytes")
        raw = bytes(self.data)
        if not isinstance(self.sha256, str) or not _HEX64.fullmatch(self.sha256):
            raise _err(f"IcebergAvroArtifact requires 64-character lowercase hex sha256, got {self.sha256!r}")
        if sha256(raw).hexdigest() != self.sha256:
            raise _err(f"IcebergAvroArtifact {self.rel_key!r} SHA-256 differs from data")
        object.__setattr__(self, "data", raw)
        if self.remote_key is not None and (not isinstance(self.remote_key, str) or not self.remote_key.strip()):
            raise _err(f"IcebergAvroArtifact remote_key must be None or nonempty str, got {self.remote_key!r}")


@dataclass(frozen=True, slots=True)
class IcebergDataFileSpec:
    """One Parquet data file entry to encode inside an Apache Iceberg v2 Avro manifest."""

    file_path: str
    file_size_in_bytes: int
    record_count: int
    partition_values: Mapping[str, str] = field(default_factory=dict)
    footer_stats: ParquetFooterStats | None = None
    file_format: str = "PARQUET"

    def __post_init__(self) -> None:
        if not isinstance(self.file_path, str) or not self.file_path.strip():
            raise _err(f"IcebergDataFileSpec requires nonempty file_path, got {self.file_path!r}")
        if not _is_strict_int(self.file_size_in_bytes) or self.file_size_in_bytes <= 0:
            raise _err(
                f"IcebergDataFileSpec requires positive integer file_size_in_bytes, got {self.file_size_in_bytes!r}"
            )
        if not _is_strict_int(self.record_count) or self.record_count < 0:
            raise _err(
                f"IcebergDataFileSpec requires non-negative integer record_count, got {self.record_count!r}"
            )
        if not isinstance(self.partition_values, Mapping):
            raise _err("IcebergDataFileSpec partition_values must be a mapping")
        if self.footer_stats is not None and not isinstance(self.footer_stats, ParquetFooterStats):
            raise _err("IcebergDataFileSpec footer_stats must be None or ParquetFooterStats")
        if not isinstance(self.file_format, str) or not self.file_format.strip():
            raise _err(f"IcebergDataFileSpec requires nonempty file_format, got {self.file_format!r}")


# ---------------------------------------------------------------------------
# Avro binary wire encoding / decoding & OCF container framing
# ---------------------------------------------------------------------------


def _avro_encode_long(value: int) -> bytes:
    if not _is_strict_int(value) or not (_INT64_MIN <= value <= _INT64_MAX):
        raise _err(f"Avro long out of signed 64-bit range: {value!r}")
    zigzag = ((value << 1) ^ (value >> 63)) & ((1 << 64) - 1)
    out = bytearray()
    while (zigzag & ~0x7F) != 0:
        out.append((zigzag & 0x7F) | 0x80)
        zigzag >>= 7
    out.append(zigzag & 0x7F)
    return bytes(out)


def _avro_encode_int(value: int) -> bytes:
    if not _is_strict_int(value) or not (_INT32_MIN <= value <= _INT32_MAX):
        raise _err(f"Avro int out of signed 32-bit range: {value!r}")
    return _avro_encode_long(value)


def _avro_encode_bool(value: bool) -> bytes:
    if type(value) is not bool:
        raise _err(f"Avro boolean requires bool, got {value!r}")
    return b"\x01" if value else b"\x00"


def _avro_encode_bytes(data: bytes) -> bytes:
    return _avro_encode_long(len(data)) + data


def _avro_encode_string(text: str) -> bytes:
    return _avro_encode_bytes(text.encode("utf-8"))


def _avro_encode_union(index: int, encoded: bytes = b"") -> bytes:
    return _avro_encode_long(index) + encoded


def _avro_encode_array(encoded_items: Sequence[bytes]) -> bytes:
    if not encoded_items:
        return b"\x00"
    return _avro_encode_long(len(encoded_items)) + b"".join(encoded_items) + b"\x00"


def _avro_encode_map(entries: Mapping[str, bytes]) -> bytes:
    if not entries:
        return b"\x00"
    chunks = [_avro_encode_long(len(entries))]
    for key in sorted(entries):
        chunks.append(_avro_encode_string(key))
        chunks.append(_avro_encode_bytes(entries[key]))
    chunks.append(b"\x00")
    return b"".join(chunks)


def _avro_encode_ocf(
    schema_doc: Mapping[str, Any],
    records_payloads: Sequence[bytes],
    *,
    extra_meta: Mapping[str, str] = (),
) -> bytes:
    schema_bytes = json_dumps(schema_doc, sort_keys=True).encode("utf-8")
    meta: dict[str, bytes] = {
        "avro.codec": b"null",
        "avro.schema": schema_bytes,
    }
    for k, v in dict(extra_meta).items():
        meta[str(k)] = str(v).encode("utf-8")
    records_blob = b"".join(records_payloads)
    sync_marker = sha256(schema_bytes + records_blob).digest()[:16]
    header = b"Obj\x01" + _avro_encode_map(meta) + sync_marker
    if not records_payloads:
        return header
    block = (
        _avro_encode_long(len(records_payloads))
        + _avro_encode_long(len(records_blob))
        + records_blob
        + sync_marker
    )
    return header + block


def _avro_read_long(buf: memoryview, pos: int) -> tuple[int, int]:
    shift = 0
    val = 0
    while True:
        if pos >= len(buf):
            raise _err(f"Truncated Avro varint at offset {pos}")
        if shift > 63:
            raise _err(f"Avro varint overflow at offset {pos}")
        b = buf[pos]
        pos += 1
        if shift == 63 and b > 1:
            raise _err(f"Avro varint overflow at offset {pos - 1}")
        val |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            break
        shift += 7
    decoded = (val >> 1) ^ -(val & 1)
    return decoded, pos


def _avro_read_bytes(buf: memoryview, pos: int) -> tuple[bytes, int]:
    length, pos = _avro_read_long(buf, pos)
    if length < 0 or pos + length > len(buf):
        raise _err(f"Malformed Avro byte length {length} at offset {pos}")
    return bytes(buf[pos : pos + length]), pos + length


def _avro_read_string(buf: memoryview, pos: int, *, label: str) -> tuple[str, int]:
    raw, pos = _avro_read_bytes(buf, pos)
    try:
        return raw.decode("utf-8"), pos
    except UnicodeDecodeError as exc:
        raise _err(f"Invalid UTF-8 in Avro string {label}: {exc}") from exc


def _avro_read_bool(buf: memoryview, pos: int, *, label: str) -> tuple[bool, int]:
    if pos >= len(buf):
        raise _err(f"Truncated Avro boolean for {label}")
    raw = buf[pos]
    if raw not in (0, 1):
        raise _err(f"Invalid Avro boolean byte {raw} for {label}")
    return bool(raw), pos + 1


def inspect_avro_ocf_header(data: bytes) -> dict[str, Any]:
    """Validate an Avro Object Container File header, block count, and sync markers."""
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise _err("Avro OCF payload must be bytes")
    if len(data) < 20 or bytes(data[:4]) != b"Obj\x01":
        raise _err("Invalid Avro OCF magic header (expected b'Obj\\x01')")
    view = memoryview(data)
    pos = 4
    meta: dict[str, str] = {}
    while True:
        count, pos = _avro_read_long(view, pos)
        if count == 0:
            break
        block_byte_size: int | None = None
        if count < 0:
            count = -count
            block_byte_size, pos = _avro_read_long(view, pos)
            if block_byte_size < 0 or pos + block_byte_size > len(view):
                raise _err(f"Malformed Avro header metadata block size {block_byte_size} at offset {pos}")
        block_start = pos
        for _ in range(count):
            k_str, pos = _avro_read_string(view, pos, label="header.meta.key")
            v_str, pos = _avro_read_string(view, pos, label=f"header.meta[{k_str!r}]")
            meta[k_str] = v_str
        if block_byte_size is not None and (pos - block_start) != block_byte_size:
            raise _err(
                f"Avro header metadata block consumed {pos - block_start} bytes, declared {block_byte_size}"
            )
    if pos + 16 > len(view):
        raise _err("Truncated Avro OCF sync marker")
    sync_marker = bytes(view[pos : pos + 16])
    pos += 16
    if "avro.schema" not in meta:
        raise _err("Avro OCF header is missing required 'avro.schema' metadata")
    codec = meta.get("avro.codec", "null")
    if codec != "null":
        raise _err(f"Unsupported Avro OCF codec {codec!r}; only 'null' is supported")
    try:
        schema = json.loads(meta["avro.schema"])
    except ValueError as exc:
        raise _err(f"Avro OCF header has invalid 'avro.schema' JSON: {exc}") from exc
    blocks: list[bytes] = []
    block_records: list[tuple[int, bytes]] = []
    record_count = 0
    while pos < len(view):
        cnt, pos = _avro_read_long(view, pos)
        blen, pos = _avro_read_long(view, pos)
        if cnt < 0 or blen < 0 or pos + blen + 16 > len(view):
            raise _err(f"Malformed Avro OCF block (count={cnt}, bytes={blen}) at offset {pos}")
        block_data = bytes(view[pos : pos + blen])
        pos += blen
        tail_sync = bytes(view[pos : pos + 16])
        pos += 16
        if tail_sync != sync_marker:
            raise _err("Avro OCF block sync marker mismatch")
        record_count += cnt
        blocks.append(block_data)
        block_records.append((cnt, block_data))
    return {
        "metadata": meta,
        "schema": schema,
        "record_count": record_count,
        "blocks": blocks,
        "block_records": block_records,
    }


def _iceberg_kv_int_long_schema(name: str, key_id: int, val_id: int) -> list[Any]:
    return [
        "null",
        {
            "type": "array",
            "logicalType": "map",
            "items": {
                "type": "record",
                "name": name,
                "fields": [
                    {"name": "key", "type": "int", "field-id": key_id},
                    {"name": "value", "type": "long", "field-id": val_id},
                ],
            },
        },
    ]


def _encode_optional_int_long_map(mapping: Mapping[int, int] | None) -> bytes:
    if not mapping:
        return _avro_encode_union(0)
    items: list[bytes] = []
    for k, v in sorted(mapping.items()):
        if not _is_strict_int(k) or not _is_strict_int(v):
            raise _err(f"Iceberg int->long metric map entries must be integers, got ({k!r}, {v!r})")
        items.append(_avro_encode_int(k) + _avro_encode_long(v))
    return _avro_encode_union(1, _avro_encode_array(items))


def _encode_optional_long_array(values: Sequence[int] | None) -> bytes:
    if not values:
        return _avro_encode_union(0)
    encoded: list[bytes] = []
    for v in values:
        if not _is_strict_int(v):
            raise _err(f"Iceberg split_offsets entries must be integers, got {v!r}")
        encoded.append(_avro_encode_long(v))
    return _avro_encode_union(1, _avro_encode_array(encoded))


# ---------------------------------------------------------------------------
# Iceberg leaf field-ID allocation & zero-copy Parquet footer statistics
# ---------------------------------------------------------------------------


def iceberg_leaf_field_ids(properties: Sequence[Mapping[str, Any]]) -> tuple[int, ...]:
    """Return Parquet leaf-column Iceberg field IDs matching ``odcs_to_iceberg_type``.

    Mirrors ``synthesize_iceberg_v2_snapshot`` and ``odcs_to_iceberg_type`` depth-first field-ID
    allocation: each top-level property allocates ``fid``, an ``array`` property additionally
    allocates ``element-id`` (the Parquet primitive leaf field ID, NOT ``fid``), and an ``object``
    property allocates IDs for each child property in order.
    """
    next_id = [0]
    leaf_ids: list[int] = []

    def _alloc_id() -> int:
        next_id[0] += 1
        return next_id[0]

    def _visit_type(prop: Mapping[str, Any], current_id: int) -> None:
        logical = str(prop.get("logicalType") or "string").lower()
        if logical == "object":
            for sub in prop.get("properties") or ():
                if not isinstance(sub, Mapping) or "name" not in sub:
                    continue
                sub_id = _alloc_id()
                _visit_type(sub, sub_id)
        elif logical == "array" and isinstance(prop.get("items"), Mapping):
            elem_id = _alloc_id()
            _visit_type(prop["items"], elem_id)
        else:
            leaf_ids.append(current_id)

    for prop in properties:
        fid = _alloc_id()
        _visit_type(prop, fid)
    return tuple(leaf_ids)


def iceberg_schema_leaf_field_ids(iceberg_schema: Mapping[str, Any]) -> tuple[int, ...]:
    """Extract primitive (leaf) field IDs in depth-first order from an Apache Iceberg v2 schema dict."""
    leaf_ids: list[int] = []

    def _visit(ftype: Any, current_id: int) -> None:
        if isinstance(ftype, Mapping):
            tname = ftype.get("type")
            if tname == "struct":
                for sub in ftype.get("fields") or ():
                    if isinstance(sub, Mapping) and _is_strict_int(sub.get("id")):
                        _visit(sub.get("type"), sub["id"])
                return
            if tname == "list" and _is_strict_int(ftype.get("element-id")):
                _visit(ftype.get("element"), ftype["element-id"])
                return
            if tname == "map":
                if _is_strict_int(ftype.get("key-id")):
                    _visit(ftype.get("key"), ftype["key-id"])
                if _is_strict_int(ftype.get("value-id")):
                    _visit(ftype.get("value"), ftype["value-id"])
                return
        leaf_ids.append(current_id)

    for fld in iceberg_schema.get("fields") or ():
        if isinstance(fld, Mapping) and _is_strict_int(fld.get("id")):
            _visit(fld.get("type"), fld["id"])
    return tuple(leaf_ids)


def read_parquet_footer_stats(
    *,
    local_path: Path | None = None,
    storage: Any | None = None,
    remote_key: str = "",
    expected_size: int,
    leaf_field_ids: Sequence[int] | None = None,
    num_fields: int | None = None,
    strict_column_count: bool = True,
) -> ParquetFooterStats:
    """Extract real Parquet footer SHA-256 and row-group/column statistics without downloading row data."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    if not _is_strict_int(expected_size) or expected_size < 12:
        raise _err(f"Invalid expected Parquet byte size for {remote_key!r}: {expected_size!r}")

    if leaf_field_ids is not None:
        field_ids_list: list[int] = []
        for fid in leaf_field_ids:
            if not _is_strict_int(fid) or fid <= 0:
                raise _err(f"Invalid Iceberg leaf field ID {fid!r} for {remote_key!r}")
            field_ids_list.append(fid)
        field_ids = tuple(field_ids_list)
    elif num_fields is not None:
        if not _is_strict_int(num_fields) or num_fields <= 0:
            raise _err(f"Invalid num_fields {num_fields!r} for {remote_key!r}")
        field_ids = tuple(range(1, num_fields + 1))
    else:
        raise _err("Either leaf_field_ids or num_fields is required")

    resolved_local = Path(local_path) if local_path is not None else None
    if resolved_local is not None and resolved_local.is_file():
        size = resolved_local.stat().st_size
        if size != expected_size:
            raise _err(f"Local Parquet {resolved_local} size {size} != manifest {expected_size}")
        with resolved_local.open("rb") as fh:
            header = fh.read(4)
            fh.seek(size - 8)
            trailer = fh.read(8)
            flen = int.from_bytes(trailer[:4], "little")
            if header != b"PAR1" or trailer[4:] != b"PAR1" or not 0 < flen <= size - 12:
                raise _err(f"Invalid Parquet magic/footer in {resolved_local}")
            fh.seek(size - 8 - flen)
            footer = fh.read(flen)
        pf = pq.ParquetFile(resolved_local)
    elif storage is not None:
        head = storage.head_object(remote_key)
        size = head.get("size")
        if size is not None:
            if not _is_strict_int(size) or size != expected_size:
                raise _err(f"Remote Parquet {remote_key!r} HEAD size {size} != manifest {expected_size}")
        header = storage.get_bytes(remote_key, byte_range=(0, 3))
        trailer = storage.get_bytes(remote_key, byte_range=(expected_size - 8, expected_size - 1))
        flen = int.from_bytes(trailer[:4], "little")
        if header != b"PAR1" or trailer[4:] != b"PAR1" or not 0 < flen <= expected_size - 12:
            raise _err(f"Invalid remote Parquet magic/footer for {remote_key!r}")
        footer = storage.get_bytes(remote_key, byte_range=(expected_size - 8 - flen, expected_size - 9))
        pf = pq.ParquetFile(pa.BufferReader(header + footer + trailer))
    else:
        raise _err(f"Neither local_path nor storage available to inspect Parquet footer for {remote_key!r}")

    footer_sha = sha256(footer).hexdigest()
    meta = pf.metadata
    schema_matches_leaf_ids = meta.num_columns == len(field_ids)
    if strict_column_count and not schema_matches_leaf_ids:
        raise _err(
            f"Parquet schema for {remote_key!r} has {meta.num_columns} leaf column(s), "
            f"expected {len(field_ids)} matching Iceberg schema leaf field IDs"
        )

    split_offsets: list[int] = []
    col_sizes: dict[int, int] = {}
    val_counts: dict[int, int] = {}
    null_counts: dict[int, int] = {}
    for rg_idx in range(meta.num_row_groups):
        rg = meta.row_group(rg_idx)
        if strict_column_count and rg.num_columns != len(field_ids):
            raise _err(
                f"Parquet row group {rg_idx} for {remote_key!r} has {rg.num_columns} leaf column(s), "
                f"expected {len(field_ids)} matching Iceberg schema leaf field IDs"
            )
        if rg.num_columns > 0:
            c0 = rg.column(0)
            offset = (
                c0.dictionary_page_offset
                if c0.has_dictionary_page and c0.dictionary_page_offset
                else c0.data_page_offset
            )
            if _is_strict_int(offset) and offset > 0:
                split_offsets.append(offset)
        if schema_matches_leaf_ids and rg.num_columns == len(field_ids):
            for c_idx in range(rg.num_columns):
                fid = field_ids[c_idx]
                col = rg.column(c_idx)
                col_sizes[fid] = col_sizes.get(fid, 0) + int(col.total_compressed_size)
                val_counts[fid] = val_counts.get(fid, 0) + int(col.num_values)
                if col.is_stats_set and col.statistics is not None and col.statistics.has_null_count:
                    null_counts[fid] = null_counts.get(fid, 0) + int(col.statistics.null_count)

    return ParquetFooterStats(
        byte_size=expected_size,
        footer_sha256=footer_sha,
        num_rows=int(meta.num_rows),
        num_row_groups=int(meta.num_row_groups),
        split_offsets=tuple(split_offsets),
        column_sizes=col_sizes,
        value_counts=val_counts,
        null_value_counts=null_counts,
    )


# ---------------------------------------------------------------------------
# Iceberg v2 schema.name-mapping.default builder & validator
# ---------------------------------------------------------------------------


def build_iceberg_name_mapping(iceberg_schema: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Build an Apache Iceberg v2 Name Mapping (``schema.name-mapping.default``) from a table schema.

    Zero-copy public Parquet files do not embed Parquet ``field_id`` metadata; Iceberg engines
    (including DuckDB ``iceberg_scan()``) require ``schema.name-mapping.default`` in table
    properties to resolve un-ID'd Parquet columns and list elements to their Iceberg field IDs.
    """
    if not isinstance(iceberg_schema, Mapping):
        raise _err("Iceberg schema must be a mapping when building name mapping")
    top_fields = iceberg_schema.get("fields")
    if not isinstance(top_fields, Sequence) or isinstance(top_fields, (str, bytes)):
        raise _err("Iceberg schema is missing a valid 'fields' sequence")

    seen_ids: set[int] = set()

    def _require_field_id(val: Any, *, label: str) -> int:
        if type(val) is not int or val <= 0:
            raise _err(f"Invalid Iceberg field ID for {label}: {val!r}")
        if val in seen_ids:
            raise _err(f"Duplicate Iceberg field ID {val} for {label}")
        seen_ids.add(val)
        return val

    def _require_name(val: Any, *, label: str) -> str:
        if not isinstance(val, str) or not val.strip():
            raise _err(f"Invalid Iceberg field name for {label}: {val!r}")
        return val

    def _entry_for_type(field_id: int, names: list[str], ftype: Any, *, path: str) -> dict[str, Any]:
        entry: dict[str, Any] = {"field-id": field_id, "names": names}
        if isinstance(ftype, Mapping):
            tname = ftype.get("type")
            if tname == "struct":
                raw_sub = ftype.get("fields")
                if not isinstance(raw_sub, Sequence) or isinstance(raw_sub, (str, bytes)):
                    raise _err(f"Iceberg struct {path} is missing a valid 'fields' sequence")
                sub_fields: list[dict[str, Any]] = []
                for idx, sub in enumerate(raw_sub):
                    if not isinstance(sub, Mapping):
                        raise _err(f"Iceberg struct {path}.fields[{idx}] must be a mapping")
                    sub_name = _require_name(sub.get("name"), label=f"{path}.fields[{idx}].name")
                    sub_id = _require_field_id(sub.get("id"), label=f"{path}.{sub_name}")
                    sub_fields.append(
                        _entry_for_type(sub_id, [sub_name], sub.get("type"), path=f"{path}.{sub_name}")
                    )
                if sub_fields:
                    entry["fields"] = sub_fields
            elif tname == "list":
                elem_id = _require_field_id(ftype.get("element-id"), label=f"{path}.element-id")
                if "element" not in ftype:
                    raise _err(f"Iceberg list {path} is missing 'element' type")
                entry["fields"] = [
                    _entry_for_type(elem_id, ["element"], ftype["element"], path=f"{path}.element")
                ]
            elif tname == "map":
                key_id = _require_field_id(ftype.get("key-id"), label=f"{path}.key-id")
                val_id = _require_field_id(ftype.get("value-id"), label=f"{path}.value-id")
                if "key" not in ftype or "value" not in ftype:
                    raise _err(f"Iceberg map {path} is missing 'key' or 'value' type")
                entry["fields"] = [
                    _entry_for_type(key_id, ["key"], ftype["key"], path=f"{path}.key"),
                    _entry_for_type(val_id, ["value"], ftype["value"], path=f"{path}.value"),
                ]
            else:
                raise _err(f"Unsupported Iceberg complex type {tname!r} at {path}")
        elif not isinstance(ftype, str) or not ftype.strip():
            raise _err(f"Invalid Iceberg field type {ftype!r} at {path}")
        return entry

    result: list[dict[str, Any]] = []
    for idx, fld in enumerate(top_fields):
        if not isinstance(fld, Mapping):
            raise _err(f"Iceberg schema fields[{idx}] must be a mapping")
        fname = _require_name(fld.get("name"), label=f"fields[{idx}].name")
        fid = _require_field_id(fld.get("id"), label=fname)
        result.append(_entry_for_type(fid, [fname], fld.get("type"), path=fname))
    return result


def _json_contains_bool_or_float(obj: Any) -> bool:
    if isinstance(obj, (bool, float)):
        return True
    if isinstance(obj, Mapping):
        return any(_json_contains_bool_or_float(v) for v in obj.values())
    if isinstance(obj, list):
        return any(_json_contains_bool_or_float(item) for item in obj)
    return False


def validate_iceberg_name_mapping(
    meta_doc: Mapping[str, Any],
    expected_schema: Mapping[str, Any],
    *,
    table_name: str,
) -> list[str]:
    """Validate ``properties['schema.name-mapping.default']`` in Iceberg v2 ``metadata.json``."""
    props = meta_doc.get("properties")
    if not isinstance(props, Mapping):
        return [f"Iceberg table metadata.json for {table_name!r} is missing properties['schema.name-mapping.default']"]
    raw_mapping = props.get("schema.name-mapping.default")
    if not isinstance(raw_mapping, str) or not raw_mapping.strip():
        return [f"Iceberg table metadata.json for {table_name!r} is missing properties['schema.name-mapping.default']"]
    try:
        parsed_mapping = json.loads(raw_mapping)
    except ValueError as exc:
        return [f"Iceberg table metadata.json for {table_name!r} has invalid schema.name-mapping.default JSON: {exc}"]
    if _json_contains_bool_or_float(parsed_mapping):
        return [
            f"Iceberg table metadata.json for {table_name!r} schema.name-mapping.default "
            "must not contain boolean or float values"
        ]
    try:
        expected_mapping = build_iceberg_name_mapping(expected_schema)
    except CatalogError as exc:
        return [f"Iceberg table metadata.json for {table_name!r} has invalid schema for name mapping: {exc}"]
    if parsed_mapping != expected_mapping:
        return [
            f"Iceberg table metadata.json for {table_name!r} schema.name-mapping.default disagrees with schemas[0]"
        ]
    return []


# ---------------------------------------------------------------------------
# Iceberg v2 Avro manifest & manifest-list schema validators
# ---------------------------------------------------------------------------


def _unwrap_nullable_avro_type(avro_type: Any) -> tuple[bool, Any]:
    """Return ``(is_default_null_union, inner_type)`` for an Avro field type.

    Per the Avro specification, a nullable union with ``"default": null`` must place ``"null"``
    first (``["null", T]``). Reversed or malformed unions return ``(False, None)``.
    """
    if isinstance(avro_type, list):
        if len(avro_type) == 2 and avro_type[0] == "null" and avro_type[1] != "null":
            return True, avro_type[1]
        return False, None
    return False, avro_type


def validate_iceberg_manifest_avro_schema(avro_schema: Any, *, table_name: str) -> list[str]:
    """Validate Iceberg v2 ``manifest_entry`` Avro schema requirements needed by Iceberg engines."""
    violations: list[str] = []
    if not isinstance(avro_schema, Mapping) or avro_schema.get("type") != "record":
        return [f"Iceberg Avro manifest for {table_name!r} has invalid top-level Avro record schema"]
    top_fields = {
        str(f.get("name")): f
        for f in (avro_schema.get("fields") or ())
        if isinstance(f, Mapping) and f.get("name")
    }
    data_file_field = top_fields.get("data_file")
    if not isinstance(data_file_field, Mapping) or type(data_file_field.get("field-id")) is not int or data_file_field.get("field-id") != 2:
        return [f"Iceberg Avro manifest for {table_name!r} is missing data_file (field-id 2)"]
    df_nullable, df_type = _unwrap_nullable_avro_type(data_file_field.get("type"))
    if df_nullable or not isinstance(df_type, Mapping) or df_type.get("type") != "record":
        return [f"Iceberg Avro manifest for {table_name!r} data_file must be a non-null Avro record"]
    df_fields = {
        str(f.get("name")): f
        for f in (df_type.get("fields") or ())
        if isinstance(f, Mapping) and f.get("name")
    }
    split_field = df_fields.get("split_offsets")
    if (
        not isinstance(split_field, Mapping)
        or type(split_field.get("field-id")) is not int
        or split_field.get("field-id") != 132
    ):
        violations.append(
            f"Iceberg Avro manifest for {table_name!r} is missing data_file.split_offsets (field-id 132)"
        )
    else:
        if "default" not in split_field or split_field.get("default") is not None:
            violations.append(
                f"Iceberg Avro manifest for {table_name!r} data_file.split_offsets (132) must have default null"
            )
        is_nullable, split_arr = _unwrap_nullable_avro_type(split_field.get("type"))
        if (
            not is_nullable
            or not isinstance(split_arr, Mapping)
            or split_arr.get("type") != "array"
            or type(split_arr.get("element-id")) is not int
            or split_arr.get("element-id") != 133
            or split_arr.get("items") != "long"
        ):
            violations.append(
                f"Iceberg Avro manifest for {table_name!r} data_file.split_offsets (132) "
                "must declare nullable array<long> with element-id 133"
            )
    return violations


def validate_iceberg_manifest_list_avro_schema(avro_schema: Any, *, table_name: str) -> list[str]:
    """Validate Iceberg v2 ``manifest_file`` Avro schema including optional ``partitions`` (507/508)."""
    violations: list[str] = []
    if not isinstance(avro_schema, Mapping) or avro_schema.get("type") != "record":
        return [f"Iceberg Avro manifest_list for {table_name!r} has invalid top-level Avro record schema"]
    fields = {
        str(f.get("name")): f
        for f in (avro_schema.get("fields") or ())
        if isinstance(f, Mapping) and f.get("name")
    }
    partitions_field = fields.get("partitions")
    if (
        not isinstance(partitions_field, Mapping)
        or type(partitions_field.get("field-id")) is not int
        or partitions_field.get("field-id") != 507
    ):
        return [
            f"Iceberg Avro manifest_list for {table_name!r} is missing optional partitions field (field-id 507)"
        ]
    if "default" not in partitions_field or partitions_field.get("default") is not None:
        violations.append(
            f"Iceberg Avro manifest_list for {table_name!r} partitions (field-id 507) must have default null"
        )
    is_nullable, part_arr = _unwrap_nullable_avro_type(partitions_field.get("type"))
    if (
        not is_nullable
        or not isinstance(part_arr, Mapping)
        or part_arr.get("type") != "array"
        or type(part_arr.get("element-id")) is not int
        or part_arr.get("element-id") != 508
    ):
        violations.append(
            f"Iceberg Avro manifest_list for {table_name!r} partitions (field-id 507) "
            "must declare nullable array with element-id 508"
        )
        return violations
    items_rec = part_arr.get("items")
    if not isinstance(items_rec, Mapping) or items_rec.get("type") != "record":
        violations.append(
            f"Iceberg Avro manifest_list for {table_name!r} partitions element-id 508 must be a field_summary record"
        )
        return violations
    summary_fields = {
        str(f.get("name")): f
        for f in (items_rec.get("fields") or ())
        if isinstance(f, Mapping) and f.get("name")
    }
    expected_summary_specs = (
        ("contains_null", 509, False, "boolean"),
        ("contains_nan", 518, True, "boolean"),
        ("lower_bound", 510, True, "bytes"),
        ("upper_bound", 511, True, "bytes"),
    )
    for fname, fid, expect_nullable, expect_prim in expected_summary_specs:
        fspec = summary_fields.get(fname)
        if not isinstance(fspec, Mapping) or type(fspec.get("field-id")) is not int or fspec.get("field-id") != fid:
            violations.append(
                f"Iceberg Avro manifest_list for {table_name!r} partitions.r508 missing {fname} (field-id {fid})"
            )
            continue
        f_nullable, f_inner = _unwrap_nullable_avro_type(fspec.get("type"))
        if f_nullable != expect_nullable or f_inner != expect_prim:
            violations.append(
                f"Iceberg Avro manifest_list for {table_name!r} partitions.r508.{fname} (field-id {fid}) "
                f"has invalid type {fspec.get('type')!r}"
            )
        if expect_nullable and ("default" not in fspec or fspec.get("default") is not None):
            violations.append(
                f"Iceberg Avro manifest_list for {table_name!r} partitions.r508.{fname} (field-id {fid}) "
                "must have default null"
            )
    return violations


# ---------------------------------------------------------------------------
# Identity-partitioned & unpartitioned Iceberg v2 Avro manifest + manifest list
# ---------------------------------------------------------------------------


def _iceberg_primitive_to_avro_type(iceberg_type: Any, *, field_label: str) -> Any:
    """Map an Apache Iceberg v2 primitive type to its Avro representation for partition fields."""
    if not isinstance(iceberg_type, str):
        raise _err(f"Identity partition field {field_label!r} requires a primitive Iceberg type, got {iceberg_type!r}")
    norm = iceberg_type.strip().lower()
    if norm == "string":
        return "string"
    if norm == "int":
        return "int"
    if norm == "long":
        return "long"
    if norm == "boolean":
        return "boolean"
    if norm == "date":
        return {"type": "int", "logicalType": "date"}
    if norm == "float":
        return "float"
    if norm == "double":
        return "double"
    if norm == "binary":
        return "bytes"
    if norm == "timestamptz":
        return {"type": "long", "logicalType": "timestamp-micros", "adjust-to-utc": True}
    raise _err(f"Unsupported Iceberg partition primitive type {iceberg_type!r} for {field_label!r}")


def _coerce_and_encode_partition_value(
    raw_value: Any,
    iceberg_type: str,
    *,
    field_label: str,
) -> tuple[Any, bytes, bytes, bool]:
    """Coerce one identity partition value.

    Returns ``(comparable_value, avro_encoded_bytes, iceberg_bound_bytes, is_nan)``.
    """
    norm = iceberg_type.strip().lower()
    if norm == "string":
        if not isinstance(raw_value, str):
            raise _err(f"String partition field {field_label!r} requires str, got {raw_value!r}")
        return raw_value, _avro_encode_string(raw_value), raw_value.encode("utf-8"), False
    if norm == "int":
        if isinstance(raw_value, bool):
            raise _err(f"Integer partition field {field_label!r} rejects bool {raw_value!r}")
        if isinstance(raw_value, int):
            iv = raw_value
        elif isinstance(raw_value, str) and raw_value.strip():
            try:
                iv = int(raw_value.strip(), 10)
            except ValueError as exc:
                raise _err(f"Invalid int partition value {raw_value!r} for {field_label!r}") from exc
        else:
            raise _err(f"Invalid int partition value {raw_value!r} for {field_label!r}")
        if not (_INT32_MIN <= iv <= _INT32_MAX):
            raise _err(f"Int partition value {iv} out of 32-bit range for {field_label!r}")
        return iv, _avro_encode_int(iv), struct.pack("<i", iv), False
    if norm == "long":
        if isinstance(raw_value, bool):
            raise _err(f"Long partition field {field_label!r} rejects bool {raw_value!r}")
        if isinstance(raw_value, int):
            lv = raw_value
        elif isinstance(raw_value, str) and raw_value.strip():
            try:
                lv = int(raw_value.strip(), 10)
            except ValueError as exc:
                raise _err(f"Invalid long partition value {raw_value!r} for {field_label!r}") from exc
        else:
            raise _err(f"Invalid long partition value {raw_value!r} for {field_label!r}")
        if not (_INT64_MIN <= lv <= _INT64_MAX):
            raise _err(f"Long partition value {lv} out of 64-bit range for {field_label!r}")
        return lv, _avro_encode_long(lv), struct.pack("<q", lv), False
    if norm == "boolean":
        if type(raw_value) is bool:
            bv = raw_value
        elif isinstance(raw_value, str) and raw_value.strip().lower() in {"true", "false"}:
            bv = raw_value.strip().lower() == "true"
        else:
            raise _err(f"Invalid boolean partition value {raw_value!r} for {field_label!r}")
        raw_b = b"\x01" if bv else b"\x00"
        return bv, raw_b, raw_b, False
    if norm == "date":
        if isinstance(raw_value, bool):
            raise _err(f"Date partition field {field_label!r} rejects bool {raw_value!r}")
        if isinstance(raw_value, int):
            days = raw_value
        elif isinstance(raw_value, datetime):
            days = (raw_value.date() - _EPOCH_DATE).days
        elif isinstance(raw_value, date):
            days = (raw_value - _EPOCH_DATE).days
        elif isinstance(raw_value, str) and raw_value.strip():
            try:
                days = (date.fromisoformat(raw_value.strip()) - _EPOCH_DATE).days
            except ValueError as exc:
                raise _err(f"Invalid ISO date partition value {raw_value!r} for {field_label!r}") from exc
        else:
            raise _err(f"Invalid date partition value {raw_value!r} for {field_label!r}")
        if not (_INT32_MIN <= days <= _INT32_MAX):
            raise _err(f"Date partition value {days} out of 32-bit range for {field_label!r}")
        return days, _avro_encode_int(days), struct.pack("<i", days), False
    if norm == "float":
        if isinstance(raw_value, bool):
            raise _err(f"Float partition field {field_label!r} rejects bool {raw_value!r}")
        try:
            fv = float(raw_value)
            packed = struct.pack("<f", fv)
        except (TypeError, ValueError, OverflowError) as exc:
            raise _err(f"Invalid float partition value {raw_value!r} for {field_label!r}: {exc}") from exc
        return fv, packed, packed, math.isnan(fv)
    if norm == "double":
        if isinstance(raw_value, bool):
            raise _err(f"Double partition field {field_label!r} rejects bool {raw_value!r}")
        try:
            dv = float(raw_value)
            packed = struct.pack("<d", dv)
        except (TypeError, ValueError, OverflowError) as exc:
            raise _err(f"Invalid double partition value {raw_value!r} for {field_label!r}: {exc}") from exc
        return dv, packed, packed, math.isnan(dv)
    if norm == "binary":
        if not isinstance(raw_value, (bytes, bytearray, memoryview)):
            raise _err(f"Binary partition field {field_label!r} requires bytes, got {raw_value!r}")
        bval = bytes(raw_value)
        return bval, _avro_encode_bytes(bval), bval, False
    if norm == "timestamptz":
        if isinstance(raw_value, bool):
            raise _err(f"Timestamptz partition field {field_label!r} rejects bool {raw_value!r}")
        if isinstance(raw_value, int):
            micros = raw_value
        elif isinstance(raw_value, datetime):
            dt = raw_value if raw_value.tzinfo is not None else raw_value.replace(tzinfo=UTC)
            delta = dt.astimezone(UTC) - _EPOCH_DT
            micros = (delta.days * 86_400 + delta.seconds) * 1_000_000 + delta.microseconds
        elif isinstance(raw_value, str) and raw_value.strip():
            try:
                dt = datetime.fromisoformat(raw_value.strip().replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=UTC)
                delta = dt.astimezone(UTC) - _EPOCH_DT
                micros = (delta.days * 86_400 + delta.seconds) * 1_000_000 + delta.microseconds
            except ValueError as exc:
                raise _err(f"Invalid timestamptz partition value {raw_value!r} for {field_label!r}") from exc
        else:
            raise _err(f"Invalid timestamptz partition value {raw_value!r} for {field_label!r}")
        return micros, _avro_encode_long(micros), struct.pack("<q", micros), False
    raise _err(f"Unsupported Iceberg partition primitive type {iceberg_type!r} for {field_label!r}")


def _resolve_partition_spec_fields(
    iceberg_schema: Mapping[str, Any],
    partition_spec: Sequence[Mapping[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[tuple[str, str]]]:
    """Validate partition_spec against iceberg_schema and return (normalized_spec, r102_fields, field_meta)."""
    if not partition_spec:
        return [], [], []
    if not isinstance(iceberg_schema, Mapping):
        raise _err("Iceberg schema must be a mapping")
    schema_fields = iceberg_schema.get("fields")
    if not isinstance(schema_fields, Sequence) or isinstance(schema_fields, (str, bytes)):
        raise _err("Iceberg schema missing valid 'fields' sequence")
    type_by_id: dict[int, Any] = {}
    for fld in schema_fields:
        if isinstance(fld, Mapping) and _is_strict_int(fld.get("id")):
            type_by_id[fld["id"]] = fld.get("type")

    normalized: list[dict[str, Any]] = []
    r102_fields: list[dict[str, Any]] = []
    field_meta: list[tuple[str, str]] = []
    seen_names: set[str] = set()
    seen_fids: set[int] = set()
    for idx, pf in enumerate(partition_spec):
        if not isinstance(pf, Mapping):
            raise _err(f"partition_spec[{idx}] must be a mapping")
        source_id = pf.get("source-id")
        field_id = pf.get("field-id")
        name = pf.get("name")
        transform = pf.get("transform")
        if not _is_strict_int(source_id) or source_id <= 0:
            raise _err(f"partition_spec[{idx}] has invalid source-id: {source_id!r}")
        if not _is_strict_int(field_id) or field_id <= 0:
            raise _err(f"partition_spec[{idx}] has invalid field-id: {field_id!r}")
        if not isinstance(name, str) or not name.strip():
            raise _err(f"partition_spec[{idx}] has invalid name: {name!r}")
        if transform != "identity":
            raise _err(
                f"partition_spec[{idx}] ({name!r}) only supports transform='identity', got {transform!r}"
            )
        if name in seen_names:
            raise _err(f"Duplicate partition_spec field name {name!r}")
        if field_id in seen_fids:
            raise _err(f"Duplicate partition_spec field-id {field_id}")
        if source_id not in type_by_id:
            raise _err(f"partition_spec[{idx}] ({name!r}) source-id {source_id} not found in iceberg_schema")
        seen_names.add(name)
        seen_fids.add(field_id)
        src_type = type_by_id[source_id]
        avro_prim = _iceberg_primitive_to_avro_type(src_type, field_label=name)
        normalized.append(
            {
                "source-id": source_id,
                "field-id": field_id,
                "name": name,
                "transform": "identity",
            }
        )
        r102_fields.append(
            {
                "name": name,
                "type": ["null", avro_prim],
                "default": None,
                "field-id": field_id,
            }
        )
        field_meta.append((name, str(src_type)))
    return normalized, r102_fields, field_meta


def build_iceberg_v2_manifest_and_list(
    *,
    iceberg_schema: Mapping[str, Any],
    snapshot_id: int,
    manifest_url: str,
    data_files: Sequence[IcebergDataFileSpec] | None = None,
    data_file_url: str | None = None,
    file_size_in_bytes: int | None = None,
    record_count: int | None = None,
    footer_stats: ParquetFooterStats | None = None,
    partition_spec: Sequence[Mapping[str, Any]] = (),
    partition_spec_id: int = 0,
    sequence_number: int = 1,
) -> tuple[bytes, bytes]:
    """Build deterministic Iceberg v2 Avro OCF data manifest and manifest-list files.

    Supports both unpartitioned single/multi-file tables and multi-file identity-partitioned tables,
    pointing zero-copy at every Parquet ``file_path``.
    """
    if not _is_strict_int(snapshot_id):
        raise _err(f"Iceberg snapshot_id must be an integer, got {snapshot_id!r}")
    if not _is_strict_int(partition_spec_id) or partition_spec_id < 0:
        raise _err(f"Iceberg partition_spec_id must be a non-negative integer, got {partition_spec_id!r}")
    if not _is_strict_int(sequence_number) or sequence_number < 1:
        raise _err(f"Iceberg sequence_number must be a positive integer, got {sequence_number!r}")
    if not isinstance(manifest_url, str) or not manifest_url.strip():
        raise _err(f"Iceberg manifest_url must be a nonempty string, got {manifest_url!r}")
    if not isinstance(iceberg_schema, Mapping):
        raise _err("Iceberg iceberg_schema must be a mapping")

    if data_files is not None:
        if any(x is not None for x in (data_file_url, file_size_in_bytes, record_count, footer_stats)):
            raise _err(
                "Pass either data_files or legacy single-file kwargs (data_file_url, file_size_in_bytes, record_count), not both"
            )
        if isinstance(data_files, (str, bytes)) or not isinstance(data_files, Sequence) or not data_files:
            raise _err("data_files must be a non-empty sequence of IcebergDataFileSpec")
        resolved_files: tuple[IcebergDataFileSpec, ...] = tuple(data_files)
        for idx, df in enumerate(resolved_files):
            if not isinstance(df, IcebergDataFileSpec):
                raise _err(f"data_files[{idx}] must be an IcebergDataFileSpec, got {type(df).__name__}")
    else:
        if data_file_url is None or file_size_in_bytes is None or record_count is None:
            raise _err(
                "Either data_files or (data_file_url, file_size_in_bytes, record_count) must be supplied"
            )
        resolved_files = (
            IcebergDataFileSpec(
                file_path=data_file_url,
                file_size_in_bytes=file_size_in_bytes,
                record_count=record_count,
                footer_stats=footer_stats,
            ),
        )

    schema_id_raw = iceberg_schema.get("schema-id", 0)
    if not _is_strict_int(schema_id_raw) or schema_id_raw < 0:
        raise _err(f"Iceberg schema has invalid schema-id: {schema_id_raw!r}")

    normalized_spec, r102_fields, part_field_meta = _resolve_partition_spec_fields(iceberg_schema, partition_spec)

    manifest_schema = {
        "type": "record",
        "name": "manifest_entry",
        "fields": [
            {"name": "status", "type": "int", "field-id": 0},
            {"name": "snapshot_id", "type": ["null", "long"], "default": None, "field-id": 1},
            {"name": "sequence_number", "type": ["null", "long"], "default": None, "field-id": 3},
            {"name": "file_sequence_number", "type": ["null", "long"], "default": None, "field-id": 4},
            {
                "name": "data_file",
                "type": {
                    "type": "record",
                    "name": "r2",
                    "fields": [
                        {"name": "content", "type": "int", "field-id": 134},
                        {"name": "file_path", "type": "string", "field-id": 100},
                        {"name": "file_format", "type": "string", "field-id": 101},
                        {
                            "name": "partition",
                            "type": {"type": "record", "name": "r102", "fields": r102_fields},
                            "field-id": 102,
                        },
                        {"name": "record_count", "type": "long", "field-id": 103},
                        {"name": "file_size_in_bytes", "type": "long", "field-id": 104},
                        {
                            "name": "column_sizes",
                            "type": _iceberg_kv_int_long_schema("k117_v118", 117, 118),
                            "default": None,
                            "field-id": 108,
                        },
                        {
                            "name": "value_counts",
                            "type": _iceberg_kv_int_long_schema("k119_v120", 119, 120),
                            "default": None,
                            "field-id": 109,
                        },
                        {
                            "name": "null_value_counts",
                            "type": _iceberg_kv_int_long_schema("k121_v122", 121, 122),
                            "default": None,
                            "field-id": 110,
                        },
                        {
                            "name": "split_offsets",
                            "type": ["null", {"type": "array", "element-id": 133, "items": "long"}],
                            "default": None,
                            "field-id": 132,
                        },
                    ],
                },
                "field-id": 2,
            },
        ],
    }

    # Track per-partition-field summaries across all data files
    part_contains_null: list[bool] = [False] * len(part_field_meta)
    part_contains_nan: list[bool] = [False] * len(part_field_meta)
    part_bounds: list[list[tuple[Any, bytes]]] = [[] for _ in part_field_meta]

    manifest_entries_encoded: list[bytes] = []
    total_rows = 0
    for df in resolved_files:
        total_rows += df.record_count
        partition_chunks: list[bytes] = []
        for p_idx, (pf_name, pf_iceberg_type) in enumerate(part_field_meta):
            pval = df.partition_values.get(pf_name)
            if pval is None:
                part_contains_null[p_idx] = True
                partition_chunks.append(_avro_encode_union(0))
            else:
                comp_val, avro_val_bytes, bound_bytes, is_nan = _coerce_and_encode_partition_value(
                    pval,
                    pf_iceberg_type,
                    field_label=pf_name,
                )
                partition_chunks.append(_avro_encode_union(1, avro_val_bytes))
                if is_nan:
                    part_contains_nan[p_idx] = True
                else:
                    part_bounds[p_idx].append((comp_val, bound_bytes))

        fstats = df.footer_stats
        data_file_encoded = b"".join(
            [
                _avro_encode_int(0),  # content = DATA (0)
                _avro_encode_string(df.file_path),
                _avro_encode_string(df.file_format),
                b"".join(partition_chunks),
                _avro_encode_long(df.record_count),
                _avro_encode_long(df.file_size_in_bytes),
                _encode_optional_int_long_map(fstats.column_sizes if fstats else None),
                _encode_optional_int_long_map(fstats.value_counts if fstats else None),
                _encode_optional_int_long_map(fstats.null_value_counts if fstats else None),
                _encode_optional_long_array(fstats.split_offsets if fstats else None),
            ]
        )
        manifest_entries_encoded.append(
            b"".join(
                [
                    _avro_encode_int(1),  # status = ADDED (1)
                    _avro_encode_union(1, _avro_encode_long(snapshot_id)),
                    _avro_encode_union(1, _avro_encode_long(sequence_number)),
                    _avro_encode_union(1, _avro_encode_long(sequence_number)),
                    data_file_encoded,
                ]
            )
        )

    manifest_bytes = _avro_encode_ocf(
        manifest_schema,
        manifest_entries_encoded,
        extra_meta={
            "schema": json_dumps(iceberg_schema, sort_keys=True),
            "schema-id": str(schema_id_raw),
            "partition-spec": json_dumps(normalized_spec, sort_keys=True) if normalized_spec else "[]",
            "partition-spec-id": str(partition_spec_id),
            "format-version": "2",
            "content": "data",
        },
    )

    manifest_list_schema = {
        "type": "record",
        "name": "manifest_file",
        "fields": [
            {"name": "manifest_path", "type": "string", "field-id": 500},
            {"name": "manifest_length", "type": "long", "field-id": 501},
            {"name": "partition_spec_id", "type": "int", "field-id": 502},
            {"name": "content", "type": "int", "field-id": 517},
            {"name": "sequence_number", "type": "long", "field-id": 515},
            {"name": "min_sequence_number", "type": "long", "field-id": 516},
            {"name": "added_snapshot_id", "type": "long", "field-id": 503},
            {"name": "added_files_count", "type": "int", "field-id": 504},
            {"name": "existing_files_count", "type": "int", "field-id": 505},
            {"name": "deleted_files_count", "type": "int", "field-id": 506},
            {"name": "added_rows_count", "type": "long", "field-id": 512},
            {"name": "existing_rows_count", "type": "long", "field-id": 513},
            {"name": "deleted_rows_count", "type": "long", "field-id": 514},
            {
                "name": "partitions",
                "type": [
                    "null",
                    {
                        "type": "array",
                        "element-id": 508,
                        "items": {
                            "type": "record",
                            "name": "r508",
                            "fields": [
                                {"name": "contains_null", "type": "boolean", "field-id": 509},
                                {"name": "contains_nan", "type": ["null", "boolean"], "default": None, "field-id": 518},
                                {"name": "lower_bound", "type": ["null", "bytes"], "default": None, "field-id": 510},
                                {"name": "upper_bound", "type": ["null", "bytes"], "default": None, "field-id": 511},
                            ],
                        },
                    },
                ],
                "default": None,
                "field-id": 507,
            },
        ],
    }

    summary_items: list[bytes] = []
    for p_idx in range(len(part_field_meta)):
        bounds = part_bounds[p_idx]
        if bounds:
            lo_bytes = min(bounds, key=lambda pair: pair[0])[1]
            hi_bytes = max(bounds, key=lambda pair: pair[0])[1]
        else:
            lo_bytes = None
            hi_bytes = None
        nan_encoded = (
            _avro_encode_union(1, _avro_encode_bool(True))
            if part_contains_nan[p_idx]
            else _avro_encode_union(0)
        )
        summary_items.append(
            b"".join(
                [
                    _avro_encode_bool(part_contains_null[p_idx]),
                    nan_encoded,
                    _avro_encode_union(1, _avro_encode_bytes(lo_bytes))
                    if lo_bytes is not None
                    else _avro_encode_union(0),
                    _avro_encode_union(1, _avro_encode_bytes(hi_bytes))
                    if hi_bytes is not None
                    else _avro_encode_union(0),
                ]
            )
        )

    manifest_list_record = b"".join(
        [
            _avro_encode_string(manifest_url),
            _avro_encode_long(len(manifest_bytes)),
            _avro_encode_int(partition_spec_id),
            _avro_encode_int(0),  # content = DATA (0)
            _avro_encode_long(sequence_number),
            _avro_encode_long(sequence_number),  # min_sequence_number
            _avro_encode_long(snapshot_id),
            _avro_encode_int(len(resolved_files)),  # added_files_count
            _avro_encode_int(0),  # existing_files_count
            _avro_encode_int(0),  # deleted_files_count
            _avro_encode_long(total_rows),  # added_rows_count
            _avro_encode_long(0),  # existing_rows_count
            _avro_encode_long(0),  # deleted_rows_count
            _avro_encode_union(1, _avro_encode_array(summary_items)),
        ]
    )
    manifest_list_bytes = _avro_encode_ocf(
        manifest_list_schema,
        [manifest_list_record],
        extra_meta={
            "snapshot-id": str(snapshot_id),
            "sequence-number": str(sequence_number),
            "format-version": "2",
        },
    )
    return manifest_bytes, manifest_list_bytes


# ---------------------------------------------------------------------------
# Strict Avro OCF wire decoders for Iceberg v2 manifest lists and manifests
# ---------------------------------------------------------------------------


def decode_iceberg_manifest_list(manifest_list_bytes: bytes) -> list[dict[str, Any]]:
    """Decode ``manifest_file`` entries (including optional ``partitions`` summaries) from an Avro manifest list."""
    parsed = inspect_avro_ocf_header(manifest_list_bytes)
    field_names = {
        str(f.get("name"))
        for f in (parsed["schema"].get("fields") or ())
        if isinstance(f, Mapping) and f.get("name")
    }
    has_partitions = "partitions" in field_names
    out: list[dict[str, Any]] = []
    for block_idx, (expected_block_count, block) in enumerate(parsed["block_records"]):
        view = memoryview(block)
        pos = 0
        block_decoded = 0
        while pos < len(view):
            manifest_path, pos = _avro_read_string(view, pos, label="manifest_list.manifest_path")
            mlen, pos = _avro_read_long(view, pos)
            pspec_id, pos = _avro_read_long(view, pos)
            content, pos = _avro_read_long(view, pos)
            seq_num, pos = _avro_read_long(view, pos)
            min_seq_num, pos = _avro_read_long(view, pos)
            added_snap_id, pos = _avro_read_long(view, pos)
            added_files, pos = _avro_read_long(view, pos)
            existing_files, pos = _avro_read_long(view, pos)
            deleted_files, pos = _avro_read_long(view, pos)
            added_rows, pos = _avro_read_long(view, pos)
            existing_rows, pos = _avro_read_long(view, pos)
            deleted_rows, pos = _avro_read_long(view, pos)
            partitions: list[dict[str, Any]] | None = None
            if has_partitions:
                u, pos = _avro_read_long(view, pos)
                if u == 1:
                    partitions = []
                    while True:
                        cnt, pos = _avro_read_long(view, pos)
                        if cnt == 0:
                            break
                        block_byte_size: int | None = None
                        if cnt < 0:
                            cnt = -cnt
                            block_byte_size, pos = _avro_read_long(view, pos)
                            if block_byte_size < 0 or pos + block_byte_size > len(view):
                                raise _err(
                                    f"Malformed Avro array block byte size {block_byte_size} at offset {pos}"
                                )
                        block_start_pos = pos
                        for _i in range(cnt):
                            contains_null, pos = _avro_read_bool(view, pos, label="partitions.r508.contains_null")
                            u_nan, pos = _avro_read_long(view, pos)
                            contains_nan: bool | None = None
                            if u_nan == 1:
                                contains_nan, pos = _avro_read_bool(view, pos, label="partitions.r508.contains_nan")
                            elif u_nan != 0:
                                raise _err(
                                    f"Invalid Avro union branch {u_nan} for partitions.r508.contains_nan"
                                )
                            u_lo, pos = _avro_read_long(view, pos)
                            lower_bound: bytes | None = None
                            if u_lo == 1:
                                lower_bound, pos = _avro_read_bytes(view, pos)
                            elif u_lo != 0:
                                raise _err(
                                    f"Invalid Avro union branch {u_lo} for partitions.r508.lower_bound"
                                )
                            u_hi, pos = _avro_read_long(view, pos)
                            upper_bound: bytes | None = None
                            if u_hi == 1:
                                upper_bound, pos = _avro_read_bytes(view, pos)
                            elif u_hi != 0:
                                raise _err(
                                    f"Invalid Avro union branch {u_hi} for partitions.r508.upper_bound"
                                )
                            partitions.append(
                                {
                                    "contains_null": contains_null,
                                    "contains_nan": contains_nan,
                                    "lower_bound": lower_bound,
                                    "upper_bound": upper_bound,
                                }
                            )
                        if block_byte_size is not None and (pos - block_start_pos) != block_byte_size:
                            raise _err(
                                f"Avro array block consumed {pos - block_start_pos} bytes, declared {block_byte_size}"
                            )
                elif u != 0:
                    raise _err(f"Invalid Avro union branch {u} for manifest_list.partitions")
            out.append(
                {
                    "manifest_path": manifest_path,
                    "manifest_length": mlen,
                    "partition_spec_id": pspec_id,
                    "content": content,
                    "sequence_number": seq_num,
                    "min_sequence_number": min_seq_num,
                    "added_snapshot_id": added_snap_id,
                    "added_files_count": added_files,
                    "existing_files_count": existing_files,
                    "deleted_files_count": deleted_files,
                    "added_rows_count": added_rows,
                    "existing_rows_count": existing_rows,
                    "deleted_rows_count": deleted_rows,
                    "partitions": partitions,
                }
            )
            block_decoded += 1
        if block_decoded != expected_block_count:
            raise _err(
                f"Decoded {block_decoded} Avro manifest_list record(s) in block {block_idx}, "
                f"OCF header declared {expected_block_count}"
            )
    if len(out) != parsed["record_count"]:
        raise _err(
            f"Decoded {len(out)} Avro manifest_list record(s), OCF header declared {parsed['record_count']}"
        )
    return out


def _decode_avro_primitive(view: memoryview, pos: int, avro_type: Any, *, label: str) -> tuple[Any, int]:
    prim = avro_type.get("type") if isinstance(avro_type, Mapping) else avro_type
    if prim == "string":
        return _avro_read_string(view, pos, label=label)
    if prim in {"int", "long"}:
        return _avro_read_long(view, pos)
    if prim == "boolean":
        return _avro_read_bool(view, pos, label=label)
    if prim == "bytes":
        return _avro_read_bytes(view, pos)
    if prim == "float":
        if pos + 4 > len(view):
            raise _err(f"Truncated Avro float for {label}")
        return struct.unpack("<f", bytes(view[pos : pos + 4]))[0], pos + 4
    if prim == "double":
        if pos + 8 > len(view):
            raise _err(f"Truncated Avro double for {label}")
        return struct.unpack("<d", bytes(view[pos : pos + 8]))[0], pos + 8
    raise _err(f"Unsupported Avro partition field type {avro_type!r} for {label}")


def _extract_manifest_r102_fields(
    avro_schema: Any,
    partition_spec: Sequence[Mapping[str, Any]],
) -> tuple[list[Mapping[str, Any]], bool]:
    """Return ``(r102_fields, has_split_offsets)`` from an Avro manifest_entry schema."""
    if not isinstance(avro_schema, Mapping) or avro_schema.get("type") != "record":
        raise _err("Iceberg Avro manifest has invalid top-level Avro record schema")
    top_fields = {
        str(f.get("name")): f
        for f in (avro_schema.get("fields") or ())
        if isinstance(f, Mapping) and f.get("name")
    }
    df_field = top_fields.get("data_file")
    if not isinstance(df_field, Mapping):
        raise _err("Iceberg Avro manifest schema is missing data_file")
    _, df_type = _unwrap_nullable_avro_type(df_field.get("type"))
    if not isinstance(df_type, Mapping) or df_type.get("type") != "record":
        raise _err("Iceberg Avro manifest data_file schema must be a record")
    df_fields = {
        str(f.get("name")): f
        for f in (df_type.get("fields") or ())
        if isinstance(f, Mapping) and f.get("name")
    }
    part_field = df_fields.get("partition")
    if not isinstance(part_field, Mapping):
        raise _err("Iceberg Avro manifest data_file schema is missing partition")
    _, part_type = _unwrap_nullable_avro_type(part_field.get("type"))
    if not isinstance(part_type, Mapping) or part_type.get("type") != "record":
        raise _err("Iceberg Avro manifest data_file.partition schema must be a record")
    raw_r102 = part_type.get("fields")
    if not isinstance(raw_r102, Sequence) or isinstance(raw_r102, (str, bytes)):
        raise _err("Iceberg Avro manifest data_file.partition missing fields sequence")
    r102_fields: list[Mapping[str, Any]] = []
    for idx, rf in enumerate(raw_r102):
        if not isinstance(rf, Mapping) or not isinstance(rf.get("name"), str):
            raise _err(f"Iceberg Avro manifest partition field[{idx}] is invalid")
        r102_fields.append(rf)

    if partition_spec:
        if len(r102_fields) != len(partition_spec):
            raise _err(
                f"Iceberg Avro manifest partition schema has {len(r102_fields)} field(s), "
                f"expected {len(partition_spec)} from partition_spec"
            )
        for idx, (rf, pf) in enumerate(zip(r102_fields, partition_spec)):
            if rf.get("name") != pf.get("name"):
                raise _err(
                    f"Iceberg Avro manifest partition field[{idx}] name {rf.get('name')!r} "
                    f"!= partition_spec name {pf.get('name')!r}"
                )
            if "field-id" in pf and rf.get("field-id") != pf.get("field-id"):
                raise _err(
                    f"Iceberg Avro manifest partition field[{idx}] field-id {rf.get('field-id')!r} "
                    f"!= partition_spec field-id {pf.get('field-id')!r}"
                )
    return r102_fields, ("split_offsets" in df_fields)


def decode_iceberg_manifest_data_files(
    manifest_bytes: bytes,
    *,
    partition_spec: Sequence[Mapping[str, Any]] = (),
) -> list[dict[str, Any]]:
    """Decode data_file entries (including partition values, column metrics, and split offsets) from an Avro manifest."""
    parsed = inspect_avro_ocf_header(manifest_bytes)
    r102_fields, has_split_offsets = _extract_manifest_r102_fields(parsed["schema"], partition_spec)
    out: list[dict[str, Any]] = []
    for block_idx, (expected_block_count, block) in enumerate(parsed["block_records"]):
        view = memoryview(block)
        pos = 0
        block_decoded = 0
        while pos < len(view):
            status, pos = _avro_read_long(view, pos)
            u_snap, pos = _avro_read_long(view, pos)
            if u_snap == 1:
                snap_id: int | None
                snap_id, pos = _avro_read_long(view, pos)
            elif u_snap == 0:
                snap_id = None
            else:
                raise _err(f"Invalid Avro union branch {u_snap} for manifest_entry.snapshot_id")

            u_seq, pos = _avro_read_long(view, pos)
            if u_seq == 1:
                seq_num: int | None
                seq_num, pos = _avro_read_long(view, pos)
            elif u_seq == 0:
                seq_num = None
            else:
                raise _err(f"Invalid Avro union branch {u_seq} for manifest_entry.sequence_number")

            u_fseq, pos = _avro_read_long(view, pos)
            if u_fseq == 1:
                file_seq_num: int | None
                file_seq_num, pos = _avro_read_long(view, pos)
            elif u_fseq == 0:
                file_seq_num = None
            else:
                raise _err(f"Invalid Avro union branch {u_fseq} for manifest_entry.file_sequence_number")

            content, pos = _avro_read_long(view, pos)
            file_path, pos = _avro_read_string(view, pos, label="data_file.file_path")
            file_format, pos = _avro_read_string(view, pos, label="data_file.file_format")

            partition: dict[str, Any] = {}
            for rf in r102_fields:
                rname = str(rf["name"])
                is_nullable, inner_type = _unwrap_nullable_avro_type(rf.get("type"))
                if is_nullable:
                    u_part, pos = _avro_read_long(view, pos)
                    if u_part == 0:
                        partition[rname] = None
                    elif u_part == 1:
                        partition[rname], pos = _decode_avro_primitive(
                            view, pos, inner_type, label=f"data_file.partition.{rname}"
                        )
                    else:
                        raise _err(
                            f"Invalid Avro union branch {u_part} for data_file.partition.{rname}"
                        )
                elif inner_type is not None:
                    partition[rname], pos = _decode_avro_primitive(
                        view, pos, inner_type, label=f"data_file.partition.{rname}"
                    )
                else:
                    raise _err(f"Invalid Avro type {rf.get('type')!r} for data_file.partition.{rname}")

            rec_count, pos = _avro_read_long(view, pos)
            fsize, pos = _avro_read_long(view, pos)

            decoded_maps: list[dict[int, int] | None] = []
            for map_label in ("column_sizes", "value_counts", "null_value_counts"):
                u_map, pos = _avro_read_long(view, pos)
                if u_map == 1:
                    entries_map: dict[int, int] = {}
                    while True:
                        cnt, pos = _avro_read_long(view, pos)
                        if cnt == 0:
                            break
                        block_byte_size: int | None = None
                        if cnt < 0:
                            cnt = -cnt
                            block_byte_size, pos = _avro_read_long(view, pos)
                            if block_byte_size < 0 or pos + block_byte_size > len(view):
                                raise _err(
                                    f"Malformed Avro array block byte size {block_byte_size} for {map_label}"
                                )
                        block_start = pos
                        for _i in range(cnt):
                            k_id, pos = _avro_read_long(view, pos)
                            v_val, pos = _avro_read_long(view, pos)
                            entries_map[int(k_id)] = int(v_val)
                        if block_byte_size is not None and (pos - block_start) != block_byte_size:
                            raise _err(
                                f"Avro array block for {map_label} consumed {pos - block_start} bytes, "
                                f"declared {block_byte_size}"
                            )
                    decoded_maps.append(entries_map)
                elif u_map == 0:
                    decoded_maps.append(None)
                else:
                    raise _err(f"Invalid Avro union branch {u_map} for data_file.{map_label}")

            split_offsets: list[int] | None = None
            if has_split_offsets:
                u_split, pos = _avro_read_long(view, pos)
                if u_split == 1:
                    split_offsets = []
                    while True:
                        cnt, pos = _avro_read_long(view, pos)
                        if cnt == 0:
                            break
                        block_byte_size = None
                        if cnt < 0:
                            cnt = -cnt
                            block_byte_size, pos = _avro_read_long(view, pos)
                            if block_byte_size < 0 or pos + block_byte_size > len(view):
                                raise _err(
                                    f"Malformed Avro array block byte size {block_byte_size} for split_offsets"
                                )
                        block_start = pos
                        for _i in range(cnt):
                            off, pos = _avro_read_long(view, pos)
                            split_offsets.append(int(off))
                        if block_byte_size is not None and (pos - block_start) != block_byte_size:
                            raise _err(
                                f"Avro array block for split_offsets consumed {pos - block_start} bytes, "
                                f"declared {block_byte_size}"
                            )
                elif u_split != 0:
                    raise _err(f"Invalid Avro union branch {u_split} for data_file.split_offsets")

            out.append(
                {
                    "status": status,
                    "snapshot_id": snap_id,
                    "sequence_number": seq_num,
                    "file_sequence_number": file_seq_num,
                    "content": content,
                    "file_path": file_path,
                    "file_format": file_format,
                    "partition": partition,
                    "record_count": rec_count,
                    "file_size_in_bytes": fsize,
                    "column_sizes": decoded_maps[0],
                    "value_counts": decoded_maps[1],
                    "null_value_counts": decoded_maps[2],
                    "split_offsets": split_offsets,
                }
            )
            block_decoded += 1
        if block_decoded != expected_block_count:
            raise _err(
                f"Decoded {block_decoded} Avro manifest record(s) in block {block_idx}, "
                f"OCF header declared {expected_block_count}"
            )
    if len(out) != parsed["record_count"]:
        raise _err(
            f"Decoded {len(out)} Avro manifest record(s), OCF header declared {parsed['record_count']}"
        )
    return out


__all__ = [
    "AVRO_CONTENT_TYPE",
    "IcebergAvroArtifact",
    "IcebergDataFileSpec",
    "ParquetFooterStats",
    "build_iceberg_name_mapping",
    "build_iceberg_v2_manifest_and_list",
    "decode_iceberg_manifest_data_files",
    "decode_iceberg_manifest_list",
    "iceberg_leaf_field_ids",
    "iceberg_schema_leaf_field_ids",
    "inspect_avro_ocf_header",
    "read_parquet_footer_stats",
    "validate_iceberg_manifest_avro_schema",
    "validate_iceberg_manifest_list_avro_schema",
    "validate_iceberg_name_mapping",
]
