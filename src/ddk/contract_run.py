"""Turn a project's contracts into one DocSpec job, start it, and catalog its record (ADR-018).

A contract says where a table's files are and how each column is worked out. The project's own reader
opens the files, DocSpec computes the rows, and the catalog build binds the result. This module only
connects them.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
import re
import shutil
from typing import Any, TYPE_CHECKING

from .core import load_project
from .documents import CodedError, json_dumps, parse_json, resolve_path
from .odcs_sql_counters import compile_odcs_quality_counters, tables_read
from .policies import ddk_annotations
from .results import ReportBuilder, decision, diagnostic

if TYPE_CHECKING:
    import pyarrow as pa

    from .inventory import Artifact, ProjectInventory

REQUIREMENT, GROUP = "DDK-CATALOG-016", "catalog.run"
JOB_ALIAS = "contract-run"
SHOWN_ROWS = 200
READER_OUTPUT_LIMIT = 16 << 20
_NAME = re.compile(r"[a-z][a-z0-9_]*")
_PARAMETER = re.compile(r"\{([a-z_]+)\}")
_ARROW_NAMES = {
    "string": "Utf8", "bool": "Boolean", "float": "Float32", "double": "Float64", "date32[day]": "Date32",
    **{f"{sign}int{size}": f"{sign.upper()}{'i' if sign else 'I'}nt{size}" for sign in ("", "u") for size in (8, 16, 32, 64)},
}


@dataclass(frozen=True)
class Table:
    """One table that a run builds."""

    alias: str
    name: str
    artifact: Artifact
    build: Mapping[str, Any]
    needs: tuple[str, ...]

    @property
    def columns(self) -> list[dict[str, Any]]:
        return self.artifact.effective["properties"]

    @property
    def servers(self) -> list[dict[str, Any]]:
        return [] if "sql" in self.build else self.artifact.value.get("servers", [])


def _setting(item: Mapping[str, Any], name: str) -> dict[str, Any] | None:
    """The one value of a `vendor: ddk` custom property that holds a run setting."""
    values = ddk_annotations(item, name)
    if not values:
        return None
    if len(values) > 1 or not isinstance(values[0], dict):
        raise CodedError("CATALOG-RUN-SETTING", f"Write the ddk setting {name!r} once, as an object.")
    return values[0]


def _known(value: Mapping[str, Any], names: set[str], where: str) -> None:
    if unknown := sorted(set(value) - names):
        raise CodedError("CATALOG-RUN-SETTING", f"{where} has unknown settings {unknown}. Use {sorted(names)}.")


def plan_tables(inventory: ProjectInventory, selected: Iterable[str] = ()) -> list[Table]:
    """The tables to build, each after the tables it reads. An empty selection means every table."""
    joins = _run_settings(inventory).get("joins", {})
    tables: dict[str, Table] = {}
    for alias, artifact in sorted(inventory.artifacts.items()):
        if artifact.kind != "dataset" or artifact.namespace or artifact.effective is None:
            continue
        build = _setting(artifact.effective, "build")
        if build is None:
            continue
        name = artifact.effective["name"]
        _known(build, {"compare", "from", "group", "join", "sql", "values", "where"}, f"The build setting of {name}")
        if "sql" in build and set(build) - {"compare", "sql", "from"}:
            raise CodedError("CATALOG-RUN-SETTING", f"{name} is built by a SQL file, so put its joins and filters there.")
        if any(not _NAME.fullmatch(value) for value in build.get("values", {})):
            raise CodedError("CATALOG-RUN-NAME", f"Name the values of {name} with lowercase letters, digits and _.")
        if not _NAME.fullmatch(name):
            raise CodedError("CATALOG-RUN-NAME", f"Rename the table {name!r}: use lowercase letters, digits and _.")
        if name in tables:
            raise CodedError("CATALOG-RUN-NAME", f"Two contracts build a table named {name!r}.")
        if missing := sorted(set(build.get("join", {})) - set(joins)):
            raise CodedError("CATALOG-RUN-SETTING", f"{name} uses joins that the project does not define: {missing}.")
        aliases = [_alias(joins, join) for join in build.get("join", {})]
        if len(set(aliases)) < len(aliases):
            raise CodedError("CATALOG-RUN-SETTING", f"Two joins of {name} use the same name for their rows: {sorted(aliases)}.")
        needs = (*build.get("from", ()), *(joins[join]["table"] for join in build.get("join", {})),
                 *tables_read(artifact.effective))
        tables[name] = Table(alias, name, artifact, build, needs)
    wanted = list(selected) or sorted(tables)
    ordered: dict[str, Table] = {}

    def visit(name: str, readers: tuple[str, ...]) -> None:
        if name in readers:
            raise CodedError("CATALOG-RUN-CYCLE", f"These tables read each other: {' > '.join((*readers, name))}.")
        if name not in tables:
            raise CodedError("CATALOG-RUN-TABLE-UNKNOWN", f"No contract with a build setting makes the table {name!r}.")
        if name not in ordered:
            for need in tables[name].needs:
                visit(need, (*readers, name))
            ordered[name] = tables[name]

    for name in wanted:
        visit(name, ())
    if not ordered:
        raise CodedError("CATALOG-RUN-TABLE-UNKNOWN", "No contract in this project has a build setting.")
    return list(ordered.values())


def _run_settings(inventory: ProjectInventory) -> dict[str, Any]:
    return inventory.projects[""].value.get("run", {})


def _alias(joins: Mapping[str, Any], name: str) -> str:
    return joins[name].get("as", name)


def _filled(template: str, values: Mapping[str, Any], where: str) -> str:
    names = set(_PARAMETER.findall(template))
    if names != set(values):
        raise CodedError("CATALOG-RUN-SETTING", f"{where} must set {sorted(names)}, not {sorted(values)}.")
    return _PARAMETER.sub(lambda match: str(values[match[1]]), template)


def _arrow_name(column: dict[str, Any]) -> str:
    import pyarrow as pa

    from .docspec_recipe_gate import UnmappedSchemaError, odcs_property_to_pyarrow
    try:
        dtype = odcs_property_to_pyarrow(column, pa)
    except UnmappedSchemaError as exc:
        raise CodedError("CATALOG-RUN-TYPE", str(exc)) from exc
    if pa.types.is_decimal128(dtype):
        return f"Decimal128({dtype.precision}, {dtype.scale})"
    if pa.types.is_timestamp(dtype):
        zone = f'Some("{dtype.tz}")' if dtype.tz else "None"
        return f"Timestamp(Microsecond, {zone})"
    if str(dtype) not in _ARROW_NAMES:
        raise CodedError("CATALOG-RUN-TYPE", f"Column {column['name']!r} has type {dtype}. Build its table from a SQL file.")
    return _ARROW_NAMES[str(dtype)]


def _rows(table: Table, settings: Mapping[str, Any], raw: list[str], unmatched: str | None = None) -> list[str]:
    """The rows a table is made from, or with ``unmatched``, only those that this join found nothing for."""
    files = "\nUNION ALL BY NAME ".join(f"SELECT * FROM {name}" for name in raw)
    if values := table.build.get("values"):
        files = f"SELECT *, {', '.join(f'{sql} AS {name}' for name, sql in values.items())} FROM ({files}) raw"
    lines, conditions = [f"FROM ({files}) raw"], [table.build["where"]] if "where" in table.build else []
    for name, values in table.build.get("join", {}).items():
        join = settings["joins"][name]
        source = f"(SELECT *, true AS ddk_matched FROM {join['table']})" if name == unmatched else join["table"]
        lines.append(f"LEFT JOIN {source} {_alias(settings['joins'], name)} ON {_filled(join['on'], values, f'The join {name!r} in {table.name}')}")
    if unmatched:
        conditions.append(f"{_alias(settings['joins'], unmatched)}.ddk_matched IS NULL")
    if conditions:
        lines.append("WHERE " + " AND ".join(f"({condition})" for condition in conditions))
    return lines


def _query_name(table: Table, purpose: str, name: object) -> str:
    """A name that no other query of the job has, because a table's name has no dot."""
    return f"{table.name}.{purpose}.{name}"


def _count_queries(table: Table, settings: Mapping[str, Any], raw: list[str]) -> list[dict[str, str]]:
    """Queries that count the rows each file held and the rows each join found nothing for."""
    return [
        *({"name": _query_name(table, "read", index), "sql": f"SELECT count(*) AS n FROM {name}"} for index, name in enumerate(raw)),
        *({"name": _query_name(table, "unmatched", join),
           "sql": "\n".join(["SELECT count(*) AS n", *_rows(table, settings, raw, unmatched=join)])}
          for join in table.build.get("join", {})),
    ]


def table_sql(table: Table, settings: Mapping[str, Any], raw: list[str], roots: Iterable[Path | str]) -> str:
    """The SQL of one table: its own file, or a query written from its columns."""
    if "sql" in table.build:
        return resolve_path(table.artifact.path, table.build["sql"], roots).read_text(encoding="utf-8")
    if not raw:
        raise CodedError("CATALOG-RUN-SETTING", f"{table.name} needs servers in its contract, or a SQL file.")
    columns = []
    for column in table.columns:
        sql = column.get("transformLogic")
        if not sql:
            sql = settings.get("columns", {}).get(column.get("logicalType"), "{column}")
            sql = _filled(sql, {"column": f"raw.{column['name'].lower()}"}, "A column default")
        columns.append(f"arrow_cast({sql}, '{_arrow_name(column)}') AS \"{column['name']}\"")
    lines = ["SELECT " + ",\n  ".join(columns), *_rows(table, settings, raw)]
    if table.build.get("group"):
        lines.append("GROUP BY ALL")
    return "\n".join(lines)


def _output(table: Table, path: Path) -> dict[str, Any]:
    names = [column["name"] for column in table.columns]
    keys = [column["name"] for column in sorted(
        (column for column in table.columns if column.get("primaryKey")),
        key=lambda column: column.get("primaryKeyPosition", 0))]
    # DocSpec lowercases the names it sorts by, so sort by lowercase copies.
    order = [f'"{key}" AS sort_{index}' for index, key in enumerate(keys)]
    return {
        "name": table.name, "path": str(path),
        "sql": f"SELECT {', '.join([f'\"{name}\"' for name in names] + order)} FROM {table.name}",
        "settings": {
            "profile": "whole", "row_group_rows": 65536, "columns": names,
            "order_by": [{"field": f"sort_{index}", "direction": "asc", "nulls": "nulls_last"} for index in range(len(keys))],
            "dictionary_columns": [], "delta_columns": [], "key_column": None, "created_by": "ddk run",
            "footer_limit": 1 << 20,
        },
    }


def write_job(
    inventory: ProjectInventory, tables: list[Table], raw: Mapping[str, list[Path]], output: Path,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """The JobSpec for these tables, and the declaration that binds it to their contracts."""
    settings = _run_settings(inventory)
    project = inventory.projects[""]
    job_id = f"{project.value['id']}:{JOB_ALIAS}"
    inputs, steps, queries, bindings = [], [], [], {}
    for table in tables:
        names = [f"{table.name}_raw_{index}" for index in range(len(raw.get(table.name, ())))]
        inputs += [{"kind": "parquet", "name": name, "path": str(path)} for name, path in zip(names, raw.get(table.name, ()))]
        steps.append({"name": table.name, "materialize": True,
                      "sql": table_sql(table, settings, names, inventory.permitted_roots)})
        queries += _count_queries(table, settings, names)
        rules = compile_odcs_quality_counters(table.artifact.effective, table.name)
        if rules["unmapped"]:
            raise CodedError("CATALOG-RUN-RULE", f"{table.name} has rules that SQL can't check: {rules['unmapped']}.")
        for query in rules["queries"]:
            name = _query_name(table, "rule", query["name"])
            queries.append({"name": name, "sql": query["sql"]})
            bindings[name] = {"dataset": table.alias, "rules": [
                rule["id"] for rule in rules["rules"] if rule["query"] == query["name"]]}
        # A separate query shows the rows, because a rule's own query returns one count.
        queries += [{"name": _query_name(table, "rows", rule["query"]), "sql": f"SELECT * FROM ({rule['rowsSql']}\n) AS _rows LIMIT {SHOWN_ROWS}"}
                    for rule in rules["rules"] if rule["kind"] == "rows"]
        queries += [{"name": _query_name(table, "blank", "key"), "sql": item["sql"]} for item in rules["warnings"]]
    spec = {
        "id": job_id, "scratch": str(output / "scratch"), "inputs": inputs, "steps": steps,
        "outputs": [_output(table, output / "data" / f"{table.name}.parquet") for table in tables], "queries": queries,
        **({"functions": [{"path": str(resolve_path(project.path, path, inventory.permitted_roots))}
                          for path in settings["functions"]]} if settings.get("functions") else {}),
    }
    declaration = {
        "specVersion": "0.1", "kind": "job", "id": job_id, "version": project.value["version"], "jobSpec": "job.json",
        "inputs": {}, "outOfCatalogInputs": [item["name"] for item in inputs],
        "outputs": {table.name: table.alias for table in tables}, "qualityQueries": bindings,
    }
    return spec, declaration


def _refuse_nan(path: Path, what: str) -> None:
    from .adapters.docspec import nan_columns

    if columns := nan_columns(path):
        raise CodedError("CATALOG-RUN-NAN", f"{what} has NaN in {columns}, which DocSpec can read as another number, so its "
                         "rules can't be trusted. Use NULL for a missing value.")


def _leaves(declared: pa.DataType | None, found: pa.DataType, name: str) -> Iterator[tuple[str, pa.DataType | None, pa.DataType]]:
    """The declared and the written type of a column, or of each field inside an object column."""
    import pyarrow.types as types

    if declared is None or not (types.is_struct(declared) and types.is_struct(found)):
        yield name, declared, found
        return
    for field in declared:
        if (index := found.get_field_index(field.name)) >= 0:
            yield from _leaves(field.type, found.field(index).type, f"{name}.{field.name}")


def _check_output(table: Table, path: Path) -> None:
    """Refuse a table whose numbers can't be compared as its rules were written."""
    import pyarrow.parquet as pq
    import pyarrow.types as types

    from .odcs_sql_counters import declared_type

    _refuse_nan(path, table.name)
    written = pq.read_schema(path)
    for column in table.columns:
        for name, declared, found in _leaves(declared_type(column), written.field(column["name"]).type, column["name"]):
            if declared not in (None, found) and any(types.is_decimal(kind) or types.is_float32(kind) for kind in (declared, found)):
                raise CodedError("CATALOG-RUN-TYPE", f"{table.name}.{name} is written as {found}, and its contract says "
                                 f"{declared}. Cast it in the SQL file, or give the column's physicalType in the contract.")


def read_files(
    inventory: ProjectInventory, tables: list[Table], output: Path, *, refresh: bool, timeout: float,
) -> dict[str, list[Path]]:
    """Ask the project's reader for each server's rows as Parquet, and keep its download records."""
    from .adapters.native import run_bounded

    files = [{"table": table.name, "server": server,
              "read": {**(_setting(table.artifact.value, "read") or {}), **(_setting(server, "read") or {})}}
             for table in tables for server in table.servers]
    if not files:
        return {}
    settings, folder = _run_settings(inventory), inventory.path.parent
    if "reader" not in settings:
        raise CodedError("CATALOG-RUN-READER", "Name the program that opens this project's files in run.reader.")
    request = output / "reader-request.json"
    request.write_text(json_dumps({"downloads": str(output / "downloads"), "refresh": refresh, "files": files}))
    with request.open("rb") as stream:
        done = run_bounded(settings["reader"], timeout=timeout, limit=READER_OUTPUT_LIMIT, stdin=stream, cwd=folder)
    truncated = done["stdoutTruncated"] or done["stderrTruncated"]
    if done["exitCode"] or done["timedOut"] or truncated:
        said = done["stderr"].decode("utf-8", "replace").strip()[-2000:]
        cause = "took too long" if done["timedOut"] else "wrote too much" if truncated else "failed"
        raise CodedError("CATALOG-RUN-READER", f"The project's reader {cause}. {said}")
    answer = parse_json(done["stdout"])
    rows = answer.get("files") if isinstance(answer, dict) else None
    if not isinstance(rows, list) or len(rows) != len(files) or not all(
            isinstance(row, dict) and isinstance(row.get("path"), str) and isinstance(row.get("record"), dict) for row in rows):
        raise CodedError("CATALOG-RUN-READER", f"The reader must answer with a path and a record for each of {len(files)} files.")
    paths: dict[str, list[Path]] = {}
    records: dict[str, list[dict[str, Any]]] = {}
    for asked, row in zip(files, rows):
        path = (folder / row["path"]).resolve()
        if not path.is_file():
            raise CodedError("CATALOG-RUN-READER", f"The reader named a file for {asked['table']} that does not exist.")
        _refuse_nan(path, f"The file {asked['server'].get('server')} of {asked['table']}")
        paths.setdefault(asked["table"], []).append(path)
        records.setdefault(asked["table"], []).append(row["record"])
    for name, found in records.items():
        (output / "data" / f"{name}.downloads.json").write_text(json_dumps(found, indent=1) + "\n")
    return paths


def _staged_project(inventory: ProjectInventory, output: Path) -> Path:
    """The project as authored, plus the job this run wrote."""
    project = dict(inventory.projects[""].value)
    folder = inventory.path.parent
    project["artifacts"] = {
        **{alias: {**entry, "path": str(Path(folder / entry["path"]).resolve().relative_to(output, walk_up=True).as_posix())}
           for alias, entry in project["artifacts"].items()},
        JOB_ALIAS: {"kind": "job", "path": "job.ddk.json"},
    }
    if "imports" in project:
        project["imports"] = {
            alias: {**entry, "path": Path(folder / entry["path"]).resolve().relative_to(output, walk_up=True).as_posix()}
            for alias, entry in project["imports"].items()}
    path = output / "project.ddk.json"
    path.write_text(json_dumps(project))
    return path


def _previous_tables(tables: list[Table], previous: Path | str | None, data: Path) -> dict[str, Path]:
    """The files that readers have now, for the tables that have one."""
    if previous is None:
        return {}
    folder = Path(previous).resolve()
    if folder == data:
        raise CodedError("CATALOG-RUN-PREVIOUS", "A run replaces the tables in its output folder. Keep the previous ones elsewhere.")
    for table in tables:
        groups = table.build.get("compare")
        if not isinstance(groups, list) or set(groups) - {column["name"] for column in table.columns}:
            raise CodedError("CATALOG-RUN-SETTING", f"{table.name} needs build.compare: the columns, such as a state and a year, "
                             "whose every value must survive. Write [] to compare the whole table at once.")
    found = {table.name: folder / f"{table.name}.parquet" for table in tables}
    found = {name: path for name, path in found.items() if path.is_file()}
    if not found:
        raise CodedError("CATALOG-RUN-PREVIOUS", f"{folder} has no file for any table in this run.")
    return found


def _accepted_differences(previous: Mapping[str, Path], acceptances: Sequence[Any]) -> dict[str, Any]:
    """Each list of accepted differences by its table. A list names the file it was written for, not the table."""
    from .table_compare import read_acceptances, table_sha256

    lists = {read_acceptances(document)[0]: document for document in acceptances}
    if len(lists) != len(acceptances):
        raise CodedError("CATALOG-RUN-ACCEPT", "Two lists of accepted differences name the same base file. Join them.")
    found = {name: lists.pop(digest) for name, path in previous.items() if (digest := table_sha256(path)) in lists}
    if lists:
        raise CodedError("CATALOG-RUN-ACCEPT", "Some differences were accepted for a file that is not a previous table of this run. "
                         f"Review them again: {', '.join(sorted(lists))}.")
    return found


def _compare_with_previous(
    report: dict[str, Any], tables: list[Table], previous: Mapping[str, Path], data: Path, accepted: Mapping[str, Any],
) -> dict[str, Any]:
    """Add one required check for each table that readers already have, and return the comparisons."""
    from .table_compare import GROUP as COMPARED, REQUIREMENT as COMPARISON, add_comparison, compare_tables, comparison_record

    builder = ReportBuilder(report["scope"]["projects"][0], required_groups=(COMPARED,))
    records = {}
    for table in tables:
        path = previous.get(table.name)
        if path is None:
            builder.add(COMPARISON, COMPARED, table.name, "not_run", required=False,
                        reason=f"{table.name} has no previous version to compare with")
            continue
        candidate = data / f"{table.name}.parquet"
        found = compare_tables(path, candidate, groups=table.build["compare"], acceptances=accepted.get(table.name))
        add_comparison(builder, table.name, found, path, candidate)
        records[table.name] = comparison_record(found)
    report["checks"] += builder.checks
    report["coverage"]["requestedGroups"] = [*report["coverage"]["requestedGroups"], COMPARED]
    report["decision"] = decision(report)
    return records


def _show_rows(report: dict[str, Any], declaration: Mapping[str, Any], done: Mapping[str, Any]) -> None:
    """Add one check for each rule that listed rows, with a line for each row, and a warning for each key with blanks."""
    builder = ReportBuilder(report["scope"]["projects"][0], required_groups=(GROUP,))
    for query in done["result"]["queries"]:
        table, purpose, name = query["name"].split(".", 2)
        if purpose == "blank" and query["data"][0]["n"]:
            message = (f"{table}: rows with a blank in a primary key column that isn't marked as required: {query['data'][0]['n']}. "
                       "Fill the blanks, or leave the column out of the key.")
            builder.add(REQUIREMENT, GROUP, f"{table}/blank-key", "failed", required=False, evidence="executed",
                        diagnostics=[diagnostic("CATALOG-RUN-BLANK-KEY", message, path="job.json", severity="warning")],
                        evidence_records=[done["evidence"]])
        if purpose != "rows" or not query["data"]:
            continue
        binding = declaration["qualityQueries"][f"{table}.rule.{name}"]
        # DocSpec versions return a row's columns in different orders.
        lines = sorted(", ".join(f"{name} {value}" for name, value in sorted(row.items()) if value is not None)
                       for row in query["data"])
        builder.add(REQUIREMENT, GROUP, f"{binding['dataset']}/{binding['rules'][0]}", "failed", required=True,
                    evidence="executed", diagnostics=[diagnostic("CATALOG-RUN-ROWS", line, path="job.json") for line in lines],
                    evidence_records=[done["evidence"]])
    if builder.checks:
        report["checks"] += builder.checks
        report["coverage"]["requestedGroups"] = [*report["coverage"]["requestedGroups"], GROUP]
        report["decision"] = decision(report)


def _set_aside(tables: list[Table], output: Path) -> Path:
    """Move tables that did not pass out of the folder that a release would take them from."""
    failed = output / "failed"
    failed.mkdir()
    for table in tables:
        (output / "data" / f"{table.name}.parquet").rename(failed / f"{table.name}.parquet")
    shutil.rmtree(output / "catalog", ignore_errors=True)
    return failed


def run_project(
    project_path: Path | str, output: Path | str, *, docspec: Path | str, limits: Mapping[str, Any],
    tables: Iterable[str] = (), refresh: bool = False, timeout: float = 3600,
    permitted_roots: Iterable[Path | str] = (), exports: Iterable[str] = (),
    previous: Path | str | None = None, acceptances: Sequence[Any] = (),
) -> dict[str, Any]:
    """Build a project's tables from their contracts and return the report of the catalog over them.

    ``previous`` is a folder with the tables that readers have now. A table that lost something fails the run.
    """
    from .adapters.docspec import DocSpecAdapter
    from .catalog import build_catalog
    from .core import check_project

    checked = check_project(project_path, permitted_roots=permitted_roots)
    if checked["decision"] != "passed":
        return checked
    inventory = load_project(project_path, permitted_roots=permitted_roots)
    if JOB_ALIAS in inventory.artifacts:
        raise CodedError("CATALOG-RUN-NAME", f"Rename the artifact {JOB_ALIAS!r}. A run uses that name for its job.")
    planned = plan_tables(inventory, tables)
    output = Path(output).resolve()
    data, failed = output / "data", output / "failed"
    released = _previous_tables(planned, previous, data)
    accepted = _accepted_differences(released, acceptances) if acceptances else {}
    for folder in (output / "catalog", failed, output / "scratch"):
        shutil.rmtree(folder, ignore_errors=True)
    for folder in (data, output / "downloads"):
        folder.mkdir(parents=True, exist_ok=True)
    for table in planned:
        (data / f"{table.name}.parquet").unlink(missing_ok=True)
    raw = read_files(inventory, planned, output, refresh=refresh, timeout=timeout)
    spec, declaration = write_job(inventory, planned, raw, output)
    spec_path = output / "job.json"
    spec_path.write_text(json_dumps(spec))
    (output / "job.ddk.json").write_text(json_dumps(declaration))
    adapter = DocSpecAdapter(docspec, limits, timeout=timeout, evidence_dir=output / "evidence")
    done = adapter.execute(spec, spec_path=spec_path)
    if done["status"] != "succeeded":
        raise CodedError("CATALOG-RUN-JOB", f"DocSpec did not finish the job in {spec_path}: {json_dumps(done.get('error'))}")
    rows = {item["name"]: item["rows"] for item in done["result"]["outputs"]}
    metadata = output / "metadata.json"
    metadata.write_text(json_dumps({"executions": [{"path": done["evidence"]["path"], "production": JOB_ALIAS}]}))
    report = build_catalog(
        _staged_project(inventory, output), metadata=metadata, metadata_adapter="local", output=output / "catalog",
        required_groups=("catalog.qualification",), permitted_roots=(*inventory.permitted_roots, output), exports=exports,
    )
    _show_rows(report, declaration, done)
    answers = {item["name"]: item["data"] for item in done["result"]["queries"]}

    def rows_in(table: Table, purpose: str, name: object) -> int:
        return answers[_query_name(table, purpose, name)][0]["n"]

    summary = {table.name: {
        "read": {server["server"]: rows_in(table, "read", index) for index, server in enumerate(table.servers)},
        "unmatched": {join: rows_in(table, "unmatched", join) for join in table.build.get("join", {})},
        "rows": rows[table.name],
        "rules": sum(len(item["rules"]) for item in declaration["qualityQueries"].values() if item["dataset"] == table.alias),
    } for table in planned}
    empty = [name for name, count in rows.items() if not count]
    empty += [f"{name} (file {server})" for name, item in summary.items() for server, count in item["read"].items() if not count]
    shutil.rmtree(output / "scratch", ignore_errors=True)
    kept, compared = data, {}
    try:
        for table in planned:
            _check_output(table, data / f"{table.name}.parquet")
        if released and not empty:
            compared = _compare_with_previous(report, planned, released, data, accepted)
    except Exception:
        _set_aside(planned, output)
        raise
    if report["decision"] != "passed" or empty:
        kept = _set_aside(planned, output)
    if empty:
        raise CodedError("CATALOG-RUN-EMPTY", f"These have no rows: {', '.join(empty)}.")
    report["metadata"]["run"] = {"data": str(kept), "tables": summary, **({"compared": compared} if compared else {})}
    return report
