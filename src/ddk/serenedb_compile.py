"""Compile DDK dataset definitions into native SereneDB index inputs."""

from collections.abc import Mapping, Sequence
from copy import deepcopy
import re
from typing import Any
from urllib.parse import urlsplit

from .catalog_access import CatalogError, row_identity_names
from .catalog_query import column_use, defined_column_kind, disclosed_dataset_field_paths
from .serenedb_policy import normalize_serenedb_source_id, ordered_search_key, unique_serenedb_source_ids

SERENEDB_ADAPTER = {"id": "ddk.catalog.serenedb", "version": "0.1.0"}
SEGMENT_MEMORY_BYTES = 32 * 1024**2
INDEX_ROW_GROUP_ROWS = 16 * 1024
DICTIONARY_NAME = "spicy_english"
FRAGMENTS_NAME = "spicy_fragments"
INDEX_NAME = "spicy_inverted_idx"
VIEW_NAME = "search_input"
_SQL_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,62}$")

DICTIONARY_SQL = (
    f"CREATE TEXT SEARCH DICTIONARY {DICTIONARY_NAME} AS "
    "split_text(case => 'lower') | stem_words('en_US.UTF-8') WITH (frequency, norm, position, offset); "
    f"CREATE TEXT SEARCH DICTIONARY {FRAGMENTS_NAME} AS "
    r"split_by_pattern('\p{L}+|\p{N}+', group := 0) | normalize_tokens(case := 'lower') WITH (frequency, norm)"
)

def _quote_ident(name: str) -> str:
    return '"' + str(name).replace('"', '""') + '"'


def _quote_literal(value: str) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def _validate_input_source(input_source: dict[str, Any]) -> tuple[str, str]:
    if not isinstance(input_source, dict) or len(input_source) != 1 or not set(input_source) <= {"parquet", "iceberg", "table"}:
        raise CatalogError(
            "CATALOG-SERENEDB-INPUT",
            "SereneDB input must name exactly one of 'parquet', 'iceberg', or 'table'.",
        )
    kind, location = next(iter(input_source.items()))
    if not isinstance(location, str) or not location or len(location) > 4096:
        raise CatalogError("CATALOG-SERENEDB-INPUT", "SereneDB input location must be 1..4096 characters.")
    if kind == "table":
        parts = location.split(".")
        if len(parts) != 3 or any(not _SQL_IDENT_RE.fullmatch(part) for part in parts):
            raise CatalogError("CATALOG-SERENEDB-INPUT", "Native SereneDB table input must be catalog.schema.table.")
    else:
        parsed = urlsplit(location)
        if not (location.startswith("/") or parsed.scheme in {"https", "s3"}):
            raise CatalogError("CATALOG-SERENEDB-INPUT", "SereneDB file/table location must be an absolute path or https/s3 URL.")
        if parsed.scheme and (parsed.username or parsed.password or parsed.query or parsed.fragment):
            raise CatalogError("CATALOG-SERENEDB-CREDENTIALS", "Keep credentials out of SereneDB input URLs.")
    return kind, location


def _custom_search_role(prop: dict[str, Any]) -> str | None:
    for item in prop.get("customProperties") or ():
        if isinstance(item, dict) and item.get("vendor") == "ddk" and item.get("property") == "searchRole":
            val = item.get("value")
            if isinstance(val, str):
                return val
    return None


def infer_serenedb_fields(odcs_schema: dict[str, Any], *, field_overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    """Infer or validate ``spicyengine`` field roles from an ODCS 3.x object definition."""
    props = [p for p in (odcs_schema.get("properties") or ()) if isinstance(p, dict) and isinstance(p.get("name"), str)]
    by_name = {p["name"]: p for p in props}
    overrides = dict(field_overrides or {})

    title_col: str | None = overrides.get("title")
    text_cols: list[str] = list(overrides.get("text") or [])
    url_col: str | None = overrides.get("url")
    ident_col: str | None = overrides.get("identifiers")
    date_col: str | None = overrides.get("date_default")
    embedding_cfg = overrides.get("embedding")

    for p in props:
        name = p["name"]
        role = _custom_search_role(p)
        if role == "exclude":
            continue
        if role == "title" and not title_col:
            title_col = name
        elif role == "text" and name not in text_cols:
            text_cols.append(name)
        elif role == "url" and not url_col:
            url_col = name
        elif role == "identifiers" and not ident_col:
            ident_col = name
        elif role == "date_default" and not date_col:
            date_col = name

    string_cols = [
        p["name"]
        for p in props
        if p.get("logicalType") == "string"
        and "[]" not in str(p.get("physicalType", ""))
        and _custom_search_role(p) != "exclude"
    ]
    if not title_col:
        for candidate in ("title", "caption", "subject", "heading", "name", "official_title", "short_title", "summary"):
            if candidate in string_cols:
                title_col = candidate
                break
    if not text_cols:
        for p in props:
            n = p["name"]
            if n not in string_cols or n == title_col:
                continue
            if any(tok in n for tok in ("body", "text", "markdown", "content", "transcript", "abstract", "description", "summary", "statement", "question", "comment")):
                text_cols.append(n)
    if not url_col:
        for candidate in ("source_url", "url", "html_url", "download_url", "govinfo_url", "document_url"):
            if candidate in string_cols:
                url_col = candidate
                break
    if not ident_col:
        for p in props:
            if p.get("logicalType") == "array" or "[]" in str(p.get("physicalType", "")):
                if p["name"] in {"identifiers", "docket_ids", "rins", "cfr_references", "bill_ids"}:
                    ident_col = p["name"]
                    break
    if not date_col:
        for p in props:
            if p.get("logicalType") in {"date", "timestamp"} or str(p.get("physicalType", "")).upper() in {"DATE", "TIMESTAMP", "TIMESTAMPTZ"}:
                date_col = p["name"]
                break

    # Fall back to title_col as searchable text when a table only has title/heading text
    if not text_cols and title_col:
        text_cols = [title_col]

    fields: dict[str, Any] = {}
    if title_col and title_col in by_name:
        fields["title"] = title_col
    if text_cols:
        fields["text"] = [c for c in text_cols if c in by_name]
    if url_col and url_col in by_name:
        fields["url"] = url_col
    if ident_col and ident_col in by_name:
        fields["identifiers"] = ident_col
    if date_col and date_col in by_name:
        fields["date_default"] = date_col
    if embedding_cfg is not None:
        fields["embedding"] = deepcopy(embedding_cfg)
    return fields


def compile_serenedb_dataset_manifest(
    dataset_entry: dict[str, Any],
    odcs_schema: dict[str, Any],
    *,
    input_source: dict[str, Any],
    field_overrides: dict[str, Any] | None = None,
    facet_labels: dict[str, dict[str, str]] | None = None,
) -> dict[str, Any]:
    """Compile a DDK dataset + ODCS schema into a valid ``spicyengine`` ``dataset.json`` manifest."""
    _validate_input_source(input_source)
    fields = infer_serenedb_fields(odcs_schema, field_overrides=field_overrides)
    if not fields.get("text"):
        raise CatalogError(
            "CATALOG-SERENEDB-NO-TEXT",
            f"Dataset {dataset_entry.get('alias') or dataset_entry.get('id')!r} has no searchable text columns for SereneDB.",
        )
    raw_label = str(dataset_entry.get("title") or odcs_schema.get("name") or dataset_entry.get("alias") or "Search dataset").strip()
    label = raw_label[:200] if raw_label else "Search dataset"
    manifest: dict[str, Any] = {
        "input": deepcopy(input_source),
        "label": label,
        "fields": fields,
    }
    if facet_labels:
        manifest["facet_labels"] = deepcopy(facet_labels)
    return manifest


def compile_serenedb_index_sql(
    dataset_alias: str,
    odcs_schema: dict[str, Any],
    *,
    input_source: dict[str, Any],
    field_overrides: dict[str, Any] | None = None,
) -> dict[str, str]:
    """Compile SereneDB preparation view SQL and ``USING inverted (...) INCLUDE (...)`` index DDL."""
    kind, location = _validate_input_source(input_source)
    if kind == "table":
        scan_sql = ".".join(_quote_ident(part) for part in location.split("."))
    else:
        fn = "read_parquet" if kind == "parquet" else "iceberg_scan"
        scan_sql = f"{fn}({_quote_literal(location)})"

    props = [p for p in (odcs_schema.get("properties") or ()) if isinstance(p, dict) and isinstance(p.get("name"), str)]
    prop_names = [p["name"] for p in props]
    pk_names = row_identity_names(odcs_schema) or []
    if not pk_names:
        raise CatalogError("CATALOG-SERENEDB-KEY", f"Dataset {dataset_alias!r} requires a primary key for SereneDB member_key.")

    if "member_key" in prop_names and pk_names != ["member_key"]:
        raise CatalogError("CATALOG-SERENEDB-KEY", f"Dataset {dataset_alias!r} has a physical member_key that differs from its declared key.")

    source_id = normalize_serenedb_source_id(dataset_alias)
    select_exprs: list[str] = [f"{_quote_literal(source_id)} AS {_quote_ident('source_id')}"]
    if "member_key" not in prop_names:
        if len(pk_names) == 1:
            mk_expr = f"CAST({_quote_ident(pk_names[0])} AS VARCHAR)"
        else:
            parts = " || ':' || ".join(f"CAST({_quote_ident(k)} AS VARCHAR)" for k in pk_names)
            mk_expr = f"({parts})"
        select_exprs.append(f"{mk_expr} AS {_quote_ident('member_key')}")
    select_exprs.extend(_quote_ident(n) for n in prop_names if n != "source_id")
    view_sql = f"CREATE OR REPLACE VIEW {VIEW_NAME} AS SELECT {', '.join(select_exprs)} FROM {scan_sql}"

    fields = infer_serenedb_fields(odcs_schema, field_overrides=field_overrides)
    text_cols = list(fields.get("text") or ())
    if not text_cols:
        raise CatalogError("CATALOG-SERENEDB-NO-TEXT", f"Dataset {dataset_alias!r} has no text columns to index.")

    idx_cols: list[str] = [_quote_ident("member_key"), _quote_ident("source_id")]
    if fields.get("identifiers"):
        idx_cols.append(_quote_ident(fields["identifiers"]))
    for tc in text_cols:
        idx_cols.append(f"{_quote_ident(tc)} {DICTIONARY_NAME}")
    if fields.get("title") and fields["title"] not in text_cols:
        idx_cols.append(f"({_quote_ident(fields['title'])}) {FRAGMENTS_NAME}")

    for p in props:
        n = p["name"]
        if n in {"source_id", "member_key", fields.get("identifiers")}:
            continue
        if p.get("logicalType") == "array" or "[]" in str(p.get("physicalType", "")):
            idx_cols.append(_quote_ident(n))
        elif p.get("logicalType") in {"date", "timestamp"} or str(p.get("physicalType", "")).upper() in {"DATE", "TIMESTAMP", "TIMESTAMPTZ"}:
            idx_cols.append(_quote_ident(n))

    stored_cols = ["source_id", "member_key", *[n for n in prop_names if n not in {"source_id", "member_key"}]]
    emb = fields.get("embedding")
    if isinstance(emb, dict) and isinstance(emb.get("column"), str):
        vec_col = emb["column"]
        idx_cols.append(f"{_quote_ident(vec_col)} hnsw (metric='cosine')")
        if vec_col in stored_cols:
            stored_cols.remove(vec_col)

    index_sql = (
        f"CREATE OR REPLACE INDEX {INDEX_NAME} ON {VIEW_NAME} "
        f"USING inverted ({', '.join(idx_cols)}) "
        f"INCLUDE ({', '.join(_quote_ident(c) for c in stored_cols)}) "
        f"WITH (optimize_top_k = 'bm25(1.2, 0.75)', "
        f"segment_memory_max = {SEGMENT_MEMORY_BYTES}, row_group_size = {INDEX_ROW_GROUP_ROWS})"
    )
    return {
        "sourceId": source_id,
        "dictionarySql": DICTIONARY_SQL,
        "viewSql": view_sql,
        "indexSql": index_sql,
    }


def compile_serenedb_corpus_sql(
    entries: Sequence[Mapping[str, Any]],
    *,
    defs: Mapping[str, Any] | None = None,
) -> str:
    """Compile a DataFusion ``UNION ALL`` query unifying all disclosed searchable datasets into ``spicyengine``'s schema."""
    if not entries:
        return ""
    selects: list[str] = []
    for entry in entries:
        alias = str(entry["dataset"])
        source_id = str(entry["sourceId"])
        pk = list(entry.get("primaryKey") or ())
        manifest = entry["manifest"]
        input_spec = manifest["input"]
        kind, location = _validate_input_source(input_spec)
        if kind == "table":
            scan_sql = ".".join(_quote_ident(part) for part in location.split("."))
        else:
            fn = "read_parquet" if kind == "parquet" else "iceberg_scan"
            scan_sql = f"{fn}({_quote_literal(location)})"

        fields = manifest.get("fields") or {}
        schema_props = {
            p["name"]: p
            for p in ((defs or {}).get(alias) or {}).get("properties", ())
            if isinstance(p, dict) and isinstance(p.get("name"), str)
        }

        if len(pk) == 1:
            mk_expr = f"CAST({_quote_ident(pk[0])} AS VARCHAR)"
        else:
            mk_expr = "(" + " || ':' || ".join(f"CAST({_quote_ident(k)} AS VARCHAR)" for k in pk) + ")"

        text_cols = [c for c in (fields.get("text") or ()) if isinstance(c, str) and c]
        title_col = fields.get("title") or (text_cols[0] if text_cols else None)
        title_expr = (
            f"COALESCE(CAST({_quote_ident(title_col)} AS VARCHAR), '')"
            if title_col
            else "CAST(NULL AS VARCHAR)"
        )
        if len(text_cols) == 1:
            body_expr = f"COALESCE(CAST({_quote_ident(text_cols[0])} AS VARCHAR), '')"
        elif len(text_cols) > 1:
            cols_sql = ", ".join(f"CAST({_quote_ident(c)} AS VARCHAR)" for c in text_cols)
            body_expr = f"CONCAT_WS(' ', {cols_sql})"
        else:
            body_expr = "''"

        url_col = fields.get("url")
        url_expr = f"CAST({_quote_ident(url_col)} AS VARCHAR)" if url_col else "CAST(NULL AS VARCHAR)"

        ident_col = fields.get("identifiers")
        if ident_col:
            prop_meta = schema_props.get(ident_col) or {}
            is_arr = prop_meta.get("logicalType") == "array" or "[]" in str(prop_meta.get("physicalType", ""))
            ident_expr = (
                _quote_ident(ident_col)
                if is_arr or not schema_props
                else f"make_array(CAST({_quote_ident(ident_col)} AS VARCHAR))"
            )
        else:
            ident_expr = "CAST(NULL AS VARCHAR[])"

        date_col = fields.get("date_default")
        pub_expr = f"CAST({_quote_ident(date_col)} AS TIMESTAMP)" if date_col else "CAST(NULL AS TIMESTAMP)"

        tags_expr = f"make_array({_quote_literal(alias)}, {_quote_literal(source_id)})"
        cols = [
            f"{_quote_literal(source_id)} AS {_quote_ident('source_id')}",
            f"{mk_expr} AS {_quote_ident('member_key')}",
            f"{title_expr} AS {_quote_ident('title')}",
            f"{body_expr} AS {_quote_ident('body')}",
            f"{url_expr} AS {_quote_ident('source_url')}",
            f"{ident_expr} AS {_quote_ident('identifiers')}",
            f"{pub_expr} AS {_quote_ident('published')}",
            f"{tags_expr} AS {_quote_ident('dataset_tags')}",
        ]
        selects.append(f"SELECT {', '.join(cols)} FROM {scan_sql}")
    return "\nUNION ALL\n".join(selects)


def serenedb_catalog_document(
    catalog: dict[str, Any],
    *,
    r2_base_url: str | None = None,
    verified_physical_schemas: Mapping[str, Mapping[str, str]] | None = None,
) -> dict[str, Any]:
    """Build a ``serenedb.search.json`` export bundle for all text-searchable datasets in ``catalog``."""
    ext = ((catalog.get("extensions") or {}).get("urn:ddk:catalog:assembly") or {})
    defs = ext.get("datasetDefinitions") or {}
    base = (r2_base_url or "s3://ddk-catalog").rstrip("/")

    datasets = catalog.get("datasets") or ()
    if not defs:
        unique_serenedb_source_ids(ds["alias"] for ds in datasets)
    entries: list[dict[str, Any]] = []
    filtered_defs: dict[str, Any] = {}
    for ds in datasets:
        alias = ds["alias"]
        schema = defs.get(alias)
        if not isinstance(schema, dict):
            continue
        pk = ordered_search_key(catalog, alias, schema)
        filtered_schema = deepcopy(schema)
        if catalog.get("audience") == "public":
            if ds.get("disclosure") == "withheld":
                continue
            paths = disclosed_dataset_field_paths(catalog, ds)
            phys_map = (verified_physical_schemas or {}).get(alias)
            filtered_props = []
            for prop in (filtered_schema.get("properties") or ()):
                name = prop["name"]
                if (prop.get("physicalType") or "").strip().upper().endswith(("[]", "JSON", "BSON")):
                    continue
                if column_use(paths, name, defined_column_kind(prop)) != "whole":
                    continue
                if phys_map is not None:
                    phys_kind = phys_map.get(name, "unknown")
                    if column_use(paths, name, phys_kind) != "whole":
                        continue
                filtered_props.append(prop)
            filtered_schema["properties"] = filtered_props
        prop_names = {p["name"] for p in filtered_schema.get("properties", ())}
        if not pk or any(key not in prop_names for key in pk):
            continue
        filtered_schema["customProperties"] = [
            prop for prop in filtered_schema.get("customProperties", ())
            if (prop.get("vendor"), prop.get("property")) != ("ddk", "rowIdentity")
        ] + [{"vendor": "ddk", "property": "rowIdentity", "value": pk}]
        fields = infer_serenedb_fields(filtered_schema)
        if not fields.get("text"):
            continue
        filtered_defs[alias] = filtered_schema
        input_source = {"parquet": f"{base}/{alias}/*.parquet"}
        manifest = compile_serenedb_dataset_manifest(ds, filtered_schema, input_source=input_source)
        ddl = compile_serenedb_index_sql(alias, filtered_schema, input_source=input_source)
        text_fields = manifest["fields"]["text"]
        title_field = manifest["fields"].get("title") or (text_fields[0] if text_fields else None)
        snippet_sources = {"body": text_fields}
        if title_field:
            snippet_sources["title"] = [title_field]
        entries.append({
            "dataset": alias,
            "datasetId": ds["id"],
            "sourceId": ddl["sourceId"],
            "primaryKey": pk,
            "keyFields": pk,
            "keyEncoding": "raw" if len(pk) == 1 else "colon",
            "directTextFields": manifest["fields"]["text"],
            "snippetSourceFields": snippet_sources,
            "manifest": manifest,
            "ddl": ddl,
        })

    if entries:
        unique_serenedb_source_ids(entry["dataset"] for entry in entries)
    doc: dict[str, Any] = {
        "schemaVersion": "ddk-serenedb-export-v1",
        "catalogId": catalog["id"],
        "catalogVersion": catalog["version"],
        "audience": catalog["audience"],
        "adapter": SERENEDB_ADAPTER,
        "datasets": entries,
    }
    if catalog.get("audience") == "public":
        doc["physicalSchemaVerified"] = bool(
            verified_physical_schemas is not None
            and all(entry["dataset"] in verified_physical_schemas for entry in entries)
        )
    if entries:
        corpus_parquet_uri = f"{base}/_serenedb/corpus.parquet"
        corpus_label = str(catalog.get("title") or catalog.get("id") or "Search corpus").strip()[:200] or "Search corpus"
        doc["corpus"] = {
            "parquetUri": corpus_parquet_uri,
            "sql": compile_serenedb_corpus_sql(entries, defs=filtered_defs),
            "sources": [entry["sourceId"] for entry in entries],
            "sourceMap": {
                entry["sourceId"]: {
                    "dataset": entry["dataset"],
                    "keyFields": entry["keyFields"],
                    "keyEncoding": entry["keyEncoding"],
                    "snippetSourceFields": entry["snippetSourceFields"],
                }
                for entry in entries
            },
            "manifest": {
                "input": {"parquet": corpus_parquet_uri},
                "label": corpus_label,
                "fields": {
                    "title": "title",
                    "text": ["body"],
                    "url": "source_url",
                    "identifiers": "identifiers",
                    "date_default": "published",
                },
            },
        }
    if catalog.get("audience") == "public":
        # The public definitions are already filtered. Only the projected corpus has
        # a safe manifest input; a native manifest over the raw glob scans every column.
        for entry in entries:
            del entry["manifest"]
    return doc
