"""Opt-in cross-catalog join derivation from declared identifier concepts and single-column primary keys."""

from collections.abc import Mapping
from hashlib import sha256
from typing import Any

from .documents import CodedError, json_dumps


def _require(condition, message):
    if not condition:
        raise CodedError("CATALOG-FEDERATION", message)


def _require_trimmed_str(value, message):
    _require(isinstance(value, str) and bool(value) and value == value.strip(), message)
    return value


def _parse_endpoint_dict(item, label, *, require_field=False):
    _require(isinstance(item, dict), f"{label} must be an object")
    keys = set(item)
    if require_field:
        _require(keys == {"catalog", "dataset", "field"}, f"{label} must have keys {{catalog, dataset, field}}")
    else:
        _require(
            keys in ({"catalog", "dataset"}, {"catalog", "dataset", "field"}),
            f"{label} must have keys {{catalog, dataset}} or {{catalog, dataset, field}}",
        )
    for v in item.values():
        _require_trimmed_str(v, f"{label} values must be non-empty strings without leading or trailing whitespace")
    return (item["catalog"], item["dataset"], item["field"]) if "field" in item else (item["catalog"], item["dataset"])


def parse_derivation_config(profile: dict[str, Any]) -> tuple[Any, ...]:
    """Validate opt-in join derivation settings on a federation profile."""
    derive = profile.get("deriveJoins", False)
    _require(type(derive) is bool, "deriveJoins must be a boolean")

    allowed_concepts = None
    if "derivedConcepts" in profile:
        raw_concepts = profile["derivedConcepts"]
        _require(isinstance(raw_concepts, list), "derivedConcepts must be a list of concept IRI strings")
        for c in raw_concepts:
            _require_trimmed_str(
                c, "derivedConcepts entries must be non-empty strings without leading or trailing whitespace"
            )
        allowed_concepts = set(raw_concepts)

    allowed_anchor_datasets = None
    allowed_anchor_fields = None
    if "derivedAnchors" in profile:
        raw_anchors = profile["derivedAnchors"]
        _require(isinstance(raw_anchors, list), "derivedAnchors must be a list of endpoint objects")
        allowed_anchor_datasets = set()
        allowed_anchor_fields = set()
        for item in raw_anchors:
            parsed = _parse_endpoint_dict(item, "derivedAnchors entry")
            if len(parsed) == 3:
                allowed_anchor_fields.add(parsed)
            else:
                allowed_anchor_datasets.add(parsed)

    excluded_strings = set()
    excluded_datasets = set()
    excluded_fields = set()
    excluded_pairs = set()
    if "excludeDerived" in profile:
        raw_excludes = profile["excludeDerived"]
        _require(isinstance(raw_excludes, list), "excludeDerived must be a list")
        for item in raw_excludes:
            if isinstance(item, str):
                _require_trimmed_str(
                    item, "excludeDerived string entries must be non-empty without leading or trailing whitespace"
                )
                excluded_strings.add(item)
            elif isinstance(item, dict):
                keys = set(item)
                if keys == {"source", "target"}:
                    src = _parse_endpoint_dict(item["source"], "excludeDerived pair source", require_field=True)
                    tgt = _parse_endpoint_dict(item["target"], "excludeDerived pair target", require_field=True)
                    _require(src != tgt, "excludeDerived pair source and target must differ")
                    excluded_pairs.add((src, tgt))
                else:
                    parsed = _parse_endpoint_dict(item, "excludeDerived object")
                    if len(parsed) == 3:
                        excluded_fields.add(parsed)
                    else:
                        excluded_datasets.add(parsed)
            else:
                _require(False, "excludeDerived entries must be non-empty strings or endpoint objects")

    return (
        derive,
        allowed_concepts,
        allowed_anchor_datasets,
        allowed_anchor_fields,
        excluded_strings,
        excluded_datasets,
        excluded_fields,
        excluded_pairs,
    )


def _dataset_property_names(catalog, canonical_alias):
    definitions = (
        (catalog.get("extensions") or {})
        .get("urn:ddk:catalog:assembly", {})
        .get("datasetDefinitions", {})
    )
    props = (definitions.get(canonical_alias) or {}).get("properties", ())
    return {p["name"] for p in props if isinstance(p, dict) and isinstance(p.get("name"), str)}


def _resolve_validated_ref(
    catalog_name,
    dataset_ref,
    field_name,
    catalogs,
    index,
    known_catalogs,
    label,
    *,
    require_indexed=False,
):
    """Fail-closed validation of a {catalog, dataset[, field]} reference against registered catalogs."""
    _require(catalog_name in known_catalogs, f"Unknown catalog '{catalog_name}' in {label}")
    if catalog_name not in catalogs:
        # Allowed only when resolving a partial peer subset (e.g., indexed_join for one link).
        return None
    resolved = index.get((catalog_name, dataset_ref))
    if resolved is not None:
        node, grants = resolved
        canonical_alias = node["alias"]
        if field_name is not None:
            valid_fields = set(grants) if require_indexed else (set(grants) | _dataset_property_names(catalogs[catalog_name], canonical_alias))
            _require(
                field_name in valid_fields,
                f"Unknown field '{field_name}' on {catalog_name}.{canonical_alias} in {label}",
            )
        return (catalog_name, canonical_alias, field_name) if field_name is not None else (catalog_name, canonical_alias)

    _require(not require_indexed, f"Dataset '{dataset_ref}' in catalog '{catalog_name}' is not an indexed public dataset in {label}")
    matched_ds = next(
        (
            ds
            for ds in catalogs[catalog_name].get("datasets", ())
            if isinstance(ds, dict) and (ds.get("alias") == dataset_ref or ds.get("id") == dataset_ref)
        ),
        None,
    )
    _require(matched_ds is not None, f"Unknown dataset '{dataset_ref}' in catalog '{catalog_name}' in {label}")
    canonical_alias = matched_ds["alias"]
    if field_name is not None:
        valid_fields = _dataset_property_names(catalogs[catalog_name], canonical_alias)
        _require(
            field_name in valid_fields,
            f"Unknown field '{field_name}' on {catalog_name}.{canonical_alias} in {label}",
        )
        return (catalog_name, canonical_alias, field_name)
    return (catalog_name, canonical_alias)


def _single_column_anchors(catalogs, index):
    """Collect (catalog_name, canonical_dataset_alias, field_name) single-column non-virtual dataset_version PK anchors."""
    anchors = set()
    for catalog_name, catalog in catalogs.items():
        for entry in catalog.get("identities", ()):
            if not isinstance(entry, dict) or entry.get("kind") != "key":
                continue
            scope = entry.get("scope")
            if scope is not None and scope != "dataset_version":
                continue
            fields = entry.get("fields", ())
            if not isinstance(fields, list) or len(fields) != 1:
                continue
            first = fields[0]
            if not isinstance(first, dict) or first.get("virtual"):
                continue
            path = first.get("path", ())
            if not isinstance(path, list) or len(path) != 1:
                continue
            step = path[0]
            if not isinstance(step, dict) or "field" not in step or not isinstance(step["field"], str):
                continue
            dataset_ref = entry.get("dataset")
            if not isinstance(dataset_ref, str):
                continue
            resolved = index.get((catalog_name, dataset_ref))
            if not resolved:
                continue
            node, grants = resolved
            field_name = step["field"]
            if field_name not in grants:
                continue
            anchors.add((catalog_name, node["alias"], field_name))
    return anchors


def _candidate_columns(catalogs, index, allowed_concepts):
    """Collect disclosed top-level scalar identifier concept columns grouped by (concept, logicalType)."""
    candidates = {}
    for catalog_name, catalog in catalogs.items():
        for row in catalog.get("concepts", ()):
            if not isinstance(row, dict) or row.get("conceptKind") != "identifier":
                continue
            concept = row.get("concept")
            if not isinstance(concept, str) or not concept or concept != concept.strip():
                continue
            if allowed_concepts is not None and concept not in allowed_concepts:
                continue
            for field in row.get("fields", ()):
                if not isinstance(field, dict) or "catalog" in field:
                    continue
                dataset_ref = field.get("dataset")
                if not isinstance(dataset_ref, str):
                    continue
                resolved = index.get((catalog_name, dataset_ref))
                if not resolved:
                    continue
                node, grants = resolved
                path = field.get("path", ())
                if not isinstance(path, list) or len(path) != 1:
                    continue
                step = path[0]
                if not isinstance(step, dict) or "field" not in step or not isinstance(step["field"], str):
                    continue
                col = step["field"]
                if col not in grants:
                    continue
                logical_type = grants[col]
                by_catalog = candidates.setdefault((concept, logical_type), {})
                by_catalog.setdefault(catalog_name, set()).add((catalog_name, node["alias"], col))
    return candidates


def _existing_endpoint_pairs(nodes, edges):
    """Unordered endpoint pairs already connected by ANY cross-catalog single-field edge (with or without when)."""
    pairs = set()
    for edge in edges:
        src, tgt = edge["source"], edge["target"]
        if len(src["fields"]) != 1 or len(tgt["fields"]) != 1:
            continue
        src_node, tgt_node = nodes[src["node"]], nodes[tgt["node"]]
        if src_node["catalogId"] == tgt_node["catalogId"]:
            continue
        ep_a = (src_node["catalogId"], src_node["alias"], src["fields"][0])
        ep_b = (tgt_node["catalogId"], tgt_node["alias"], tgt["fields"][0])
        pairs.add(tuple(sorted((ep_a, ep_b))))
    return pairs


def derived_edge_id(concept: str, left: tuple[str, str, str], right: tuple[str, str, str]) -> str:
    """Compute deterministic URN for a canonicalized derived cross-catalog edge."""
    payload = {"concept": concept, "source": list(left), "target": list(right)}
    digest = sha256(json_dumps(payload, compact=True).encode("utf-8")).hexdigest()[:16]
    return f"urn:ddk:federation:derived:{digest}"


def derive_cross_catalog_joins(
    catalogs: dict[str, Any],
    index: Mapping[Any, Any],
    existing_nodes: list[dict[str, Any]],
    existing_edges: list[dict[str, Any]],
    profile: dict[str, Any],
) -> list[tuple[Any, ...]]:
    """Derive opt-in anchor-bridged cross-catalog joins with strict precedence and opt-outs."""
    (
        derive,
        allowed_concepts,
        raw_anchor_datasets,
        raw_anchor_fields,
        excluded_strings,
        raw_excluded_datasets,
        raw_excluded_fields,
        raw_excluded_pairs,
    ) = parse_derivation_config(profile)

    known_catalogs = set(catalogs) | set(profile.get("catalogs", ()))

    # Validate explicit endpoint references fail-closed even when deriveJoins is False.
    allowed_anchor_datasets = None
    allowed_anchor_fields = None
    if raw_anchor_datasets is not None:
        allowed_anchor_datasets = set()
        allowed_anchor_fields = set()
        for c, d in raw_anchor_datasets:
            ref = _resolve_validated_ref(c, d, None, catalogs, index, known_catalogs, "derivedAnchors", require_indexed=True)
            if ref is not None:
                allowed_anchor_datasets.add(ref)
        for c, d, f in raw_anchor_fields:
            ref = _resolve_validated_ref(c, d, f, catalogs, index, known_catalogs, "derivedAnchors", require_indexed=True)
            if ref is not None:
                allowed_anchor_fields.add(ref)

    excluded_datasets = set()
    for c, d in raw_excluded_datasets:
        ref = _resolve_validated_ref(c, d, None, catalogs, index, known_catalogs, "excludeDerived")
        if ref is not None:
            excluded_datasets.add(ref)

    excluded_fields = set()
    for c, d, f in raw_excluded_fields:
        ref = _resolve_validated_ref(c, d, f, catalogs, index, known_catalogs, "excludeDerived")
        if ref is not None:
            excluded_fields.add(ref)

    excluded_pairs = set()
    for (sc, sd, sf), (tc, td, tf) in raw_excluded_pairs:
        sref = _resolve_validated_ref(sc, sd, sf, catalogs, index, known_catalogs, "excludeDerived pair source")
        tref = _resolve_validated_ref(tc, td, tf, catalogs, index, known_catalogs, "excludeDerived pair target")
        if sref is not None and tref is not None:
            excluded_pairs.add(tuple(sorted((sref, tref))))

    if not derive:
        return []

    anchors = _single_column_anchors(catalogs, index)
    if allowed_anchor_datasets is not None:
        anchors = {
            ep
            for ep in anchors
            if (ep[0], ep[1]) in allowed_anchor_datasets or ep in allowed_anchor_fields
        }

    candidates = _candidate_columns(catalogs, index, allowed_concepts)
    suppressed_pairs = _existing_endpoint_pairs(existing_nodes, existing_edges) | excluded_pairs

    derived = []
    for (concept, _logical_type) in sorted(candidates):
        if concept in excluded_strings:
            continue
        by_catalog = candidates[(concept, _logical_type)]
        catalog_names = sorted(by_catalog)
        for i, c1 in enumerate(catalog_names):
            all1 = sorted(by_catalog[c1])
            a1 = [ep for ep in all1 if ep in anchors]
            for c2 in catalog_names[i + 1:]:
                all2 = sorted(by_catalog[c2])
                a2 = [ep for ep in all2 if ep in anchors]
                if a1 and a2:
                    left_side, right_side = a1, a2
                elif a1:
                    left_side, right_side = a1, all2
                elif a2:
                    left_side, right_side = all1, a2
                else:
                    continue
                for ep1 in left_side:
                    for ep2 in right_side:
                        left, right = sorted((ep1, ep2))
                        pair = (left, right)
                        if pair in suppressed_pairs:
                            continue
                        edge_id = derived_edge_id(concept, left, right)
                        if edge_id in excluded_strings:
                            # Never allow another concept on the same column pair to resurrect an excluded edge.
                            suppressed_pairs.add(pair)
                            continue
                        if (
                            (left[0], left[1]) in excluded_datasets
                            or (right[0], right[1]) in excluded_datasets
                            or left in excluded_fields
                            or right in excluded_fields
                        ):
                            continue
                        suppressed_pairs.add(pair)
                        derived.append((edge_id, concept, left, right))
    return derived
