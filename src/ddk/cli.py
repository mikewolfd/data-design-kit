"""DDK command-line composition root; optional engines load only on invocation."""

import argparse
import logging
import re
from pathlib import Path
from typing import Any, NoReturn
import sys
import tempfile

from .core import check_inventory, check_project, load_project
from .documents import CodedError, DocumentError, ResourceLimit, json_dumps, read_json
from .impact import impact_projects
from .locks import write_json_atomic
from .results import ReportBuilder, diagnostic, exit_code


_IN_REPORT = logging.NullHandler()


class UsageError(ValueError):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise UsageError(message)


def _parser():
    parser = Parser(prog="ddk", description="Check evidence-bound catalogs offline; explicitly select native integrations.")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("check", "impact", "catalog", "managed"):
        command = commands.add_parser(name)
        if name != "impact":
            command.add_argument("project")
        else:
            command.add_argument("--base", required=True)
            command.add_argument("--candidate", required=True)
            command.add_argument("--non-weakening", action="store_true")
            command.add_argument("--base-catalog")
            command.add_argument("--candidate-catalog")
            command.add_argument("--require-complete-scope", action="store_true")
        command.add_argument("--format", choices=("json", "human"), default="human")
        command.add_argument("--progress", action="store_true", help="Send command progress to standard error")
        command.add_argument("--severity", choices=("error", "warning", "info"), action="append",
                             help="Display only these diagnostic severities in human output")
        command.add_argument("--require", action="append", default=[])
        command.add_argument("--permit-root", action="append", default=[])
        command.add_argument("--select", action="append")
        command.add_argument("--output")
        if name != "catalog":  # catalog writes catalog.lock.json every build but verifies no prior lock (DDK-CATALOG-007)
            command.add_argument("--lock")
            command.add_argument("--locked", action="store_true")
        if name == "check":
            command.add_argument("--adapter-manifest", action="append", default=[])
        if name in ("check", "managed", "catalog"):
            command.add_argument("--tool-python")
            command.add_argument("--timeout", type=float, default=120)
            command.add_argument("--docspec")
            command.add_argument("--limits")
        if name == "catalog":
            command.add_argument("--docspec-limits")
        if name in ("catalog", "impact"):
            command.add_argument("--peer-catalog", metavar="ALIAS=DIR", action="append", default=[],
                                 help="Bind an imported peer catalog output directory")
        if name == "catalog":
            command.add_argument("--metadata")
            command.add_argument("--metadata-adapter")
            command.add_argument("--current-selection", nargs=2, metavar=("AUTHORITY", "PURPOSE"))
            command.add_argument("--disclosure-policy")
            command.add_argument("--export", action="append", default=[])
        if name == "managed":
            command.add_argument("target", nargs="?", default=None, help="Target path or URL for managed observe")
            command.add_argument("--workspace")
            command.add_argument("--backend", default="local-iceberg")
            command.add_argument("--request")
            command.add_argument("--prior", help="Retained managed receipt or report for reconciliation")
            command.add_argument("--name", help="Dataset name for managed observe")
            command.add_argument("--etag", help="Expected ETag for managed observe")
    mcp_cmd = commands.add_parser("mcp", help="Run stdio MCP server for a compiled catalog directory")
    mcp_cmd.add_argument("catalog_dir", help="Path to directory containing catalog.lock.json")
    mcp_cmd.add_argument("--lock-sha256")
    mcp_cmd.add_argument("--audience", choices=("public", "local"))
    mcp_cmd.add_argument("--permit-root", action="append", default=[])
    mcp_cmd.add_argument("--docspec")
    mcp_cmd.add_argument("--limits")
    mcp_cmd.add_argument("--timeout", type=float, default=120)
    mcp_cmd.add_argument("--allow-insecure-http", action="store_true")
    mcp_cmd.add_argument("--jsonl", action="store_true", help="Serve raw newline-delimited JSON-RPC 2.0 on stdin/stdout")
    mcp_cmd.add_argument("--format", choices=("json", "human"), default="json")
    mcp_cmd.add_argument("--severity", choices=("error", "warning", "info"), action="append")

    review = commands.add_parser("review", help="List what could mislead a reader in compiled catalogs, as warnings")
    review.add_argument("catalog", nargs="+", metavar="ALIAS=DIR", help="A compiled catalog's directory and a short name for it")
    review.add_argument("--format", choices=("json", "human"), default="human")
    review.set_defaults(severity=(), output=None)

    ossie = commands.add_parser("ossie", help="Write a compiled catalog as an Apache Ossie semantic model (draft format)")
    ossie.add_argument("catalog", metavar="DIR", help="A compiled catalog's directory")
    ossie.add_argument("--output", required=True, metavar="FILE", help="The JSON file to write")
    ossie.add_argument("--format", choices=("json", "human"), default="human")
    ossie.set_defaults(severity=())

    compare = commands.add_parser(
        "compare", help="Compare a new version of a Parquet table with the one readers have, and fail on losses")
    compare.add_argument("base", help="The Parquet file that readers have now")
    compare.add_argument("candidate", help="The Parquet file that would replace it")
    compare.add_argument("--group", action="append", default=[], metavar="COLUMN",
                         help="A column whose every value must survive, such as a state or a year (repeatable)")
    compare.add_argument("--key", action="append", default=[], metavar="COLUMN",
                         help="A column that identifies a row (repeatable). Every changed value is then a finding")
    compare.add_argument("--accept", metavar="FILE", help="JSON list of expected differences, each with a reason")
    compare.add_argument("--row-tolerance", type=float, default=0.05,
                         help="Share of a group's rows that may come or go (default: 0.05)")
    compare.add_argument("--filled-tolerance", type=float, default=0.05,
                         help="Share of a group's rows that may become blank or zero in a column (default: 0.05)")
    compare.add_argument("--value-tolerance", type=float, default=0.20,
                         help="How far a group's average may move, as a share of its size (default: 0.20)")
    compare.add_argument("--format", choices=("json", "human"), default="human")
    compare.set_defaults(severity=(), output=None)

    run = commands.add_parser("run", help="Build a project's tables from their contracts with DocSpec, and catalog the result")
    run.add_argument("project")
    run.add_argument("table", nargs="*", help="Build only these tables and the ones they read")
    run.add_argument("--output", required=True, help="Folder for the data, the run's evidence and the catalog")
    run.add_argument("--docspec", required=True, help="Path to the DocSpec program")
    run.add_argument("--limits", required=True, help="DocSpec limits, as a JSON file")
    run.add_argument("--refresh", action="store_true", help="Tell the project's reader to download its files again")
    run.add_argument("--timeout", type=float, default=3600, help="Seconds allowed for the reader, and again for DocSpec")
    run.add_argument("--previous", metavar="DIR",
                     help="Folder with the TABLE.parquet files that readers have now. The run fails on what they lose")
    run.add_argument("--accept", metavar="FILE", action="append", default=[],
                     help="Expected differences from one previous table, as for ddk compare (repeatable)")
    run.add_argument("--export", action="append", default=[])
    run.add_argument("--permit-root", action="append", default=[])
    run.add_argument("--format", choices=("json", "human"), default="human")
    run.set_defaults(severity=())

    describe = commands.add_parser("describe", help="Draft a publish-external descriptor from public Parquet files")
    describe.add_argument("url", nargs="+", help="Public https address of a Parquet file")
    describe.add_argument("-o", "--output", required=True, help="New JSON file for the draft")
    describe.add_argument("--allow-insecure-http", action="store_true")
    describe.add_argument("--format", choices=("json", "human"), default="human")
    describe.set_defaults(severity=())

    ext_cmd = commands.add_parser(
        "publish-external",
        help="Assemble and optionally CAS-publish a DDK release bundle over external immutable Parquet objects",
    )
    ext_cmd.add_argument("descriptor", help="Path to external generation descriptor JSON manifest")
    ext_cmd.add_argument("-o", "--output", required=True, help="Output directory for compiled catalog artifacts")
    ext_cmd.add_argument("--bundle-dir", help="Optional output directory for staged remote publication artifacts")
    ext_cmd.add_argument("--destination", help="Path to RemoteDestination JSON config")
    ext_cmd.add_argument("--owned-prefix", help="Target remote S3/R2 owned prefix (s3://bucket/prefix)")
    ext_cmd.add_argument("--public-base-url", help="Public HTTPS/HTTP base URL for anonymous consumer readback")
    ext_cmd.add_argument(
        "--release-prefix",
        help="Remote release prefix inside owned_prefix (default: <subpath>/releases or releases)",
    )
    ext_cmd.add_argument("--federation-url", help="Public federation current.json to advertise on the catalog pointer")
    ext_cmd.add_argument(
        "--pointer-key",
        help="Remote live pointer key inside owned_prefix (default: <subpath>/current.json or current.json)",
    )
    ext_cmd.add_argument("--key-template", help="Optional key template for normalizing descriptor entries")
    ext_cmd.add_argument("--storage-root", help="Local directory root for LocalFilesystemStorageAdapter")
    ext_cmd.add_argument("--r2-endpoint-url", help="Override HTTP/S3 endpoint base URL for CloudflareR2StorageAdapter")
    ext_cmd.add_argument("--r2-bucket", help="Bucket name override for CloudflareR2StorageAdapter")
    ext_cmd.add_argument("--r2-bearer-token-env", help="Env var name holding R2/S3 bearer token")
    ext_cmd.add_argument(
        "--expected-prior-release-id",
        help="CAS precondition: expected live release_id, or 'absent' if pointer must not exist",
    )
    ext_cmd.add_argument("--dataset", help="Override dataset identifier")
    ext_cmd.add_argument("--catalog-id", help="Override catalog URN")
    ext_cmd.add_argument("--project-id", help="Override project URN")
    ext_cmd.add_argument("--version", help="Override catalog/release version")
    ext_cmd.add_argument("--authority", help="Override catalog authority")
    ext_cmd.add_argument("--purpose", default="shadow-read", help="Catalog selection purpose (default: shadow-read)")
    ext_cmd.add_argument("--audience", choices=("public", "local"), default="public")
    ext_cmd.add_argument(
        "--peer-catalog",
        metavar="ALIAS=DIR",
        action="append",
        default=[],
        help="Bind an imported peer catalog output directory",
    )
    ext_mode = ext_cmd.add_mutually_exclusive_group()
    ext_mode.add_argument("--dry-run", action="store_true", help="Verify CAS and parity against storage without uploads")
    ext_mode.add_argument("--publish", action="store_true", help="Upload DDK metadata, verify readback, and advance pointer")
    ext_cmd.add_argument("--skip-schema-parity", action="store_true", help="Skip Parquet footer schema parity check")
    ext_verify = ext_cmd.add_mutually_exclusive_group()
    ext_verify.add_argument(
        "--verify-member-bytes",
        action="store_true",
        help="Download and digest-verify full Parquet member bytes during readback (deep audit; default uses HEAD)",
    )
    ext_verify.add_argument(
        "--skip-member-bytes",
        action="store_true",
        help="Skip full-body member byte downloads during readback (default; kept for compatibility)",
    )
    ext_cmd.add_argument("--allow-insecure-http", action="store_true")
    ext_cmd.add_argument("--format", choices=("json", "human"), default="json")
    ext_cmd.add_argument("--severity", choices=("error", "warning", "info"), action="append")
    federation = commands.add_parser("federation", help="Build or refresh a static public federation")
    federation.add_argument("profile", nargs="?", help="Path to a federation profile JSON, or 'refresh'")
    federation.add_argument("refresh_profile", nargs="?", help="Use 'federation refresh PROFILE' for a public dry run")
    federation.add_argument("--profile", dest="profile_flag", help="Path to a federation profile JSON")
    federation.add_argument("--refresh", action="store_true", help="Refresh an existing published federation")
    federation.add_argument("--federation-url", help="Published federation current.json URL for --refresh")
    federation.add_argument("--fallback-profile", help="Fallback federation profile JSON for legacy releases without a pinned profile")
    federation.add_argument(
        "--prior-checks",
        help="Path to the latest prior checks.json receipt (or output directory) with status != 'unchanged' (non-null records) to reuse unchanged link checks during --refresh",
    )
    federation.add_argument(
        "--allow-origin",
        action="append",
        default=[],
        metavar="ORIGIN",
        help="Allowed HTTPS origin (https://<host>[:port]) for --federation-url refresh (repeatable)",
    )
    federation.add_argument("--peer-catalog", action="append", default=[], metavar="ALIAS=DIR")
    federation.add_argument("--output", required=True)
    federation.add_argument("--format", choices=("json", "human"), default="human")
    federation.set_defaults(severity=())
    indexed = commands.add_parser("indexed-read", help="Build or reuse a range index from public Parquet sources")
    indexed.add_argument("profile")
    selector = indexed.add_mutually_exclusive_group(required=True)
    selector.add_argument("--view", metavar="ID", help="One of the profile's combinedViews")
    selector.add_argument("--relationship", metavar="ID", help="Join a declared pair of public tables")
    selector.add_argument("--all", action="store_true", help="Prepare this profile's relationships in order, stopping at the first one refused")
    indexed.add_argument("--peer-catalog", action="append", required=True, metavar="ALIAS=DIR")
    indexed.add_argument("--output", required=True, help="Local directory for the generated indexes")
    lookup = indexed.add_mutually_exclusive_group()
    lookup.add_argument("--key", help="One string key. Omit to prepare the index only.")
    lookup.add_argument("--values", help="JSON array of typed key values in declaration order")
    indexed.add_argument("--max-file-bytes", type=int, default=256 << 20, help="Limit per input file")
    indexed.add_argument("--offset", type=int, default=0)
    indexed.add_argument("--limit", type=int, default=10)
    indexed.add_argument("--version", help="Index version from the first page. Required for a nonzero offset.")
    indexed.set_defaults(severity=())
    rows = commands.add_parser("row-search-index", help="Build the indexes that let a site search one catalog's rows")
    rows.add_argument("profile")
    rows.add_argument("--catalog", required=True, metavar="ALIAS", help="One of the profile's rowSearch entries")
    rows.add_argument("--peer-catalog", action="append", required=True, metavar="ALIAS=DIR")
    rows.add_argument("--engine", required=True, metavar="MODULE",
                      help="Python module whose pack(documents, folder) writes one index")
    rows.add_argument("--output", required=True, help="Local directory for the index, ready to upload")
    rows.add_argument("--max-file-bytes", type=int, default=256 << 20, help="Limit per input file")
    rows.add_argument("--max-rows", type=int, default=5_000_000, help="Limit per table. Its rows are held in memory.")
    rows.set_defaults(severity=())

    idx_build = commands.add_parser(
        "index-build",
        help="Build v2 search, exact-key, and graph indexes using an injected index engine",
    )
    idx_build.add_argument("profile")
    idx_build.add_argument("--catalog", required=True, metavar="ALIAS")
    idx_build.add_argument("--peer-catalog", action="append", required=True, metavar="ALIAS=DIR")
    idx_build.add_argument("--engine", required=True, metavar="ENGINE",
                           help="Entry point in ddk.index_engines or Python module implementing v2 packer port(s)")
    idx_build.add_argument("--output", required=True, help="Local output directory for the v2 index artifacts")
    idx_build.add_argument("--max-file-bytes", type=int, default=256 << 20, help="Limit per input file")
    idx_build.add_argument("--max-rows", type=int, default=5_000_000, help="Limit per table")
    idx_build.add_argument("--edge-cap", type=int, default=5_000_000, help="Default CSR graph edge cap")
    idx_build.add_argument(
        "--max-block-shard-bytes",
        type=int,
        default=None,
        help="Maximum block-shard object size in bytes (required when --edge-cap > 5,000,000)",
    )
    idx_build.add_argument(
        "--conduit-in-rel-threshold",
        type=int,
        default=12,
        help="Mark internal target tables with >= N distinct incoming graph edge types as conduits (0 disables)",
    )
    idx_build.add_argument("--conduit-node-table", action="append", default=[], metavar="DATASET",
                           help="Name an internal conduit instead of detecting hubs automatically (repeatable)")
    idx_build.add_argument("--conduit-opt-out", action="append", default=[], metavar="DATASET",
                           help="Never treat this table as a conduit (repeatable)")
    idx_build.add_argument("--conduit-threshold", action="append", default=[], metavar="DATASET=N",
                           help="Set the minimum distinct incoming edge types per table (repeatable)")
    idx_build.add_argument(
        "--conduit-mode",
        choices=("fsgx_conduit", "exclude_from_graph"),
        default="fsgx_conduit",
        help="How detected high-fan-in conduit tables are handled in the graph plane",
    )
    idx_build.add_argument(
        "--olap-only",
        action="append",
        default=[],
        metavar="DATASET",
        help="Route a declared dataset exclusively to olap_only (repeatable)",
    )
    idx_build.add_argument("--csr-exclude", action="append", default=[], metavar="DATASET",
                           help="Exclude a dataset from graph nodes and edges (repeatable)")
    idx_build.add_argument("--include-alias-table", action="append", default=[], metavar="DATASET",
                           help="Also index a keyed table's disclosed scalar columns (repeatable)")
    idx_build.add_argument("--include-external-stubs", action=argparse.BooleanOptionalAction, default=True)
    idx_build.set_defaults(severity=())

    idx_publish = commands.add_parser(
        "index-publish",
        help="Upload built index artifacts to a dedicated index bucket and swap current.json atomically",
    )
    idx_publish.add_argument("output_dir", help="Local directory containing <catalog>/current.json")
    idx_publish.add_argument("--catalog", required=True, metavar="ALIAS")
    idx_publish.add_argument("--prefix", default="", help="Optional key prefix inside the index bucket")
    idx_publish.add_argument("--replace-all", action="store_true",
                             help="Collect retired index releases after updating current.json")
    idx_publish.add_argument("--keep-releases", type=int, default=2,
                             help="Retain this many distinct releases including current (default 2)")
    idx_target = idx_publish.add_mutually_exclusive_group(required=True)
    idx_target.add_argument("--storage-root", help="Local directory root for LocalFilesystemStorageAdapter")
    idx_target.add_argument("--r2-bucket", help="Dedicated index bucket name for Cloudflare R2 storage")
    idx_publish.add_argument("--r2-endpoint-url", help="Override HTTP/S3 endpoint base URL for R2")
    idx_publish.add_argument("--r2-bearer-token-env", help="Env var name holding R2 bearer token")
    idx_publish.set_defaults(severity=())

    idx_fresh = commands.add_parser(
        "index-freshness",
        help="Check whether live search, exact-key, and graph indexes match each catalog's current release",
    )
    idx_fresh.add_argument("profile", help="Path to a federation profile JSON file")
    idx_fresh.add_argument("--catalog", action="append", default=[], metavar="ALIAS",
                           help="Restrict check to specified catalog alias (repeatable)")
    idx_fresh.add_argument("--index-base-url", metavar="URL",
                           help="Base HTTPS URL replacing internal Service Binding offer hosts")
    idx_fresh.add_argument("--index-url", action="append", default=[], metavar="ALIAS=URL",
                           help="Override the index endpoint URL for one catalog (repeatable)")
    idx_fresh_fmt = idx_fresh.add_mutually_exclusive_group()
    idx_fresh_fmt.add_argument("--json", action="store_true", help="Print JSON report to stdout")
    idx_fresh_fmt.add_argument("--markdown", action="store_true", help="Print Markdown summary to stdout")
    idx_fresh.add_argument("--json-out", metavar="FILE", help="Write JSON report to FILE")
    idx_fresh.add_argument("--markdown-out", metavar="FILE", help="Write Markdown summary to FILE")
    idx_fresh.add_argument("--fail-on-stale", action="store_true",
                           help="Exit non-zero if any offer is older_index or catalog_mismatch")
    idx_fresh.add_argument("--strict", action="store_true",
                           help="Exit non-zero if any offer is stale, unknown, or unreachable")
    idx_fresh.add_argument("--timeout", type=float, default=20.0, help="Per-request HTTP timeout in seconds")
    idx_fresh.add_argument("--checked-at", metavar="ISO8601", help="Optional observation timestamp for the report")
    idx_fresh.add_argument("--allow-insecure-http", action="store_true",
                           help="Allow non-loopback http:// URLs (for local test fixtures only)")
    idx_fresh.set_defaults(severity=())

    qc_cmd = commands.add_parser(
        "quality-counters",
        help="Evaluate compiled ODCS SQL quality counters and relationship join metrics on Parquet inputs",
    )
    qc_cmd.add_argument("--parquet", action="append", default=[], help="Parquet file path (repeatable)")
    qc_cmd.add_argument("--contract", help="ODCS contract or schema JSON path (required with --parquet)")
    qc_cmd.add_argument("--table-name", help="Schema object / SQL table name override for --parquet")
    qc_cmd.add_argument("--project", help="Path to project.ddk.json or staged project directory")
    qc_cmd.add_argument("--catalog", help="Path to catalog.ddk.json / catalog.json or catalog directory")
    qc_cmd.add_argument("--data-dir", help="Data directory root for catalog/project Parquet inputs")
    qc_cmd.add_argument(
        "--include-join-metrics",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Execute compiled relationship join-metrics checks in catalog/project mode (default: true)",
    )
    qc_cmd.add_argument(
        "--select-alias",
        action="append",
        default=[],
        help="Restrict catalog/project evaluation to selected dataset alias (repeatable)",
    )
    qc_cmd.add_argument(
        "--engine",
        choices=("auto", "duckdb", "duckdb-python", "duckdb-cli", "docspec"),
        default="auto",
        help="SQL execution engine (default: auto)",
    )
    qc_cmd.add_argument(
        "--memory-limit-bytes",
        type=int,
        default=512 << 20,
        help="Engine memory limit in bytes (default: 536870912)",
    )
    qc_cmd.add_argument(
        "--scratch-bytes",
        type=int,
        default=1 << 30,
        help="Max scratch spill directory size in bytes (default: 1073741824)",
    )
    qc_cmd.add_argument("--threads", type=int, default=2, help="DuckDB worker threads (default: 2)")
    qc_cmd.add_argument("--timeout", type=float, default=120, help="Execution timeout in seconds (default: 120)")
    qc_cmd.add_argument("--format", choices=("json", "human"), default="human")
    qc_cmd.add_argument("--output", help="Optional path to write JSON report atomically")
    qc_cmd.set_defaults(severity=())
    return parser


def _native(args, folder):
    runtime = tools = None
    if args.docspec:
        if not args.limits:
            raise UsageError("--docspec requires explicit --limits")
        from .adapters.docspec import DocSpecAdapter
        runtime = DocSpecAdapter(args.docspec, read_json(args.limits).value, timeout=args.timeout,
                                 evidence_dir=folder / "docspec")
    if args.tool_python:
        from .adapters.native import NativeTools
        tools = NativeTools(args.tool_python, output=folder / "native", timeout=args.timeout)
    return runtime, tools


def _peer_catalogs(args):
    return _named_directories(getattr(args, "peer_catalog", ()), "--peer-catalog")


def _compare(args: argparse.Namespace) -> dict[str, Any]:
    """Compare two versions of a table. A finding fails the check, so a release step can stop on the exit code."""
    from .table_compare import Tolerance, add_comparison, compare_tables, comparison_record

    found = compare_tables(
        args.base, args.candidate, groups=args.group, keys=args.key,
        limits=Tolerance(args.row_tolerance, args.filled_tolerance, args.value_tolerance),
        acceptances=read_json(args.accept).value if args.accept else None,
    )
    builder = ReportBuilder("urn:ddk:command:compare", required_groups=("impact.data",))
    add_comparison(builder, Path(args.candidate).name, found, args.base, args.candidate)
    builder.metadata["comparison"] = comparison_record(found)
    return builder.build()


def _named_directories(arguments, option):
    peers = {}
    for argument in arguments:
        alias, separator, directory = argument.partition("=")
        if not separator or not re.fullmatch(r"[a-z][a-z0-9-]*", alias) or not directory:
            raise UsageError(f"{option} requires ALIAS=DIR")
        if alias in peers:
            raise UsageError(f"Duplicate {option} binding for {alias!r}")
        peers[alias] = directory
    return peers


def _execute(args):
    if args.command == "run":
        from .contract_run import run_project
        return run_project(args.project, args.output, docspec=args.docspec, limits=read_json(args.limits).value,
                           tables=args.table, refresh=args.refresh, timeout=args.timeout, exports=args.export,
                           permitted_roots=args.permit_root, previous=args.previous,
                           acceptances=[read_json(path).value for path in args.accept])
    shared = {"required_groups": args.require, "permitted_roots": args.permit_root}
    if args.command == "impact":
        return impact_projects(args.base, args.candidate, non_weakening=args.non_weakening, selection=args.select,
                               base_catalog=args.base_catalog, candidate_catalog=args.candidate_catalog,
                               require_complete_scope=args.require_complete_scope,
                               peer_catalogs=_peer_catalogs(args) or None, **shared)
    if args.command == "catalog":
        from .catalog import build_catalog
        if not args.output:
            raise UsageError("catalog requires --output")
        docspec_evidence = None
        if args.docspec:
            evidence_root = Path(args.output).resolve()
            evidence_root = evidence_root.with_name(evidence_root.name + ".evidence")
            evidence_root.mkdir(parents=True, exist_ok=True)
            docspec_evidence = Path(tempfile.mkdtemp(prefix="evidence-", dir=evidence_root))
        limits_arg = args.docspec_limits or args.limits
        report = build_catalog(
            args.project, metadata=args.metadata, metadata_adapter=args.metadata_adapter,
            exports=args.export, output=args.output, current_selection=args.current_selection,
            disclosure_policy=args.disclosure_policy, docspec=args.docspec,
            docspec_limits=read_json(limits_arg).value if limits_arg else None,
            docspec_evidence_dir=docspec_evidence, timeout=args.timeout,
            peer_catalogs=_peer_catalogs(args) or None, **shared,
        )
        if docspec_evidence is not None and docspec_evidence.exists() and not any(docspec_evidence.iterdir()):
            docspec_evidence.rmdir()
            if not any(docspec_evidence.parent.iterdir()):
                docspec_evidence.parent.rmdir()
        return report
    if args.command == "check" and not args.tool_python:
        return check_project(args.project, lock=args.lock, locked=args.locked, selection=args.select,
                             adapter_manifests=args.adapter_manifest, **shared)
    if args.command == "managed" and args.project == "observe":
        if not args.target:
            raise UsageError("managed observe requires a target path or URL")
        from .managed_observe import managed_observe
        return managed_observe(
            target=args.target,
            name=getattr(args, "name", None),
            docspec_bin=args.docspec,
            output_path=args.output,
            etag=getattr(args, "etag", None),
        )
    if args.command == "managed" and (not args.workspace or not args.request):
        raise UsageError("the following arguments are required: --workspace, --request")
    if args.output and args.command == "managed":
        retained = Path(args.output).resolve()
        retained = retained.with_name(retained.name + ".evidence")
        retained.mkdir(parents=True, exist_ok=True)
        folder = Path(tempfile.mkdtemp(prefix="evidence-", dir=retained))
    else:
        folder = Path(tempfile.mkdtemp(prefix="ddk-command-"))
    runtime, tools = _native(args, folder)
    if args.command == "check":
        from .quality import dataset_rules
        inventory = load_project(args.project, permitted_roots=args.permit_root)
        check_inventory(inventory, required_groups=args.require, handled_groups=("odcs.lint",), selection=args.select,
                        lock=args.lock, locked=args.locked, adapter_manifests=args.adapter_manifest)
        from .execution import _record
        if "odcs.lint" in inventory.report.required_groups:
            if inventory.report.build()["decision"] in ("failed", "error"):
                return inventory.report.build()
            datasets = [(alias, artifact) for alias, artifact in inventory.artifacts.items() if artifact.kind == "dataset"]
            if datasets:
                batch = tools.invoke(
                    "odcs-lint",
                    {"documents": [{"alias": alias, **dataset_rules(artifact)} for alias, artifact in datasets]},
                )
                if batch.get("status") in {"passed", "failed", "unknown", "not_run"} and isinstance(batch.get("results"), dict):
                    receipt = batch.get("receipt")
                    for alias, _ in datasets:
                        item = batch["results"][alias]
                        _record(
                            inventory.report, "odcs.lint", alias,
                            {**item, **({"receipt": receipt} if receipt else {})},
                            requirement="DDK-ADAPTER-003",
                        )
                else:
                    for alias, _ in datasets:
                        _record(inventory.report, "odcs.lint", alias, batch, requirement="DDK-ADAPTER-003")
        return inventory.report.build()
    from .execution import _record
    group = "runtime.managed"
    groups = [group, *args.require]
    inventory = load_project(args.project, permitted_roots=args.permit_root)
    check_inventory(inventory, required_groups=groups, handled_groups=(group,), lock=args.lock, locked=args.locked)
    if inventory.report.build()["decision"] in ("failed", "error"):
        return inventory.report.build()
    request = read_json(args.request).value
    if runtime is None:
        inventory.report.add("DDK-CLI-004", group, "managed", "not_run", reason="Explicit DocSpec executable is required")
        return inventory.report.build()
    prior = None
    if args.prior:
        prior = read_json(args.prior).value
        if isinstance(prior, dict) and prior.get("kind") == "report":
            prior = prior.get("metadata", {}).get("managed")
        if not isinstance(prior, dict) or "operationContext" not in prior:
            raise DocumentError("EXEC-RECONCILIATION-RECEIPT", "Expected a managed receipt with original operation scope")
    try:
        result = runtime.managed(args.workspace, request, prior=prior, backend=args.backend)
    except ValueError as exc:
        if prior is None:
            raise
        raise DocumentError("EXEC-RECONCILIATION-SCOPE", str(exc)) from exc
    _record(inventory.report, group, args.command, result)
    inventory.report.metadata[args.command] = result
    report = inventory.report.build(**({"operations": [result["operation"]]} if result.get("operation") else {}))
    if args.output:
        if report["decision"] == "passed" or not Path(args.output).exists():
            write_json_atomic(args.output, report)
    return report


_BROWSER_ACCESS = {
    "other-sites-refused": "other sites' pages can't read this file. "
                           "Set your server to send Access-Control-Allow-Origin: * for GET and HEAD requests",
    "parts-refused": "your server doesn't let browsers read part of this file. "
                     "Set it to answer range requests with status 206, for both GET and HEAD",
    "unknown": "couldn't tell whether other sites' pages can read this file. Try again later",
}


def _render_human(report, severities):
    print("DDK " + report["decision"])
    if draft := report.get("metadata", {}).get("describe"):
        for name, columns in draft["tables"].items():
            print(f"  {name}: {columns} columns")
        for name, access in draft["browserAccess"].items():
            if access != "allowed":
                print(f"  {name}: {_BROWSER_ACCESS[access]}. Until that works, people can open its rows, "
                      "but can't run questions on it in their browser")
        print(f"  Wrote {draft['output']}. Replace each text that starts with FILL IN:")
        for item in draft["fillIn"]:
            print(f"  {item['pointer'].rsplit('/', 1)[-1]}: {item['text']}")
    if run := report.get("metadata", {}).get("run"):
        for name, table in run["tables"].items():
            read = f" from {sum(table['read'].values()):,} read" if table["read"] else ""
            missed = "".join(f", {count:,} with no match in {join}" for join, count in table["unmatched"].items())
            print(f"  {name}: {table['rows']:,} rows{read}{missed}, {table['rules']} rules checked")
        print(f"  {'Tables' if report['decision'] == 'passed' else 'Tables that did not pass'}: {run['data']}")
    for item in report["checks"]:
        visible = [record for record in item["diagnostics"]
                   if not severities or record["severity"] in severities]
        for record in visible:
            print(f"  {record['code']}: {record['message']}")
        if (not item["diagnostics"] and item["status"] != "passed" and item["applicable"]
                and not severities):
            print(f"  {item['group']}: {item['status']} — {item.get('reason', item['subject'])}")
    for record in report["operationalErrors"]:
        if not severities or record["severity"] in severities:
            print(f"  {record['code']}: {record['message']}")


def _run_mcp_cli(args) -> int:
    from .catalog_mcp import CatalogMcpServer, create_mcp_server

    adapter = None
    if args.docspec:
        if not args.limits:
            raise UsageError("--docspec requires explicit --limits")
        from .adapters.docspec import DocSpecAdapter
        adapter = DocSpecAdapter(args.docspec, read_json(args.limits).value, timeout=args.timeout)

    if args.jsonl:
        srv = CatalogMcpServer(
            args.catalog_dir,
            expected_lock_sha256=args.lock_sha256,
            permitted_roots=args.permit_root,
            adapter=adapter,
            audience=args.audience,
            allow_insecure_http=args.allow_insecure_http,
        )
        for line in sys.stdin:
            stripped = line.strip()
            if not stripped:
                continue
            sys.stdout.write(json_dumps(srv.handle_rpc(stripped)) + "\n")
            sys.stdout.flush()
        return 0

    import asyncio
    try:
        from mcp.server.stdio import stdio_server
    except ImportError as exc:
        raise ImportError(
            "Running `ddk mcp` over stdio requires the optional 'mcp' extra (`mcp`) "
            "(or pass `--jsonl` for newline-delimited JSON-RPC 2.0). "
            "Install it with: pip install 'data-design-kit[mcp]'"
        ) from exc

    server = create_mcp_server(
        args.catalog_dir,
        expected_lock_sha256=args.lock_sha256,
        permitted_roots=args.permit_root,
        adapter=adapter,
        audience=args.audience,
        allow_insecure_http=args.allow_insecure_http,
    )

    async def _serve():
        async with stdio_server() as (read_stream, write_stream):
            await server.run(read_stream, write_stream, server.create_initialization_options())

    asyncio.run(_serve())
    return 0


def _add_review(builder, subject, findings):
    """Report a review as an optional check, so its warnings never change the decision."""
    builder.add("DDK-PUBLICATION-002", "catalog.review", subject, "failed" if findings else "passed",
                required=False, diagnostics=findings)


def _review(args):
    from .catalog_delivery import load_catalog_artifacts
    from .catalog_review import review_catalog, saved_sql, shared_titles, table_titles

    builder = ReportBuilder("urn:ddk:command:review", required_groups=("catalog.review",))
    titles = []
    for name, directory in _named_directories(args.catalog, "review").items():
        loaded = load_catalog_artifacts(directory)
        _add_review(builder, name, review_catalog(loaded.catalog, recipes=saved_sql(loaded.catalog, loaded.artifacts)))
        # One table for each title: the catalog's own check has already named the titles it repeats.
        titles += {title.casefold(): (table, title) for table, title in table_titles(loaded.catalog, name)}.values()
    if len(args.catalog) > 1:
        _add_review(builder, "shared-titles", shared_titles(titles))
    return builder.build()


def _ossie(args: argparse.Namespace) -> dict[str, Any]:
    from .catalog_delivery import load_catalog_artifacts
    from .ossie import OSSIE_VERSION, ossie_model

    model, left_out = ossie_model(load_catalog_artifacts(args.catalog).catalog)
    write_json_atomic(args.output, model)
    builder = ReportBuilder("urn:ddk:command:ossie", required_groups=("catalog.ossie",))
    builder.add("DDK-CATALOG-004", "catalog.ossie", "ossie", "passed", diagnostics=[
        diagnostic("CATALOG-OSSIE-LEFT-OUT", f"{item['subject']} is not in the file: it {item['reason']}.", severity="info")
        for item in left_out])
    builder.metadata["ossie"] = {"output": args.output, "version": OSSIE_VERSION, "datasets": len(model["datasets"]),
                                 "relationships": len(model.get("relationships", ())), "leftOut": left_out}
    return builder.build()


def _describe(args):
    from .catalog_access import CatalogError
    from .external_draft import browser_access, draft_descriptor, unfinished

    output = Path(args.output)
    if output.exists():
        raise UsageError(f"{output} already exists and may hold your own words. Choose a new file name")
    builder = ReportBuilder("urn:ddk:command:describe", required_groups=("catalog.publication",))
    try:
        draft = draft_descriptor(args.url, allow_insecure_http=args.allow_insecure_http)
        browsers = {table["table_name"]: browser_access(table["url"], allow_insecure_http=args.allow_insecure_http)
                    for table in draft["tables"]}
    except CatalogError as exc:
        builder.add("DDK-PUBLICATION-001", "catalog.publication", "describe", "failed",
                    diagnostics=[diagnostic(exc.code, str(exc))])
        return builder.build()
    write_json_atomic(output, draft, for_editing=True)
    builder.add("DDK-PUBLICATION-001", "catalog.publication", "describe", "passed")
    builder.metadata["describe"] = {
        "output": str(output),
        "tables": {table["table_name"]: len(table["contract"]["schema"][0]["properties"]) for table in draft["tables"]},
        "browserAccess": browsers,
        "fillIn": [{"pointer": pointer, "text": text} for pointer, text in unfinished(draft)],
    }
    return builder.build()


def _run_publish_external_cli(args):
    import os
    from urllib.parse import urlsplit

    from .catalog_access import CatalogError
    from .external_draft import unfinished
    from .platform import CloudflareR2StorageAdapter, LocalFilesystemStorageAdapter
    from .publication import (
        RemoteDestination,
        _owned_prefix_subpath,
        _validate_bucket_scoped_keys,
        build_external_generation_bundle,
        dry_run_remote_publication,
        publish_and_verify_remote_publication,
    )

    # The report carries the review, so keep the same warnings off standard error.
    logging.getLogger("ddk.review").addHandler(_IN_REPORT)
    builder = ReportBuilder("urn:ddk:command:publish-external", required_groups=("catalog.publication",))
    try:
        desc_path = Path(args.descriptor).resolve()
        desc_doc = read_json(desc_path).value
        if not isinstance(desc_doc, dict):
            raise UsageError("External generation descriptor must be a JSON object")
        if missing := list(unfinished(desc_doc)):
            raise CatalogError("CATALOG-DESCRIPTOR-UNFINISHED", f"{desc_path.name} still needs your words: "
                               + "; ".join(f"{pointer.rsplit('/', 1)[-1]}: {text}" for pointer, text in missing))

        dest_cfg = {}
        if args.destination:
            loaded_dest = read_json(Path(args.destination).resolve()).value
            if not isinstance(loaded_dest, dict):
                raise UsageError("--destination file must contain a JSON object")
            dest_cfg = dict(loaded_dest)
        elif isinstance(desc_doc.get("destination"), dict):
            dest_cfg = dict(desc_doc["destination"])

        owned_prefix = (
            args.owned_prefix
            if args.owned_prefix is not None
            else (
                dest_cfg["owned_prefix"]
                if dest_cfg.get("owned_prefix") is not None
                else desc_doc.get("owned_prefix")
            )
        )
        if owned_prefix is None or not str(owned_prefix).strip():
            raise UsageError("publish-external requires --owned-prefix or --destination with owned_prefix")

        props = dict(dest_cfg.get("properties") or {})
        pub_url = args.public_base_url or props.get("public_base_url") or desc_doc.get("public_base_url") or desc_doc.get("base_url")
        if pub_url:
            props["public_base_url"] = str(pub_url).rstrip("/")

        subpath = _owned_prefix_subpath(owned_prefix)
        default_release_prefix = f"{subpath}/releases" if subpath else "releases"
        default_pointer_key = f"{subpath}/current.json" if subpath else "current.json"
        eff_release_prefix = (
            args.release_prefix
            if args.release_prefix is not None
            else (dest_cfg["release_prefix"] if dest_cfg.get("release_prefix") is not None else default_release_prefix)
        )
        eff_pointer_key = (
            args.pointer_key
            if args.pointer_key is not None
            else (dest_cfg["pointer_key"] if dest_cfg.get("pointer_key") is not None else default_pointer_key)
        )
        _validate_bucket_scoped_keys(owned_prefix, eff_release_prefix, eff_pointer_key)

        destination = RemoteDestination(
            owned_prefix=owned_prefix,
            properties=props,
            secret_env=dict(dest_cfg.get("secret_env") or {}),
            release_prefix=eff_release_prefix,
            pointer_key=eff_pointer_key,
        )

        storage = None
        if args.storage_root:
            storage = LocalFilesystemStorageAdapter(args.storage_root)
        elif args.r2_endpoint_url or props.get("public_base_url") or args.dry_run or args.publish:
            parsed_owned = urlsplit(owned_prefix)
            bucket = args.r2_bucket or parsed_owned.netloc
            token = os.environ.get(args.r2_bearer_token_env) if args.r2_bearer_token_env else None
            endpoint = args.r2_endpoint_url or props.get("public_base_url")
            if endpoint or bucket:
                storage = CloudflareR2StorageAdapter(
                    bucket=bucket,
                    public_base_url=endpoint,
                    bearer_token=token,
                )

        if (args.dry_run or args.publish) and storage is None:
            raise UsageError("--dry-run and --publish require --storage-root, --r2-endpoint-url, or --public-base-url")

        has_prior_arg = args.expected_prior_release_id is not None
        if has_prior_arg:
            exp_prior = None if args.expected_prior_release_id == "absent" else args.expected_prior_release_id
        elif "expected_prior_release_id" in desc_doc:
            exp_prior = desc_doc["expected_prior_release_id"]
        else:
            exp_prior = ...

        bundle = build_external_generation_bundle(
            descriptor=desc_path,
            destination=destination,
            output_dir=args.output,
            bundle_dir=args.bundle_dir,
            dataset=args.dataset,
            expected_prior_release_id=exp_prior,
            catalog_id=args.catalog_id,
            project_id=args.project_id,
            version=args.version,
            authority=args.authority,
            purpose=args.purpose,
            audience=args.audience,
            verify_schema_parity=not args.skip_schema_parity,
            storage=storage,
            base_url=props.get("public_base_url"),
            key_template=args.key_template,
            federation_url=args.federation_url,
            peer_catalogs=_peer_catalogs(args) or None,
            allow_insecure_http=args.allow_insecure_http,
        )

        if args.dry_run:
            action_res = dry_run_remote_publication(
                bundle,
                storage=storage,
                expected_prior_release_id=exp_prior,
                verify_schema_parity=not args.skip_schema_parity,
                allow_insecure_http=args.allow_insecure_http,
            )
        elif args.publish:
            action_res = publish_and_verify_remote_publication(
                bundle,
                storage=storage,
                expected_prior_release_id=exp_prior,
                verify_schema_parity=not args.skip_schema_parity,
                verify_member_bytes=bool(args.verify_member_bytes),
                allow_insecure_http=args.allow_insecure_http,
            )
        else:
            action_res = {
                "action": "bundle",
                "status": "staged",
                "release_id": bundle.release_id,
                "parquet_upload_count": 0,
                "parquet_referenced": list(bundle.plan.external_member_keys),
                "catalog_dir": str(bundle.catalog_dir),
                "lock_sha256": bundle.lock_sha256,
                "catalog_sha256": bundle.catalog_sha256,
            }

        summary_action = dict(action_res)
        if isinstance(summary_action.get("readback"), dict):
            rb = summary_action["readback"]
            summary_action["readback"] = {
                "release_id": rb.get("release_id"),
                "etag": rb.get("etag"),
                "lock_sha256": rb.get("lock_sha256"),
                "catalog_artifacts": sorted(rb.get("catalog_artifacts") or ()),
                "verified_members": rb.get("verified_members", []),
                "verified_iceberg_snapshots": rb.get("verified_iceberg_snapshots", []),
            }

        builder.add("DDK-PUBLICATION-001", "catalog.publication", "publish-external", "passed")
        _add_review(builder, "publish-external", bundle.plan.review)
        builder.metadata["publish_external"] = {
            **summary_action,
            "release_id": bundle.release_id,
            "dataset": bundle.dataset,
            "catalog_dir": str(bundle.catalog_dir),
            "lock_sha256": bundle.lock_sha256,
            "catalog_sha256": bundle.catalog_sha256,
            "schema_parity": [dict(item) for item in bundle.schema_parity],
            "iceberg_tables": [snap.table_name for snap in bundle.iceberg_snapshots],
        }
        return builder.build()
    except (CatalogError, ValueError) as exc:
        err_code = exc.code if isinstance(exc, CatalogError) else "DDK-PUBLICATION-001"
        builder.add(
            "DDK-PUBLICATION-001",
            "catalog.publication",
            "publish-external",
            "failed",
            diagnostics=[diagnostic(err_code, str(exc))],
        )
        return builder.build()


def _indexed_read(args):
    from .documents import parse_json
    from .indexed_view import prepare_index, read_index
    from .indexed_join import read_pairs, resolve_joins

    if not 1 <= args.limit <= 100 or args.offset < 0 or args.max_file_bytes <= 0:
        raise UsageError("Expected a nonnegative offset, positive file limit and page size from 1 to 100")
    if args.relationship == "" or (args.values is not None and not args.relationship):
        raise UsageError("--values requires a relationship ID")
    query = args.key is not None or args.values is not None
    if (args.offset and not args.version) or (args.version is not None and not query) or (args.all and query):
        raise UsageError("Continue one keyed lookup with the same --version")
    profile, peers = read_json(args.profile).value, _peer_catalogs(args)
    page = dict(offset=args.offset, limit=args.limit, version=args.version)
    if args.view:
        from .combined_view import combined_view
        if args.key == "":
            raise UsageError("Expected a nonempty key")
        doc, rebuilt = prepare_index(profile, peers, combined_view(profile, args.view), args.output, max_bytes=args.max_file_bytes)
        result = {"version": doc["version"], "rebuilt": rebuilt, "indexedRows": doc["index"]["rows"]}
        if query:
            result.update(read_index(args.output, doc, args.key, **page))
        return result

    values = parse_json(args.values.encode()) if args.values is not None else [args.key]
    results = []
    for join in resolve_joins(profile, peers, args.relationship):
        if query:
            join.validate(values)
        output = Path(args.output) / join.name
        doc, rebuilt = prepare_index(profile, peers, join, output, max_bytes=args.max_file_bytes)
        result = {"relationship": join.join["id"], "output": str(output), "rebuilt": rebuilt,
                  "version": doc["version"], "counts": doc["index"]["counts"]}
        if query:
            result.update(read_pairs(output, doc, values, **page))
        results.append(result)
    return results if args.all else results[0]


def _row_search_index(args):
    from .row_search import build_row_search, load_engine

    if args.max_file_bytes <= 0 or args.max_rows <= 0:
        raise UsageError("Expected positive limits")
    return build_row_search(read_json(args.profile).value, _peer_catalogs(args), args.catalog, args.output,
                            pack=load_engine(args.engine), max_bytes=args.max_file_bytes, max_rows=args.max_rows)


def _index_build(args):
    from .index_policy import IndexRoutingPolicy
    from .index_ports import (
        ExactKeyPackerPort,
        GraphIndexPackerPort,
        SearchIndexPackerPort,
        load_index_engine,
    )
    from .row_search import build_catalog_indexes

    if args.max_file_bytes <= 0 or args.max_rows <= 0 or args.edge_cap < 0 or args.conduit_in_rel_threshold < 0:
        raise UsageError("Expected positive file/row limits and non-negative edge/conduit caps")
    thresholds = {}
    for spec in args.conduit_threshold:
        dataset, _, value = spec.rpartition("=")
        try:
            count = int(value)
        except ValueError:
            count = 0
        if not dataset.strip() or dataset in thresholds or not value.isascii() or not value.isdecimal() or count < 1:
            raise UsageError("Use --conduit-threshold DATASET=N once per dataset with a positive integer N")
        thresholds[dataset] = count
    engine = load_index_engine(args.engine)
    search_packer = engine if isinstance(engine, SearchIndexPackerPort) else None
    exact_key_packer = engine if isinstance(engine, ExactKeyPackerPort) else None
    graph_packer = engine if isinstance(engine, GraphIndexPackerPort) else None
    if not any((search_packer, exact_key_packer, graph_packer)):
        raise CodedError(
            "DDK-INDEX-ENGINE",
            f"Engine {args.engine!r} does not implement any v2 packer port.",
        )
    policy = IndexRoutingPolicy(
        edge_cap=args.edge_cap,
        max_block_shard_bytes=args.max_block_shard_bytes,
        conduit_in_rel_threshold=(None if args.conduit_in_rel_threshold == 0 else args.conduit_in_rel_threshold),
        conduit_mode=args.conduit_mode,
        conduit_node_tables=frozenset(args.conduit_node_table),
        conduit_opt_out=frozenset(args.conduit_opt_out),
        conduit_thresholds=thresholds,
        include_external_graph_stubs=bool(args.include_external_stubs),
        explicit_planes={ds: ("olap_only",) for ds in args.olap_only},
        csr_exclude=frozenset(args.csr_exclude),
        include_alias_tables=frozenset(args.include_alias_table),
    )
    return build_catalog_indexes(
        read_json(args.profile).value,
        _peer_catalogs(args),
        args.catalog,
        args.output,
        search_packer=search_packer,
        exact_key_packer=exact_key_packer,
        graph_packer=graph_packer,
        policy=policy,
        max_bytes=args.max_file_bytes,
        max_rows=args.max_rows,
    )


def _index_publish(args):
    import os

    from .graph_index import publish_catalog_indexes
    from .platform import CloudflareR2StorageAdapter, LocalFilesystemStorageAdapter, R2S3StorageAdapter

    if args.storage_root:
        storage = LocalFilesystemStorageAdapter(args.storage_root)
    else:
        has_s3_creds = bool(
            os.environ.get("R2_ACCESS_KEY_ID") or os.environ.get("AWS_ACCESS_KEY_ID")
        )
        if args.replace_all or (has_s3_creds and not args.r2_bearer_token_env):
            storage = R2S3StorageAdapter(
                bucket=args.r2_bucket,
                endpoint_url=args.r2_endpoint_url,
            )
        else:
            token = os.environ.get(args.r2_bearer_token_env) if args.r2_bearer_token_env else None
            storage = CloudflareR2StorageAdapter(
                bucket=args.r2_bucket,
                public_base_url=args.r2_endpoint_url,
                bearer_token=token,
            )
    return publish_catalog_indexes(
        args.output_dir,
        args.catalog,
        storage,
        prefix=args.prefix,
        replace_all=bool(args.replace_all),
        keep_releases=args.keep_releases,
    )


def _index_freshness(args: argparse.Namespace) -> int:
    import math

    from .index_freshness import (
        check_index_freshness,
        exit_code_for_report,
        format_freshness_json,
        format_freshness_markdown,
        parse_index_url_overrides,
        write_text_atomic,
    )

    if not math.isfinite(args.timeout) or not (1.0 <= args.timeout <= 120.0):
        raise UsageError("--timeout must be a finite number between 1 and 120 seconds.")
    profile_doc = read_json(args.profile).value
    if not isinstance(profile_doc, dict):
        raise UsageError("Profile JSON must be an object.")
    try:
        overrides = parse_index_url_overrides(args.index_url)
    except CodedError as exc:
        raise UsageError(str(exc)) from exc
    report = check_index_freshness(
        profile_doc,
        catalogs=args.catalog or None,
        index_base_url=args.index_base_url,
        index_url_overrides=overrides,
        timeout=args.timeout,
        checked_at=args.checked_at,
        allow_insecure_http=bool(args.allow_insecure_http),
    )
    rendered_json = format_freshness_json(report)
    rendered_md = format_freshness_markdown(report)
    if args.json_out:
        write_json_atomic(args.json_out, report.to_dict())
    if args.markdown_out:
        write_text_atomic(args.markdown_out, rendered_md)
    if args.json:
        print(rendered_json)
    else:
        print(rendered_md, end="")
    return exit_code_for_report(report, fail_on_stale=bool(args.fail_on_stale), strict=bool(args.strict))


def _run_quality_counters_cli(args: argparse.Namespace) -> int:
    from .odcs_sql_runner import (
        evaluate_catalog_quality,
        evaluate_parquet_quality,
        format_quality_report_human,
    )
    from .quality import QualityResources

    has_parquet = bool(args.parquet)
    has_project = args.project is not None
    has_catalog = args.catalog is not None
    if sum((has_parquet, has_project, has_catalog)) != 1:
        raise UsageError("quality-counters requires exactly one of --parquet, --project, or --catalog")

    resources = QualityResources(
        engineMemoryBytes=args.memory_limit_bytes,
        scratchBytes=args.scratch_bytes,
        readTimeoutSeconds=args.timeout,
    )

    if has_parquet:
        if not args.contract or not str(args.contract).strip():
            raise UsageError("--parquet requires a non-empty --contract path")
        if any(not str(p).strip() for p in args.parquet):
            raise UsageError("--parquet paths must be non-empty")
        if args.table_name is not None and not args.table_name.strip():
            raise UsageError("--table-name must be non-empty")
        if args.data_dir is not None or args.select_alias:
            raise UsageError("--data-dir and --select-alias are only valid with --project or --catalog")
        contract = read_json(args.contract).value
        report = evaluate_parquet_quality(
            args.parquet,
            contract,
            table_name=args.table_name,
            engine=args.engine,
            resources=resources,
            threads=args.threads,
        )
    else:
        if args.contract is not None or args.table_name is not None:
            raise UsageError("--contract and --table-name are only valid with --parquet")
        target = args.project if has_project else args.catalog
        if not str(target).strip():
            raise UsageError("Catalog/project path must be non-empty")
        if args.data_dir is not None and not str(args.data_dir).strip():
            raise UsageError("--data-dir must be non-empty")
        if any(not str(alias).strip() for alias in args.select_alias):
            raise UsageError("--select-alias values must be non-empty")
        report = evaluate_catalog_quality(
            target,
            data_dir=args.data_dir,
            engine=args.engine,
            include_join_metrics=bool(args.include_join_metrics),
            selected_aliases=args.select_alias or None,
            resources=resources,
            threads=args.threads,
        )

    if args.output is not None:
        if not str(args.output).strip():
            raise UsageError("--output must be non-empty")
        write_json_atomic(args.output, report)
    if args.format == "json":
        print(json_dumps(report))
    else:
        print(format_quality_report_human(report))
    return 0 if report["decision"] == "passed" else 1


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    code = None
    severities = ()
    json_output = (
        any(argv[i:i+2] == ["--format", "json"] for i in range(len(argv)))
        or "--format=json" in argv
        or (bool(argv and argv[0] == "index-freshness") and "--json" in argv)
    )
    is_quality_counters = bool(argv and argv[0] == "quality-counters")
    if is_quality_counters:
        from .quality import QualityOperationalError
        try:
            args = _parser().parse_args(argv)
            return _run_quality_counters_cli(args)
        except (UsageError, DocumentError, OSError, ResourceLimit, ValueError, QualityOperationalError) as exc:
            err_code = (
                exc.code
                if isinstance(exc, (CodedError, DocumentError, QualityOperationalError))
                else ("CLI-USAGE" if isinstance(exc, UsageError) else "CLI-ERROR")
            )
            if json_output:
                print(json_dumps({"decision": "error", "error": {"code": err_code, "message": str(exc)}}))
            else:
                print(f"DDK quality-counters error\n  {err_code}: {exc}")
            return 2
    try:
        args = _parser().parse_args(argv)
        severities = args.severity or ()
        if args.command == "mcp":
            return _run_mcp_cli(args)
        if getattr(args, "progress", False):
            print(f"DDK {args.command} started", file=sys.stderr)
        if args.command == "indexed-read":
            json_output = True
            print(json_dumps(_indexed_read(args)))
            return 0
        if args.command == "row-search-index":
            json_output = True
            print(json_dumps(_row_search_index(args)))
            return 0
        if args.command == "index-build":
            json_output = True
            print(json_dumps(_index_build(args)))
            return 0
        if args.command == "index-publish":
            json_output = True
            print(json_dumps(_index_publish(args)))
            return 0
        if args.command == "index-freshness":
            return _index_freshness(args)
        if args.command == "federation":
            from .federation import build_federation, write_federation
            has_fed_url = args.federation_url is not None
            has_fallback = args.fallback_profile is not None
            has_profile_flag = args.profile_flag is not None
            has_prior_checks = args.prior_checks is not None
            if has_fed_url and not args.federation_url.strip():
                raise UsageError("--federation-url must be non-empty")
            if has_fallback and not args.fallback_profile.strip():
                raise UsageError("--fallback-profile must be non-empty")
            if has_profile_flag and not args.profile_flag.strip():
                raise UsageError("--profile must be non-empty")
            if has_prior_checks and not args.prior_checks.strip():
                raise UsageError("--prior-checks must be non-empty")
            if any(not origin.strip() for origin in args.allow_origin):
                raise UsageError("--allow-origin must be non-empty")

            is_positional_refresh = args.profile == "refresh"
            is_refresh = bool(args.refresh or is_positional_refresh)
            if is_refresh:
                if args.peer_catalog:
                    raise UsageError("Cannot combine federation refresh with --peer-catalog")
                if is_positional_refresh:
                    pos_profile = args.refresh_profile
                else:
                    if args.refresh_profile is not None:
                        raise UsageError("Unexpected extra positional argument for federation --refresh")
                    pos_profile = args.profile
                has_pos_profile = pos_profile is not None
                if has_pos_profile and not pos_profile.strip():
                    raise UsageError("Profile path must be non-empty")
                if has_pos_profile and has_profile_flag:
                    raise UsageError("Specify profile either positionally or with --profile, not both")
                profile_path = args.profile_flag if has_profile_flag else pos_profile
                prior_checks = args.prior_checks if has_prior_checks else None
                if has_fed_url:
                    if profile_path is not None:
                        raise UsageError(
                            "Do not combine --federation-url with a profile path; use --fallback-profile for legacy releases"
                        )
                    from .federation_refresh import refresh_published_federation
                    fallback = read_json(args.fallback_profile).value if has_fallback else None
                    metadata = refresh_published_federation(
                        args.federation_url,
                        args.output,
                        allowed_origins=args.allow_origin or None,
                        fallback_profile=fallback,
                        **({"prior_checks": prior_checks} if has_prior_checks else {}),
                    )
                else:
                    if has_fallback or args.allow_origin:
                        raise UsageError("--fallback-profile and --allow-origin require --federation-url")
                    if profile_path is None:
                        raise UsageError(
                            "Use federation refresh PROFILE --output DIR or federation --refresh --federation-url URL --output DIR"
                        )
                    from .federation_refresh import refresh_federation
                    metadata = refresh_federation(
                        read_json(profile_path).value,
                        args.output,
                        **({"prior_checks": prior_checks} if has_prior_checks else {}),
                    )
            else:
                if has_fed_url or has_fallback or args.allow_origin or has_prior_checks:
                    raise UsageError(
                        "--federation-url, --fallback-profile, --allow-origin, and --prior-checks require --refresh"
                    )
                if args.refresh_profile is not None:
                    raise UsageError("Use federation PROFILE --peer-catalog ALIAS=DIR --output DIR")
                has_pos_profile = args.profile is not None
                if has_pos_profile and not args.profile.strip():
                    raise UsageError("Profile path must be non-empty")
                if has_pos_profile and has_profile_flag:
                    raise UsageError("Specify profile either positionally or with --profile, not both")
                profile_path = args.profile_flag if has_profile_flag else args.profile
                if profile_path is None or not args.peer_catalog:
                    raise UsageError("Use federation PROFILE --peer-catalog ALIAS=DIR --output DIR")
                files = build_federation(read_json(profile_path).value, _peer_catalogs(args))
                write_federation(files, args.output)
                metadata = {"files": list(files)}
            builder = ReportBuilder("urn:ddk:command:federation", required_groups=("catalog.federation",))
            builder.add("DDK-CATALOG-015", "catalog.federation", "federation", "passed")
            builder.metadata["federation"] = {"output": args.output, **metadata}
            report = builder.build()
        elif args.command == "describe":
            report = _describe(args)
        elif args.command == "compare":
            report = _compare(args)
        elif args.command == "review":
            report = _review(args)
        elif args.command == "ossie":
            report = _ossie(args)
        elif args.command == "publish-external":
            report = _run_publish_external_cli(args)
        else:
            report = _execute(args)
        if args.output and (args.command in ("check", "impact") or (args.command == "managed" and getattr(args, "project", None) == "observe")) and (
            report["decision"] == "passed" or not Path(args.output).exists()
        ):
            write_json_atomic(args.output, report)
        code = exit_code(report)
    except (UsageError, DocumentError, OSError, ResourceLimit, ValueError) as exc:
        builder = ReportBuilder("urn:ddk:command")
        if isinstance(exc, UsageError):
            code = 64
        if isinstance(exc, DocumentError):
            builder.add("DDK-SYNTAX-002", "core.documents", "command", "failed",
                        diagnostics=[diagnostic(exc.code, str(exc), pointer=exc.pointer)])
        else:
            code_shown = exc.code if isinstance(exc, CodedError) else "CLI-ERROR"
            builder.error(diagnostic("CLI-USAGE" if isinstance(exc, UsageError) else code_shown, str(exc)))
        report = builder.build()
        code = code if code is not None else exit_code(report)
    if json_output:
        print(json_dumps(report))
    else:
        _render_human(report, severities)
    return code
