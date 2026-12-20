"""Opt-in cross-catalog join derivation from declared identifier concepts and single-column primary keys."""

from hashlib import sha256

from .documents import json_dumps


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def parse_derivation_config(profile):
    """Validate opt-in join derivation settings on a federation profile."""
    derive = profile.get("deriveJoins", False)
    _require(type(derive) is bool, "deriveJoins must be a boolean")

    allowed_concepts = None
    if "derivedConcepts" in profile:
        raw_concepts = profile["derivedConcepts"]
        _require(
            isinstance(raw_concepts, list)
            and all(isinstance(c, str) and bool(c.strip()) for c in raw_concepts),
            "derivedConcepts must be a list of non-empty concept IRI strings",
        )
        allowed_concepts = set(raw_concepts)

    excluded_strings = set()
    excluded_datasets = set()
    excluded_fields = set()
    if "excludeDerived" in profile:
        raw_excludes = profile["excludeDerived"]
        _require(isinstance(raw_excludes, list), "excludeDerived must be a list")
        for item in raw_excludes:
            if isinstance(item, str):
                _require(bool(item.strip()), "excludeDerived string entries must be non-empty")
                excluded_strings.add(item)
            elif isinstance(item, dict):
                keys = set(item)
                _require(
                    keys in ({"catalog", "dataset"}, {"catalog", "dataset", "field"}),
                    "excludeDerived object must have keys {catalog, dataset} or {catalog, dataset, field}",
                )
                _require(
                    all(isinstance(v, str) and bool(v.strip()) for v in item.values()),
                    "excludeDerived object values must be non-empty strings",
                )
                if "field" in item:
                    excluded_fields.add((item["catalog"], item["dataset"], item["field"]))
                else:
                    excluded_datasets.add((item["catalog"], item["dataset"]))
            else:
                _require(False, "excludeDerived entries must be non-empty strings or endpoint objects")

    return derive, allowed_concepts, excluded_strings, excluded_datasets, excluded_fields


def _single_column_anchors(catalogs, index):
    """Collect (catalog_name, canonical_dataset_alias, field_name) single-column primary key anchors."""
    anchors = set()
    for catalog_name, catalog in catalogs.items():
        for entry in catalog.get("identities", ()):
            if not isinstance(entry, dict) or entry.get("kind") != "key":
                continue
            fields = entry.get("fields", ())
            if not isinstance(fields, list) or len(fields) != 1:
                continue
            first = fields[0]
            if not isinstance(first, dict):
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
            if not isinstance(concept, str) or not concept.strip():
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


def _existing_unconditional_pairs(nodes, edges):
    """Unordered endpoint pairs already connected by cross-catalog single-field edges with no when clause."""
    pairs = set()
    for edge in edges:
        src, tgt = edge["source"], edge["target"]
        if "when" in src or "when" in tgt:
            continue
        if len(src["fields"]) != 1 or len(tgt["fields"]) != 1:
            continue
        src_node, tgt_node = nodes[src["node"]], nodes[tgt["node"]]
        if src_node["catalogId"] == tgt_node["catalogId"]:
            continue
        ep_a = (src_node["catalogId"], src_node["alias"], src["fields"][0])
        ep_b = (tgt_node["catalogId"], tgt_node["alias"], tgt["fields"][0])
        pairs.add(tuple(sorted((ep_a, ep_b))))
    return pairs


def derived_edge_id(concept, left, right):
    """Compute deterministic URN for a canonicalized derived cross-catalog edge."""
    payload = {"concept": concept, "source": list(left), "target": list(right)}
    digest = sha256(json_dumps(payload, compact=True).encode("utf-8")).hexdigest()[:16]
    return f"urn:ddk:federation:derived:{digest}"


def derive_cross_catalog_joins(catalogs, index, existing_nodes, existing_edges, profile):
    """Derive opt-in anchor-bridged cross-catalog joins with strict precedence and opt-outs."""
    derive, allowed_concepts, excluded_strings, raw_excluded_datasets, raw_excluded_fields = (
        parse_derivation_config(profile)
    )
    if not derive:
        return []

    def canonical_dataset(catalog_name, dataset_ref):
        resolved = index.get((catalog_name, dataset_ref))
        return resolved[0]["alias"] if resolved else dataset_ref

    excluded_datasets = {(c, canonical_dataset(c, d)) for c, d in raw_excluded_datasets}
    excluded_fields = {(c, canonical_dataset(c, d), f) for c, d, f in raw_excluded_fields}

    anchors = _single_column_anchors(catalogs, index)
    candidates = _candidate_columns(catalogs, index, allowed_concepts)
    suppressed_pairs = _existing_unconditional_pairs(existing_nodes, existing_edges)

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
