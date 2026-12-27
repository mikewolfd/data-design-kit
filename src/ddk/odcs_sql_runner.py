"""Bounded ODCS SQL quality counter and relationship join-metrics runner.

Compiles ODCS v3.x quality contracts and catalog relationships through
``ddk.odcs_sql_counters`` and executes the compiled SQL over local Parquet
inputs via one of:

1. ``duckdb-python`` (``duckdb`` Python package, lazy-imported),
2. ``duckdb-cli`` (``duckdb`` CLI binary over stdin with nonce-tagged JSON), or
3. ``docspec`` (``ddk.adapters.docspec.DocSpecAdapter`` when explicitly selected
   or when DuckDB is unavailable and ``DDK_DOCSPEC_BINARY`` / ``DDK_DOCSPEC_BIN``
   is configured).

Importing this module has zero hard dependency on ``duckdb`` or ``docspec``.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping, Sequence
from contextlib import ExitStack
from functools import lru_cache
import importlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile
from typing import Any
from urllib.parse import unquote, urlsplit
from urllib.request import url2pathname

from .documents import CodedError, read_json
from .odcs_sql_counters import (
    compile_odcs_quality_counters,
    compile_relationship_join_metrics_queries,
    counted,
    quote_sql_ident,
)
from .quality import QualityOperationalError, QualityResources

DEFAULT_SQL_RUNNER_RESOURCES = QualityResources(
    engineMemoryBytes=512 << 20,
    scratchBytes=1 << 30,
    readTimeoutSeconds=120,
)
_DEFAULT_THREADS: int = 2
_SUPPORTED_ENGINES: frozenset[str] = frozenset(
    {"auto", "duckdb", "duckdb-python", "duckdb-cli", "docspec"}
)
_DUCKDB_CLI_BASE_FLAGS: tuple[str, ...] = (
    "-no-init",
    "-batch",
    "-dark-mode",
    "-no-agent",
    "-bail",
    "-json",
)
_DUCKDB_CLI_OPTIONAL_FLAGS: frozenset[str] = frozenset(
    {"-no-init", "-batch", "-dark-mode", "-no-agent", "-bail"}
)
_DUCKDB_CLI_FLAGS_CACHE: dict[tuple[str, int, int], tuple[str, ...]] = {}
_ASSEMBLY_EXT = "urn:ddk:catalog:assembly"


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _quote_sql_string(value: str) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def _validate_resources_and_threads(
    resources: QualityResources | Mapping[str, Any] | None,
    threads: int,
) -> tuple[QualityResources, int]:
    if resources is None:
        resolved_resources = DEFAULT_SQL_RUNNER_RESOURCES
    elif isinstance(resources, QualityResources):
        resolved_resources = resources
    elif isinstance(resources, Mapping):
        resolved_resources = QualityResources(**resources)
    else:
        raise CodedError("QUALITY-LIMITS-INVALID", "resources must be a QualityResources instance.")
    if not _is_strict_int(threads) or threads < 1:
        raise CodedError("QUALITY-LIMITS-INVALID", f"threads must be a positive integer, got {threads!r}.")
    return resolved_resources, threads


def _duckdb_session_pragmas(
    temp_dir: Path,
    *,
    resources: QualityResources = DEFAULT_SQL_RUNNER_RESOURCES,
    threads: int = _DEFAULT_THREADS,
) -> tuple[str, ...]:
    """Return bounded DuckDB session pragmas mapped from ``QualityResources``."""
    res, checked_threads = _validate_resources_and_threads(resources, threads)
    mem_bytes = res.engineMemoryBytes
    scratch_bytes = res.scratchBytes
    op_bytes = max(1, (mem_bytes * 3) // 8)
    flush_bytes = min(1 << 20, max(1, mem_bytes // 16))
    return (
        f"SET memory_limit = {_quote_sql_string(f'{mem_bytes}B')};",
        f"SET threads = {checked_threads};",
        "SET preserve_insertion_order = false;",
        f"SET temp_directory = {_quote_sql_string(str(temp_dir.resolve()))};",
        f"SET max_temp_directory_size = {_quote_sql_string(f'{scratch_bytes}B')};",
        "SET autoload_known_extensions = false;",
        "SET autoinstall_known_extensions = false;",
        "SET TimeZone = 'UTC';",
        "SET enable_external_file_cache = false;",
        "SET disable_parquet_prefetching = true;",
        f"SET operator_memory_limit = {_quote_sql_string(f'{op_bytes}B')};",
        f"SET allocator_flush_threshold = {_quote_sql_string(f'{flush_bytes}B')};",
        f"SET allocator_bulk_deallocation_flush_threshold = {_quote_sql_string(f'{flush_bytes}B')};",
    )


def _extract_schema_object(
    contract: Mapping[str, Any],
    table_name: str | None = None,
) -> tuple[dict[str, Any], str]:
    """Return ``(schema_object, resolved_table_name)`` from an ODCS contract or schema object."""
    if not isinstance(contract, Mapping):
        raise CodedError("QUALITY-CONTRACT-INVALID", "Expected an ODCS DataContract or schema object mapping.")

    if isinstance(contract.get("schema"), Sequence) and not isinstance(
        contract.get("schema"), (str, bytes, bytearray)
    ):
        schema_list = list(contract["schema"])
        if not schema_list:
            raise CodedError("QUALITY-CONTRACT-INVALID", "ODCS contract contains an empty 'schema' array.")
        if table_name is None:
            if len(schema_list) != 1:
                raise CodedError(
                    "QUALITY-CONTRACT-INVALID",
                    f"ODCS contract has {len(schema_list)} schema objects; pass table_name."
                )
            schema_obj = schema_list[0]
        else:
            schema_obj = next(
                (
                    obj
                    for obj in schema_list
                    if isinstance(obj, Mapping) and table_name in {obj.get("name"), obj.get("id")}
                ),
                None,
            )
            if schema_obj is None:
                raise CodedError("QUALITY-CONTRACT-INVALID", f"ODCS contract does not define schema object {table_name!r}.")
        if not isinstance(schema_obj, Mapping):
            raise CodedError("QUALITY-CONTRACT-INVALID", "ODCS schema object must be a mapping.")
        resolved = table_name or str(schema_obj.get("name") or schema_obj.get("id") or "")
        if not resolved.strip():
            raise CodedError("QUALITY-CONTRACT-INVALID", "ODCS schema object missing non-empty 'name'.")
        return dict(schema_obj), resolved

    resolved = table_name or str(contract.get("name") or contract.get("id") or "")
    if not resolved.strip():
        raise CodedError("QUALITY-CONTRACT-INVALID", "ODCS schema object missing non-empty 'name'.")
    return dict(contract), resolved


def compile_contract_quality_counters(
    contract: Mapping[str, Any],
    table_name: str | None = None,
    *,
    table_schema: str | None = None,
    query_name: str | None = None,
    dialect: str = "duckdb",
    column_types: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Compile ODCS quality rules using ``ddk.odcs_sql_counters.compile_odcs_quality_counters``."""
    schema_obj, resolved_table = _extract_schema_object(contract, table_name=table_name)
    return compile_odcs_quality_counters(
        schema_obj,
        resolved_table,
        query_name=query_name,
        table_schema=table_schema,
        dialect=dialect,  # type: ignore[arg-type]
        column_types=column_types,
    )


def _normalize_catalog_for_join_metrics(
    catalog: Mapping[str, Any],
    dataset_tables: Mapping[str, str] | None = None,
) -> tuple[dict[str, Any], dict[str, str]]:
    """Normalize either an assembled DDK catalog or ``project.ddk.json`` for join compilation."""
    if "datasets" in catalog:
        norm = dict(catalog)
        tmap = dict(dataset_tables or {})
        return norm, tmap

    artifacts = catalog.get("artifacts")
    cat_block = catalog.get("catalog")
    if isinstance(artifacts, Mapping) and isinstance(cat_block, Mapping):
        datasets: list[dict[str, Any]] = []
        tmap = dict(dataset_tables or {})
        for alias, entry in sorted(artifacts.items()):
            if isinstance(entry, Mapping) and entry.get("kind") == "dataset":
                datasets.append({"alias": alias, **dict(entry)})
                if alias not in tmap and isinstance(entry.get("object"), str) and entry["object"]:
                    tmap[alias] = str(entry["object"])
        return (
            {
                "datasets": datasets,
                "relationships": list(cat_block.get("relationships") or ()),
            },
            tmap,
        )

    raise CodedError(
        "QUALITY-CATALOG-INVALID",
        "Expected an assembled DDK catalog dict ('datasets') or project.ddk.json ('artifacts')."
    )


def compile_catalog_join_metrics(
    catalog: Mapping[str, Any],
    *,
    table_schema: str | None = None,
    dataset_tables: Mapping[str, str] | None = None,
    dialect: str = "duckdb",
) -> dict[str, Any]:
    """Compile relationship join metrics via ``ddk.odcs_sql_counters``."""
    norm_catalog, table_map = _normalize_catalog_for_join_metrics(catalog, dataset_tables)
    return compile_relationship_join_metrics_queries(
        norm_catalog,
        table_schema=table_schema,
        dataset_tables=table_map or None,
        dialect=dialect,  # type: ignore[arg-type]
    )


def _normalize_parquet_paths(parquet_path: Path | str | Sequence[Path | str]) -> list[Path]:
    if isinstance(parquet_path, (Path, str)):
        raw_paths = [Path(parquet_path)]
    elif isinstance(parquet_path, Sequence) and not isinstance(parquet_path, (bytes, bytearray)):
        raw_paths = [Path(p) for p in parquet_path]
    else:
        raise CodedError("QUALITY-FILES-INVALID", "parquet_path must be a Path, string, or sequence of paths.")
    if not raw_paths:
        raise CodedError("QUALITY-FILES-INVALID", "parquet_path sequence must not be empty.")
    resolved = [p.resolve() for p in raw_paths]
    missing = [p.name for p in resolved if not p.is_file()]
    if missing:
        raise FileNotFoundError(f"Parquet file(s) not found: {missing}")
    return resolved


def _read_parquet_sql_expr(paths: Sequence[Path]) -> str:
    # A Parquet file's lowest and highest values leave NaN out, so DuckDB must not trust them.
    options = "hive_partitioning=false, can_have_nan=true"
    if len(paths) == 1:
        return f"read_parquet({_quote_sql_string(str(paths[0]))}, {options})"
    items = ", ".join(_quote_sql_string(str(p)) for p in paths)
    return f"read_parquet([{items}], union_by_name=false, {options})"


def _column_types(paths: Sequence[Path], engine_name: str) -> dict[str, Any]:
    """The type of each column in the files."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    try:
        schema = pq.read_schema(paths[0])
    except pa.ArrowInvalid as exc:
        raise QualityOperationalError("QUALITY-ENGINE-ERROR", f"{paths[0].name} is not a Parquet file: {exc}") from exc
    if engine_name != "docspec" and len({name.lower() for name in schema.names}) < len(set(schema.names)):
        raise CodedError("QUALITY-FILES-INVALID", f"{paths[0].name} has column names that differ only in case, and DuckDB "
                         "takes them for one. Rename a column, or use the docspec engine.")
    return {field.name: field.type for field in schema}


def _bounded_single_row_sql(sql: str) -> str:
    """Wrap a counter query in ``LIMIT 2`` so runaway multi-row SQL cannot exhaust RAM."""
    clean = str(sql).strip().rstrip(";").strip()
    if not clean:
        raise CodedError("QUALITY-SQL-EMPTY", "Expected a non-empty SQL query.")
    return f"SELECT * FROM (\n{clean}\n) AS _ddk_lim LIMIT 2"


def _resolve_docspec_binary(docspec_bin: Path | str | None = None) -> str | None:
    """Return configured executable docspec binary path, or None if absent/non-executable."""
    binary = (
        str(docspec_bin)
        if docspec_bin is not None
        else (os.environ.get("DDK_DOCSPEC_BINARY") or os.environ.get("DDK_DOCSPEC_BIN"))
    )
    if not binary:
        return None
    bin_path = Path(binary)
    if bin_path.is_file() and os.access(bin_path, os.X_OK):
        return str(bin_path)
    return None


def _resolve_duckdb_cli() -> str:
    duckdb_bin = shutil.which("duckdb")
    if not duckdb_bin:
        raise QualityOperationalError(
            "QUALITY-ENGINE-UNAVAILABLE",
            "'duckdb' CLI not found on PATH.",
        )
    return duckdb_bin


def _resolve_engine(engine: str, *, docspec_bin: Path | str | None = None) -> str:
    if engine not in _SUPPORTED_ENGINES:
        raise CodedError("QUALITY-ENGINE-UNSUPPORTED", f"Unsupported engine {engine!r} (valid: {sorted(_SUPPORTED_ENGINES)}).")
    if engine == "duckdb-python":
        try:
            importlib.import_module("duckdb")
        except ImportError as exc:
            raise QualityOperationalError(
                "QUALITY-ENGINE-UNAVAILABLE",
                "Requested engine='duckdb-python', but duckdb is not installed.",
            ) from exc
        return "duckdb-python"
    if engine == "duckdb-cli":
        _resolve_duckdb_cli()
        return "duckdb-cli"
    if engine == "duckdb":
        try:
            importlib.import_module("duckdb")
            return "duckdb-python"
        except ImportError:
            _resolve_duckdb_cli()
            return "duckdb-cli"
    if engine == "docspec":
        if _resolve_docspec_binary(docspec_bin) is None:
            raise QualityOperationalError(
                "QUALITY-ENGINE-UNAVAILABLE",
                "Requested engine='docspec', but DDK_DOCSPEC_BINARY / DDK_DOCSPEC_BIN is not set "
                "to an existing executable binary.",
            )
        return "docspec"

    try:
        importlib.import_module("duckdb")
        return "duckdb-python"
    except ImportError:
        pass
    if shutil.which("duckdb"):
        return "duckdb-cli"
    if _resolve_docspec_binary(docspec_bin) is not None:
        return "docspec"
    raise QualityOperationalError(
        "QUALITY-ENGINE-UNAVAILABLE",
        "No SQL quality engine available. Install Python 'duckdb', add 'duckdb' CLI to PATH, "
        "or set DDK_DOCSPEC_BINARY.",
    )


def _dialect_for_engine(engine_name: str) -> str:
    return "datafusion" if engine_name == "docspec" else "duckdb"


def _run_duckdb_cli_bounded(
    argv: Sequence[str],
    script: str,
    *,
    resources: QualityResources,
) -> tuple[int, str, str]:
    """Run DuckDB CLI on *script* within the time and output limits of *resources*."""
    from .adapters.native import run_bounded

    max_stdout, max_stderr = resources.maxEncodedMessageBytes, resources.maxStderrBytes
    timeout = float(resources.readTimeoutSeconds)
    try:
        with tempfile.TemporaryFile() as stdin:
            stdin.write(script.encode("utf-8"))
            stdin.seek(0)
            done = run_bounded(
                list(argv),
                timeout=timeout,
                limit=max(max_stdout, max_stderr),
                stop_on_stdout_limit=True,
                stdin=stdin,
            )
    except subprocess.TimeoutExpired as exc:
        raise QualityOperationalError(
            "QUALITY-TIMEOUT", f"DuckDB CLI did not stop after readTimeoutSeconds={timeout}."
        ) from exc
    except OSError as exc:
        raise QualityOperationalError(
            "QUALITY-CLI-IO", f"Failed to run DuckDB CLI {argv[0]!r}: {exc}"
        ) from exc
    if done["cancelled"]:
        raise KeyboardInterrupt
    if done["stdoutTruncated"] or len(done["stdout"]) > max_stdout:
        raise QualityOperationalError(
            "QUALITY-OUTPUT-LIMIT",
            f"DuckDB CLI stdout exceeded maxEncodedMessageBytes={max_stdout}.",
        )
    if done["stderrTruncated"] or len(done["stderr"]) > max_stderr:
        raise QualityOperationalError(
            "QUALITY-STDERR-LIMIT",
            f"DuckDB CLI stderr exceeded maxStderrBytes={max_stderr}.",
        )
    if done["timedOut"] or done["drainIncomplete"]:
        raise QualityOperationalError(
            "QUALITY-TIMEOUT", f"DuckDB CLI exceeded readTimeoutSeconds={timeout}."
        )
    try:
        stdout_text = done["stdout"].decode("utf-8")
    except UnicodeDecodeError as exc:
        raise QualityOperationalError(
            "QUALITY-PROTOCOL-ERROR",
            f"DuckDB CLI emitted invalid UTF-8 on stdout: {exc}",
        ) from exc
    return done["exitCode"], stdout_text, done["stderr"].decode("utf-8", errors="replace")


def _duckdb_cli_cache_key(duckdb_bin: str) -> tuple[str, int, int] | None:
    try:
        resolved = Path(duckdb_bin).resolve(strict=True)
        st = resolved.stat()
        return str(resolved), st.st_ino, st.st_mtime_ns
    except OSError:
        return None


def _extract_unrecognized_flags(stderr_text: str, current_flags: Sequence[str]) -> list[str]:
    low_err = stderr_text.lower()
    if not any(
        marker in low_err
        for marker in ("unrecognized option", "unknown option", "invalid option")
    ):
        return []
    return [
        flag
        for flag in current_flags
        if flag in _DUCKDB_CLI_OPTIONAL_FLAGS
        and re.search(rf"(?<![A-Za-z0-9_-]){re.escape(flag)}(?![A-Za-z0-9_-])", stderr_text)
    ]


def _duckdb_cli_run_raw(
    script: str,
    duckdb_bin: str,
    *,
    resources: QualityResources = DEFAULT_SQL_RUNNER_RESOURCES,
) -> str:
    """Run SQL script via DuckDB CLI stdin, stripping only unrecognized optional flags."""
    cache_key = _duckdb_cli_cache_key(duckdb_bin)
    flags = list(
        _DUCKDB_CLI_FLAGS_CACHE.get(cache_key, _DUCKDB_CLI_BASE_FLAGS)
        if cache_key is not None
        else _DUCKDB_CLI_BASE_FLAGS
    )
    rc = 1
    stdout_text = ""
    stderr_text = ""
    for _ in range(len(_DUCKDB_CLI_BASE_FLAGS)):
        rc, stdout_text, stderr_text = _run_duckdb_cli_bounded(
            [duckdb_bin, *flags],
            script,
            resources=resources,
        )
        if rc == 0:
            if cache_key is not None:
                _DUCKDB_CLI_FLAGS_CACHE[cache_key] = tuple(flags)
            return stdout_text.strip()
        if stdout_text.strip():
            break
        bad_flags = _extract_unrecognized_flags(stderr_text, flags)
        if not bad_flags:
            break
        flags = [flag for flag in flags if flag not in bad_flags]
    raise QualityOperationalError(
        "QUALITY-CLI-FAILED",
        f"DuckDB CLI query failed (exit {rc}): {stderr_text.strip()}",
    )


def _parse_duckdb_cli_json_stream(raw: str) -> list[list[dict[str, Any]]]:
    """Parse sequential top-level JSON arrays emitted by DuckDB CLI ``-json`` mode."""
    decoder = json.JSONDecoder()
    items: list[list[dict[str, Any]]] = []
    idx = 0
    length = len(raw)
    while idx < length:
        while idx < length and raw[idx].isspace():
            idx += 1
        if idx >= length:
            break
        try:
            obj, end_idx = decoder.raw_decode(raw, idx)
        except json.JSONDecodeError as exc:
            raise QualityOperationalError(
                "QUALITY-PROTOCOL-ERROR",
                f"Malformed JSON stream from DuckDB CLI at offset {idx}: {exc}",
            ) from exc
        if not isinstance(obj, list) or not all(isinstance(row, dict) for row in obj):
            raise QualityOperationalError(
                "QUALITY-PROTOCOL-ERROR",
                f"Unexpected DuckDB CLI JSON block shape: expected list[dict], got {type(obj).__name__}.",
            )
        items.append(obj)
        idx = end_idx
    return items


def _duckdb_cli_run_tagged_batch(
    preamble_lines: Sequence[str],
    query_blocks: Sequence[tuple[str, Sequence[str], str, Sequence[str]]],
    duckdb_bin: str,
    *,
    resources: QualityResources = DEFAULT_SQL_RUNNER_RESOURCES,
) -> dict[str, list[dict[str, Any]]]:
    """Execute multiple SQL queries in one DuckDB CLI process using nonce-tagged JSON blocks.

    Each entry in ``query_blocks`` is ``(query_name, setup_lines, query_sql, teardown_lines)``.
    """
    if not query_blocks:
        return {}
    nonce = secrets.token_hex(8)
    script_lines = list(preamble_lines)
    expected_tags: list[tuple[str, str]] = []
    for idx, (q_name, setup_lines, q_sql, teardown_lines) in enumerate(query_blocks):
        tag = f"__ddk_q_{nonce}_{idx}__"
        expected_tags.append((q_name, tag))
        script_lines.extend(setup_lines)
        script_lines.append(f"SELECT {_quote_sql_string(tag)} AS __ddk_tag;")
        script_lines.append(f"{_bounded_single_row_sql(q_sql)}\n;")
        script_lines.extend(teardown_lines)
    raw = _duckdb_cli_run_raw(
        "\n".join(script_lines) + "\n",
        duckdb_bin,
        resources=resources,
    )
    blocks = _parse_duckdb_cli_json_stream(raw)
    if len(blocks) != 2 * len(expected_tags):
        raise QualityOperationalError(
            "QUALITY-PROTOCOL-ERROR",
            f"DuckDB CLI batch returned {len(blocks)} JSON block(s); "
            f"expected {2 * len(expected_tags)} for {len(expected_tags)} query block(s).",
        )
    results: dict[str, list[dict[str, Any]]] = {}
    for idx, (q_name, tag) in enumerate(expected_tags):
        tag_block = blocks[2 * idx]
        data_block = blocks[2 * idx + 1]
        if tag_block != [{"__ddk_tag": tag}]:
            raise QualityOperationalError(
                "QUALITY-PROTOCOL-ERROR",
                f"DuckDB CLI batch tag mismatch for {q_name!r}: "
                f"expected {tag!r}, got {tag_block!r}.",
            )
        results[q_name] = data_block
    return results


def _duckdb_execute_all(conn: Any, sql: str) -> tuple[list[str], list[tuple[Any, ...]]]:
    """Execute one DuckDB statement and drain its full result before returning."""
    duckdb = importlib.import_module("duckdb")
    try:
        cur = conn.execute(sql)
        cols = [desc[0] for desc in (cur.description or ())]
        rows = cur.fetchall()
        return cols, rows
    except duckdb.Error as exc:
        raise QualityOperationalError(
            "QUALITY-ENGINE-ERROR",
            f"DuckDB execution failed: {exc}",
        ) from exc


def _execute_queries_on_views(
    views: Mapping[str, Sequence[Path]],
    queries: Sequence[Mapping[str, Any]],
    *,
    engine_name: str,
    duckdb_conn: Any = None,
    duckdb_temp_dir: Path | None = None,
    resources: QualityResources = DEFAULT_SQL_RUNNER_RESOURCES,
    threads: int = _DEFAULT_THREADS,
    docspec_bin: Path | str | None = None,
    docspec_limits: Mapping[str, Any] | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """Execute compiled SQL queries against named temp views on the selected engine."""
    if not queries:
        return {}

    if engine_name == "duckdb-python":
        duckdb = importlib.import_module("duckdb")
        owns_conn = duckdb_conn is None
        with ExitStack() as stack:
            temp_dir = (
                duckdb_temp_dir
                if duckdb_temp_dir is not None
                else Path(
                    stack.enter_context(tempfile.TemporaryDirectory(prefix="ddk_duckdb_"))
                )
            )
            try:
                conn = duckdb_conn if duckdb_conn is not None else duckdb.connect(":memory:")
            except duckdb.Error as exc:
                raise QualityOperationalError(
                    "QUALITY-ENGINE-ERROR",
                    f"Failed to open DuckDB connection: {exc}",
                ) from exc
            if owns_conn:
                stack.callback(conn.close)
                for pragma in _duckdb_session_pragmas(
                    temp_dir,
                    resources=resources,
                    threads=threads,
                ):
                    _duckdb_execute_all(conn, pragma)
            for vname, paths in views.items():
                _duckdb_execute_all(
                    conn,
                    f"CREATE OR REPLACE TEMP VIEW {quote_sql_ident(vname)} "
                    f"AS SELECT * FROM {_read_parquet_sql_expr(paths)};",
                )
            completed = False
            try:
                results: dict[str, list[dict[str, Any]]] = {}
                for q in queries:
                    cols, rows = _duckdb_execute_all(conn, _bounded_single_row_sql(q["sql"]))
                    results[str(q["name"])] = [dict(zip(cols, row)) for row in rows]
                completed = True
                return results
            finally:
                for vname in views:
                    try:
                        _duckdb_execute_all(
                            conn, f"DROP VIEW IF EXISTS {quote_sql_ident(vname)};"
                        )
                    except QualityOperationalError:
                        if completed:
                            raise

    if engine_name == "duckdb-cli":
        duckdb_bin = _resolve_duckdb_cli()
        with ExitStack() as stack:
            temp_dir = (
                duckdb_temp_dir
                if duckdb_temp_dir is not None
                else Path(
                    stack.enter_context(tempfile.TemporaryDirectory(prefix="ddk_duckdb_"))
                )
            )
            preamble_lines = [
                *_duckdb_session_pragmas(
                    temp_dir,
                    resources=resources,
                    threads=threads,
                ),
            ]
            for vname, paths in views.items():
                preamble_lines.append(
                    f"CREATE OR REPLACE TEMP VIEW {quote_sql_ident(vname)} "
                    f"AS SELECT * FROM {_read_parquet_sql_expr(paths)};"
                )
            teardown = [
                f"DROP VIEW IF EXISTS {quote_sql_ident(vname)};" for vname in views
            ]
            query_blocks: list[tuple[str, Sequence[str], str, Sequence[str]]] = []
            for idx, q in enumerate(queries):
                query_blocks.append(
                    (
                        str(q["name"]),
                        (),
                        str(q["sql"]),
                        teardown if idx == len(queries) - 1 else (),
                    )
                )
            return _duckdb_cli_run_tagged_batch(
                preamble_lines,
                query_blocks,
                duckdb_bin,
                resources=resources,
            )

    if engine_name == "docspec":
        docspec_mod = importlib.import_module("ddk.adapters.docspec")
        gate_mod = importlib.import_module("ddk.docspec_recipe_gate")
        docspec_adapter_cls = docspec_mod.DocSpecAdapter
        default_limits = dict(gate_mod.DEFAULT_DOCSPEC_GATE_LIMITS)
        if docspec_limits is not None:
            effective_limits = dict(docspec_limits)
        else:
            effective_limits = {
                **default_limits,
                "compute_threads": threads,
                "memory_bytes": resources.engineMemoryBytes,
                "scratch_bytes": resources.scratchBytes,
                "max_batch_bytes": resources.maxDecodedBatchBytes,
                "max_metadata_bytes": resources.maxMetadataBytes,
            }

        binary = _resolve_docspec_binary(docspec_bin)
        if binary is None:
            raise QualityOperationalError(
                "QUALITY-ENGINE-UNAVAILABLE",
                "DDK_DOCSPEC_BINARY / DDK_DOCSPEC_BIN is not set to an executable binary.",
            )
        inputs = []
        for vname, paths in views.items():
            if len(paths) != 1:
                raise QualityOperationalError(
                    "QUALITY-DOCSPEC-ERROR",
                    f"DocSpec engine requires a single Parquet file per input view ({vname!r} "
                    f"has {len(paths)} files).",
                )
            if columns := docspec_mod.nan_columns(paths[0]):
                raise CodedError("QUALITY-FILES-INVALID", f"{paths[0].name} has NaN in {columns}, which DocSpec can read as "
                                 "another number. Use null for a missing value, or a DuckDB engine.")
            inputs.append({"kind": "parquet", "name": vname, "path": str(paths[0])})
        with tempfile.TemporaryDirectory(prefix="ddk-quality-docspec-") as tmp:
            tmp_path = Path(tmp).resolve()
            adapter = docspec_adapter_cls(
                binary,
                effective_limits,
                timeout=resources.readTimeoutSeconds,
                capture_bytes=resources.maxEncodedMessageBytes,
                metadata_bytes=resources.maxMetadataBytes,
                evidence_dir=tmp_path / "evidence",
            )
            response = adapter.execute(
                {
                    "scratch": str(tmp_path / "scratch"),
                    "inputs": inputs,
                    "steps": [],
                    "outputs": [],
                    "queries": [{"name": q["name"], "sql": q["sql"]} for q in queries],
                },
                input_digests={},
            )
            if response.get("status") != "succeeded":
                raise QualityOperationalError(
                    "QUALITY-DOCSPEC-ERROR",
                    f"DocSpec quality execution failed: {response}",
                )
            return {
                item["name"]: list(item.get("data") or ())
                for item in response.get("result", {}).get("queries", ())
            }

    raise CodedError("QUALITY-ENGINE-UNSUPPORTED", f"Unsupported engine {engine_name!r}.")


def _classify_counter_value(
    rule_id: str,
    observed: Any,
    must_be: int,
    *,
    standalone: bool = False,
) -> tuple[str, str]:
    label = "Standalone counter" if standalone else "Counter"
    count = counted(observed)
    if count is None:
        return "failed", f"{label} {rule_id!r} returned {observed!r}, which is not a number."
    if count == must_be:
        return "passed", f"Observed {count} (expected {must_be})."
    return "failed", f"Observed {count} violation(s) (expected {must_be})."


def _warnings(advice: Sequence[Mapping[str, Any]], query_rows: Mapping[str, Any]) -> list[dict[str, Any]]:
    """What a table should fix, though it breaks no rule of its contract. These never change the decision."""
    found = []
    for item in advice:
        rows = query_rows.get(item["query"])
        count = counted(rows[0].get("n")) if isinstance(rows, list) and len(rows) == 1 else None
        if count != 0:
            found.append({"id": item["id"], "observed": count, "reason": item["description"]})
    return found


def _evaluate_compiled_dataset(
    *,
    table_name: str,
    paths: list[Path],
    display_files: list[str],
    compiled: Mapping[str, Any],
    engine_name: str,
    alias: str | None = None,
    duckdb_conn: Any = None,
    duckdb_temp_dir: Path | None = None,
    resources: QualityResources = DEFAULT_SQL_RUNNER_RESOURCES,
    threads: int = _DEFAULT_THREADS,
    docspec_bin: Path | str | None = None,
    docspec_limits: Mapping[str, Any] | None = None,
    tables: Mapping[str, Sequence[Path]] | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Execute one dataset's compiled counters and classify every rule fail-closed.

    ``tables`` holds every table that a rule may read beside its own.
    """
    unmapped = [
        {"id": str(item.get("id") or ""), "reason": str(item.get("reason") or "Unmapped rule.")}
        for item in (compiled.get("unmapped") or ())
    ]
    known, read, blind = {**(tables or {}), table_name: paths}, {table_name}, set()
    for rule in compiled.get("rules") or ():
        needs = set(rule.get("from", ()))
        read |= needs & set(known)
        if missing := sorted(needs - set(known)):
            blind.add(rule["query"])
            unmapped.append({"id": str(rule["id"]), "reason": f"The rule reads tables that are not here: {missing}."})
    queries = [query for query in compiled.get("queries") or () if query["name"] not in blind]
    advice = list(compiled.get("warnings") or ())
    queries += [{"name": item["query"], "sql": item["sql"]} for item in advice]
    query_rows = _execute_queries_on_views(
        {name: known[name] for name in sorted(read)},
        queries,
        engine_name=engine_name,
        duckdb_conn=duckdb_conn,
        duckdb_temp_dir=duckdb_temp_dir,
        resources=resources,
        threads=threads,
        docspec_bin=docspec_bin,
        docspec_limits=docspec_limits,
    )

    results: list[dict[str, Any]] = []
    violations: list[dict[str, Any]] = []
    rules_passed = 0
    rules_failed = 0

    for item in unmapped:
        violations.append(
            {
                "kind": "unmapped",
                "table_name": table_name,
                **({"alias": alias} if alias else {}),
                "rule_id": item["id"],
                "reason": item["reason"],
            }
        )

    for rule in compiled.get("rules") or ():
        if rule["query"] in blind:
            continue
        rid = str(rule["id"])
        q_name = str(rule["query"])
        col_name = rule.get("column")
        must_be = rule.get("mustBe", 0)
        rows = query_rows.get(q_name)

        status: str
        observed: Any = None
        reason: str
        if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], Mapping):
            status = "failed"
            reason = f"Query {q_name!r} did not return a single counter row."
        else:
            row = rows[0]
            if col_name is not None:
                if col_name not in row:
                    status = "failed"
                    reason = f"Query {q_name!r} omitted counter column {col_name!r}."
                else:
                    observed = row[col_name]
                    status, reason = _classify_counter_value(rid, observed, must_be)
            else:
                if rid in row:
                    observed = row[rid]
                elif len(row) == 1:
                    observed = next(iter(row.values()))
                else:
                    observed = None
                status, reason = _classify_counter_value(
                    rid, observed, must_be, standalone=True
                )

        if status == "passed":
            rules_passed += 1
        else:
            rules_failed += 1
            violations.append(
                {
                    "kind": str(rule.get("kind") or "rule"),
                    "table_name": table_name,
                    **({"alias": alias} if alias else {}),
                    "rule_id": rid,
                    "observed": observed,
                    "must_be": must_be,
                    "reason": reason,
                }
            )
        results.append(
            {
                "id": rid,
                "kind": str(rule.get("kind") or "rule"),
                "status": status,
                "observed": observed,
                "must_be": must_be,
                "reason": reason,
            }
        )

    dataset_report: dict[str, Any] = {
        "table_name": table_name,
        **({"alias": alias} if alias else {}),
        "parquet_files": display_files,
        "rules_checked": len(results),
        "rules_passed": rules_passed,
        "rules_failed": rules_failed,
        "unmapped": unmapped,
        "results": results,
        "warnings": _warnings(advice, query_rows),
    }
    return dataset_report, violations


def evaluate_parquet_quality(
    parquet_paths: Path | str | Sequence[Path | str],
    contract_or_schema: Mapping[str, Any],
    *,
    table_name: str | None = None,
    table_schema: str | None = None,
    engine: str = "auto",
    resources: QualityResources | Mapping[str, Any] = DEFAULT_SQL_RUNNER_RESOURCES,
    threads: int = _DEFAULT_THREADS,
    docspec_bin: Path | str | None = None,
    docspec_limits: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Compile and execute ODCS quality counters against one Parquet file or partition set."""
    checked_resources, checked_threads = _validate_resources_and_threads(resources, threads)
    paths = _normalize_parquet_paths(parquet_paths)
    engine_name = _resolve_engine(engine, docspec_bin=docspec_bin)
    dialect = _dialect_for_engine(engine_name)
    compiled = compile_contract_quality_counters(
        contract_or_schema,
        table_name=table_name,
        table_schema=table_schema,
        dialect=dialect,
        column_types=_column_types(paths, engine_name),
    )
    resolved_table = str(compiled["table"])
    ds_report, violations = _evaluate_compiled_dataset(
        table_name=resolved_table,
        paths=paths,
        display_files=[p.name for p in paths],
        compiled=compiled,
        engine_name=engine_name,
        resources=checked_resources,
        threads=checked_threads,
        docspec_bin=docspec_bin,
        docspec_limits=docspec_limits,
    )
    unmapped_count = len(ds_report["unmapped"])
    decision = "passed" if ds_report["rules_failed"] == 0 and unmapped_count == 0 else "failed"
    return {
        "decision": decision,
        "engine": engine_name,
        "dialect": dialect,
        "tables_checked": 1,
        "rules_checked": ds_report["rules_checked"],
        "rules_passed": ds_report["rules_passed"],
        "rules_failed": ds_report["rules_failed"],
        "unmapped_count": unmapped_count,
        "datasets": [ds_report],
        "join_metrics": [],
        "violations": violations,
    }


def _resolve_uri_or_path(raw: str, *, base_dirs: Sequence[Path]) -> Path:
    parts = urlsplit(raw)
    if parts.scheme == "file":
        return Path(url2pathname(unquote(parts.path))).resolve()
    if parts.scheme:
        raise CodedError("QUALITY-FILES-INVALID", f"Unsupported non-local URI for SQL runner: {raw!r}.")
    candidate = Path(raw)
    if candidate.is_absolute():
        return candidate.resolve()
    for base in base_dirs:
        joined = (base / candidate).resolve()
        if joined.exists():
            return joined
    if base_dirs:
        return (base_dirs[0] / candidate).resolve()
    return candidate.resolve()


@lru_cache(maxsize=64)
def _read_json_cached(path_str: str) -> Any:
    return read_json(path_str).value


def _load_odcs_schema_for_catalog_dataset(
    alias: str,
    ds: Mapping[str, Any],
    *,
    assembly_defs: Mapping[str, Any],
    base_dir: Path | None,
) -> dict[str, Any]:
    if isinstance(assembly_defs.get(alias), Mapping):
        return dict(assembly_defs[alias])
    if isinstance(ds.get("properties"), list):
        return dict(ds)
    defn = ds.get("definition")
    if isinstance(defn, Mapping):
        src = defn.get("source")
        uri = src.get("uri") if isinstance(src, Mapping) else None
        obj_name = defn.get("object")
        if isinstance(uri, str) and uri.strip():
            bases = [base_dir] if base_dir is not None else []
            contract_path = _resolve_uri_or_path(uri, base_dirs=bases)
            contract_doc = _read_json_cached(str(contract_path))
            schema_obj, _ = _extract_schema_object(
                contract_doc,
                table_name=str(obj_name) if isinstance(obj_name, str) and obj_name else None,
            )
            return schema_obj
    raise CodedError("QUALITY-CONTRACT-MISSING", f"Catalog does not contain an ODCS schema definition for dataset {alias!r}.")


def _select_catalog_representation_paths(
    alias: str,
    catalog: Mapping[str, Any],
    *,
    base_dirs: Sequence[Path],
) -> list[Path] | None:
    versions = [
        v for v in (catalog.get("versions") or ())
        if isinstance(v, Mapping) and v.get("dataset") == alias
    ]
    if not versions:
        return None

    chosen_version: Mapping[str, Any] | None = None
    cur_sel = catalog.get("currentSelection")
    if isinstance(cur_sel, Mapping) and isinstance(cur_sel.get("release"), str):
        releases = {
            r.get("id"): r
            for r in (catalog.get("releases") or ())
            if isinstance(r, Mapping) and isinstance(r.get("id"), str)
        }
        rel_rec = releases.get(cur_sel["release"])
        if isinstance(rel_rec, Mapping):
            member_ids = set(rel_rec.get("members") or ())
            rel_versions = [v for v in versions if v.get("id") in member_ids]
            if len(rel_versions) == 1:
                chosen_version = rel_versions[0]

    if chosen_version is None:
        present_versions = [v for v in versions if v.get("retention", "present") == "present"]
        if len(present_versions) == 1:
            chosen_version = present_versions[0]
        elif len(versions) == 1:
            chosen_version = versions[0]
        else:
            raise CodedError(
                "QUALITY-FILES-INVALID",
                f"Dataset {alias!r} has multiple versions in catalog; pass parquet_map to disambiguate."
            )

    version_id = chosen_version.get("id")
    reps = [
        r
        for r in (catalog.get("representations") or ())
        if isinstance(r, Mapping)
        and r.get("version") == version_id
        and r.get("availability", "available") == "available"
    ]
    if not reps:
        return None
    if len(reps) != 1:
        raise CodedError(
            "QUALITY-FILES-INVALID",
            f"Dataset {alias!r} version {version_id!r} has {len(reps)} representations; pass parquet_map."
        )
    rep = reps[0]
    loc = rep.get("location")
    if not isinstance(loc, str) or not loc.strip():
        ref_val = (chosen_version.get("reference") or {}).get("value")
        loc = ref_val.get("location") if isinstance(ref_val, Mapping) else None
    if not isinstance(loc, str) or not loc.strip():
        return None

    loc_path = _resolve_uri_or_path(loc, base_dirs=base_dirs)
    members = rep.get("members")
    if isinstance(members, Sequence) and not isinstance(members, (str, bytes, bytearray)) and members:
        paths: list[Path] = []
        for member in members:
            if not isinstance(member, Mapping):
                raise CodedError("QUALITY-FILES-INVALID", f"Invalid representation member entry for {alias!r}.")
            m_raw = member.get("location") or member.get("path")
            if not isinstance(m_raw, str) or not m_raw.strip():
                raise CodedError("QUALITY-FILES-INVALID", f"Representation member for {alias!r} missing path/location.")
            paths.append(_resolve_uri_or_path(m_raw, base_dirs=[loc_path, *base_dirs]))
        return _normalize_parquet_paths(paths)
    if loc_path.is_dir():
        parquet_children = sorted(p for p in loc_path.rglob("*.parquet") if p.is_file())
        if not parquet_children:
            raise FileNotFoundError(f"No Parquet files found under representation directory {loc_path}.")
        return _normalize_parquet_paths(parquet_children)
    return _normalize_parquet_paths(loc_path)


def _lookup_parquet_override(
    parquet_map: Mapping[str, Path | str | Sequence[Path | str]] | None,
    alias: str,
    table_name: str,
    *,
    base_dirs: Sequence[Path],
) -> list[Path] | None:
    if parquet_map is None:
        return None
    raw = parquet_map.get(alias)
    if raw is None and table_name in parquet_map:
        raw = parquet_map[table_name]
    if raw is None:
        return None
    if isinstance(raw, (Path, str)):
        raw_seq: Sequence[Path | str] = [raw]
    elif isinstance(raw, Sequence) and not isinstance(raw, (bytes, bytearray)):
        raw_seq = raw
    else:
        raise CodedError("QUALITY-FILES-INVALID", f"parquet_map[{alias!r}] must be a path or sequence of paths.")
    resolved = [
        _resolve_uri_or_path(str(item), base_dirs=base_dirs) if isinstance(item, str) else Path(item).resolve()
        for item in raw_seq
    ]
    return _normalize_parquet_paths(resolved)


def _fallback_data_dir_paths(
    alias: str,
    table_name: str,
    *,
    data_root: Path | None,
) -> list[Path] | None:
    if data_root is None:
        return None
    candidates = [
        data_root / f"{table_name}.parquet",
        data_root / f"{alias}.parquet",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return _normalize_parquet_paths(candidate)
    for subdir in (data_root / table_name, data_root / alias):
        if subdir.is_dir():
            parts = sorted(p for p in subdir.rglob("*.parquet") if p.is_file())
            if parts:
                return _normalize_parquet_paths(parts)
    return None


def _filter_selected_aliases(
    all_aliases: Collection[str],
    selected_aliases: Collection[str] | None,
) -> list[str]:
    if selected_aliases is None:
        return sorted(all_aliases)
    selected_set = set(selected_aliases)
    unknown = sorted(selected_set - set(all_aliases))
    if unknown:
        raise CodedError("QUALITY-DATASET-UNKNOWN", f"Unknown selected_aliases in catalog quality check: {unknown}")
    return sorted(selected_set)


def _filter_selected_relationships(
    raw_rels: Sequence[Any],
    active_set: set[str],
    selected_aliases: Collection[str] | None,
) -> list[Any]:
    if selected_aliases is None:
        return list(raw_rels)
    return [
        rel
        for rel in raw_rels
        if isinstance(rel, Mapping)
        and (rel.get("source") or {}).get("dataset") in active_set
        and (
            "dataset" not in (rel.get("target") or {})
            or "catalog" in (rel.get("target") or {})
            or (rel.get("target") or {}).get("dataset") in active_set
        )
    ]


def _format_display_files(abs_files: Sequence[Path], data_root: Path | None) -> list[str]:
    return [
        str(p.relative_to(data_root)) if data_root is not None and p.is_relative_to(data_root) else p.name
        for p in abs_files
    ]


def _index_manifest_contracts(
    manifest: Any,
) -> tuple[dict[str, list[Mapping[str, Any]]], dict[tuple[str, str], Mapping[str, Any]]]:
    if not isinstance(manifest, Mapping):
        raise CodedError("QUALITY-MANIFEST-INVALID", "manifest.json must be a JSON object.")
    raw_contracts = manifest.get("contracts")
    if (
        not isinstance(raw_contracts, Sequence)
        or isinstance(raw_contracts, (str, bytes, bytearray))
        or not raw_contracts
    ):
        raise CodedError("QUALITY-MANIFEST-INVALID", "manifest.json must contain a non-empty 'contracts' list.")

    by_path: dict[str, list[Mapping[str, Any]]] = {}
    by_path_and_table: dict[tuple[str, str], Mapping[str, Any]] = {}
    for idx, entry in enumerate(raw_contracts):
        if not isinstance(entry, Mapping):
            raise CodedError("QUALITY-MANIFEST-INVALID", f"manifest.json contracts[{idx}] must be an object.")
        c_rel = entry.get("contract_rel_path")
        if not isinstance(c_rel, str) or not c_rel.strip():
            raise CodedError(
                "QUALITY-MANIFEST-INVALID",
                f"manifest.json contracts[{idx}] missing non-empty 'contract_rel_path'."
            )
        by_path.setdefault(c_rel, []).append(entry)
        tbl = entry.get("table_name")
        if tbl is not None:
            if not isinstance(tbl, str) or not tbl.strip():
                raise CodedError(
                    "QUALITY-MANIFEST-INVALID",
                    f"manifest.json contracts[{idx}] has invalid 'table_name' {tbl!r}."
                )
            key = (c_rel, tbl)
            if key in by_path_and_table:
                raise CodedError(
                    "QUALITY-MANIFEST-INVALID",
                    f"Duplicate manifest.json contract/table entry {(c_rel, tbl)!r}."
                )
            by_path_and_table[key] = entry
    return by_path, by_path_and_table


def _match_manifest_entry(
    contract_rel: str,
    declared_obj: Any,
    resolved_table: str,
    by_path: Mapping[str, list[Mapping[str, Any]]],
    by_path_and_table: Mapping[tuple[str, str], Mapping[str, Any]],
) -> Mapping[str, Any] | None:
    if isinstance(declared_obj, str) and declared_obj.strip():
        matched = by_path_and_table.get((contract_rel, declared_obj))
        if matched is not None:
            return matched
    matched = by_path_and_table.get((contract_rel, resolved_table))
    if matched is not None:
        return matched
    candidates = by_path.get(contract_rel) or ()
    if len(candidates) == 1:
        return candidates[0]
    if len(candidates) > 1:
        raise CodedError(
            "QUALITY-MANIFEST-INVALID",
            f"Ambiguous manifest.json entries for contract {contract_rel!r}; "
            f"none matched table {resolved_table!r}."
        )
    return None


def _manifest_entry_parquet_rel_files(entry: Mapping[str, Any]) -> list[str]:
    if "partitions" in entry:
        parts = entry.get("partitions")
        if (
            not isinstance(parts, Sequence)
            or isinstance(parts, (str, bytes, bytearray))
            or not parts
        ):
            raise CodedError(
                "QUALITY-MANIFEST-INVALID",
                f"Manifest entry for {entry.get('contract_rel_path')!r} has invalid 'partitions'."
            )
        raw_members: Sequence[Any] = parts
    else:
        raw_members = (entry,)
    rel_files: list[str] = []
    for member in raw_members:
        if not isinstance(member, Mapping):
            raise CodedError(
                "QUALITY-MANIFEST-INVALID",
                f"Manifest member for {entry.get('contract_rel_path')!r} must be an object."
            )
        pq_rel = member.get("parquet_rel_path")
        if not isinstance(pq_rel, str) or not pq_rel.strip():
            raise CodedError(
                "QUALITY-MANIFEST-INVALID",
                f"Manifest member for {entry.get('contract_rel_path')!r} missing 'parquet_rel_path'."
            )
        rel_files.append(pq_rel)
    return rel_files


def _resolve_catalog_inputs(
    catalog_or_dir: Mapping[str, Any] | Path | str,
    *,
    data_dir: Path | str | None,
    parquet_map: Mapping[str, Path | str | Sequence[Path | str]] | None,
    selected_aliases: Collection[str] | None,
) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, str]]:
    """Resolve datasets, schemas, Parquet paths, and join-metric catalog structure."""
    _read_json_cached.cache_clear()
    base_dir: Path | None = None
    manifest: Mapping[str, Any] | None = None
    doc: Mapping[str, Any]

    if isinstance(catalog_or_dir, Mapping):
        doc = catalog_or_dir
    elif isinstance(catalog_or_dir, (Path, str)):
        target = Path(catalog_or_dir).resolve()
        if not target.exists():
            raise FileNotFoundError(f"Catalog or project path does not exist: {catalog_or_dir!r}")
        if target.is_dir():
            base_dir = target
            if (target / "project.ddk.json").is_file() and (target / "manifest.json").is_file():
                doc = _read_json_cached(str(target / "project.ddk.json"))
                manifest = _read_json_cached(str(target / "manifest.json"))
            elif (target / "catalog.ddk.json").is_file():
                doc = _read_json_cached(str(target / "catalog.ddk.json"))
            elif (target / "catalog.json").is_file():
                doc = _read_json_cached(str(target / "catalog.json"))
            elif (target / "project.ddk.json").is_file():
                doc = _read_json_cached(str(target / "project.ddk.json"))
            else:
                raise FileNotFoundError(
                    f"Directory {target} does not contain catalog.ddk.json, catalog.json, or project.ddk.json."
                )
        else:
            base_dir = target.parent
            doc = _read_json_cached(str(target))
            if (
                isinstance(doc, Mapping)
                and "artifacts" in doc
                and (base_dir / "manifest.json").is_file()
            ):
                manifest = _read_json_cached(str(base_dir / "manifest.json"))
    else:
        raise CodedError("QUALITY-CATALOG-INVALID", "catalog_or_dir must be a directory path, file path, or mapping.")

    if not isinstance(doc, Mapping):
        raise CodedError("QUALITY-CATALOG-INVALID", "Catalog or project document must be a JSON object.")

    data_root = Path(data_dir).resolve() if data_dir is not None else base_dir
    base_dirs = [d for d in (data_root, base_dir) if d is not None]

    dataset_specs: list[dict[str, Any]] = []
    dataset_tables: dict[str, str] = {}

    if "datasets" in doc:
        raw_datasets = doc.get("datasets")
        if not isinstance(raw_datasets, Sequence) or isinstance(raw_datasets, (str, bytes, bytearray)):
            raise CodedError("QUALITY-CATALOG-INVALID", "Catalog 'datasets' must be a list.")
        by_alias: dict[str, Mapping[str, Any]] = {}
        for ds in raw_datasets:
            if isinstance(ds, Mapping) and isinstance(ds.get("alias"), str) and ds["alias"]:
                by_alias[ds["alias"]] = ds
        active_aliases = _filter_selected_aliases(by_alias, selected_aliases)

        assembly = (doc.get("extensions") or {}).get(_ASSEMBLY_EXT) or {}
        assembly_defs = assembly.get("datasetDefinitions") or {}

        for alias in active_aliases:
            ds = by_alias[alias]
            schema_obj = _load_odcs_schema_for_catalog_dataset(
                alias,
                ds,
                assembly_defs=assembly_defs,
                base_dir=base_dir,
            )
            defn = ds.get("definition") if isinstance(ds.get("definition"), Mapping) else {}
            table_name = str(
                schema_obj.get("name")
                or defn.get("object")
                or alias.rpartition("/")[2]
                or alias
            )
            abs_files = _lookup_parquet_override(
                parquet_map, alias, table_name, base_dirs=base_dirs
            )
            if abs_files is None:
                abs_files = _select_catalog_representation_paths(
                    alias, doc, base_dirs=base_dirs
                )
            if abs_files is None:
                abs_files = _fallback_data_dir_paths(alias, table_name, data_root=data_root)
            if abs_files is None:
                raise CodedError(
                    "QUALITY-FILES-MISSING",
                    f"No Parquet file mapping found for dataset {alias!r}; pass parquet_map or data_dir."
                )
            dataset_tables[alias] = table_name
            dataset_specs.append(
                {
                    "alias": alias,
                    "table_name": table_name,
                    "schema_obj": schema_obj,
                    "abs_files": abs_files,
                    "display_files": _format_display_files(abs_files, data_root),
                }
            )
        active_set = set(active_aliases)
        norm_catalog = {
            "datasets": [
                {"alias": alias, **dict(by_alias[alias])} for alias in active_aliases
            ],
            "relationships": _filter_selected_relationships(
                doc.get("relationships") or (), active_set, selected_aliases
            ),
        }
        return dataset_specs, norm_catalog, dataset_tables

    if "artifacts" in doc and isinstance(doc.get("artifacts"), Mapping):
        project_datasets = {
            alias: ds
            for alias, ds in sorted(doc["artifacts"].items())
            if isinstance(ds, Mapping) and ds.get("kind") == "dataset"
        }
        active_aliases = _filter_selected_aliases(project_datasets, selected_aliases)

        by_path: dict[str, list[Mapping[str, Any]]] = {}
        by_path_and_table: dict[tuple[str, str], Mapping[str, Any]] = {}
        if manifest is not None:
            by_path, by_path_and_table = _index_manifest_contracts(manifest)

        for alias in active_aliases:
            ds_art = project_datasets[alias]
            contract_rel = ds_art.get("path")
            if not isinstance(contract_rel, str) or not contract_rel.strip():
                raise CodedError("QUALITY-CATALOG-INVALID", f"Dataset {alias!r} missing contract 'path'.")
            contract_path = _resolve_uri_or_path(
                contract_rel,
                base_dirs=[d for d in (base_dir,) if d is not None],
            )
            contract_doc = _read_json_cached(str(contract_path))
            declared_obj = ds_art.get("object")
            schema_obj, resolved_table = _extract_schema_object(
                contract_doc,
                table_name=str(declared_obj) if isinstance(declared_obj, str) and declared_obj else None,
            )
            entry = (
                _match_manifest_entry(
                    contract_rel,
                    declared_obj,
                    resolved_table,
                    by_path,
                    by_path_and_table,
                )
                if manifest is not None
                else None
            )
            table_name = str(
                (declared_obj if isinstance(declared_obj, str) and declared_obj else None)
                or (entry.get("table_name") if entry else None)
                or resolved_table
            )
            abs_files = _lookup_parquet_override(
                parquet_map, alias, table_name, base_dirs=base_dirs
            )
            if abs_files is not None:
                display_files = _format_display_files(abs_files, data_root)
            elif entry is not None:
                if data_root is None:
                    raise CodedError("QUALITY-FILES-MISSING", "data_dir is required to resolve manifest parquet_rel_path values.")
                rel_files = _manifest_entry_parquet_rel_files(entry)
                abs_files = _normalize_parquet_paths([data_root / rf for rf in rel_files])
                display_files = rel_files
            else:
                abs_files = _fallback_data_dir_paths(alias, table_name, data_root=data_root)
                if abs_files is None:
                    raise CodedError(
                        "QUALITY-FILES-MISSING",
                        f"No Parquet file mapping found for dataset {alias!r}; pass manifest.json, parquet_map, or data_dir."
                    )
                display_files = _format_display_files(abs_files, data_root)
            dataset_tables[alias] = table_name
            dataset_specs.append(
                {
                    "alias": alias,
                    "table_name": table_name,
                    "schema_obj": schema_obj,
                    "abs_files": abs_files,
                    "display_files": display_files,
                }
            )

        active_set = set(active_aliases)
        cat_block = doc.get("catalog") if isinstance(doc.get("catalog"), Mapping) else {}
        norm_catalog = {
            "artifacts": {a: project_datasets[a] for a in active_aliases},
            "catalog": {
                "relationships": _filter_selected_relationships(
                    cat_block.get("relationships") or (), active_set, selected_aliases
                )
            },
        }
        return dataset_specs, norm_catalog, dataset_tables

    raise CodedError(
        "QUALITY-CATALOG-INVALID",
        "Expected an assembled DDK catalog ('datasets') or project.ddk.json ('artifacts')."
    )


def evaluate_catalog_quality(
    catalog_or_dir: Mapping[str, Any] | Path | str,
    *,
    data_dir: Path | str | None = None,
    parquet_map: Mapping[str, Path | str | Sequence[Path | str]] | None = None,
    engine: str = "auto",
    include_join_metrics: bool = True,
    selected_aliases: Collection[str] | None = None,
    resources: QualityResources | Mapping[str, Any] = DEFAULT_SQL_RUNNER_RESOURCES,
    threads: int = _DEFAULT_THREADS,
    docspec_bin: Path | str | None = None,
    docspec_limits: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Evaluate compiled ODCS quality counters and join metrics across a DDK catalog or project."""
    checked_resources, checked_threads = _validate_resources_and_threads(resources, threads)
    dataset_specs, norm_catalog, dataset_tables = _resolve_catalog_inputs(
        catalog_or_dir,
        data_dir=data_dir,
        parquet_map=parquet_map,
        selected_aliases=selected_aliases,
    )
    engine_name = _resolve_engine(engine, docspec_bin=docspec_bin)
    dialect = _dialect_for_engine(engine_name)

    dataset_reports: list[dict[str, Any]] = []
    violations: list[dict[str, Any]] = []
    views_for_joins: dict[str, list[Path]] = {}
    total_checked = 0
    total_passed = 0
    total_failed = 0
    total_unmapped = 0

    with ExitStack() as stack:
        duckdb_temp_dir: Path | None = None
        duckdb_conn: Any = None
        if engine_name in {"duckdb-python", "duckdb-cli"}:
            duckdb_temp_dir = Path(
                stack.enter_context(tempfile.TemporaryDirectory(prefix="ddk_duckdb_"))
            )
        if engine_name == "duckdb-python":
            duckdb = importlib.import_module("duckdb")
            try:
                duckdb_conn = duckdb.connect(":memory:")
            except duckdb.Error as exc:
                raise QualityOperationalError(
                    "QUALITY-ENGINE-ERROR",
                    f"Failed to open DuckDB connection: {exc}",
                ) from exc
            stack.callback(duckdb_conn.close)
            assert duckdb_temp_dir is not None
            for pragma in _duckdb_session_pragmas(
                duckdb_temp_dir,
                resources=checked_resources,
                threads=checked_threads,
            ):
                _duckdb_execute_all(duckdb_conn, pragma)

        for spec in dataset_specs:
            alias = str(spec["alias"])
            table_name = str(spec["table_name"])
            abs_files: list[Path] = list(spec["abs_files"])
            display_files: list[str] = list(spec["display_files"])
            if table_name in views_for_joins:
                raise CodedError(
                    "QUALITY-TABLE-REPEATED",
                    f"Duplicate table_name {table_name!r} across catalog aliases "
                    f"(collides on alias {alias!r}); cannot register unambiguous SQL views."
                )
            views_for_joins[table_name] = abs_files

            compiled = compile_odcs_quality_counters(
                spec["schema_obj"],
                table_name,
                table_schema=None,
                dialect=dialect,
                column_types=_column_types(abs_files, engine_name),
            )
            ds_report, ds_violations = _evaluate_compiled_dataset(
                table_name=table_name,
                paths=abs_files,
                display_files=display_files,
                compiled=compiled,
                engine_name=engine_name,
                alias=alias,
                duckdb_conn=duckdb_conn,
                duckdb_temp_dir=duckdb_temp_dir,
                resources=checked_resources,
                threads=checked_threads,
                docspec_bin=docspec_bin,
                docspec_limits=docspec_limits,
                tables={str(other["table_name"]): list(other["abs_files"]) for other in dataset_specs},
            )
            dataset_reports.append(ds_report)
            violations.extend(ds_violations)
            total_checked += ds_report["rules_checked"]
            total_passed += ds_report["rules_passed"]
            total_failed += ds_report["rules_failed"]
            total_unmapped += len(ds_report["unmapped"])

        join_metrics_report: list[dict[str, Any]] = []
        if include_join_metrics:
            compiled_joins = compile_catalog_join_metrics(
                norm_catalog,
                table_schema=None,
                dataset_tables=dataset_tables,
                dialect=dialect,
            )
            for skipped in compiled_joins.get("skipped") or ():
                join_metrics_report.append(
                    {
                        "relationship_id": skipped["relationshipId"],
                        "status": "skipped",
                        "reason": skipped["reason"],
                    }
                )
            join_rows: dict[str, list[dict[str, Any]]] = {}
            join_queries_by_name = {
                str(q["name"]): q for q in (compiled_joins.get("queries") or ())
            }
            compiled_rels = list(compiled_joins.get("relationships") or ())
            if engine_name == "duckdb-cli" and compiled_rels:
                duckdb_bin = _resolve_duckdb_cli()
                assert duckdb_temp_dir is not None
                preamble_lines = list(
                    _duckdb_session_pragmas(
                        duckdb_temp_dir,
                        resources=checked_resources,
                        threads=checked_threads,
                    )
                )
                query_blocks: list[tuple[str, Sequence[str], str, Sequence[str]]] = []
                for rel in compiled_rels:
                    src_tbl = dataset_tables[rel["source"]]
                    tgt_tbl = dataset_tables[rel["target"]]
                    rel_views = {src_tbl: views_for_joins[src_tbl]}
                    if tgt_tbl != src_tbl:
                        rel_views[tgt_tbl] = views_for_joins[tgt_tbl]
                    setup_lines = [
                        f"CREATE OR REPLACE TEMP VIEW {quote_sql_ident(vname)} "
                        f"AS SELECT * FROM {_read_parquet_sql_expr(vpaths)};"
                        for vname, vpaths in rel_views.items()
                    ]
                    teardown_lines = [
                        f"DROP VIEW IF EXISTS {quote_sql_ident(vname)};" for vname in rel_views
                    ]
                    q_entry = join_queries_by_name[str(rel["query"])]
                    query_blocks.append(
                        (
                            str(q_entry["name"]),
                            setup_lines,
                            str(q_entry["sql"]),
                            teardown_lines,
                        )
                    )
                join_rows = _duckdb_cli_run_tagged_batch(
                    preamble_lines,
                    query_blocks,
                    duckdb_bin,
                    resources=checked_resources,
                )
            else:
                for rel in compiled_rels:
                    src_tbl = dataset_tables[rel["source"]]
                    tgt_tbl = dataset_tables[rel["target"]]
                    rel_views = {src_tbl: views_for_joins[src_tbl]}
                    if tgt_tbl != src_tbl:
                        rel_views[tgt_tbl] = views_for_joins[tgt_tbl]
                    q_entry = join_queries_by_name[str(rel["query"])]
                    join_rows.update(
                        _execute_queries_on_views(
                            rel_views,
                            [q_entry],
                            engine_name=engine_name,
                            duckdb_conn=duckdb_conn,
                            duckdb_temp_dir=duckdb_temp_dir,
                            resources=checked_resources,
                            threads=checked_threads,
                            docspec_bin=docspec_bin,
                            docspec_limits=docspec_limits,
                        )
                    )

            for rel in compiled_rels:
                rel_id = rel["relationshipId"]
                rows = join_rows.get(rel["query"])
                if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], Mapping):
                    join_metrics_report.append(
                        {
                            "relationship_id": rel_id,
                            "source": rel["source"],
                            "target": rel["target"],
                            "status": "failed",
                            "reason": "Join metrics query did not return a single row.",
                        }
                    )
                    violations.append(
                        {
                            "kind": "join_orphan",
                            "relationship_id": rel_id,
                            "source": rel["source"],
                            "target": rel["target"],
                            "reason": "Join metrics query did not return a single row.",
                        }
                    )
                    continue
                row = rows[0]
                unmatched = row.get("unmatched_rows")
                if not _is_strict_int(unmatched):
                    status = "failed"
                    reason = f"Join metric unmatched_rows returned non-integer {unmatched!r}."
                elif unmatched == 0:
                    status = "passed"
                    reason = "All eligible source rows matched target keys."
                else:
                    status = "failed"
                    reason = f"Observed {unmatched} unmatched orphan source row(s)."
                join_metrics_report.append(
                    {
                        "relationship_id": rel_id,
                        "source": rel["source"],
                        "target": rel["target"],
                        "status": status,
                        "source_row_count": row.get("source_row_count"),
                        "eligible_source_rows": row.get("eligible_source_rows"),
                        "matched_rows": row.get("matched_rows"),
                        "unmatched_rows": unmatched,
                        "reason": reason,
                    }
                )
                if status == "failed":
                    violations.append(
                        {
                            "kind": "join_orphan",
                            "relationship_id": rel_id,
                            "source": rel["source"],
                            "target": rel["target"],
                            "observed": unmatched,
                            "must_be": 0,
                            "reason": reason,
                        }
                    )

    decision = "passed" if not violations and total_unmapped == 0 else "failed"
    return {
        "decision": decision,
        "engine": engine_name,
        "dialect": dialect,
        "tables_checked": len(dataset_reports),
        "rules_checked": total_checked,
        "rules_passed": total_passed,
        "rules_failed": total_failed,
        "unmapped_count": total_unmapped,
        "datasets": dataset_reports,
        "join_metrics": join_metrics_report,
        "violations": violations,
    }


def format_quality_report_human(report: Mapping[str, Any]) -> str:
    """Format a quality-counters report as concise human-readable text."""
    lines = [
        (
            f"DDK quality-counters {report['decision']} "
            f"(engine={report['engine']}, dialect={report.get('dialect', 'unknown')}, "
            f"tables={report['tables_checked']}, "
            f"rules={report['rules_passed']}/{report['rules_checked']} passed, "
            f"unmapped={report['unmapped_count']})"
        )
    ]
    for ds in report.get("datasets") or ():
        ds_label = ds.get("alias") or ds.get("table_name")
        lines.append(
            f"  dataset {ds_label}: {ds['rules_passed']}/{ds['rules_checked']} passed, "
            f"{ds['rules_failed']} failed, {len(ds.get('unmapped') or ())} unmapped"
        )
        for item in ds.get("warnings") or ():
            count = "an unknown number" if item["observed"] is None else item["observed"]
            lines.append(f"  WARNING {ds_label}.{item['id']}: found {count}. {item['reason']}")
    for jm in report.get("join_metrics") or ():
        if jm["status"] == "skipped":
            lines.append(f"  join {jm['relationship_id']}: skipped ({jm['reason']})")
        else:
            lines.append(
                f"  join {jm['relationship_id']} ({jm['source']} -> {jm['target']}): "
                f"{jm['status']} (matched={jm.get('matched_rows')}, unmatched={jm.get('unmatched_rows')})"
            )
    for v in report.get("violations") or ():
        if v.get("kind") == "join_orphan":
            lines.append(f"  VIOLATION [{v['kind']}] {v['relationship_id']}: {v['reason']}")
        else:
            target = v.get("alias") or v.get("table_name")
            lines.append(f"  VIOLATION [{v['kind']}] {target}.{v['rule_id']}: {v['reason']}")
    return "\n".join(lines)
