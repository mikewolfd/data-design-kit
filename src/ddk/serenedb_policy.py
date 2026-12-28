"""Pure admission and result disclosure for native SereneDB search."""

from collections.abc import Iterable, Mapping
from copy import deepcopy
import math
import re
from typing import Any

from .catalog_access import CatalogError, _encode_exact_json_value, is_binary_field, project_record_by_field_paths, row_identity_names
from .catalog_query import column_use, defined_column_kind, disclosed_dataset_field_paths

_SOURCE_ID_RE = re.compile(r"^[a-z][a-z0-9_-]{0,63}\Z")
COLLECTION_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{0,43}\Z")
_COLLECTION_NAME_RE = COLLECTION_NAME_RE
SEARCH_SOURCE_MAP = "urn:ddk:search:source-map"
SEARCH_COLLECTION_EXT = "urn:ddk:search:collection"
CITATION_ROLE_TIERS = ("defining", "value", "amending", "guard")
_CITATION_ROLE_SET = frozenset(CITATION_ROLE_TIERS)
_CITATION_TIER_SET = frozenset((*CITATION_ROLE_TIERS, "reference"))
MAX_SEARCH_FIELD_SOURCES = 128
MAX_LEGACY_PER_SOURCE_FALLBACK = 8


_MISSING = object()


def is_valid_configured_collection_name(value: Any) -> bool:
    return (
        isinstance(value, str)
        and bool(COLLECTION_NAME_RE.fullmatch(value))
        and value not in ("all", "default")
    )


def validate_collection_name(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not COLLECTION_NAME_RE.fullmatch(value) or value == "all":
        raise CatalogError(
            "CATALOG-SEARCH-ARGUMENTS",
            "Search collection name must match /^[a-z][a-z0-9_-]{0,43}$/ and cannot be 'all'.",
        )
    return value


def resolve_target_collection(
    target: Mapping[str, Any] | None = None,
    catalog: Mapping[str, Any] | None = None,
) -> str | None:
    raw_cat_col = None
    if isinstance(catalog, Mapping):
        raw_cat_col = catalog.get("searchCollection")
        if raw_cat_col is None:
            raw_cat_col = (catalog.get("extensions") or {}).get(SEARCH_COLLECTION_EXT)
    cat_col = validate_collection_name(raw_cat_col)
    if isinstance(target, Mapping) and "searchCollection" in target:
        raw_target_col = target["searchCollection"]
        if not is_valid_configured_collection_name(raw_target_col):
            raise CatalogError(
                "CATALOG-SEARCH-CONFIG",
                "Source searchCollection must match /^[a-z][a-z0-9_-]{0,43}$/ and cannot be reserved ('all' or 'default').",
            )
        return raw_target_col
    return cat_col


def resolve_collection(
    request: Mapping[str, Any] | None,
    catalog: Mapping[str, Any] | None = None,
    explicit_collection: str | None = None,
    target: Mapping[str, Any] | None = None,
) -> str | None:
    req_col = validate_collection_name((request or {}).get("collection"))
    arg_col = validate_collection_name(explicit_collection)
    if req_col and arg_col and req_col != arg_col:
        raise CatalogError(
            "CATALOG-SEARCH-ARGUMENTS",
            f"Conflicting search collection {req_col!r} vs {arg_col!r}.",
        )
    bound_col = resolve_target_collection(target, catalog)
    chosen = arg_col or req_col
    if bound_col and chosen and chosen != bound_col:
        scope_kind = "source" if isinstance(target, Mapping) and "searchCollection" in target else "catalog"
        raise CatalogError(
            "CATALOG-SEARCH-ARGUMENTS",
            f"Conflicting search collection {chosen!r} for {scope_kind} collection {bound_col!r}.",
        )
    return chosen or bound_col


def normalize_filters_all(raw: Any = _MISSING) -> dict[str, list[str]] | None:
    if raw is _MISSING:
        return None
    if not isinstance(raw, Mapping):
        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search filters_all must be an object when supplied.")
    out: dict[str, list[str]] = {}
    for key, val in raw.items():
        if key == "source_id":
            raise CatalogError(
                "CATALOG-SEARCH-ARGUMENTS",
                "filters_all cannot specify source_id; use dataset or filters.source_id.",
            )
        if not isinstance(key, str) or not isinstance(val, list) or not all(isinstance(item, str) for item in val):
            raise CatalogError(
                "CATALOG-SEARCH-ARGUMENTS",
                f"filters_all.{key} must be an array of strings.",
            )
        out[key] = list(val)
    return out


def normalize_citation_roles(raw: Any = _MISSING) -> list[str] | None:
    if raw is _MISSING:
        return None
    if not isinstance(raw, list) or not raw:
        raise CatalogError(
            "CATALOG-SEARCH-ARGUMENTS",
            "citation_roles must be a non-empty array of defining, value, amending, or guard.",
        )
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str) or item not in _CITATION_ROLE_SET:
            raise CatalogError(
                "CATALOG-SEARCH-ARGUMENTS",
                f"Invalid citation_role {item!r}; expected defining, value, amending, or guard.",
            )
        if item not in seen:
            seen.add(item)
            out.append(item)
    return out


def normalize_search_sort(raw_sort: Any) -> str:
    if raw_sort is None:
        return "relevance"
    if isinstance(raw_sort, str):
        if raw_sort in ("recency", "newest"):
            return "recency"
        if raw_sort == "relevance":
            return raw_sort
    raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search sort must be relevance or recency.")


def _catalog_key_identities(catalog, alias):
    keys = []
    for identity in catalog.get("identities", ()):
        if identity.get("dataset") != alias or identity.get("kind") != "key":
            continue
        fields = identity.get("fields") or ()
        if fields and all(
            field.get("virtual") is False and len(field.get("path") or ()) == 1
            and isinstance(field["path"][0].get("field"), str) for field in fields
        ):
            keys.append([field["path"][0]["field"] for field in fields])
        else:
            keys.append(None)
    return keys


def ordered_search_key(catalog: dict[str, Any], alias: str, schema: dict[str, Any]) -> list[str]:
    identities = _catalog_key_identities(catalog, alias)
    if len(identities) == 1 and identities[0]:
        return identities[0]
    try:
        return row_identity_names(schema) or []
    except (CatalogError, TypeError):
        return []


def resolve_key_disclosure(
    evidence: tuple[Any, ...] | None,
    target: Mapping[str, Any],
    allowed: set[str] | None,
    key_column: str | None,
) -> tuple[bool, list[tuple[str, str | None]], list[str]]:
    fallback, identities, props, withheld = evidence or ([], [], None, set())
    ordered = target.get("keyFields", fallback)
    valid = (
        bool(ordered) and all(isinstance(name, str) and name and (props is None or name in props) for name in ordered)
        and len(set(ordered)) == len(ordered)
    )
    fields = [(name, (props or {}).get(name)) for name in ordered] if valid else []
    physical_key = props is not None and "member_key" in props
    physical_mismatch = physical_key and ordered != ["member_key"]
    identity_matches = not identities or ordered in identities
    encoding_matches = target.get("keyEncoding") in (None, "colon", "at") or len(ordered) == 1
    disclosed = allowed is None or (
        key_column == "member_key" and bool(target.get("keyFields")) and valid
        and identity_matches and encoding_matches and not physical_mismatch and "member_key" not in withheld
        and (not physical_key or "member_key" in allowed) and all(name in allowed for name in ordered)
    )
    withheld_names = [*ordered, *fallback, *(field for fields in identities if fields for field in fields)]
    withheld_fields = [] if disclosed else list(dict.fromkeys(name for name in withheld_names if isinstance(name, str)))
    return disclosed, [] if physical_mismatch or not encoding_matches else fields, withheld_fields


def _returned_record_key(data, source_id):
    prefix = source_id + ":"
    identifier = data.get("id")
    key = data.get("member_key")
    if not isinstance(key, str):
        key = identifier.removeprefix(prefix) if isinstance(identifier, str) and identifier.startswith(prefix) else ""
    if data.get("source_id") != source_id or not key or ("id" in data and identifier != prefix + key):
        raise CatalogError("CATALOG-SEARCH-ERROR", "SereneDB returned an invalid record identity.")
    return key


def normalize_serenedb_source_id(dataset_alias: str) -> str:
    """Map a DDK dataset alias (e.g. ``source/regulations-comments``) to a valid SereneDB ``source_id``."""
    cleaned = re.sub(r"[^a-z0-9_-]+", "-", dataset_alias.lower().replace("/", "--")).strip("-_")
    if not cleaned or not cleaned[0].isalpha():
        cleaned = "ds-" + cleaned
    cleaned = cleaned[:64].rstrip("-_")
    if not _SOURCE_ID_RE.fullmatch(cleaned):
        raise CatalogError("CATALOG-SERENEDB-SOURCE-ID", f"Cannot derive valid SereneDB source_id from {dataset_alias!r}")
    return cleaned


def unique_serenedb_source_ids(aliases: Iterable[str]) -> dict[str, str]:
    sources = {}
    for alias in aliases:
        sid = normalize_serenedb_source_id(alias)
        if sid in sources and sources[sid] != alias:
            raise CatalogError("CATALOG-SEARCH-CONFIG", f"Conflicting search source mapping {sid!r}.")
        sources[sid] = alias
    return sources


def decode_member_key(
    member_key: str,
    pk_fields: list[tuple[Any, ...]],
    encoding: str | None = None,
    nullable_fields: set[str] | frozenset[str] | None = None,
) -> dict[str, Any]:
    """Decode a SereneDB ``member_key`` back into a typed DDK primary-key mapping."""
    if not pk_fields:
        return {"member_key": member_key}
    if encoding == "hex":
        if len(pk_fields) != 1 or not re.fullmatch(r"(?:[0-9a-f]{2})+", member_key):
            return {"member_key": member_key}
        decoded = bytes.fromhex(member_key)
        field_name, field_type = pk_fields[0][0], pk_fields[0][1]
        fixed = re.fullmatch(r"fixed\[([0-9]+)\]", field_type or "", re.IGNORECASE)
        if fixed:
            if int(fixed[1]) != len(decoded):
                return {"member_key": member_key}
            return {field_name: member_key}
        if field_type == "binary":
            return {field_name: _encode_exact_json_value(decoded)}
        try:
            member_key = decoded.decode("utf-8")
        except UnicodeDecodeError:
            return {"member_key": member_key}
    parts = member_key.split("@" if encoding == "at" else ":") if len(pk_fields) > 1 and encoding != "raw" else [member_key]
    if len(parts) != len(pk_fields):
        return {"member_key": member_key}
    result: dict[str, Any] = {}
    for entry, raw in zip(pk_fields, parts):
        name = entry[0]
        logical_type = entry[1] if len(entry) > 1 else None
        required = entry[2] if len(entry) > 2 else None
        is_nullable = required is False or (nullable_fields is not None and name in nullable_fields)
        if raw == "" and len(pk_fields) > 1 and encoding != "raw" and is_nullable:
            result[name] = None
            continue
        if logical_type == "integer" and re.fullmatch(r"-?[0-9]+", raw):
            digits = raw.removeprefix("-").lstrip("0")
            if len(digits) > 16:
                result[name] = raw
                continue
            number = int(digits or "0") * (-1 if raw.startswith("-") else 1)
            if abs(number) <= 2**53 - 1:
                result[name] = number
                continue
        result[name] = raw
    return result


def validate_catalog_metadata(status: int, data: Any) -> dict[str, Any]:
    def invalid():
        return CatalogError("CATALOG-SEARCH-UNAVAILABLE", f"SereneDB /v1/catalogs returned unusable metadata (HTTP {status}).")

    def nonblank(value):
        return isinstance(value, str) and bool(value.strip())

    if (status != 200 or not isinstance(data, dict) or not isinstance(data.get("configVersion"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", data["configVersion"])):
        raise invalid()
    if "collection" in data and data["collection"] is not None:
        if not isinstance(data["collection"], str) or not COLLECTION_NAME_RE.fullmatch(data["collection"]) or data["collection"] == "all":
            raise invalid()

    def fields(key):
        items = data.get(key)
        if not isinstance(items, list):
            raise invalid()
        names = set()
        normalized = []
        for entry in items:
            if not isinstance(entry, dict):
                raise invalid()
            if entry.get("expansionColumn", _MISSING) is None:
                entry = entry.copy()
                del entry["expansionColumn"]
            if (
                not isinstance(entry.get("name"), str) or not _SOURCE_ID_RE.fullmatch(entry["name"])
                or entry["name"] in names
                or not nonblank(entry.get("column"))
                or ("expansionColumn" in entry and not nonblank(entry["expansionColumn"]))
                or ("requiresPrefix" in entry and not isinstance(entry["requiresPrefix"], bool))
                or ("label" in entry and not isinstance(entry["label"], str))
            ):
                raise invalid()
            names.add(entry["name"])
            normalized.append(entry)
        return normalized

    filter_fields = fields("filterFields")
    date_fields = fields("dateFields")
    prepared = data.get("preparedFields")
    if (not isinstance(prepared, dict) or not isinstance(prepared.get("text"), list)
            or not all(nonblank(item) for item in prepared["text"])
            or any(key not in prepared or (prepared[key] is not None and not isinstance(prepared[key], str))
                   for key in ("key", "title", "url", "identifiers", "date_default"))
            or ("citation_roles" in prepared and prepared["citation_roles"] is not None
                and not isinstance(prepared["citation_roles"], str))):
        raise invalid()
    if prepared["key"] != "member_key" or (prepared["date_default"] is not None
                and not any(field["name"] == prepared["date_default"] for field in date_fields)):
        raise invalid()
    if "pageOffsets" in prepared and prepared["pageOffsets"] is not None:
        po = prepared["pageOffsets"]
        if not isinstance(po, dict) or any(
            field not in prepared["text"] or not nonblank(col) for field, col in po.items()
        ):
            raise invalid()
    facet_labels = data.get("facetLabels")
    if facet_labels is None:
        facet_labels = {}
    if not isinstance(facet_labels, dict) or any(
        not isinstance(labels, dict) or any(not isinstance(label, str) for label in labels.values())
        for labels in facet_labels.values()
    ):
        raise invalid()
    optional_lists: dict[str, list[str]] = {}
    for opt_key in ("citedReferenceCoverage", "citedReferenceKinds", "citationRoles"):
        if opt_key in data and data[opt_key] is not None:
            val = data[opt_key]
            if not isinstance(val, list) or not all(nonblank(item) for item in val):
                raise invalid()
            optional_lists[opt_key] = list(val)
    query_planner_extra: dict[str, Any] = {}
    if "queryPlanner" in data:
        qp = data["queryPlanner"]
        if qp is not None and not isinstance(qp, str):
            raise invalid()
        query_planner_extra["queryPlanner"] = qp.strip() if isinstance(qp, str) and qp.strip() else None
    return {
        **({"collection": data["collection"]} if isinstance(data.get("collection"), str) else {}),
        "configVersion": data["configVersion"],
        "filterFields": filter_fields,
        "dateFields": date_fields,
        "facetLabels": facet_labels,
        "preparedFields": prepared,
        **optional_lists,
        **query_planner_extra,
    }


def is_derived_field_disclosed(
    column: str | None,
    allowed: set[str] | None,
    target: Mapping[str, Any] | None = None,
    withheld: set[str] | frozenset[str] | None = None,
) -> bool:
    if not column:
        return False
    if allowed is None:
        return True
    if withheld and column in withheld:
        return False
    derived = (target or {}).get("derivedFieldSources")
    if isinstance(derived, Mapping) and column in derived:
        constituents = derived[column]
        return (
            isinstance(constituents, (list, tuple))
            and bool(constituents)
            and all(isinstance(col, str) and col in allowed for col in constituents)
        )
    return column in allowed


def is_url_disclosed(
    allowed: set[str] | None,
    target: Mapping[str, Any] | None,
    meta: Mapping[str, Any] | None,
    withheld: set[str] | frozenset[str] | None = None,
) -> bool:
    url_col = ((meta or {}).get("preparedFields") or {}).get("url")
    if not url_col:
        return False
    if allowed is None:
        return True
    source_url_field = (target or {}).get("sourceUrlField")
    if source_url_field:
        return (not withheld or source_url_field not in withheld) and source_url_field in allowed
    return is_derived_field_disclosed(url_col, allowed, target, withheld)


def _date_column_allowed(
    column: str | None,
    allowed: set[str] | None,
    target: Mapping[str, Any] | None = None,
) -> bool:
    return column is not None and (allowed is None or is_derived_field_disclosed(column, allowed, target))


def _string_list(value):
    return isinstance(value, list) and all(isinstance(item, str) and item.strip() for item in value)


def _non_empty_string_list(value):
    return isinstance(value, list) and bool(value) and all(isinstance(item, str) and item.strip() for item in value)


def parse_search_source_target(raw: Any) -> Mapping[str, Any] | None:
    entry = {"dataset": raw} if isinstance(raw, str) else raw
    if not isinstance(entry, Mapping) or not isinstance(entry.get("dataset"), str) or not entry["dataset"].strip():
        return None
    if "searchCollection" in entry and not is_valid_configured_collection_name(entry["searchCollection"]):
        return None
    if "keyEncoding" in entry and entry["keyEncoding"] not in ("colon", "at", "hex", "raw"):
        return None
    if "sourceUrlField" in entry and not (isinstance(entry["sourceUrlField"], str) and entry["sourceUrlField"].strip()):
        return None
    if any(key in entry and not _string_list(entry[key])
           for key in ("keyFields", "directTextFields", "allowSnippetFields", "allowPageOffsetColumns")):
        return None
    if "snippetSourceFields" in entry:
        fields = entry["snippetSourceFields"]
        if not isinstance(fields, Mapping) or not all(
            isinstance(name, str) and name.strip() and _string_list(cols) for name, cols in fields.items()
        ):
            return None
    if "derivedFieldSources" in entry:
        derived = entry["derivedFieldSources"]
        if not isinstance(derived, Mapping) or not all(
            isinstance(name, str) and name.strip() and _non_empty_string_list(cols) for name, cols in derived.items()
        ):
            return None
    return entry


def validate_search_source_map(value: Any) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise CatalogError("CATALOG-PUBLICATION", f"{SEARCH_SOURCE_MAP} must be an object.")
    for sid, raw in value.items():
        if not isinstance(sid, str) or not _SOURCE_ID_RE.fullmatch(sid) or parse_search_source_target(raw) is None:
            raise CatalogError("CATALOG-PUBLICATION", f"Invalid {SEARCH_SOURCE_MAP} entry for {sid!r}.")
    return deepcopy(dict(value))


def resolve_effective_search_sources(
    catalog: dict[str, Any],
    audience: str | None,
    registration_map: dict[str, Any] | None = None,
) -> tuple[dict[str, dict[str, Any]], bool]:
    """Use explicit source mappings for public search and derive source IDs for local catalogs."""
    datasets = [d for d in (catalog.get("datasets") or ()) if isinstance(d, dict) and isinstance(d.get("alias"), str)]
    targets: dict[str, dict[str, Any]] = {}
    invalid_sources: set[str] = set()
    ext_map = (catalog.get("extensions") or {}).get(SEARCH_SOURCE_MAP)
    reg_map = registration_map if registration_map is not None else catalog.get("searchSourceMap")
    explicit = False
    for raw_map in (ext_map, reg_map):
        if not isinstance(raw_map, Mapping):
            continue
        explicit = True
        for sid, raw in raw_map.items():
            if not isinstance(sid, str) or not _SOURCE_ID_RE.fullmatch(sid):
                continue
            entry = parse_search_source_target(raw)
            if entry is None:
                if sid in targets:
                    raise CatalogError("CATALOG-SEARCH-CONFIG", f"Conflicting search source mapping {sid!r}.")
                invalid_sources.add(sid)
                continue
            if sid in invalid_sources:
                raise CatalogError("CATALOG-SEARCH-CONFIG", f"Conflicting search source mapping {sid!r}.")
            ref = entry["dataset"].strip()
            dataset = next((d for d in datasets if ref in (d["alias"], d.get("id"))), None)
            if dataset is None:
                continue
            alias = dataset["alias"]
            normalized_source_url = entry["sourceUrlField"].strip() if "sourceUrlField" in entry else None
            normalized_search_col = entry["searchCollection"] if "searchCollection" in entry else None
            previous = targets.get(sid)
            if previous is not None and (
                previous["dataset"] != alias
                or (previous.get("searchCollection") and normalized_search_col and previous["searchCollection"] != normalized_search_col)
                or (previous.get("sourceUrlField") and normalized_source_url and previous["sourceUrlField"] != normalized_source_url)
                or (previous.get("keyFields") and entry.get("keyFields") and list(previous["keyFields"]) != list(entry["keyFields"]))
                or (previous.get("keyEncoding") and entry.get("keyEncoding") and previous["keyEncoding"] != entry["keyEncoding"])
            ):
                raise CatalogError("CATALOG-SEARCH-CONFIG", f"Conflicting search source mapping {sid!r}.")
            merged_snips = {
                k: list(cols)
                for k, cols in ((previous or {}).get("snippetSourceFields") or {}).items()
            }
            for field, cols in (entry.get("snippetSourceFields") or {}).items():
                merged_snips[field] = list(dict.fromkeys([*(merged_snips.get(field) or ()), *cols]))
            merged_derived = {
                k: list(cols)
                for k, cols in ((previous or {}).get("derivedFieldSources") or {}).items()
            }
            for field, cols in (entry.get("derivedFieldSources") or {}).items():
                clean_field = field.strip()
                merged_derived[clean_field] = list(
                    dict.fromkeys([*(merged_derived.get(clean_field) or ()), *(c.strip() for c in cols)])
                )
            merged_search_col = normalized_search_col or (previous.get("searchCollection") if previous else None)
            merged_source_url = normalized_source_url or (previous.get("sourceUrlField") if previous else None)
            merged_key_fields = entry.get("keyFields") or (previous.get("keyFields") if previous else None)
            merged_key_encoding = entry.get("keyEncoding") or (previous.get("keyEncoding") if previous else None)
            merged_direct_text = list(dict.fromkeys([
                *((previous or {}).get("directTextFields") or ()),
                *(entry.get("directTextFields") or ()),
            ]))
            merged_allow_snips = {
                *((previous or {}).get("allowSnippetFields") or ()),
                *(name.strip() for name in entry.get("allowSnippetFields", ())),
            }
            merged_allow_page = {
                *((previous or {}).get("allowPageOffsetColumns") or ()),
                *(name.strip() for name in entry.get("allowPageOffsetColumns", ())),
            }
            merged: dict[str, Any] = {
                "dataset": alias,
                "allowSnippetFields": merged_allow_snips,
                "allowPageOffsetColumns": merged_allow_page,
            }
            if merged_search_col is not None:
                merged["searchCollection"] = merged_search_col
            if merged_source_url is not None:
                merged["sourceUrlField"] = merged_source_url
            if merged_key_fields is not None:
                merged["keyFields"] = list(merged_key_fields)
            if merged_key_encoding is not None:
                merged["keyEncoding"] = merged_key_encoding
            if merged_direct_text:
                merged["directTextFields"] = merged_direct_text
            if merged_snips:
                merged["snippetSourceFields"] = merged_snips
            if merged_derived:
                merged["derivedFieldSources"] = merged_derived
            targets[sid] = merged
    if not explicit and audience == "local":
        targets = {sid: {"dataset": alias} for sid, alias in
                   unique_serenedb_source_ids(dataset["alias"] for dataset in datasets).items()}
    return targets, explicit


def _is_explicit_composite_field(prop: Mapping[str, Any] | None) -> bool:
    if not isinstance(prop, Mapping):
        return False
    physical = str(prop.get("physicalType") or "").strip()
    if re.match(r"^(?:struct|object|map|jsonb?)\b", physical, re.IGNORECASE):
        return True
    if (physical.endswith("[]") or re.match(r"^(?:list|array)\b", physical, re.IGNORECASE)) and re.search(
        r"(?:struct|object|map|jsonb?)\b", physical, re.IGNORECASE
    ):
        return True
    if prop.get("logicalType") == "object" or (isinstance(prop.get("properties"), list) and len(prop["properties"]) > 0):
        return True
    items = prop.get("items")
    if isinstance(items, Mapping) and (defined_column_kind(items) == "composite" or _is_explicit_composite_field(items)):
        return True
    return False


def _build_catalog_maps(
    catalog: dict[str, Any] | None,
    audience: str,
) -> dict[str, Any]:
    if not isinstance(catalog, dict):
        return {
            "source_to_alias": {},
            "alias_to_source_id": {},
            "key_evidence": {},
            "allowed_by_alias": {},
            "allowed_paths_by_alias": {},
            "defined_kinds_by_alias": {},
            "explicit_composite_by_alias": {},
            "nullable_fields_by_alias": {},
            "mapped_source_ids": [],
            "source_targets": {},
        }

    ext = catalog.get("extensions") or {}
    asm = ext.get("urn:ddk:catalog:assembly") or {}
    defs = asm.get("datasetDefinitions") or {}
    disclosed_paths = asm.get("disclosedDefinitionPaths")
    has_disclosed_paths = isinstance(disclosed_paths, Mapping)
    eff_audience = audience or catalog.get("audience", "public")

    source_to_alias: dict[str, str] = {}
    alias_to_source_id: dict[str, str] = {}
    key_evidence: dict[str, Any] = {}
    allowed_by_alias: dict[str, set[str] | None] = {}
    allowed_paths_by_alias: dict[str, list[list[dict[str, Any]]] | None] = {}
    defined_kinds_by_alias: dict[str, dict[str, str]] = {}
    explicit_composite_by_alias: dict[str, set[str]] = {}
    nullable_fields_by_alias: dict[str, set[str]] = {}
    mapped_source_ids: dict[str, None] = {}
    source_targets: dict[str, dict[str, Any]] = {}

    for ds in catalog.get("datasets") or ():
        if not isinstance(ds, dict) or not isinstance(ds.get("alias"), str):
            continue
        alias = ds["alias"]
        schema = defs.get(alias) or {}
        if not isinstance(schema, dict):
            schema = {}
        withheld: set[str] = set()
        for src in (ds.get("withheldColumns"), schema.get("withheldColumns")):
            if isinstance(src, (list, tuple)):
                for col in src:
                    if isinstance(col, str) and col:
                        withheld.add(col)

        props = [p for p in (schema.get("properties") or ()) if isinstance(p, dict) and isinstance(p.get("name"), str)]
        prop_names = [p["name"] for p in props]
        prop_set = set(prop_names) if prop_names else None
        prop_types = {
            p["name"]: ((p.get("physicalType") if re.fullmatch(r"fixed\[[0-9]+\]", p.get("physicalType") or "", re.IGNORECASE)
                         else "binary") if is_binary_field(p) else p.get("logicalType"))
            for p in props
        }

        if ds.get("disclosure") == "withheld":
            allowed_paths = []
        elif eff_audience != "local" or has_disclosed_paths:
            allowed_paths = disclosed_dataset_field_paths({**catalog, "audience": "public"}, ds)
        elif not withheld:
            allowed_paths = None
        else:
            allowed_paths = [[{"field": name}] for name in prop_names if name not in withheld]

        allowed_set = None if allowed_paths is None else {
            prop["name"] for prop in props
            if column_use(allowed_paths, prop["name"], defined_column_kind(prop)) == "whole"
        }
        allowed_by_alias[alias] = allowed_set
        allowed_paths_by_alias[alias] = allowed_paths
        defined_kinds_by_alias[alias] = {prop["name"]: defined_column_kind(prop) for prop in props}
        explicit_composite_by_alias[alias] = {prop["name"] for prop in props if _is_explicit_composite_field(prop)}
        nullable_fields_by_alias[alias] = {prop["name"] for prop in props if prop.get("required") is False}

        key_evidence[alias] = (ordered_search_key(catalog, alias, schema), _catalog_key_identities(catalog, alias),
                               prop_types if prop_set else None, withheld)

    source_targets, _ = resolve_effective_search_sources(catalog, eff_audience)
    for sid, target in source_targets.items():
        alias = target["dataset"]
        source_to_alias[sid] = alias
        mapped_source_ids[sid] = None
        alias_to_source_id.setdefault(alias, sid)

    return {
        "source_to_alias": source_to_alias,
        "alias_to_source_id": alias_to_source_id,
        "key_evidence": key_evidence,
        "allowed_by_alias": allowed_by_alias,
        "allowed_paths_by_alias": allowed_paths_by_alias,
        "defined_kinds_by_alias": defined_kinds_by_alias,
        "explicit_composite_by_alias": explicit_composite_by_alias,
        "nullable_fields_by_alias": nullable_fields_by_alias,
        "mapped_source_ids": list(mapped_source_ids),
        "source_targets": source_targets,
    }

def _get_allowed(maps, alias, meta=None):
    paths = maps["allowed_paths_by_alias"].get(alias, [])
    if paths is None:
        return None
    allowed = set(maps["allowed_by_alias"].get(alias, ()))
    if not paths or not meta:
        return allowed

    # SpicyEngine registers scalar display/date fields, plus filter/identifier/citation_roles columns
    # that may be backed by either whole-column disclosed ODCS scalars or scalar-lists (`each`).
    # Composite, nested, partial, and withheld columns stay strictly fail-closed.
    defined_kinds = (maps.get("defined_kinds_by_alias") or {}).get(alias) or {}
    explicit_composite = (maps.get("explicit_composite_by_alias") or {}).get(alias) or set()
    prepared = meta.get("preparedFields") or {}
    scalar_cols = {column for column in (
        *prepared.get("text", ()), prepared.get("title"), prepared.get("url"),
    ) if column}
    scalar_cols.update(entry["column"] for entry in meta.get("dateFields", ()) if entry.get("column"))
    flexible_cols: set[str] = set()
    for entry in meta.get("filterFields", ()):
        if entry.get("column"):
            flexible_cols.add(entry["column"])
        if entry.get("expansionColumn"):
            flexible_cols.add(entry["expansionColumn"])
    ident_col = prepared.get("identifiers")
    if isinstance(ident_col, str) and ident_col:
        if prepared.get("identifiersKind") == "scalar":
            scalar_cols.add(ident_col)
        else:
            flexible_cols.add(ident_col)
    roles_col = prepared.get("citation_roles")
    if isinstance(roles_col, str) and roles_col:
        flexible_cols.add(roles_col)
    for column in scalar_cols:
        if column in flexible_cols:
            continue
        if column not in explicit_composite and column_use(paths, column, "scalar") == "whole":
            allowed.add(column)
        else:
            allowed.discard(column)
    for column in flexible_cols:
        odcs_kind = defined_kinds.get(column, "unknown")
        whole = False
        if column not in explicit_composite:
            if column_use(paths, column, "scalar-list") == "whole":
                whole = True
            elif odcs_kind == "scalar" and column_use(paths, column, "scalar") == "whole":
                whole = True
        if whole:
            allowed.add(column)
        else:
            allowed.discard(column)
    return allowed


def _is_single_field_allowed(
    field_name: str,
    allowed: set[str] | None,
    kind: str,
    meta: Mapping[str, Any],
    target: Mapping[str, Any] | None = None,
) -> bool:
    if allowed is None:
        return True
    meta_list = meta.get("dateFields" if kind == "date" else "filterFields", ())
    matched = next(
        (f for f in meta_list if isinstance(f, dict) and f.get("name") == field_name),
        None,
    )
    if matched and isinstance(matched.get("column"), str) and matched["column"]:
        return is_derived_field_disclosed(matched["column"], allowed, target)
    return False

def _resolve_date_column(field_name: str | None, meta: Mapping[str, Any]) -> str | None:
    return next(
        (entry["column"] for entry in meta.get("dateFields", ())
         if entry["name"] == field_name),
        None,
    )

def is_citation_role_disclosed(
    allowed: set[str] | None,
    meta: Mapping[str, Any],
    target: Mapping[str, Any] | None = None,
) -> bool:
    if allowed is None:
        return True
    if not _is_single_field_allowed("cited_reference", allowed, "filter", meta, target):
        return False
    roles_col = (meta.get("preparedFields") or {}).get("citation_roles")
    if isinstance(roles_col, str) and roles_col and not is_derived_field_disclosed(roles_col, allowed, target):
        return False
    return True


def validate_predicates_against_allowed(
    request: Mapping[str, Any],
    allowed: set[str] | None,
    meta: Mapping[str, Any],
    target: Mapping[str, Any] | None = None,
) -> None:
    filters_all = normalize_filters_all(request.get("filters_all")) if "filters_all" in request else None
    citation_roles = normalize_citation_roles(request.get("citation_roles")) if "citation_roles" in request else None
    date_field = request.get("date_field")
    if date_field is not None and (meta or allowed is not None) and not _date_column_allowed(
        _resolve_date_column(date_field, meta), allowed, target,
    ):
        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", f"Date field {date_field!r} is not disclosed in this catalog view.")
    if date_field is None and (request["sort"] == "recency" or request.get("date_from") or request.get("date_to")):
        default_date = (meta.get("preparedFields") or {}).get("date_default")
        if not _date_column_allowed(_resolve_date_column(default_date, meta), allowed, target):
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Default date field for this request is not disclosed.")
    if allowed is None:
        return
    raw_filters = request.get("filters")
    if isinstance(raw_filters, Mapping):
        for key in raw_filters.keys():
            if key == "source_id":
                continue
            if not isinstance(key, str) or not _is_single_field_allowed(key, allowed, "filter", meta, target):
                raise CatalogError(
                    "CATALOG-SEARCH-ARGUMENTS",
                    f"Filter field {key!r} is not disclosed in this catalog view.",
                )
    if filters_all is not None:
        for key in filters_all.keys():
            if not _is_single_field_allowed(key, allowed, "filter", meta, target):
                raise CatalogError(
                    "CATALOG-SEARCH-ARGUMENTS",
                    f"Filter field {key!r} in filters_all is not disclosed in this catalog view.",
                )
    if citation_roles is not None and not is_citation_role_disclosed(allowed, meta, target):
        raise CatalogError(
            "CATALOG-SEARCH-ARGUMENTS",
            "Citation role filtering requires a disclosed cited_reference field in this catalog view.",
        )
    missing = request.get("missing_filters")
    if isinstance(missing, (list, tuple)):
        for field_name in missing:
            if not isinstance(field_name, str) or not _is_single_field_allowed(field_name, allowed, "filter", meta, target):
                raise CatalogError(
                    "CATALOG-SEARCH-ARGUMENTS",
                    f"Missing filter field {field_name!r} is not disclosed in this catalog view.",
                )
    descendants = request.get("include_descendants")
    if isinstance(descendants, (list, tuple)):
        for field in descendants:
            entry = next((f for f in meta.get("filterFields", ()) if field == f["name"]), {})
            expansion = entry.get("expansionColumn")
            if not isinstance(field, str) or not _is_single_field_allowed(field, allowed, "filter", meta, target) or (
                not is_derived_field_disclosed(expansion, allowed, target)
            ):
                raise CatalogError("CATALOG-SEARCH-ARGUMENTS", f"Descendant expansion field {field!r} is not disclosed.")
    identifier = request.get("identifier")
    prepared = meta.get("preparedFields")
    if isinstance(identifier, str) and identifier.strip():
        if not is_derived_field_disclosed((prepared or {}).get("identifiers"), allowed, target):
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Identifier search field is not disclosed.")

def _resolve_source_filter(
    filters: Any,
    dataset_source_id: str | None = None,
) -> tuple[dict[str, Any], str | None]:
    if filters is not None and not isinstance(filters, Mapping):
        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search filters must be an object when supplied.")
    clean_filters: dict[str, Any] = {}
    filter_sid: str | None = None
    for key, val in (filters or {}).items():
        if key == "source_id":
            if not isinstance(val, list) or len(val) != 1 or not isinstance(val[0], str) or not _SOURCE_ID_RE.fullmatch(val[0]):
                raise CatalogError(
                    "CATALOG-SEARCH-ARGUMENTS",
                    "filters.source_id must be a single non-empty string when supplied.",
                )
            filter_sid = val[0]
            continue
        clean_filters[key] = deepcopy(val)
    if dataset_source_id and filter_sid and dataset_source_id != filter_sid:
        raise CatalogError(
            "CATALOG-SEARCH-ARGUMENTS",
            f"Conflicting source_id filter {filter_sid!r} for dataset source {dataset_source_id!r}.",
        )
    return clean_filters, dataset_source_id or filter_sid

def _resolve_scope_and_allowed(
    catalog: dict[str, Any] | None,
    audience: str,
    request: Mapping[str, Any],
    mode: str,
) -> tuple[dict[str, Any], str | None, str | None, set[str] | None]:
    maps = _build_catalog_maps(catalog, audience)
    target_alias: str | None = None
    dataset_source_id: str | None = None
    effective_allowed: set[str] | None = None

    raw_filters = request.get("filters")
    if "filters" in request and not isinstance(raw_filters, Mapping):
        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search filters must be an object when supplied.")
    filter_sid: str | None = None
    if isinstance(raw_filters, Mapping) and "source_id" in raw_filters:
        src_val = raw_filters["source_id"]
        if not isinstance(src_val, list) or len(src_val) != 1 or not isinstance(src_val[0], str) or not _SOURCE_ID_RE.fullmatch(src_val[0]):
            raise CatalogError(
                "CATALOG-SEARCH-ARGUMENTS",
                "filters.source_id must be a single non-empty string when supplied.",
            )
        filter_sid = src_val[0]

    requested_ds = request.get("dataset")
    if isinstance(requested_ds, str) and requested_ds:
        if catalog is not None:
            matched = next(
                (
                    d
                    for d in (catalog.get("datasets") or ())
                    if isinstance(d, dict) and (d.get("alias") == requested_ds or d.get("id") == requested_ds)
                ),
                None,
            )
            if matched is None:
                raise CatalogError("CATALOG-DATASET-UNKNOWN", f"Unknown or undisclosed dataset {requested_ds!r}.")
            target_alias = str(matched["alias"])
            if target_alias not in maps["alias_to_source_id"]:
                raise CatalogError(
                    "CATALOG-DATASET-UNKNOWN",
                    f"Dataset {target_alias!r} is not mapped in the SereneDB search index.",
                )
            dataset_source_id = maps["alias_to_source_id"][target_alias]
            effective_allowed = _get_allowed(maps, target_alias)
        else:
            target_alias = requested_ds
            dataset_source_id = normalize_serenedb_source_id(requested_ds)
    elif catalog is not None:
        if filter_sid:
            alias_from_filter = maps["source_to_alias"].get(filter_sid)
            if alias_from_filter is None:
                raise CatalogError("CATALOG-DATASET-UNKNOWN", f"Source {filter_sid!r} is not disclosed in this catalog.")
            target_alias = alias_from_filter
            dataset_source_id = filter_sid
            effective_allowed = _get_allowed(maps, alias_from_filter)
        else:
            mapped_sources = maps["mapped_source_ids"]
            if not mapped_sources:
                raise CatalogError(
                    "CATALOG-DATASET-UNKNOWN",
                    "Catalog does not map any disclosed dataset to SereneDB.",
                )
            if len(mapped_sources) == 1:
                dataset_source_id = mapped_sources[0]
                target_alias = maps["source_to_alias"].get(dataset_source_id)
                effective_allowed = _get_allowed(maps, target_alias)
            else:
                action = "Facets require" if mode == "facets" else "Search requires"
                raise CatalogError(
                    "CATALOG-SEARCH-ARGUMENTS",
                    f"{action} a dataset selection when the catalog indexes multiple SereneDB sources.",
                )

    if dataset_source_id and filter_sid and dataset_source_id != filter_sid:
        raise CatalogError(
            "CATALOG-SEARCH-ARGUMENTS",
            f"Conflicting source_id filter {filter_sid!r} for dataset source {dataset_source_id!r}.",
        )

    return maps, target_alias, dataset_source_id, effective_allowed

def _release_disclosures(catalog: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(catalog, dict):
        return {}
    ext = catalog.get("extensions") or {}
    disclosures: dict[str, Any] = {}
    if "urn:ddk:source-gaps" in ext:
        disclosures["sourceGaps"] = deepcopy(ext["urn:ddk:source-gaps"])
    if "urn:ddk:availability" in ext:
        disclosures["availability"] = deepcopy(ext["urn:ddk:availability"])
    return disclosures

def is_snippet_source_disclosed(
    source: str,
    allowed: set[str],
    target: Mapping[str, Any],
    meta: Mapping[str, Any],
    withheld: set[str] | None = None,
) -> bool:
    if withheld and source in withheld:
        return False
    constituents = target.get("snippetSourceFields") or {}
    return indexed_field_disclosed(source, allowed, target, meta, withheld=withheld) or (
        (source == "body" or source in allowed)
        and source not in constituents
        and source in target.get("allowSnippetFields", ())
    )


def public_search_field_scope(
    allowed: set[str] | None,
    target: Mapping[str, Any],
    meta: Mapping[str, Any],
    withheld: set[str] | None = None,
) -> dict[str, Any] | None:
    if allowed is None or not meta:
        return None
    prepared = meta.get("preparedFields") or {}
    has_cited_filter = any(
        isinstance(f, Mapping) and f.get("name") == "cited_reference"
        for f in (meta.get("filterFields") or ())
    )
    include_cited = (
        has_cited_filter
        and not (withheld and "cited_reference" in withheld)
        and _is_single_field_allowed("cited_reference", allowed, "filter", meta, target)
    )
    scope: dict[str, Any] = {
        "text": [
            col
            for col in prepared.get("text", ())
            if not (withheld and col in withheld) and is_snippet_source_disclosed(col, allowed, target, meta, withheld=withheld)
        ],
        "include_title": bool(
            prepared.get("title")
            and not (withheld and prepared["title"] in withheld)
            and indexed_field_disclosed(prepared["title"], allowed, target, meta, withheld=withheld)
        ),
        "include_identifiers": bool(
            prepared.get("identifiers")
            and is_derived_field_disclosed(prepared["identifiers"], allowed, target, withheld=withheld)
        ),
    }
    if include_cited:
        scope["include_cited_reference"] = True
    return scope


def serialize_search_field_scope_for_wire(scope: Mapping[str, Any]) -> dict[str, Any]:
    raw_by_source = scope.get("by_source")
    if isinstance(raw_by_source, Mapping) and raw_by_source:
        return {"by_source": deepcopy(dict(raw_by_source))}
    out: dict[str, Any] = {
        "text": list(scope["text"]),
        "include_title": bool(scope["include_title"]),
        "include_identifiers": bool(scope["include_identifiers"]),
    }
    if "include_cited_reference" in scope and scope["include_cited_reference"] is not None:
        out["include_cited_reference"] = bool(scope["include_cited_reference"])
    return out


def _flat_search_field_scopes_match(expected: Mapping[str, Any], observed: Any) -> bool:
    if not isinstance(observed, Mapping):
        return False
    return (
        isinstance(observed.get("text"), list)
        and observed.get("text") == expected["text"]
        and observed.get("include_title") is expected["include_title"]
        and observed.get("include_identifiers") is expected["include_identifiers"]
        and bool(observed.get("include_cited_reference")) is bool(expected.get("include_cited_reference"))
    )


def search_field_scopes_match(expected: Mapping[str, Any], observed: Mapping[str, Any] | None) -> bool:
    if not expected or not isinstance(observed, Mapping):
        return False
    exp_by = expected.get("by_source") if isinstance(expected, Mapping) else None
    if isinstance(exp_by, Mapping) and exp_by:
        obs_by = observed.get("by_source")
        if not isinstance(obs_by, Mapping) or set(obs_by.keys()) != set(exp_by.keys()):
            return False
        for sid, exp_flat in exp_by.items():
            if not _flat_search_field_scopes_match(exp_flat, obs_by.get(sid)):
                return False
        if "text" in observed:
            return _flat_search_field_scopes_match(expected, observed)
        if "include_cited_reference" in observed and bool(observed["include_cited_reference"]) is not bool(
            expected.get("include_cited_reference")
        ):
            return False
        return True
    if "by_source" in observed and observed["by_source"] is not None:
        return False
    return _flat_search_field_scopes_match(expected, observed)


def build_by_source_search_field_scope(
    source_scopes: list[tuple[str, Mapping[str, Any] | None]],
    meta: Mapping[str, Any],
) -> dict[str, Any]:
    prepared = meta.get("preparedFields") or {}
    text_cols = list(prepared.get("text") or ())
    has_cited_filter = any(
        isinstance(f, Mapping) and f.get("name") == "cited_reference"
        for f in (meta.get("filterFields") or ())
    )
    by_source: dict[str, dict[str, Any]] = {}
    for sid, sf in sorted(source_scopes, key=lambda item: item[0]):
        if sf is not None:
            entry: dict[str, Any] = {
                "text": list(sf["text"]),
                "include_title": bool(sf["include_title"]),
                "include_identifiers": bool(sf["include_identifiers"]),
            }
            if sf.get("include_cited_reference"):
                entry["include_cited_reference"] = True
            by_source[sid] = entry
        else:
            entry = {
                "text": list(text_cols),
                "include_title": bool(prepared.get("title")),
                "include_identifiers": bool(prepared.get("identifiers")),
            }
            if has_cited_filter:
                entry["include_cited_reference"] = True
            by_source[sid] = entry
    entries = list(by_source.values())
    union_text = [col for col in text_cols if any(col in e["text"] for e in entries)]
    union_title = any(e["include_title"] for e in entries)
    union_identifiers = any(e["include_identifiers"] for e in entries)
    all_cited = has_cited_filter and bool(entries) and all(e.get("include_cited_reference") is True for e in entries)
    result: dict[str, Any] = {
        "text": union_text,
        "include_title": union_title,
        "include_identifiers": union_identifiers,
        "by_source": by_source,
    }
    if all_cited:
        result["include_cited_reference"] = True
    return result


def _normalize_search_request(
    request: dict[str, Any],
    *,
    dataset_filter_sid: str | None = None,
    config_version: str | None = None,
    search_fields: dict[str, Any] | None = None,
    collection: str | None = None,
) -> dict[str, Any]:
    raw_limit = request.get("limit", 5)
    if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or not (1 <= raw_limit <= 50):
        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search limit must be an integer between 1 and 50.")
    raw_page = request.get("page", 1)
    if isinstance(raw_page, bool) or not isinstance(raw_page, int) or raw_page < 1:
        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search page must be an integer >= 1.")
    if raw_page * raw_limit > 1000:
        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search window page * limit cannot exceed 1000.")

    valid_collection = validate_collection_name(collection)
    clean_filters, effective_sid = _resolve_source_filter(request.get("filters"), dataset_filter_sid)
    filters_all = normalize_filters_all(request.get("filters_all")) if "filters_all" in request else None
    citation_roles = normalize_citation_roles(request.get("citation_roles")) if "citation_roles" in request else None
    payload: dict[str, Any] = {
        **({"collection": valid_collection} if valid_collection else {}),
        "query": str(request.get("query") or ""),
        "limit": raw_limit,
        "page": raw_page,
        "sort": request["sort"],
        "must": [str(item) for item in (request.get("must") or ())],
        "matching": str(request.get("matching") or "all"),
        "date_from": request.get("date_from"),
        "date_to": request.get("date_to"),
        "filters": clean_filters,
    }
    if filters_all:
        payload["filters_all"] = filters_all
    if citation_roles:
        payload["citation_roles"] = citation_roles
    if effective_sid:
        payload["source_id"] = effective_sid
    raw_identifier = request.get("identifier")
    if isinstance(raw_identifier, str) and raw_identifier.strip():
        payload["identifier"] = raw_identifier.strip()
    for optional_key in ("date_field", "include_descendants", "missing_filters", "hybrid"):
        if optional_key in request and request[optional_key] is not None:
            payload[optional_key] = deepcopy(request[optional_key])
    if search_fields is not None:
        payload["search_fields"] = serialize_search_field_scope_for_wire(search_fields)
    if request.get("configVersion"):
        payload["configVersion"] = request["configVersion"]
    elif config_version:
        payload["configVersion"] = config_version
    return payload

def _build_facet_inner_request(
    request: dict[str, Any],
    dataset_filter_sid: str | None = None,
    search_fields: dict[str, Any] | None = None,
) -> dict[str, Any]:
    clean_filters, effective_sid = _resolve_source_filter(request.get("filters"), dataset_filter_sid)
    filters_all = normalize_filters_all(request.get("filters_all")) if "filters_all" in request else None
    citation_roles = normalize_citation_roles(request.get("citation_roles")) if "citation_roles" in request else None
    req: dict[str, Any] = {
        "query": str(request.get("query") or ""),
        "must": [str(item) for item in (request.get("must") or ())],
        "matching": str(request.get("matching") or "all"),
        "date_from": request.get("date_from"),
        "date_to": request.get("date_to"),
        "filters": clean_filters,
    }
    if filters_all:
        req["filters_all"] = filters_all
    if citation_roles:
        req["citation_roles"] = citation_roles
    if effective_sid:
        req["source_id"] = effective_sid
    raw_identifier = request.get("identifier")
    if isinstance(raw_identifier, str) and raw_identifier.strip():
        req["identifier"] = raw_identifier.strip()
    for optional_key in ("date_field", "include_descendants", "missing_filters"):
        if optional_key in request and request[optional_key] is not None:
            req[optional_key] = deepcopy(request[optional_key])
    if search_fields is not None:
        req["search_fields"] = serialize_search_field_scope_for_wire(search_fields)
    return req

def _build_single_facet_wire(
    field: str,
    inner_request: dict[str, Any],
    request: dict[str, Any],
    config_version: str | None = None,
    collection: str | None = None,
) -> dict[str, Any]:
    raw_limit = request.get("limit", 25)
    if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 1:
        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Facet limit must be an integer >= 1.")
    valid_collection = validate_collection_name(collection)
    wire: dict[str, Any] = {
        **({"collection": valid_collection} if valid_collection else {}),
        "field": field,
        "request": inner_request,
        "limit": min(raw_limit, 50),
    }
    prefix = request.get("prefix")
    if isinstance(prefix, str) and prefix:
        wire["prefix"] = prefix
    after = request.get("after")
    if isinstance(after, str) and after:
        wire["after"] = after
    if request.get("include_values") is not None:
        wire["include_values"] = bool(request["include_values"])
    if config_version:
        wire["configVersion"] = config_version
    return wire


def _build_batch_facet_wire(
    fields: list[str],
    inner_request: dict[str, Any],
    request: dict[str, Any],
    config_version: str | None = None,
    collection: str | None = None,
) -> dict[str, Any]:
    raw_limit = request.get("limit", 25)
    if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 1:
        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Facet limit must be an integer >= 1.")
    valid_collection = validate_collection_name(collection)
    wire: dict[str, Any] = {
        **({"collection": valid_collection} if valid_collection else {}),
        "fields": list(fields),
        "request": inner_request,
        "limit": min(raw_limit, 50),
    }
    if config_version:
        wire["configVersion"] = config_version
    return wire

def _copy_display_fields(
    raw: Mapping[str, Any], out: dict[str, Any], allowed: set[str], target: Mapping[str, Any], meta: Mapping[str, Any],
) -> None:
    prepared = meta.get("preparedFields") or {}
    title = prepared.get("title")
    if title and indexed_field_disclosed(title, allowed, target, meta) and "title" in raw:
        out["title"] = deepcopy(raw["title"])
    if is_url_disclosed(allowed, target, meta):
        for key in ("url", "source_url"):
            if key in raw:
                out[key] = deepcopy(raw[key])
    default_date = prepared.get("date_default")
    date_column = _resolve_date_column(default_date, meta)
    if _date_column_allowed(date_column, allowed, target) and "publication_date" in raw:
        out["publication_date"] = deepcopy(raw["publication_date"])

def sanitize_search_hit(
    raw_hit: Mapping[str, Any],
    allowed: set[str] | None,
    target: Mapping[str, Any],
    pk_disclosed: bool,
    locator: dict[str, Any] | None,
    meta: Mapping[str, Any],
    score_verified: bool = False,
) -> dict[str, Any]:
    if allowed is None:
        out = deepcopy(dict(raw_hit))
        if locator is not None:
            out["locator"] = locator
        return out
    prepared = meta.get("preparedFields") or {}
    url_disclosed = is_url_disclosed(allowed, target, meta)
    source_snippet = raw_hit.get("snippet")
    snip = None
    snippet_proven_disclosed = False
    snippet_source_col = None
    if isinstance(source_snippet, dict):
        field = source_snippet.get("field")
        raw_source_col = source_snippet.get("source_column") if isinstance(source_snippet.get("source_column"), str) else None
        sources = [*prepared.get("text", ())]
        if prepared.get("title"):
            sources.append(prepared["title"])
        has_proven_source = bool(raw_source_col and raw_source_col in sources)
        contributors = [raw_source_col] if has_proven_source else (sources if sources and field == sources[0] else [field])
        valid_field = True if has_proven_source else field in sources
        redacted_snippet = not valid_field or not all(
            is_snippet_source_disclosed(source, allowed, target, meta)
            for source in contributors
        )
        if redacted_snippet:
            snip = {"text": "", "highlights": [], "redacted": True}
        else:
            snippet_proven_disclosed = has_proven_source
            snippet_source_col = raw_source_col
            snip_keys = ["text", "field", "spans", "highlights"]
            if has_proven_source:
                snip_keys.append("source_column")
            actual_col = raw_source_col or field
            offset_col = source_snippet.get("page_offset_column") if isinstance(source_snippet.get("page_offset_column"), str) else None
            page_offsets = prepared.get("pageOffsets") if isinstance(prepared.get("pageOffsets"), Mapping) else {}
            expected_offset_col = page_offsets.get(actual_col)
            page_offset_disclosed = bool(
                offset_col
                and expected_offset_col
                and offset_col == expected_offset_col
                and (offset_col in allowed or offset_col in target.get("allowPageOffsetColumns", ()))
            )
            if page_offset_disclosed:
                snip_keys.extend(("page", "page_end", "page_offset_column"))
                if pk_disclosed:
                    snip_keys.extend(("page_url", "page_end_url"))
                if url_disclosed:
                    snip_keys.append("url")
            snip = {key: deepcopy(source_snippet[key]) for key in snip_keys if key in source_snippet}

    facets = raw_hit.get("facets")
    clean_facets = (
        {k: deepcopy(v) for k, v in facets.items() if _is_single_field_allowed(k, allowed, "filter", meta, target)}
        if isinstance(facets, dict)
        else None
    )
    dates = raw_hit.get("dates")
    clean_dates = (
        {k: deepcopy(v) for k, v in dates.items() if _is_single_field_allowed(k, allowed, "date", meta, target)}
        if isinstance(dates, dict)
        else None
    )

    safe_hit: dict[str, Any] = {}
    keys = ["source_id"]
    raw_col = raw_hit.get("collection")
    if isinstance(raw_col, str) and COLLECTION_NAME_RE.fullmatch(raw_col):
        keys.append("collection")
    if score_verified:
        keys.append("score")
        raw_rrf = raw_hit.get("rrf_score")
        if (isinstance(raw_rrf, (int, float)) and not isinstance(raw_rrf, bool) and math.isfinite(raw_rrf)):
            keys.append("rrf_score")
        elif isinstance(raw_rrf, str) and raw_rrf.strip():
            try:
                if math.isfinite(float(raw_rrf)):
                    keys.append("rrf_score")
            except ValueError:
                pass
        raw_branch_rank = raw_hit.get("branch_rank")
        if isinstance(raw_branch_rank, int) and not isinstance(raw_branch_rank, bool) and raw_branch_rank >= 1:
            keys.append("branch_rank")
        if is_citation_role_disclosed(allowed, meta, target):
            raw_cit_rank = raw_hit.get("citation_rank")
            if isinstance(raw_cit_rank, int) and not isinstance(raw_cit_rank, bool) and 0 <= raw_cit_rank <= 4:
                keys.append("citation_rank")
            raw_cit_tier = raw_hit.get("citation_tier")
            if isinstance(raw_cit_tier, str) and raw_cit_tier in _CITATION_TIER_SET:
                keys.append("citation_tier")
    title = prepared.get("title")
    if title and indexed_field_disclosed(title, allowed, target, meta) and url_disclosed:
        keys.append("display_truncated")
    if pk_disclosed:
        keys.extend(("id", "member_key"))
        if isinstance(raw_hit.get("record"), str):
            keys.append("record")
        if snippet_proven_disclosed and snippet_source_col and isinstance(source_snippet, dict) and source_snippet.get("field") == snippet_source_col:
            if isinstance(raw_hit.get("passage_url"), str):
                keys.append("passage_url")
            if isinstance(raw_hit.get("passage"), dict):
                keys.append("passage")
    _copy_display_fields(raw_hit, safe_hit, allowed, target, meta)
    for key in keys:
        if key in raw_hit:
            safe_hit[key] = deepcopy(raw_hit[key])
    if clean_facets is not None:
        safe_hit["facets"] = clean_facets
    if clean_dates is not None:
        safe_hit["dates"] = clean_dates
    if snip is not None:
        safe_hit["snippet"] = snip
    if locator is not None:
        safe_hit["locator"] = locator
    return safe_hit

def indexed_field_disclosed(
    field: str,
    allowed: set[str],
    target: Mapping[str, Any],
    meta: Mapping[str, Any],
    withheld: set[str] | None = None,
) -> bool:
    # Prepared values with declared constituents require grants for each source column.
    if withheld and field in withheld:
        return False
    constituents = target.get("snippetSourceFields") or {}
    if field in constituents:
        return bool(constituents[field]) and all(column in allowed for column in constituents[field])
    prepared = meta.get("preparedFields") or {}
    return field in allowed and (
        field == prepared.get("title")
        or (field in target.get("directTextFields", ()) and field in prepared.get("text", ()))
    )


def sanitize_search_record(
    raw_data: dict[str, Any],
    sid: str,
    member_key: str,
    allowed: set[str] | None,
    allowed_paths: list[list[Any]] | None,
    target: Mapping[str, Any],
    pk_disclosed: bool,
    withheld_key_fields: list[str],
    locator: dict[str, Any] | None,
    meta: Mapping[str, Any],
    withheld: set[str] | None = None,
) -> dict[str, Any]:
    if allowed_paths is None:
        out = deepcopy(raw_data)
        if locator is not None:
            out["locator"] = locator
        out["status"] = "succeeded"
        return out

    safe_out: dict[str, Any] = {"status": "succeeded"}
    keys = ["source_id"]
    if pk_disclosed:
        safe_out["id"] = raw_data.get("id", f"{sid}:{member_key}")
        safe_out["member_key"] = member_key
    for key in keys:
        if key in raw_data:
            safe_out[key] = deepcopy(raw_data[key])

    filter_columns = {f["name"]: f.get("column") for f in meta.get("filterFields", ())}
    blocked = set(withheld or ())
    if not pk_disclosed:
        blocked.update(withheld_key_fields)
        blocked.add("member_key")
    # Derived values must not recover a blocked field through its constituents.
    eff_allowed = (allowed or set()) - blocked

    def record_key_allowed(field: str, *, by_path: bool = False) -> bool:
        if field in blocked:
            return False
        if field not in filter_columns:
            return True
        column = filter_columns[field]
        # Only the path projector can enforce partial grants on the original column.
        # Aliases and display fallbacks need disclosure of the entire backing column.
        return (by_path and column == field) or is_derived_field_disclosed(column, eff_allowed, target, blocked)

    _copy_display_fields(raw_data, safe_out, eff_allowed, target, meta)
    prepared = meta.get("preparedFields") or {}
    raw_rec = raw_data.get("record")

    def copy_from_record(key: str, *sources: str | None) -> None:
        if key in safe_out or not isinstance(raw_rec, dict):
            return
        for source in sources:
            if source and source in raw_rec and record_key_allowed(source):
                safe_out[key] = deepcopy(raw_rec[source])
                return

    title_col = prepared.get("title")
    if title_col and indexed_field_disclosed(title_col, eff_allowed, target, meta, withheld=withheld):
        copy_from_record("title", "title", title_col)
    url_disclosed = is_url_disclosed(eff_allowed, target, meta, withheld=withheld)
    if url_disclosed:
        copy_from_record("url", "url")
        copy_from_record("source_url", "source_url", prepared.get("url"))
    default_date_col = _resolve_date_column(prepared.get("date_default"), meta)
    if default_date_col and _date_column_allowed(default_date_col, eff_allowed, target):
        copy_from_record("publication_date", "publication_date", default_date_col)
        if default_date_col == "document_date":
            if "document_date" in raw_data:
                safe_out["document_date"] = deepcopy(raw_data["document_date"])
            else:
                copy_from_record("document_date", "document_date")

    derived_map = target.get("derivedFieldSources") or {}
    snippet_map = target.get("snippetSourceFields") or {}
    grants: dict[str, list[list[Any]]] = {}
    for path in allowed_paths:
        grants.setdefault(path[0]["field"], []).append(path)
    record_paths = []
    for field, paths in grants.items():
        if not record_key_allowed(field, by_path=True):
            continue
        if field == prepared.get("url") and not url_disclosed:
            continue
        if field in derived_map and not is_derived_field_disclosed(field, eff_allowed, target, withheld=withheld):
            continue
        indexed = (field == prepared.get("title") or field in prepared.get("text", ())
                   or field in snippet_map)
        if indexed and not indexed_field_disclosed(field, eff_allowed, target, meta, withheld=withheld):
            continue
        record_paths.extend(paths)
        # A search record can encode a wholly disclosed scalar facet as a list of scalars.
        if field in filter_columns and field in eff_allowed and column_use(paths, field, "scalar") == "whole":
            record_paths.append([{"field": field}, {"each": True}])

    def can_admit_prepared_key(field: str) -> bool:
        if field in grants or not record_key_allowed(field):
            return False
        if field in snippet_map and indexed_field_disclosed(field, eff_allowed, target, meta, withheld=withheld):
            return True
        if field in derived_map and is_derived_field_disclosed(field, eff_allowed, target, withheld=withheld):
            return True
        if field == prepared.get("url") and url_disclosed:
            return True
        return False

    for key in ("record", "values"):
        if isinstance(raw_data.get(key), dict):
            projected = project_record_by_field_paths(raw_data[key], record_paths)
            for field, val in raw_data[key].items():
                if field in projected:
                    continue
                if isinstance(field, str) and can_admit_prepared_key(field):
                    projected[field] = deepcopy(val)
            if pk_disclosed:
                safe_out[key] = projected
            else:
                safe_out.setdefault("values", {}).update(projected)
    if locator is not None:
        safe_out["locator"] = locator
    return safe_out


def sanitize_search_results(
    raw_results: list[dict[str, Any]],
    source_id: str,
    target_alias: str | None,
    maps: dict[str, Any],
    scoped: bool,
    meta: Mapping[str, Any],
    score_verified: bool = False,
) -> list[dict[str, Any]]:
    redacted_hits: list[dict[str, Any]] = []
    allowed = _get_allowed(maps, target_alias, meta) if scoped else None
    for raw_hit in raw_results or ():
        if not isinstance(raw_hit, dict):
            continue
        sid = raw_hit.get("source_id")
        if source_id and sid != source_id:
            continue
        mk = str(raw_hit.get("member_key") or "")
        if scoped:
            alias = maps["source_to_alias"].get(sid) if isinstance(sid, str) else None
            if alias is None or alias != target_alias:
                # Undisclosed or foreign dataset in shared SereneDB instance
                continue
            target = maps["source_targets"].get(sid, {})
            pk_disclosed, key_fields, _ = resolve_key_disclosure(
                maps["key_evidence"].get(alias), target, allowed, (meta.get("preparedFields") or {}).get("key"),
            )
            nullable_fields = (maps.get("nullable_fields_by_alias") or {}).get(alias)
            locator = {
                "dataset": alias,
                **(
                    {"primaryKey": decode_member_key(mk, key_fields, target.get("keyEncoding"), nullable_fields=nullable_fields)}
                    if pk_disclosed
                    else {}
                ),
                "versionId": None,
            }
            redacted_hits.append(sanitize_search_hit(
                raw_hit, allowed, target, pk_disclosed, locator, meta, score_verified=score_verified,
            ))
        else:
            redacted_hits.append(sanitize_search_hit(raw_hit, None, {}, True, None, meta))

    return redacted_hits


MAX_FACET_FIELDS = 16


def admitted_facet_fields(
    request: Mapping[str, Any],
    explicit_field: str | None,
    allowed: set[str] | None,
    meta: Mapping[str, Any],
    target: Mapping[str, Any] | None = None,
) -> list[str]:
    def facet_allowed(field: str) -> bool:
        kind = "date" if any(
            field == entry["name"] for entry in meta.get("dateFields", ())
        ) else "filter"
        return _is_single_field_allowed(field, allowed, kind, meta, target)

    if explicit_field:
        if not facet_allowed(explicit_field):
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", f"Facet field {explicit_field!r} is not disclosed in this catalog view.")
        return [explicit_field]
    raw_prefix = request.get("prefix")
    prefix_ok = isinstance(raw_prefix, str) and len(raw_prefix.strip()) >= 2
    return list(dict.fromkeys(
        entry["name"] for entry in meta.get("filterFields", ())
        if (not entry.get("requiresPrefix") or prefix_ok) and facet_allowed(entry["name"])
    ))[:MAX_FACET_FIELDS]


def resolve_record_scope(record_id: str, catalog: dict[str, Any] | None, audience: str) -> tuple[Any, ...]:
    if not _SOURCE_ID_RE.fullmatch(record_id.partition(":")[0]) or ":" not in record_id:
        raise CatalogError("CATALOG-SEARCH-RECORD-ID", "SereneDB record ID must have shape 'source_id:member_key'.")
    sid = record_id.partition(":")[0]
    maps = _build_catalog_maps(catalog, audience)
    alias = maps["source_to_alias"].get(sid)
    if catalog is not None and alias is None:
        raise CatalogError("CATALOG-DATASET-UNKNOWN", "Record belongs to an undisclosed dataset.")
    allowed = _get_allowed(maps, alias) if catalog is not None else None
    allowed_paths = maps["allowed_paths_by_alias"].get(alias, []) if catalog is not None else None
    return allowed, allowed_paths, alias, maps, sid


def record_key_disclosure(
    scope: tuple[Any, ...],
    meta: Mapping[str, Any],
) -> tuple[bool, list[tuple[str, str | None]], list[str]]:
    allowed, _, alias, maps, sid = scope
    target = maps["source_targets"].get(sid, {})
    return resolve_key_disclosure(maps["key_evidence"].get(alias), target, allowed, (meta.get("preparedFields") or {}).get("key"))


def project_search_record(
    data: dict[str, Any],
    scope: tuple[Any, ...],
    key: tuple[bool, list[tuple[str, str | None]], list[str]],
    meta: Mapping[str, Any],
) -> dict[str, Any]:
    allowed, allowed_paths, alias, maps, sid = scope
    target = maps["source_targets"].get(sid, {})
    pk_disclosed, key_fields, withheld_key_fields = key
    mk = _returned_record_key(data, sid)
    nullable_fields = (maps.get("nullable_fields_by_alias") or {}).get(alias) if alias is not None else None
    locator = (
        {
            "dataset": alias,
            **(
                {"primaryKey": decode_member_key(mk, key_fields, target.get("keyEncoding"), nullable_fields=nullable_fields)}
                if pk_disclosed
                else {}
            ),
            "versionId": None,
        }
        if alias is not None
        else None
    )
    evidence = maps["key_evidence"].get(alias) if alias is not None else None
    withheld = evidence[3] if evidence and len(evidence) >= 4 else None
    return sanitize_search_record(
        data, sid, mk, allowed, allowed_paths, target, pk_disclosed, withheld_key_fields, locator, meta, withheld=withheld,
    )


_RAW_BOOLEAN_SYNTAX_RE = re.compile(r"\b(?:AND|OR|NOT)\b")


def _strip_quoted_phrases(query: str) -> str | None:
    out: list[str] = []
    in_straight = False
    curly_depth = 0
    for ch in query:
        if ch == '"' and curly_depth == 0:
            in_straight = not in_straight
            out.append(" ")
            continue
        if ch == "\u201c" and not in_straight:
            curly_depth += 1
            out.append(" ")
            continue
        if ch == "\u201d" and not in_straight:
            if curly_depth == 0:
                return None
            curly_depth -= 1
            out.append(" ")
            continue
        if not in_straight and curly_depth == 0:
            out.append(ch)
    if in_straight or curly_depth != 0:
        return None
    return "".join(out)


def should_attempt_interpreted_search(
    request: Mapping[str, Any],
    meta: Mapping[str, Any] | None,
) -> bool:
    if request.get("searchMode") in ("literal", "identifier"):
        return False
    qp = (meta or {}).get("queryPlanner")
    if not isinstance(qp, str) or not qp.strip():
        return False
    ident = request.get("identifier")
    if isinstance(ident, str) and ident.strip():
        return False
    raw_q = request.get("query")
    if not isinstance(raw_q, str) or not raw_q.strip():
        return False
    outside = _strip_quoted_phrases(raw_q.strip())
    if outside is None or _RAW_BOOLEAN_SYNTAX_RE.search(outside):
        return False
    return True


def build_interpreted_wire_payload(
    base_wire: Mapping[str, Any],
    request: Mapping[str, Any],
) -> dict[str, Any]:
    wire = deepcopy(dict(base_wire))
    raw_matching = request.get("matching")
    if raw_matching is None or (isinstance(raw_matching, str) and not raw_matching.strip()):
        wire.pop("matching", None)
    return wire


def is_interpreted_response_disclosed(
    executed_request: Any,
    allowed: set[str] | None,
    target: Mapping[str, Any] | None,
    meta: Mapping[str, Any],
    expected_search_fields: Mapping[str, Any] | None,
    expected_source_id: str | None = None,
    pk_disclosed: bool = True,
) -> bool:
    if allowed is None:
        return True
    if not isinstance(executed_request, Mapping):
        return False
    if expected_search_fields is not None and not search_field_scopes_match(
        expected_search_fields, executed_request.get("search_fields"),
    ):
        return False
    if expected_source_id and executed_request.get("source_id") != expected_source_id:
        return False
    if not pk_disclosed and isinstance(executed_request.get("member_key"), str) and executed_request["member_key"]:
        return False
    raw_filters = executed_request.get("filters")
    raw_filters_all = executed_request.get("filters_all")
    has_cited = (isinstance(raw_filters, Mapping) and "cited_reference" in raw_filters) or (
        isinstance(raw_filters_all, Mapping) and "cited_reference" in raw_filters_all
    )
    if has_cited and expected_search_fields is not None and not expected_search_fields.get("include_cited_reference"):
        return False
    try:
        normalized = {**dict(executed_request), "sort": normalize_search_sort(executed_request.get("sort"))}
        validate_predicates_against_allowed(normalized, allowed, meta, target)
        return True
    except CatalogError:
        return False


def fuse_branch_search_results(
    branches: list[tuple[list[dict[str, Any]], float]],
    *,
    limit: int,
    page: int,
    sort: str = "relevance",
    date_field: str | None = None,
    rrf_k: int = 60,
) -> tuple[list[dict[str, Any]], bool]:
    by_key: dict[tuple[str, str, str], dict[str, Any]] = {}
    for hits, raw_weight in branches:
        weight = raw_weight if isinstance(raw_weight, (int, float)) and math.isfinite(raw_weight) and raw_weight > 0 else 1.0
        branch_scores: list[float] = []
        parsed_scores: list[float] = []
        for hit in hits:
            raw_score = hit.get("score")
            num_score = float("-inf")
            if isinstance(raw_score, (int, float)) and not isinstance(raw_score, bool) and math.isfinite(raw_score):
                num_score = float(raw_score)
            elif isinstance(raw_score, str) and raw_score.strip():
                try:
                    val = float(raw_score)
                    if math.isfinite(val):
                        num_score = val
                except ValueError:
                    pass
            parsed_scores.append(num_score)
            if math.isfinite(num_score) and num_score >= 0:
                branch_scores.append(num_score)
        avg_score = (sum(branch_scores) / len(branch_scores)) if branch_scores else 0.0

        for idx, hit in enumerate(hits):
            col = hit.get("collection") if isinstance(hit.get("collection"), str) else ""
            sid = hit.get("source_id") if isinstance(hit.get("source_id"), str) else ""
            mk = hit.get("member_key") if isinstance(hit.get("member_key"), str) else str(hit.get("id", idx))
            key = (col, sid, mk)
            raw_rank = hit.get("branch_rank")
            rank = raw_rank if isinstance(raw_rank, int) and not isinstance(raw_rank, bool) and raw_rank >= 1 else idx + 1
            raw_rrf = hit.get("rrf_score")
            pre_rrf = None
            if isinstance(raw_rrf, (int, float)) and not isinstance(raw_rrf, bool) and math.isfinite(raw_rrf):
                pre_rrf = float(raw_rrf)
            elif isinstance(raw_rrf, str) and raw_rrf.strip():
                try:
                    val = float(raw_rrf)
                    if math.isfinite(val):
                        pre_rrf = val
                except ValueError:
                    pass
            contrib = pre_rrf if pre_rrf is not None else weight / (rrf_k + rank)
            num_score = parsed_scores[idx]
            score_dom = (num_score / avg_score) if avg_score > 0 and math.isfinite(num_score) and num_score >= 0 else float("-inf")
            has_title = 1 if isinstance(hit.get("title"), str) and hit["title"].strip() else 0
            dates_obj = hit.get("dates") if isinstance(hit.get("dates"), Mapping) else {}
            raw_date = ""
            if date_field and isinstance(dates_obj.get(date_field), str):
                raw_date = dates_obj[date_field]
            elif isinstance(hit.get("publication_date"), str):
                raw_date = hit["publication_date"]
            else:
                for val in dates_obj.values():
                    if isinstance(val, str):
                        raw_date = val
                        break
            score_verified = "score" in hit or "rrf_score" in hit
            enriched = dict(hit)
            if score_verified and "branch_rank" not in enriched:
                enriched["branch_rank"] = rank
            prev = by_key.get(key)
            if prev is not None:
                prev["rrf"] += contrib
                if rank < prev["rank"]:
                    prev["rank"] = rank
                if has_title > prev["has_title"]:
                    prev["has_title"] = has_title
                if score_dom > prev["score_dom"]:
                    prev["score_dom"] = score_dom
                if num_score > prev["score"]:
                    prev["score"] = num_score
                if raw_date > prev["date"]:
                    prev["date"] = raw_date
            else:
                by_key[key] = {
                    "hit": enriched,
                    "rrf": contrib,
                    "rank": rank,
                    "has_title": has_title,
                    "score_dom": score_dom,
                    "score": num_score,
                    "date": raw_date,
                    "key": key,
                }

    def sort_key(entry: dict[str, Any]):
        if sort == "recency":
            has_date = 0 if entry["date"] else 1
            # Invert date via tuple with descending marker using negative code points
            inv_date = tuple(-ord(ch) for ch in entry["date"]) if entry["date"] else ()
            return (has_date, inv_date, -entry["rrf"], entry["rank"], -entry["has_title"], -entry["score_dom"], -entry["score"], entry["key"])
        return (-entry["rrf"], entry["rank"], -entry["has_title"], -entry["score_dom"], -entry["score"], entry["key"])

    ordered = sorted(by_key.values(), key=sort_key)
    start = (page - 1) * limit
    page_items = []
    for entry in ordered[start : start + limit]:
        out_hit = dict(entry["hit"])
        if ("score" in out_hit or "rrf_score" in out_hit) and "rrf_score" not in out_hit:
            out_hit["rrf_score"] = f"{entry['rrf']:.6f}"
        page_items.append(out_hit)
    return page_items, len(ordered) > start + len(page_items)
