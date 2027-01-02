"""Deterministic, fail-closed index-hygiene linting for 4-plane search, exact-key, and graph profiles."""

from __future__ import annotations

from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
import re
from typing import Any, Literal

from .documents import CodedError

INDEX_HYGIENE_EXT = "urn:ddk:catalog:index-hygiene"
INDEX_OFFERS_EXT = "urn:ddk:catalog:index-offers"
INDEX_HYGIENE_GROUP = "core.datasets"
INDEX_HYGIENE_REQUIREMENT = "DDK-CATALOG-005"
INDEX_HYGIENE_CODE = "CATALOG-INDEX-HYGIENE"

DEFAULT_VISIBILITY_FIELD = "visibility_rank"
DEFAULT_MIN_CELL_SIZE = 11

DEFAULT_BARE_INTEGER_COLUMNS: frozenset[str] = frozenset({
    "cfr_title",
    "cfr_part",
    "cfr_section",
    "usc_title",
    "usc_section",
    "disaster_number",
    "executive_order_number",
})

DEFAULT_INGEST_DATE_COLUMNS: frozenset[str] = frozenset({
    "modify_date",
    "update_date",
    "observed_at",
})

DEFAULT_NOISE_FACET_COLUMNS: frozenset[str] = frozenset({
    "source_release",
    "source_sha256",
})

DEFAULT_EXCLUDE_SUPER_PREFIXES: tuple[str, ...] = ("fec-", "irs527-")

DEFAULT_EXCLUDED_OWNERSHIP_PREDICATES: frozenset[str] = frozenset({
    "cms_managing_control_of",
    "cms_chow_successor_of",
})

DEFAULT_QUARANTINED_DATASETS: frozenset[str] = frozenset({
    "courtlistener-bankruptcy-dockets",
})

DEFAULT_AO10_PATTERN = re.compile(r"(?:^|[-_])ao-?10(?:[-_]|$)", re.IGNORECASE)
_BLOCKED_WHERE_RE = re.compile(r"^\s*(?:not\s+blocked|blocked\s*=\s*false)\s*$", re.IGNORECASE)

_SCALAR_TYPE_TOKENS: frozenset[str] = frozenset({
    "scalar",
    "string",
    "str",
    "text",
    "varchar",
    "char",
    "uuid",
    "integer",
    "int",
    "int8",
    "int16",
    "int32",
    "int64",
    "uint8",
    "uint16",
    "uint32",
    "uint64",
    "tinyint",
    "smallint",
    "bigint",
    "hugeint",
    "number",
    "float",
    "float32",
    "float64",
    "double",
    "real",
    "decimal",
    "numeric",
    "boolean",
    "bool",
    "date",
    "date32",
    "date64",
    "time",
    "timestamp",
    "timestamptz",
    "timestamp_ns",
    "timestamp_us",
    "timestamp_ms",
    "timestamp_s",
    "bytes",
    "binary",
    "blob",
    "large_string",
    "large_utf8",
    "utf8",
    "utf8_view",
})

_NESTED_PREFIXES = ("struct", "map", "dict", "object", "record", "row", "json", "jsonb", "union", "tuple")
_LIST_WRAPPER_RE = re.compile(r"^(?:list|array|large_list|fixed_size_list)\s*[<(\[]\s*(.+)\s*[>)\]]$", re.IGNORECASE)
_TYPE_PARAM_RE = re.compile(r"\s*\([^)]*\)\s*$")

ColumnKind = Literal["scalar", "scalar_list", "nested", "unknown"]


@dataclass(frozen=True)
class IndexHygienePolicy:
    """Configurable, publisher-agnostic policy for fail-closed index-hygiene linting."""

    require_all_catalog_graph_index: bool = True
    require_visibility_rank_cross_plane: bool = True
    visibility_field: str = DEFAULT_VISIBILITY_FIELD
    min_cell_size: int = DEFAULT_MIN_CELL_SIZE
    bare_integer_columns: frozenset[str] = DEFAULT_BARE_INTEGER_COLUMNS
    ingest_date_columns: frozenset[str] = DEFAULT_INGEST_DATE_COLUMNS
    noise_facet_columns: frozenset[str] = DEFAULT_NOISE_FACET_COLUMNS
    exclude_from_super_index_prefixes: tuple[str, ...] = DEFAULT_EXCLUDE_SUPER_PREFIXES
    excluded_ownership_predicates: frozenset[str] = DEFAULT_EXCLUDED_OWNERSHIP_PREDICATES
    quarantined_datasets: frozenset[str] = DEFAULT_QUARANTINED_DATASETS
    blocked_filter_required_datasets: frozenset[str] = frozenset()
    visibility_rank_required_tables: frozenset[str] = frozenset()
    succession_edge_ids: frozenset[str] = frozenset()
    succession_datasets: frozenset[str] = frozenset()
    equity_edge_ids: frozenset[str] = frozenset()

    @classmethod
    def from_mapping(cls, raw: Mapping[str, Any]) -> IndexHygienePolicy:
        """Build a policy from a declarative JSON object, failing closed on bad field types."""
        if not isinstance(raw, Mapping):
            raise CodedError(INDEX_HYGIENE_CODE, "Index hygiene policy must be a JSON object.")

        def _str_set(key: str, default: frozenset[str]) -> frozenset[str]:
            if key not in raw:
                return default
            val = raw[key]
            if not isinstance(val, list) or not all(isinstance(item, str) and item.strip() for item in val):
                raise CodedError(INDEX_HYGIENE_CODE, f"Index hygiene policy {key!r} must be a list of non-empty strings.")
            return frozenset(item.strip() for item in val)

        def _str_tuple(key: str, default: tuple[str, ...]) -> tuple[str, ...]:
            if key not in raw:
                return default
            val = raw[key]
            if not isinstance(val, list) or not all(isinstance(item, str) and item.strip() for item in val):
                raise CodedError(INDEX_HYGIENE_CODE, f"Index hygiene policy {key!r} must be a list of non-empty strings.")
            return tuple(item.strip() for item in val)

        def _bool(key: str, default: bool) -> bool:
            if key not in raw:
                return default
            val = raw[key]
            if type(val) is not bool:
                raise CodedError(INDEX_HYGIENE_CODE, f"Index hygiene policy {key!r} must be a boolean.")
            return val

        min_cell = raw.get("minCellSize", DEFAULT_MIN_CELL_SIZE)
        if type(min_cell) is not int or min_cell < 1:
            raise CodedError(INDEX_HYGIENE_CODE, "Index hygiene policy 'minCellSize' must be a positive integer.")

        vis_field = raw.get("visibilityField", DEFAULT_VISIBILITY_FIELD)
        if not isinstance(vis_field, str) or not vis_field.strip():
            raise CodedError(INDEX_HYGIENE_CODE, "Index hygiene policy 'visibilityField' must be a non-empty string.")

        return cls(
            require_all_catalog_graph_index=_bool("requireAllCatalogGraphIndex", True),
            require_visibility_rank_cross_plane=_bool("requireVisibilityRankCrossPlane", True),
            visibility_field=vis_field.strip(),
            min_cell_size=min_cell,
            bare_integer_columns=_str_set("bareIntegerColumns", DEFAULT_BARE_INTEGER_COLUMNS),
            ingest_date_columns=_str_set("ingestDateColumns", DEFAULT_INGEST_DATE_COLUMNS),
            noise_facet_columns=_str_set("noiseFacetColumns", DEFAULT_NOISE_FACET_COLUMNS),
            exclude_from_super_index_prefixes=_str_tuple("excludeFromSuperIndexPrefixes", DEFAULT_EXCLUDE_SUPER_PREFIXES),
            excluded_ownership_predicates=_str_set("excludedOwnershipPredicates", DEFAULT_EXCLUDED_OWNERSHIP_PREDICATES),
            quarantined_datasets=_str_set("quarantinedDatasets", DEFAULT_QUARANTINED_DATASETS),
            blocked_filter_required_datasets=_str_set("blockedFilterRequiredDatasets", frozenset()),
            visibility_rank_required_tables=_str_set("visibilityRankRequiredTables", frozenset()),
            succession_edge_ids=_str_set("successionEdgeIds", frozenset()),
            succession_datasets=_str_set("successionDatasets", frozenset()),
            equity_edge_ids=_str_set("equityEdgeIds", frozenset()),
        )


@dataclass(frozen=True)
class HygieneFinding:
    """One deterministic index-hygiene finding."""

    code: str
    rule: str
    message: str
    catalog: str | None = None
    dataset: str | None = None
    pointer: str = ""
    severity: str = "error"


@dataclass(frozen=True)
class HygieneReport:
    """Result of running fail-closed index-hygiene checks across a profile."""

    findings: tuple[HygieneFinding, ...]

    @property
    def errors(self) -> tuple[HygieneFinding, ...]:
        """Return only error-severity findings."""
        return tuple(item for item in self.findings if item.severity == "error")

    @property
    def ok(self) -> bool:
        """True when zero error-severity findings were recorded."""
        return not self.errors

    def require_clean(self) -> None:
        """Raise ``CodedError`` when any error-severity finding is present."""
        errs = self.errors
        if errs:
            detail = "; ".join(f"[{item.rule}] {item.message}" for item in errs)
            raise CodedError(INDEX_HYGIENE_CODE, f"Index hygiene lint failed ({len(errs)} error(s)): {detail}")


def _classify_type_string(raw: str) -> ColumnKind:
    text = raw.strip().lower()
    if not text:
        return "unknown"
    text = text.removesuffix("?").strip()
    if text.endswith("[]"):
        inner = text[:-2].strip()
        if not inner:
            return "nested"
        inner_kind = _classify_type_string(inner)
        return "scalar_list" if inner_kind == "scalar" else "nested"
    match = _LIST_WRAPPER_RE.match(text)
    if match:
        inner = match.group(1).strip()
        inner_kind = _classify_type_string(inner)
        return "scalar_list" if inner_kind == "scalar" else "nested"
    if any(text == prefix or text.startswith((f"{prefix}<", f"{prefix}(", f"{prefix}[", f"{prefix} ")) for prefix in _NESTED_PREFIXES):
        return "nested"
    base = _TYPE_PARAM_RE.sub("", text).strip()
    if base in _SCALAR_TYPE_TOKENS or base.startswith("decimal"):
        return "scalar"
    if base in {"list", "array"}:
        return "nested"
    return "unknown"


def classify_column_type(spec: Any) -> ColumnKind:
    """Classify a schema column declaration into ``scalar``, ``scalar_list``, ``nested``, or ``unknown``."""
    if spec is None:
        return "unknown"
    if isinstance(spec, str):
        return _classify_type_string(spec)
    if isinstance(spec, Mapping):
        if "properties" in spec and spec["properties"]:
            return "nested"
        kind = spec.get("kind")
        if isinstance(kind, str):
            norm = kind.strip().lower()
            if norm in {"scalar"}:
                return "scalar"
            if norm in {"scalar-list", "scalar_list"}:
                return "scalar_list"
            if norm in {"nested", "struct", "struct-list", "struct_list", "map", "object", "array-of-objects"}:
                return "nested"
        logical = spec.get("logicalType")
        if isinstance(logical, str):
            norm = logical.strip().lower()
            if norm in {"object", "map", "struct", "json"}:
                return "nested"
            if norm in {"array", "list"}:
                items = spec.get("items")
                if items is None:
                    phys = spec.get("physicalType")
                    if isinstance(phys, str):
                        return _classify_type_string(phys)
                    return "nested"
                item_kind = classify_column_type(items)
                return "scalar_list" if item_kind == "scalar" else "nested"
            if norm in _SCALAR_TYPE_TOKENS:
                phys = spec.get("physicalType")
                if isinstance(phys, str):
                    phys_kind = _classify_type_string(phys)
                    if phys_kind in {"nested", "scalar_list"}:
                        return phys_kind
                return "scalar"
        for key in ("physicalType", "type", "arrowType", "sqlType"):
            val = spec.get(key)
            if isinstance(val, str):
                return _classify_type_string(val)
    return "unknown"


def find_tarjan_cycles(edges: Sequence[tuple[str, str]]) -> tuple[tuple[str, ...], ...]:
    """Return sorted strongly connected components with a cycle (size > 1 or self-loop) using iterative Tarjan SCC."""
    adj: dict[str, set[str]] = {}
    self_loops: set[str] = set()
    for src, dst in edges:
        if not isinstance(src, str) or not isinstance(dst, str) or not src or not dst:
            continue
        if src == dst:
            self_loops.add(src)
        adj.setdefault(src, set()).add(dst)
        adj.setdefault(dst, set())
    sorted_adj = {node: sorted(targets) for node, targets in sorted(adj.items())}

    index_counter = 0
    indices: dict[str, int] = {}
    lowlinks: dict[str, int] = {}
    on_stack: set[str] = set()
    scc_stack: list[str] = []
    cycles: list[tuple[str, ...]] = []

    for start in sorted_adj:
        if start in indices:
            continue
        call_stack: list[tuple[str, int]] = [(start, 0)]
        indices[start] = lowlinks[start] = index_counter
        index_counter += 1
        scc_stack.append(start)
        on_stack.add(start)

        while call_stack:
            node, next_pos = call_stack[-1]
            neighbors = sorted_adj[node]
            if next_pos < len(neighbors):
                call_stack[-1] = (node, next_pos + 1)
                nxt = neighbors[next_pos]
                if nxt not in indices:
                    indices[nxt] = lowlinks[nxt] = index_counter
                    index_counter += 1
                    scc_stack.append(nxt)
                    on_stack.add(nxt)
                    call_stack.append((nxt, 0))
                elif nxt in on_stack:
                    lowlinks[node] = min(lowlinks[node], indices[nxt])
            else:
                call_stack.pop()
                if call_stack:
                    parent = call_stack[-1][0]
                    lowlinks[parent] = min(lowlinks[parent], lowlinks[node])
                if lowlinks[node] == indices[node]:
                    component: list[str] = []
                    while True:
                        member = scc_stack.pop()
                        on_stack.remove(member)
                        component.append(member)
                        if member == node:
                            break
                    if len(component) > 1 or (len(component) == 1 and component[0] in self_loops):
                        cycles.append(tuple(sorted(component)))

    return tuple(sorted(cycles))


def _edge_endpoints(edge: Mapping[str, Any]) -> tuple[str, str] | None:
    for src_key, dst_key in (
        ("source", "target"),
        ("src", "dst"),
        ("from", "to"),
        ("parent", "child"),
        ("predecessor", "successor"),
    ):
        src = edge.get(src_key)
        dst = edge.get(dst_key)
        if isinstance(src, str) and src and isinstance(dst, str) and dst:
            return src, dst
    return None


def _edge_predicate_tokens(edge: Mapping[str, Any]) -> tuple[str, ...]:
    tokens: list[str] = []
    for key in ("predicate", "edgeType", "edge_type", "relationship", "id", "dataset", "category", "plane", "edgeKind"):
        val = edge.get(key)
        if isinstance(val, str) and val.strip():
            tokens.append(val.strip().lower())
    return tuple(tokens)


def check_oriented_acyclicity(
    edges: Sequence[Mapping[str, Any]],
    *,
    kind: Literal["auto", "equity", "succession"] = "auto",
    excluded_predicates: Collection[str] = DEFAULT_EXCLUDED_OWNERSHIP_PREDICATES,
    succession_edge_ids: Collection[str] = (),
    succession_datasets: Collection[str] = (),
    equity_edge_ids: Collection[str] = (),
) -> list[HygieneFinding]:
    """Detect directed cycles on succession graphs and oriented equity-only ownership graphs via Tarjan SCC."""
    excluded = {p.strip().lower() for p in excluded_predicates}
    succ_ids = {p.strip().lower() for p in succession_edge_ids}
    succ_ds = {p.strip().lower() for p in succession_datasets}
    eq_ids = {p.strip().lower() for p in equity_edge_ids}

    equity_pairs: list[tuple[str, str]] = []
    succession_pairs: list[tuple[str, str]] = []

    for edge in edges:
        if not isinstance(edge, Mapping):
            continue
        pair = _edge_endpoints(edge)
        if pair is None:
            continue
        tokens = _edge_predicate_tokens(edge)
        if any(tok in excluded for tok in tokens):
            continue
        pred = str(edge.get("predicate") or edge.get("edgeType") or edge.get("edge_type") or "").strip().lower()
        ds_name = str(edge.get("dataset") or "").strip().lower()
        edge_id = str(edge.get("id") or "").strip().lower()
        is_excluded_sub = any(excl in edge_id for excl in excluded if excl)
        if is_excluded_sub:
            continue
        if kind == "succession":
            succession_pairs.append(pair)
        elif kind == "equity":
            equity_pairs.append(pair)
        else:
            is_succ = (
                pred in succ_ids
                or edge_id in succ_ids
                or ds_name in succ_ds
                or any("succession" in tok or "successor" in tok for tok in tokens)
            )
            is_eq = (
                pred in eq_ids
                or edge_id in eq_ids
                or any(marker in tok for tok in tokens for marker in ("equity", "ownership", "owns", "parent_of", "subsidiary"))
            )
            if is_succ:
                succession_pairs.append(pair)
            if is_eq:
                equity_pairs.append(pair)

    findings: list[HygieneFinding] = []
    for label, rule, pairs in (
        ("succession", "succession_cycle", succession_pairs),
        ("oriented equity ownership", "equity_cycle", equity_pairs),
    ):
        for scc in find_tarjan_cycles(pairs):
            findings.append(
                HygieneFinding(
                    code=INDEX_HYGIENE_CODE,
                    rule=rule,
                    message=f"Cycle detected in {label} graph via Tarjan SCC: {' -> '.join(scc)}.",
                )
            )
    return findings


def _is_exact_zero_visibility_filter(value: Any) -> bool:
    if isinstance(value, Mapping):
        if "all" in value and isinstance(value["all"], list):
            return any(_is_exact_zero_visibility_filter(item) for item in value["all"])
        return (
            set(value) == {"field", "equals"}
            and value.get("field") == DEFAULT_VISIBILITY_FIELD
            and type(value.get("equals")) is int
            and value.get("equals") == 0
        )
    return False


def _has_exact_visibility_suggest_filter(table: Mapping[str, Any], field_name: str) -> bool:
    sfilters = table.get("suggestFilters")
    if not isinstance(sfilters, Mapping):
        return False
    vals = sfilters.get(field_name)
    return isinstance(vals, list) and vals == ["0"]


def _has_blocked_false_guard(table: Mapping[str, Any]) -> bool:
    sfilters = table.get("suggestFilters")
    if isinstance(sfilters, Mapping) and "blocked" in sfilters:
        vals = sfilters["blocked"]
        if isinstance(vals, list) and len(vals) == 1 and isinstance(vals[0], str) and vals[0].strip().lower() == "false":
            return True
    for key in ("filter", "where", "rowFilter"):
        clause = table.get(key)
        if isinstance(clause, str) and _BLOCKED_WHERE_RE.fullmatch(clause):
            return True
        if isinstance(clause, Mapping):
            if clause.get("field") == "blocked" and clause.get("equals") is False:
                return True
            if "all" in clause and isinstance(clause["all"], list):
                if any(
                    isinstance(item, Mapping) and item.get("field") == "blocked" and item.get("equals") is False
                    for item in clause["all"]
                ):
                    return True
    return False


def _is_table_required_visibility(
    catalog: str,
    dataset: str,
    table: Mapping[str, Any],
    schema: Mapping[str, Any] | None,
    policy: IndexHygienePolicy,
) -> bool:
    vfield = policy.visibility_field
    if f"{catalog}/{dataset}" in policy.visibility_rank_required_tables or dataset in policy.visibility_rank_required_tables:
        return True
    if schema and vfield in schema:
        return True
    for key in ("metadataFields", "facets", "payloadFields"):
        cols = table.get(key)
        if isinstance(cols, list) and vfield in cols:
            return True
    sfilters = table.get("suggestFilters")
    if isinstance(sfilters, Mapping) and vfield in sfilters:
        return True
    return False


def _check_column_type(
    findings: list[HygieneFinding],
    *,
    catalog: str,
    dataset: str,
    column: str,
    role: str,
    schema: Mapping[str, Any],
    allow_scalar_list: bool,
    pointer: str,
) -> None:
    if column not in schema:
        findings.append(
            HygieneFinding(
                code=INDEX_HYGIENE_CODE,
                rule="schema_parity",
                catalog=catalog,
                dataset=dataset,
                pointer=pointer,
                message=f"{catalog}/{dataset} {role} references missing column {column!r}.",
            )
        )
        return
    kind = classify_column_type(schema[column])
    if kind in {"nested", "unknown"} or (kind == "scalar_list" and not allow_scalar_list):
        expected = "flat scalar or flat list" if allow_scalar_list else "flat scalar"
        findings.append(
            HygieneFinding(
                code=INDEX_HYGIENE_CODE,
                rule="type_parity",
                catalog=catalog,
                dataset=dataset,
                pointer=pointer,
                message=f"{catalog}/{dataset} {role} column {column!r} has disallowed type {schema[column]!r}; expected {expected}.",
            )
        )


def _check_small_cell_panel(
    findings: list[HygieneFinding],
    *,
    catalog: str,
    dataset: str,
    table: Mapping[str, Any],
    meta: Mapping[str, Any],
    policy: IndexHygienePolicy,
    pointer: str,
) -> None:
    suppression_applied = meta.get("suppressionApplied")
    for source_name, source in (("table", table), ("metadata", meta)):
        for key in ("minCellSize", "kAnonymity", "kThreshold", "min_k", "k"):
            if key not in source or source[key] is None:
                continue
            val = source[key]
            if type(val) is int and val < policy.min_cell_size and suppression_applied is not True:
                findings.append(
                    HygieneFinding(
                        code=INDEX_HYGIENE_CODE,
                        rule="small_cell_panel",
                        catalog=catalog,
                        dataset=dataset,
                        pointer=pointer,
                        message=(
                            f"{catalog}/{dataset} {source_name}.{key}={val} is below minimum cell threshold "
                            f"{policy.min_cell_size} without suppressionApplied=true."
                        ),
                    )
                )
                return
    if meta.get("hasSmallCells") is True and suppression_applied is not True:
        findings.append(
            HygieneFinding(
                code=INDEX_HYGIENE_CODE,
                rule="small_cell_panel",
                catalog=catalog,
                dataset=dataset,
                pointer=pointer,
                message=f"{catalog}/{dataset} has raw small cells (k < {policy.min_cell_size}) without suppression.",
            )
        )


def _check_privacy_and_panel_gates(
    findings: list[HygieneFinding],
    *,
    catalog: str,
    dataset: str,
    table: Mapping[str, Any],
    schema: Mapping[str, Any] | None,
    meta: Mapping[str, Any],
    policy: IndexHygienePolicy,
    plane: str,
    pointer: str,
    edge_blocked_guard: bool = False,
) -> None:
    """Enforce quarantined/Ring-1/AO-10, blocked=FALSE, and small-cell k<11 gates across all planes."""
    is_quarantined = (
        dataset in policy.quarantined_datasets
        or f"{catalog}/{dataset}" in policy.quarantined_datasets
        or bool(DEFAULT_AO10_PATTERN.search(dataset))
        or meta.get("quarantined") is True
        or meta.get("privacyRing") == 1
        or meta.get("ring") == 1
        or meta.get("disclosure") == "withheld"
        or meta.get("isRawAo10Child") is True
    )
    if is_quarantined:
        findings.append(
            HygieneFinding(
                code=INDEX_HYGIENE_CODE,
                rule="quarantined_table",
                catalog=catalog,
                dataset=dataset,
                pointer=pointer,
                message=f"Quarantined/Ring-1 table {catalog}/{dataset!r} is forbidden in {plane}.",
            )
        )

    needs_blocked_filter = (
        (isinstance(schema, Mapping) and "blocked" in schema)
        or dataset in policy.blocked_filter_required_datasets
        or f"{catalog}/{dataset}" in policy.blocked_filter_required_datasets
        or meta.get("requiresBlockedFilter") is True
    )
    if needs_blocked_filter and not (_has_blocked_false_guard(table) or edge_blocked_guard):
        findings.append(
            HygieneFinding(
                code=INDEX_HYGIENE_CODE,
                rule="unfiltered_blocked_table",
                catalog=catalog,
                dataset=dataset,
                pointer=pointer,
                message=f"{catalog}/{dataset} exposes a 'blocked' flag and must enforce blocked=FALSE before entering {plane}.",
            )
        )

    _check_small_cell_panel(
        findings, catalog=catalog, dataset=dataset, table=table, meta=meta, policy=policy, pointer=pointer,
    )


def _check_when_has_field_equals(clause: Any, field_name: str, expected: Any) -> bool:
    if isinstance(clause, Mapping):
        if "all" in clause and isinstance(clause["all"], list):
            return any(_check_when_has_field_equals(item, field_name, expected) for item in clause["all"])
        return (
            set(clause) == {"field", "equals"}
            and clause.get("field") == field_name
            and type(clause.get("equals")) is type(expected)
            and clause.get("equals") == expected
        )
    return False


def _when_references_field(clause: Any, field_name: str) -> bool:
    if isinstance(clause, Mapping):
        if "all" in clause and isinstance(clause["all"], list):
            return any(_when_references_field(item, field_name) for item in clause["all"])
        return clause.get("field") == field_name
    return False


def _check_when_has_visibility_zero(clause: Any, field_name: str) -> bool:
    return _check_when_has_field_equals(clause, field_name, 0)


def check_index_hygiene(
    profile: Mapping[str, Any],
    *,
    schemas: Mapping[str, Mapping[str, Mapping[str, Any]]] | None = None,
    dataset_metadata: Mapping[str, Mapping[str, Mapping[str, Any]]] | None = None,
    ownership_edges: Sequence[Mapping[str, Any]] = (),
    succession_edges: Sequence[Mapping[str, Any]] = (),
    policy: IndexHygienePolicy | None = None,
    require_schemas: bool = False,
) -> HygieneReport:
    """Run all deterministic, fail-closed index-hygiene lint rules across a federation or index profile."""
    if not isinstance(profile, Mapping):
        raise CodedError(INDEX_HYGIENE_CODE, "Profile document must be a JSON object.")
    raw_ext_policy = profile.get("indexHygiene")
    active = policy if policy is not None else (
        IndexHygienePolicy.from_mapping(raw_ext_policy) if raw_ext_policy is not None else IndexHygienePolicy()
    )
    findings: list[HygieneFinding] = []
    schema_map = schemas or {}
    meta_map = dataset_metadata or {}

    # 1. All-catalog graphIndex coverage.
    catalogs = profile.get("catalogs")
    graph_entries = profile.get("graphIndex") or ()
    seen_graph_cats: dict[str, int] = {}
    for g_idx, entry in enumerate(graph_entries):
        if not isinstance(entry, Mapping):
            findings.append(
                HygieneFinding(
                    code=INDEX_HYGIENE_CODE,
                    rule="graph_index_coverage",
                    pointer=f"/graphIndex/{g_idx}",
                    message=f"graphIndex[{g_idx}] must be a JSON object.",
                )
            )
            continue
        cat = entry.get("catalog")
        if not isinstance(cat, str) or not cat:
            findings.append(
                HygieneFinding(
                    code=INDEX_HYGIENE_CODE,
                    rule="graph_index_coverage",
                    pointer=f"/graphIndex/{g_idx}",
                    message=f"graphIndex[{g_idx}] is missing a valid catalog name.",
                )
            )
            continue
        seen_graph_cats[cat] = seen_graph_cats.get(cat, 0) + 1
        if seen_graph_cats[cat] > 1:
            findings.append(
                HygieneFinding(
                    code=INDEX_HYGIENE_CODE,
                    rule="graph_index_coverage",
                    catalog=cat,
                    pointer=f"/graphIndex/{g_idx}",
                    message=f"Duplicate graphIndex entry for catalog {cat!r}.",
                )
            )
    if active.require_all_catalog_graph_index and isinstance(catalogs, Mapping) and catalogs:
        graph_by_cat = {
            entry["catalog"]: entry
            for entry in graph_entries
            if isinstance(entry, Mapping) and isinstance(entry.get("catalog"), str)
        }
        for cat in sorted(catalogs):
            entry = graph_by_cat.get(cat)
            node_tables = entry.get("nodeTables") if isinstance(entry, Mapping) else None
            url = entry.get("url") if isinstance(entry, Mapping) else None
            if entry is None or not isinstance(url, str) or not url.strip() or not isinstance(node_tables, list) or not node_tables:
                findings.append(
                    HygieneFinding(
                        code=INDEX_HYGIENE_CODE,
                        rule="graph_index_coverage",
                        catalog=cat,
                        pointer="/graphIndex",
                        message=f"Catalog {cat!r} is missing a valid graphIndex entry with non-empty nodeTables.",
                    )
                )

    # Pre-collect guarded datasets across all 3 planes so cross-plane checks work regardless of plane ordering
    # and even when schemas are omitted.
    guarded_datasets: set[tuple[str, str]] = set()
    for plane_key, list_key in (("rowSearch", "tables"), ("exactKeyIndex", "tables"), ("graphIndex", "nodeTables")):
        for entry in profile.get(plane_key) or ():
            if not isinstance(entry, Mapping):
                continue
            cat = str(entry.get("catalog") or "")
            cat_schemas = schema_map.get(cat)
            nodes = entry.get(list_key) or ()
            node_ds_by_idx: dict[int, str] = {}
            for idx, table in enumerate(nodes):
                if not isinstance(table, Mapping) or (plane_key == "graphIndex" and table.get("external") is True):
                    continue
                ds = str(table.get("dataset") or "")
                ds_schema = cat_schemas.get(ds) if isinstance(cat_schemas, Mapping) else None
                node_ds_by_idx[table.get("nodeIndex", idx)] = ds
                if _is_table_required_visibility(cat, ds, table, ds_schema, active):
                    guarded_datasets.add((cat, ds))
            if plane_key == "graphIndex":
                for edge in entry.get("edgeTypes") or ():
                    if not isinstance(edge, Mapping):
                        continue
                    src_idx = edge.get("sourceNode")
                    dst_idx = edge.get("targetNode")
                    if src_idx in node_ds_by_idx and _when_references_field(edge.get("sourceWhen"), active.visibility_field):
                        guarded_datasets.add((cat, node_ds_by_idx[src_idx]))
                    if dst_idx in node_ds_by_idx and _when_references_field(edge.get("targetWhen"), active.visibility_field):
                        guarded_datasets.add((cat, node_ds_by_idx[dst_idx]))

    # 2. rowSearch schema/type parity, noise/bare-integer/ingest-date checks, privacy/Rule XXIII/visibility gates.
    for rs_idx, rs_entry in enumerate(profile.get("rowSearch") or ()):
        if not isinstance(rs_entry, Mapping):
            continue
        cat = str(rs_entry.get("catalog") or "")
        cat_schemas = schema_map.get(cat)
        cat_meta = meta_map.get(cat) or {}
        for t_idx, table in enumerate(rs_entry.get("tables") or ()):
            if not isinstance(table, Mapping):
                continue
            ds = str(table.get("dataset") or "")
            ptr = f"/rowSearch/{rs_idx}/tables/{t_idx}"
            ds_schema = cat_schemas.get(ds) if isinstance(cat_schemas, Mapping) else None
            ds_meta = cat_meta.get(ds) if isinstance(cat_meta, Mapping) and isinstance(cat_meta.get(ds), Mapping) else {}

            if (cat_schemas is not None or require_schemas) and ds_schema is None:
                findings.append(
                    HygieneFinding(
                        code=INDEX_HYGIENE_CODE,
                        rule="dataset_alias",
                        catalog=cat,
                        dataset=ds,
                        pointer=ptr,
                        message=f"rowSearch references unknown dataset or drifted alias {cat}/{ds!r}.",
                    )
                )

            # Empty text[] check.
            text_cols = table.get("text")
            if not isinstance(text_cols, list) or len(text_cols) == 0:
                findings.append(
                    HygieneFinding(
                        code=INDEX_HYGIENE_CODE,
                        rule="empty_text",
                        catalog=cat,
                        dataset=ds,
                        pointer=f"{ptr}/text",
                        message=f"{cat}/{ds} declares empty rowSearch text=[].",
                    )
                )
            else:
                for col in text_cols:
                    if not isinstance(col, str):
                        continue
                    if col.lower().endswith("_json"):
                        findings.append(
                            HygieneFinding(
                                code=INDEX_HYGIENE_CODE,
                                rule="raw_json_text",
                                catalog=cat,
                                dataset=ds,
                                pointer=f"{ptr}/text",
                                message=f"{cat}/{ds} includes raw JSON column {col!r} in rowSearch.text.",
                            )
                        )
                    if col in active.bare_integer_columns:
                        findings.append(
                            HygieneFinding(
                                code=INDEX_HYGIENE_CODE,
                                rule="bare_integer_column",
                                catalog=cat,
                                dataset=ds,
                                pointer=f"{ptr}/text",
                                message=f"{cat}/{ds} includes bare-integer column {col!r} in rowSearch.text.",
                            )
                        )
                    if ds_schema is not None:
                        _check_column_type(
                            findings, catalog=cat, dataset=ds, column=col, role="rowSearch.text",
                            schema=ds_schema, allow_scalar_list=True, pointer=f"{ptr}/text",
                        )

            # Identifiers checks.
            for col in table.get("identifiers") or ():
                if not isinstance(col, str):
                    continue
                if col in active.bare_integer_columns:
                    findings.append(
                        HygieneFinding(
                            code=INDEX_HYGIENE_CODE,
                            rule="bare_integer_column",
                            catalog=cat,
                            dataset=ds,
                            pointer=f"{ptr}/identifiers",
                            message=f"{cat}/{ds} includes bare-integer column {col!r} in rowSearch.identifiers.",
                        )
                    )
                if ds_schema is not None:
                    _check_column_type(
                        findings, catalog=cat, dataset=ds, column=col, role="rowSearch.identifiers",
                        schema=ds_schema, allow_scalar_list=True, pointer=f"{ptr}/identifiers",
                    )

            # Date masquerade check.
            date_col = table.get("date")
            if isinstance(date_col, str):
                if date_col in active.ingest_date_columns:
                    findings.append(
                        HygieneFinding(
                            code=INDEX_HYGIENE_CODE,
                            rule="ingest_date_masquerade",
                            catalog=cat,
                            dataset=ds,
                            pointer=f"{ptr}/date",
                            message=f"{cat}/{ds} uses ingest timestamp {date_col!r} as rowSearch.date.",
                        )
                    )
                if ds_schema is not None:
                    _check_column_type(
                        findings, catalog=cat, dataset=ds, column=date_col, role="rowSearch.date",
                        schema=ds_schema, allow_scalar_list=False, pointer=f"{ptr}/date",
                    )

            # Noise facet check.
            for col in table.get("facets") or ():
                if not isinstance(col, str):
                    continue
                if col in active.noise_facet_columns:
                    findings.append(
                        HygieneFinding(
                            code=INDEX_HYGIENE_CODE,
                            rule="noise_facet",
                            catalog=cat,
                            dataset=ds,
                            pointer=f"{ptr}/facets",
                            message=f"{cat}/{ds} includes noise/provenance column {col!r} in rowSearch.facets.",
                        )
                    )
                if ds_schema is not None:
                    _check_column_type(
                        findings, catalog=cat, dataset=ds, column=col, role="rowSearch.facets",
                        schema=ds_schema, allow_scalar_list=False, pointer=f"{ptr}/facets",
                    )

            # Remaining scalar schema/type parity checks.
            if ds_schema is not None:
                for role_key in ("title", "link", "group_by"):
                    col = table.get(role_key)
                    if isinstance(col, str):
                        _check_column_type(
                            findings, catalog=cat, dataset=ds, column=col, role=f"rowSearch.{role_key}",
                            schema=ds_schema, allow_scalar_list=False, pointer=f"{ptr}/{role_key}",
                        )
                for col in table.get("metadataFields") or ():
                    if isinstance(col, str):
                        _check_column_type(
                            findings, catalog=cat, dataset=ds, column=col, role="rowSearch.metadataFields",
                            schema=ds_schema, allow_scalar_list=False, pointer=f"{ptr}/metadataFields",
                        )
                sfilters = table.get("suggestFilters")
                if isinstance(sfilters, Mapping):
                    for col in sfilters:
                        if isinstance(col, str):
                            _check_column_type(
                                findings, catalog=cat, dataset=ds, column=col, role="rowSearch.suggestFilters",
                                schema=ds_schema, allow_scalar_list=False, pointer=f"{ptr}/suggestFilters",
                            )

            # House Rule XXIII campaign isolation gate.
            if any(ds.startswith(prefix) for prefix in active.exclude_from_super_index_prefixes):
                if table.get("excludeFromSuperIndex") is not True:
                    findings.append(
                        HygieneFinding(
                            code=INDEX_HYGIENE_CODE,
                            rule="rule_xxiii_super_index",
                            catalog=cat,
                            dataset=ds,
                            pointer=ptr,
                            message=f"{cat}/{ds} must set excludeFromSuperIndex=true (Rule XXIII campaign isolation).",
                        )
                    )
            elif "excludeFromSuperIndex" in table and type(table["excludeFromSuperIndex"]) is not bool:
                findings.append(
                    HygieneFinding(
                        code=INDEX_HYGIENE_CODE,
                        rule="rule_xxiii_super_index",
                        catalog=cat,
                        dataset=ds,
                        pointer=f"{ptr}/excludeFromSuperIndex",
                        message=f"{cat}/{ds} excludeFromSuperIndex must be a boolean.",
                    )
                )

            # Visibility rank totality guard (including cross-plane declarations).
            if (cat, ds) in guarded_datasets or _is_table_required_visibility(cat, ds, table, ds_schema, active):
                guarded_datasets.add((cat, ds))
                if not _has_exact_visibility_suggest_filter(table, active.visibility_field):
                    findings.append(
                        HygieneFinding(
                            code=INDEX_HYGIENE_CODE,
                            rule="visibility_rank_guard",
                            catalog=cat,
                            dataset=ds,
                            pointer=f"{ptr}/suggestFilters",
                            message=f"{cat}/{ds} must declare suggestFilters: {{{active.visibility_field!r}: ['0']}}.",
                        )
                    )

            # Quarantined / Ring-1 / AO-10, unfiltered blocked=FALSE, and small-cell k<11 gates.
            _check_privacy_and_panel_gates(
                findings,
                catalog=cat,
                dataset=ds,
                table=table,
                schema=ds_schema,
                meta=ds_meta,
                policy=active,
                plane="rowSearch",
                pointer=ptr,
            )

    # 3. exactKeyIndex schema/type parity, privacy gates, and visibility cross-plane parity.
    for ek_idx, ek_entry in enumerate(profile.get("exactKeyIndex") or ()):
        if not isinstance(ek_entry, Mapping):
            continue
        cat = str(ek_entry.get("catalog") or "")
        cat_schemas = schema_map.get(cat)
        cat_meta = meta_map.get(cat) or {}
        for t_idx, table in enumerate(ek_entry.get("tables") or ()):
            if not isinstance(table, Mapping):
                continue
            ds = str(table.get("dataset") or "")
            ptr = f"/exactKeyIndex/{ek_idx}/tables/{t_idx}"
            ds_schema = cat_schemas.get(ds) if isinstance(cat_schemas, Mapping) else None
            ds_meta = cat_meta.get(ds) if isinstance(cat_meta, Mapping) and isinstance(cat_meta.get(ds), Mapping) else {}

            if (cat_schemas is not None or require_schemas) and ds_schema is None:
                findings.append(
                    HygieneFinding(
                        code=INDEX_HYGIENE_CODE,
                        rule="dataset_alias",
                        catalog=cat,
                        dataset=ds,
                        pointer=ptr,
                        message=f"exactKeyIndex references unknown dataset or drifted alias {cat}/{ds!r}.",
                    )
                )

            if ds_schema is not None:
                for lk_idx, lk in enumerate(table.get("lookupIndexes") or ()):
                    if not isinstance(lk, Mapping):
                        continue
                    for col in lk.get("fields") or ():
                        if isinstance(col, str):
                            _check_column_type(
                                findings, catalog=cat, dataset=ds, column=col,
                                role=f"exactKeyIndex.lookupIndexes[{lk_idx}].fields",
                                schema=ds_schema, allow_scalar_list=False, pointer=f"{ptr}/lookupIndexes/{lk_idx}/fields",
                            )
                for col in table.get("payloadFields") or ():
                    if isinstance(col, str):
                        _check_column_type(
                            findings, catalog=cat, dataset=ds, column=col, role="exactKeyIndex.payloadFields",
                            schema=ds_schema, allow_scalar_list=True, pointer=f"{ptr}/payloadFields",
                        )
                for opt_key in ("statusField", "successorField"):
                    col = table.get(opt_key)
                    if isinstance(col, str):
                        _check_column_type(
                            findings, catalog=cat, dataset=ds, column=col, role=f"exactKeyIndex.{opt_key}",
                            schema=ds_schema, allow_scalar_list=False, pointer=f"{ptr}/{opt_key}",
                        )

            if active.require_visibility_rank_cross_plane and (
                (cat, ds) in guarded_datasets or _is_table_required_visibility(cat, ds, table, ds_schema, active)
            ):
                guarded_datasets.add((cat, ds))
                has_ek_guard = (
                    _has_exact_visibility_suggest_filter(table, active.visibility_field)
                    or _check_when_has_visibility_zero(table.get("visibilityFilter"), active.visibility_field)
                    or _check_when_has_visibility_zero(table.get("filter"), active.visibility_field)
                )
                if not has_ek_guard:
                    findings.append(
                        HygieneFinding(
                            code=INDEX_HYGIENE_CODE,
                            rule="visibility_rank_cross_plane",
                            catalog=cat,
                            dataset=ds,
                            pointer=ptr,
                            message=(
                                f"exactKeyIndex table {cat}/{ds!r} requires a {active.visibility_field}==0 guard "
                                "for cross-plane visibility parity."
                            ),
                        )
                    )

            _check_privacy_and_panel_gates(
                findings,
                catalog=cat,
                dataset=ds,
                table=table,
                schema=ds_schema,
                meta=ds_meta,
                policy=active,
                plane="exactKeyIndex",
                pointer=ptr,
            )

    # 4. graphIndex node schema/type parity, privacy gates, and visibility cross-plane parity.
    for g_idx, g_entry in enumerate(graph_entries):
        if not isinstance(g_entry, Mapping):
            continue
        cat = str(g_entry.get("catalog") or "")
        cat_schemas = schema_map.get(cat)
        cat_meta = meta_map.get(cat) or {}
        node_tables = g_entry.get("nodeTables") or ()
        edge_types = g_entry.get("edgeTypes") or ()
        incident_node_indices: set[int] = set()
        blocked_guarded_nodes: set[int] = set()
        for edge in edge_types:
            if not isinstance(edge, Mapping):
                continue
            s_idx = edge.get("sourceNode")
            d_idx = edge.get("targetNode")
            if type(s_idx) is int:
                incident_node_indices.add(s_idx)
                if _check_when_has_field_equals(edge.get("sourceWhen"), "blocked", False):
                    blocked_guarded_nodes.add(s_idx)
            if type(d_idx) is int:
                incident_node_indices.add(d_idx)
                if _check_when_has_field_equals(edge.get("targetWhen"), "blocked", False):
                    blocked_guarded_nodes.add(d_idx)

        guarded_node_indices: dict[int, str] = {}
        for n_idx, node in enumerate(node_tables):
            if not isinstance(node, Mapping) or node.get("external") is True:
                continue
            ds = str(node.get("dataset") or "")
            ptr = f"/graphIndex/{g_idx}/nodeTables/{n_idx}"
            node_index = node.get("nodeIndex", n_idx)
            ds_schema = cat_schemas.get(ds) if isinstance(cat_schemas, Mapping) else None
            ds_meta = cat_meta.get(ds) if isinstance(cat_meta, Mapping) and isinstance(cat_meta.get(ds), Mapping) else {}
            if (cat_schemas is not None or require_schemas) and ds_schema is None:
                findings.append(
                    HygieneFinding(
                        code=INDEX_HYGIENE_CODE,
                        rule="dataset_alias",
                        catalog=cat,
                        dataset=ds,
                        pointer=ptr,
                        message=f"graphIndex references unknown dataset or drifted alias {cat}/{ds!r}.",
                    )
                )
            elif ds_schema is not None:
                for col in node.get("key") or ():
                    if isinstance(col, str):
                        _check_column_type(
                            findings, catalog=cat, dataset=ds, column=col, role="graphIndex.nodeTables.key",
                            schema=ds_schema, allow_scalar_list=False, pointer=f"{ptr}/key",
                        )
                if isinstance(node.get("label"), str):
                    _check_column_type(
                        findings, catalog=cat, dataset=ds, column=node["label"], role="graphIndex.nodeTables.label",
                        schema=ds_schema, allow_scalar_list=False, pointer=f"{ptr}/label",
                    )
            if active.require_visibility_rank_cross_plane and (
                (cat, ds) in guarded_datasets or _is_table_required_visibility(cat, ds, node, ds_schema, active)
            ):
                guarded_node_indices[node_index] = ds
                # Isolated guarded nodes with no incident edgeTypes must declare an explicit node-level guard.
                has_node_guard = (
                    _has_exact_visibility_suggest_filter(node, active.visibility_field)
                    or _check_when_has_visibility_zero(node.get("visibilityFilter"), active.visibility_field)
                    or _check_when_has_visibility_zero(node.get("filter"), active.visibility_field)
                )
                if node_index not in incident_node_indices and not has_node_guard:
                    findings.append(
                        HygieneFinding(
                            code=INDEX_HYGIENE_CODE,
                            rule="visibility_rank_cross_plane",
                            catalog=cat,
                            dataset=ds,
                            pointer=ptr,
                            message=(
                                f"graphIndex nodeTable {cat}/{ds!r} has no incident edgeTypes and requires a "
                                f"{active.visibility_field}==0 guard for cross-plane visibility parity."
                            ),
                        )
                    )

            _check_privacy_and_panel_gates(
                findings,
                catalog=cat,
                dataset=ds,
                table=node,
                schema=ds_schema,
                meta=ds_meta,
                policy=active,
                plane="graphIndex",
                pointer=ptr,
                edge_blocked_guard=(node_index in incident_node_indices and node_index in blocked_guarded_nodes),
            )

        for e_idx, edge in enumerate(edge_types):
            if not isinstance(edge, Mapping):
                continue
            src_idx = edge.get("sourceNode")
            dst_idx = edge.get("targetNode")
            if src_idx in guarded_node_indices and not _check_when_has_visibility_zero(edge.get("sourceWhen"), active.visibility_field):
                findings.append(
                    HygieneFinding(
                        code=INDEX_HYGIENE_CODE,
                        rule="visibility_rank_cross_plane",
                        catalog=cat,
                        dataset=guarded_node_indices[src_idx],
                        pointer=f"/graphIndex/{g_idx}/edgeTypes/{e_idx}/sourceWhen",
                        message=(
                            f"graphIndex edge {edge.get('id')!r} touches guarded table "
                            f"{cat}/{guarded_node_indices[src_idx]!r} without sourceWhen {active.visibility_field}==0."
                        ),
                    )
                )
            if dst_idx in guarded_node_indices and not _check_when_has_visibility_zero(edge.get("targetWhen"), active.visibility_field):
                findings.append(
                    HygieneFinding(
                        code=INDEX_HYGIENE_CODE,
                        rule="visibility_rank_cross_plane",
                        catalog=cat,
                        dataset=guarded_node_indices[dst_idx],
                        pointer=f"/graphIndex/{g_idx}/edgeTypes/{e_idx}/targetWhen",
                        message=(
                            f"graphIndex edge {edge.get('id')!r} touches guarded table "
                            f"{cat}/{guarded_node_indices[dst_idx]!r} without targetWhen {active.visibility_field}==0."
                        ),
                    )
                )

    # 5. Oriented equity & succession Tarjan SCC acyclicity.
    all_equity = [*ownership_edges, *(profile.get("equityEdges") or ())]
    all_succession = [*succession_edges, *(profile.get("successionEdges") or ())]
    if all_equity:
        findings.extend(
            check_oriented_acyclicity(
                all_equity,
                kind="equity",
                excluded_predicates=active.excluded_ownership_predicates,
                succession_edge_ids=active.succession_edge_ids,
                succession_datasets=active.succession_datasets,
                equity_edge_ids=active.equity_edge_ids,
            )
        )
    if all_succession:
        findings.extend(
            check_oriented_acyclicity(
                all_succession,
                kind="succession",
                excluded_predicates=active.excluded_ownership_predicates,
                succession_edge_ids=active.succession_edge_ids,
                succession_datasets=active.succession_datasets,
                equity_edge_ids=active.equity_edge_ids,
            )
        )
    profile_edges = profile.get("edges") or ()
    if profile_edges:
        findings.extend(
            check_oriented_acyclicity(
                profile_edges,
                kind="auto",
                excluded_predicates=active.excluded_ownership_predicates,
                succession_edge_ids=active.succession_edge_ids,
                succession_datasets=active.succession_datasets,
                equity_edge_ids=active.equity_edge_ids,
            )
        )

    return HygieneReport(findings=tuple(findings))


def _project_dataset_schemas(inventory: Any) -> dict[str, dict[str, Mapping[str, Any]]]:
    schemas: dict[str, dict[str, Mapping[str, Any]]] = {}
    for alias, artifact in sorted(inventory.artifacts.items()):
        if artifact.kind != "dataset":
            continue
        props = (artifact.effective or {}).get("properties") or ()
        cols = {
            prop["name"]: prop
            for prop in props
            if isinstance(prop, Mapping) and isinstance(prop.get("name"), str)
        }
        schemas[alias] = cols
    return schemas


def _project_dataset_metadata(inventory: Any) -> dict[str, dict[str, Any]]:
    meta: dict[str, dict[str, Any]] = {}
    for alias, artifact in sorted(inventory.artifacts.items()):
        if artifact.kind != "dataset":
            continue
        entry: dict[str, Any] = {}
        eff = artifact.effective or {}
        for prop in eff.get("customProperties") or ():
            if isinstance(prop, Mapping) and prop.get("vendor") == "ddk" and isinstance(prop.get("property"), str):
                entry[prop["property"]] = prop.get("value")
        meta[alias] = entry
    return meta


def check_project_index_hygiene(inventory: Any) -> tuple[bool, list[HygieneFinding]]:
    """Run index-hygiene lint for projects declaring ``urn:ddk:catalog:index-offers`` or ``urn:ddk:catalog:index-hygiene``.

    Returns ``(checked, findings)``. When no project declares index offers or hygiene configuration,
    returns ``(False, [])`` so legacy projects without index declarations remain unaffected.
    """
    checked = False
    findings: list[HygieneFinding] = []
    ds_schemas = _project_dataset_schemas(inventory)
    ds_meta = _project_dataset_metadata(inventory)

    for namespace, doc in sorted(inventory.projects.items()):
        extensions = doc.value.get("extensions") if isinstance(doc.value, Mapping) else None
        if not isinstance(extensions, Mapping):
            continue
        raw_offers = extensions.get(INDEX_OFFERS_EXT)
        raw_hygiene = extensions.get(INDEX_HYGIENE_EXT)
        if raw_offers is None and raw_hygiene is None:
            continue
        checked = True
        cat_name = namespace or str(doc.value.get("id") or "project")
        if raw_offers is not None and not isinstance(raw_offers, Mapping):
            findings.append(
                HygieneFinding(
                    code=INDEX_HYGIENE_CODE,
                    rule="policy",
                    catalog=cat_name,
                    pointer=f"/extensions/{INDEX_OFFERS_EXT}",
                    message=f"{INDEX_OFFERS_EXT} must be a JSON object.",
                )
            )
            continue
        if raw_hygiene is not None and not isinstance(raw_hygiene, Mapping):
            findings.append(
                HygieneFinding(
                    code=INDEX_HYGIENE_CODE,
                    rule="policy",
                    catalog=cat_name,
                    pointer=f"/extensions/{INDEX_HYGIENE_EXT}",
                    message=f"{INDEX_HYGIENE_EXT} must be a JSON object.",
                )
            )
            continue
        profile: dict[str, Any] = {"catalogs": {cat_name: {}}}
        schema_cats: set[str] = {cat_name}
        if isinstance(raw_offers, Mapping):
            for field in ("rowSearch", "exactKeyIndex", "graphIndex"):
                entry = raw_offers.get(field)
                if isinstance(entry, Mapping):
                    target_cat = entry.get("catalog") if isinstance(entry.get("catalog"), str) and entry.get("catalog") else cat_name
                    schema_cats.add(target_cat)
                    profile[field] = [{**entry, "catalog": target_cat}]
                elif isinstance(entry, list):
                    for item in entry:
                        if isinstance(item, Mapping) and isinstance(item.get("catalog"), str) and item.get("catalog"):
                            schema_cats.add(item["catalog"])
                    profile[field] = entry
        policy: IndexHygienePolicy | None = None
        if isinstance(raw_hygiene, Mapping):
            if "policy" in raw_hygiene:
                try:
                    policy = IndexHygienePolicy.from_mapping(raw_hygiene["policy"])
                except CodedError as exc:
                    findings.append(
                        HygieneFinding(code=exc.code, rule="policy", catalog=cat_name, message=str(exc))
                    )
                    continue
            for edge_key in ("equityEdges", "successionEdges", "edges"):
                if isinstance(raw_hygiene.get(edge_key), list):
                    profile[edge_key] = raw_hygiene[edge_key]
            if isinstance(raw_hygiene.get("catalogs"), Mapping):
                profile["catalogs"] = raw_hygiene["catalogs"]
            for field in ("rowSearch", "exactKeyIndex", "graphIndex"):
                if field not in profile and isinstance(raw_hygiene.get(field), list):
                    for item in raw_hygiene[field]:
                        if isinstance(item, Mapping) and isinstance(item.get("catalog"), str) and item.get("catalog"):
                            schema_cats.add(item["catalog"])
                    profile[field] = raw_hygiene[field]
        if policy is None and isinstance(raw_offers, Mapping) and "graphIndex" not in raw_offers:
            # A single-catalog project extension declaring only rowSearch/exactKeyIndex does not imply a federation graph.
            if not (isinstance(raw_hygiene, Mapping) and raw_hygiene.get("requireAllCatalogGraphIndex") is True):
                policy = IndexHygienePolicy(require_all_catalog_graph_index=False)
        report = check_index_hygiene(
            profile,
            schemas={name: ds_schemas for name in schema_cats},
            dataset_metadata={name: ds_meta for name in schema_cats},
            policy=policy,
        )
        findings.extend(report.findings)

    return checked, findings
