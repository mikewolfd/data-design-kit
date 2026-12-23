"""Write the first draft of a ``ddk publish-external`` descriptor from public Parquet files.

The files supply column names and types. Only the publisher knows what the data means, so
the draft marks those texts, and ``unfinished`` finds the marks before anything is published.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from http.client import HTTPException
import re
from typing import Any
from urllib.parse import unquote, urlsplit

from .catalog_access import CatalogError
from .documents import json_pointer

FILL_IN = "FILL IN: "
_WHAT_IT_COVERS = FILL_IN + "what the data covers, and what it leaves out"
_ONE_ROW = FILL_IN + "what one row is, such as One building permit"
_ANY_SITE = "https://example.org"
_UNITS = {"s": "second", "ms": "millisecond", "us": "microsecond", "ns": "nanosecond"}


def unfinished(value: Any, path: tuple = ()) -> Iterator[tuple[str, str]]:
    """Yield the place and text of each part that still needs a person's words."""
    if isinstance(value, str):
        if value.startswith(FILL_IN):
            yield json_pointer(path), value.removeprefix(FILL_IN)
    elif isinstance(value, (dict, list)):
        for key, item in value.items() if isinstance(value, dict) else enumerate(value):
            yield from unfinished(item, (*path, key))


def _type(dtype: Any, pa: Any) -> dict[str, Any] | None:
    """Declare one Arrow type in the spelling that the publishing check reads, or None if it has none."""
    kinds = pa.types
    if kinds.is_dictionary(dtype):
        dtype = dtype.value_type
    if kinds.is_struct(dtype):
        children = [_property(field, pa) for field in dtype]
        return {"logicalType": "object", "properties": children} if children and all(children) else None
    if kinds.is_list(dtype) or kinds.is_large_list(dtype):
        items = _type(dtype.value_type, pa)
        return {"logicalType": "array", "items": items} if items else None
    if kinds.is_boolean(dtype):
        return {"logicalType": "boolean", "physicalType": "boolean"}
    if kinds.is_string(dtype) or kinds.is_large_string(dtype) or kinds.is_string_view(dtype):
        return {"logicalType": "string", "physicalType": "string"}
    if kinds.is_fixed_size_binary(dtype):
        return {"logicalType": "string", "physicalType": f"fixed[{dtype.byte_width}]"}
    if kinds.is_binary(dtype) or kinds.is_large_binary(dtype):
        return {"logicalType": "string", "physicalType": str(dtype)}
    if kinds.is_decimal(dtype):
        return {"logicalType": "number", "physicalType": f"decimal({dtype.precision},{dtype.scale})"}
    if kinds.is_integer(dtype):
        return {"logicalType": "integer", "physicalType": str(dtype)}
    if kinds.is_floating(dtype):
        return {"logicalType": "number", "physicalType": str(dtype)}
    if kinds.is_date(dtype):
        return {"logicalType": "date", "physicalType": str(dtype)}
    if kinds.is_timestamp(dtype):
        spelling = f"timestamp<{_UNITS[dtype.unit]},{dtype.tz}>" if dtype.tz else str(dtype)
        return {"logicalType": "timestamp", "physicalType": spelling}
    return None


def _property(field: Any, pa: Any) -> dict[str, Any] | None:
    declared = _type(field.type, pa)
    return {"name": field.name, **declared} if declared else None


def _columns(schema: Any, pa: Any) -> tuple[list[dict[str, Any]], list[str]]:
    """Declare every column, and name those that the publishing check would not accept."""
    from .publication import verify_parquet_schema_parity

    declared, refused = [], []
    for field in schema:
        column = _property(field, pa)
        if column and verify_parquet_schema_parity(
            pa.schema([field]), {"name": "column", "properties": [column]}, raise_on_error=False,
        )["status"] == "passed":
            declared.append(column)
        else:
            refused.append(f"{field.name} ({field.type})")
    return declared, refused


def _table(url: str, *, allow_insecure_http: bool) -> dict[str, Any]:
    import pyarrow as pa
    import pyarrow.parquet as pq

    from .catalog_access import _HttpRangeParquetFile

    file_name = unquote(urlsplit(url).path.rsplit("/", 1)[-1])
    stem = file_name.removesuffix(".parquet")
    name = re.sub(r"[^a-z0-9]+", "_", stem.lower()).strip("_")
    if not name:
        raise CatalogError("CATALOG-DESCRIBE-ADDRESS", f"{url} does not end in a file name. Give the address of one Parquet file")
    source = _HttpRangeParquetFile(url, allow_insecure_http=allow_insecure_http)
    try:
        schema = pq.ParquetFile(source).schema_arrow
    except pa.ArrowInvalid as exc:
        raise CatalogError("CATALOG-DESCRIBE-FORMAT",
                           f"{url} is not a readable Parquet file. Save the data as Parquet and try again") from exc
    finally:
        source.close()
    repeated = sorted({column for column in schema.names if schema.names.count(column) > 1})
    if repeated or not schema.names:
        raise CatalogError("CATALOG-DESCRIBE-COLUMNS",
                           f"{url} repeats the column names {', '.join(repeated)}. Rename them in the file"
                           if repeated else f"{url} has no columns")
    columns, refused = _columns(schema, pa)
    if refused:
        raise CatalogError("CATALOG-DESCRIBE-COLUMNS",
                           f"DDK can't describe these columns of {url}: {', '.join(refused)}. "
                           "Remove them, or save them as text, numbers, dates or timestamps, and try again")
    return {
        "table_name": name,
        "url": url,
        "remote_key": f"{name}.parquet",
        "contract": {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": f"urn:ddk:contract:{urlsplit(url).hostname}:{name}",
            "version": "1.0.0",
            "status": "active",
            "schema": [{
                "name": name,
                "businessName": re.sub(r"[_\-\s]+", " ", stem).strip().capitalize(),
                "description": _WHAT_IT_COVERS,
                "dataGranularityDescription": _ONE_ROW,
                "properties": columns,
            }],
        },
    }


def browser_access(url: str, *, allow_insecure_http: bool = False) -> str:
    """Make the two requests a visitor's browser makes to read part of this file from another site's page.

    Answers ``allowed``, ``other-sites-refused``, ``parts-refused`` or ``unknown``.
    """
    from .catalog_access import _HttpRangeParquetFile

    source = None
    try:
        source = _HttpRangeParquetFile(url, allow_insecure_http=allow_insecure_http)
        for method, part in (("HEAD", "bytes=0-"), ("GET", "bytes=0-3")):
            answer = source._send(method, {"Range": part, "Origin": _ANY_SITE})
            if answer.status not in (200, 206):
                return "unknown"
            if answer.headers.get("Access-Control-Allow-Origin", "").strip() not in {"*", _ANY_SITE}:
                return "other-sites-refused"
            if answer.status != 206 or not answer.headers.get("Content-Length"):
                return "parts-refused"
            if method == "HEAD":
                answer.read()
        return "allowed"
    except (CatalogError, OSError, HTTPException):
        return "unknown"  # The draft is already made, and this check must not cost the publisher that.
    finally:
        if source is not None:
            source.close()


def draft_descriptor(urls: Sequence[str], *, allow_insecure_http: bool = False) -> dict[str, Any]:
    """Describe public Parquet files, reading only their footers."""
    tables = [_table(url, allow_insecure_http=allow_insecure_http) for url in urls]
    names = [table["table_name"] for table in tables]
    if repeated := sorted({name for name in names if names.count(name) > 1}):
        raise CatalogError("CATALOG-DESCRIBE-ADDRESS",
                           f"More than one file is named {', '.join(repeated)}. Describe them in separate runs")
    return {
        "dataset": names[0].replace("_", "-"),
        "source_mode": "live_external",
        "public_base_url": urls[0].rsplit("/", 1)[0] + "/ddk",
        # The publishing command needs a value. It is used only for S3 storage and is not published.
        "owned_prefix": "s3://unused",
        "tables": tables,
    }
