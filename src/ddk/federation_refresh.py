"""Resolve published members into a checked, reproducible federation candidate."""

from collections.abc import Iterable, Mapping
from hashlib import sha256
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from urllib.parse import urljoin
from urllib.request import Request, build_opener

from .catalog_delivery import OUTPUT_SET
from .documents import parse_json
from .federation import _bytes, _https, _require, build_federation, write_federation
from .federation_publish import _key, _publish_files, _verify
from .publication import ExpectedPointer, POINTER_SCHEMA_VERSION, _NoRedirectHttpHandler, _safe_rel_path


def read_public(url, limit=64 << 20):
    """Read anonymous HTTPS bytes without permitting a redirect or an unbounded response."""
    request = Request(_https(url), headers={"User-Agent": "DDK-Federation/1.0", "Accept-Encoding": "identity"})
    with build_opener(_NoRedirectHttpHandler()).open(request, timeout=60) as response:
        body = response.read(limit + 1)
        _require(response.status == 200 and len(body) <= limit, f"Invalid or oversized response for {url}")
        return body


def _pinned(fetch, url, ref, limit=64 << 20):
    _require(type(ref["size"]) is int and 0 < ref["size"] <= limit, f"Invalid artifact size for {url}")
    raw = fetch(url)
    _require(len(raw) == ref["size"], f"Size mismatch for {url}")
    return _verify(raw, ref["sha256"])


def _resolve(spec, raw, directory, fetch):
    current = _https(spec["current"])
    pointer = parse_json(raw)
    release = pointer["release_id"]
    _require(current.endswith("/current.json") and pointer["schema_version"] == POINTER_SCHEMA_VERSION
             and re.fullmatch("[0-9a-f]{64}", release), f"Invalid member pointer at {current}")
    base = urljoin(current, f"releases/{release}/catalog/")
    ref = pointer["release_manifest"]
    url = base + "release.manifest.json"
    _require(ref["remote_key"] == _key(url), f"Release manifest escaped {base}")
    manifest = parse_json(_pinned(fetch, url, ref))
    _require(all(manifest[k] == pointer[k] for k in ("schema_version", "release_id", "dataset", "epoch")),
             f"Release manifest mismatch for {current}")
    entries = manifest["catalog_artifacts"]
    artifacts = {a["name"]: a for a in entries}
    _require(len(entries) == len(artifacts), "Duplicate release artifact")
    remaining = 128 << 20

    def stage(name, digest, limit):
        nonlocal remaining
        url = base + _safe_rel_path(name)
        item = artifacts.get(name)
        _require(item and item["remote_key"] == _key(url) and item["sha256"] == digest,
                 f"Artifact disagrees with lock or release path for {url}")
        data = _pinned(fetch, url, item, min(remaining, limit))
        remaining -= len(data)
        path = directory / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as f:
            f.write(data)
        return data

    digest = artifacts["catalog.lock.json"]["sha256"]
    lock = parse_json(stage("catalog.lock.json", digest, 2 << 20))
    inventory = lock["extensions"][OUTPUT_SET]
    _require(len(inventory) <= 4096, "Oversized lock inventory")
    for row in inventory:
        stage(row["path"], row["sha256"], 64 << 20)
    return {**spec, "url": base + "catalog.ddk.json", "lockSha256": digest}


def _previous(base, raw, fetch):
    pointer = parse_json(raw)
    ref = pointer["federation"]
    digest = ref["sha256"]
    _require(pointer["schema_version"] == "ddk-federation-pointer-v1" and pointer["id"] == base
             and pointer["release_id"] == digest and re.fullmatch("[0-9a-f]{64}", digest)
             and ref["url"] == base + f"releases/{digest}/federation.json", "Invalid federation predecessor")
    manifest = parse_json(_pinned(fetch, ref["url"], ref))
    graph = manifest["graph"]
    _require(manifest["schema_version"] == "ddk-federation-v1" and manifest["@id"] == base
             and re.fullmatch("[0-9a-f]{64}", graph["sha256"])
             and graph["url"] == base + f"objects/{graph['sha256']}/record-graph.json",
             "Invalid predecessor graph pin")
    return manifest, parse_json(_pinned(fetch, graph["url"], graph))


def _joins(graph):
    def endpoint(side):
        node = graph["nodes"][side["node"]]
        return {**side, "node": (node["catalogId"], node["alias"])}
    return {e["id"]: (endpoint(e["source"]), endpoint(e["target"]), e["nulls"]) for e in graph["edges"]}


def refresh_federation(profile, output, *, fetch=read_public, storage=None, public_files=None,
                       allow_removed_joins: set[str] | None = None):
    """Dry run unless an explicit storage adapter is supplied. Only refresh an existing selection."""
    try:
        return _refresh(profile, output, fetch, storage, public_files, allow_removed_joins)
    except (KeyError, TypeError, AttributeError, IndexError) as exc:
        raise ValueError(f"Invalid federation input: {exc}") from exc


def _refresh(profile, output, fetch, storage, public_files, allow_removed_joins=None):
    from .federation_probe import probe_records
    from .indexed_view import PublicFiles

    if public_files is None:
        public_files = PublicFiles()

    _require(not Path(output).exists(), "Choose a new federation output directory")
    base = _https(profile["id"])
    current = base + "current.json"
    prior = fetch(current)
    previous, old_graph = _previous(base, prior, fetch)
    specs = profile["catalogs"]
    for name, member in previous["catalogs"].items():
        _require(name in specs and all(specs[name][k] == member[k] for k in ("id", "current")),
                 f"Removed or redirected registration {name}")
    expected = None
    if storage is not None:
        etag = storage.head_object(_key(current))["etag"]
        _require(storage.get_bytes(_key(current)) == prior, "Storage and public selection differ")
        expected = ExpectedPointer.present(etag, sha256(prior).hexdigest(), len(prior))

    inputs = {k: fetch(_https(v["current"])) for k, v in specs.items()}
    for k in profile.get("requiredDiscovery", []):
        link = parse_json(inputs[k]).get("federation", {})
        _require(link.get("url") == current and link.get("type") == "ddk-federation-pointer-v1",
                 f"Missing federation discovery on {k}")

    def recheck():
        for url, observation in (records or {}).get("liveObservations", {}).items():
            _require(public_files.head(url)["etag"] == observation["etag"], f"Live file changed for {url}")
        for name, spec in specs.items():
            _require(fetch(spec["current"]) == inputs[name], f"Member selection changed for {name}")
        _require(fetch(current) == prior, "Federation changed during refresh")

    with TemporaryDirectory() as temp:
        peers = {name: Path(temp) / str(i) for i, name in enumerate(specs)}
        resolved = {name: _resolve(spec, inputs[name], peers[name], fetch) for name, spec in specs.items()}
        pinned = {**profile, "catalogs": resolved}
        files = build_federation(pinned, peers)
        candidate = parse_json(files["current.json"])
        graph = parse_json(next(v for k, v in files.items() if k.endswith("/record-graph.json")))
        joins = _joins(graph)
        old_joins = _joins(old_graph)
        if allow_removed_joins is not None:
            _require(
                not isinstance(allow_removed_joins, (str, bytes, bytearray, Mapping))
                and isinstance(allow_removed_joins, Iterable),
                "allow_removed_joins must be a collection of join IDs, not a string or bytes",
            )
            allowed_list = list(allow_removed_joins)
            _require(
                all(isinstance(j, str) and bool(j) for j in allowed_list),
                "allow_removed_joins must contain only non-empty string join IDs",
            )
            allowed = set(allowed_list)
        else:
            allowed = set()
        def _pair_exclusions_for(target_edges, source_graph):
            nodes_list = source_graph["nodes"]
            pairs = []
            for edge in sorted(target_edges, key=lambda e: e["id"]):
                src_node = nodes_list[edge["source"]["node"]]
                tgt_node = nodes_list[edge["target"]["node"]]
                pairs.append({
                    "source": {
                        "catalog": src_node["catalogId"],
                        "dataset": src_node["alias"],
                        "field": edge["source"]["fields"][0],
                    },
                    "target": {
                        "catalog": tgt_node["catalogId"],
                        "dataset": tgt_node["alias"],
                        "field": edge["target"]["fields"][0],
                    },
                })
            return pairs

        # Fast-fail monotonicity check on ALL joins already missing/modified before probing.
        # (Probing can only drop additional derived edges, never restore already-missing ones.)
        old_non_derived = {e["id"] for e in old_graph["edges"] if e.get("origin") != "derived"}
        pre_removed = [k for k in old_joins if k not in joins]
        pre_modified = [k for k, v in old_joins.items() if k in joins and joins[k] != v]
        pre_unexpected = [k for k in pre_removed if k not in allowed]
        _require(not pre_unexpected and not pre_modified,
                 f"Removed or changed joins need review: {pre_unexpected + pre_modified}")
        pre_stale = (allowed - set(old_joins)) | ((allowed & old_non_derived) - set(pre_removed))
        _require(not pre_stale,
                 f"allow_removed_joins includes joins that were not removed: {sorted(pre_stale)}")

        unchanged = prior == files["current.json"]
        cand_sha = None
        if profile.get("deriveJoins") is True:
            cand_manifest = parse_json(files[candidate["federation"]["url"].removeprefix(base)])
            cand_derivation = cand_manifest.get("derivation")
            cand_sha = cand_derivation["candidateSha256"] if isinstance(cand_derivation, dict) else None
            if not unchanged:
                same_members = (
                    set(previous["catalogs"]) == set(cand_manifest["catalogs"])
                    and all(
                        all(
                            previous["catalogs"][name].get(k) == cand_manifest["catalogs"][name].get(k)
                            for k in ("id", "url", "lockSha256", "catalogSha256", "releaseId")
                        )
                        for name in previous["catalogs"]
                    )
                )
                has_live_external = any(n.get("access") == "live_external" for n in graph["nodes"])
                if (
                    same_members
                    and not has_live_external
                    and cand_derivation is not None
                    and previous.get("derivation") == cand_derivation
                ):
                    extra_derived = [
                        e for e in graph["edges"] if e.get("origin") == "derived" and e["id"] not in old_joins
                    ]
                    if extra_derived:
                        skip_pinned = {
                            **pinned,
                            "excludeDerived": [
                                *pinned.get("excludeDerived", ()),
                                *_pair_exclusions_for(extra_derived, graph),
                            ],
                        }
                        skip_files = build_federation(skip_pinned, peers, derivation_candidate_sha256=cand_sha)
                        if skip_files["current.json"] == prior:
                            pinned = skip_pinned
                            files = skip_files
                            candidate = parse_json(files["current.json"])
                            graph = parse_json(next(v for k, v in files.items() if k.endswith("/record-graph.json")))
                            joins = _joins(graph)
                            unchanged = True

        initial_derived = {e["id"] for e in graph["edges"] if e.get("origin") == "derived"}
        records = None if unchanged else probe_records(graph, profile, public_files)
        if records and records.get("droppedDerived"):
            edges_by_id = {e["id"]: e for e in graph["edges"]}
            dropped_edges = [edges_by_id[iri] for iri in sorted(records["droppedDerived"]) if iri in edges_by_id]
            pinned = {
                **pinned,
                "excludeDerived": [*pinned.get("excludeDerived", ()), *_pair_exclusions_for(dropped_edges, graph)],
            }
            files = build_federation(pinned, peers, derivation_candidate_sha256=cand_sha)
            candidate = parse_json(files["current.json"])
            graph = parse_json(next(v for k, v in files.items() if k.endswith("/record-graph.json")))
            joins = _joins(graph)
            unchanged = prior == files["current.json"]

        if records is not None:
            probed_links = set(records["links"])
            final_nodes = graph["nodes"]
            final_derived = {e["id"] for e in graph["edges"] if e.get("origin") == "derived"}
            expected_derived = initial_derived - set(records.get("droppedDerived", ()))
            _require(
                final_derived == expected_derived,
                f"Final derived edge set diverged from probed set: {sorted(final_derived ^ expected_derived)}",
            )
            final_checked = {
                e["id"]
                for e in graph["edges"]
                if e["origin"] in ("federation", "derived")
                or final_nodes[e["source"]["node"]]["catalogId"] != final_nodes[e["target"]["node"]]["catalogId"]
            }
            _require(
                final_checked <= probed_links,
                f"Unprobed cross-catalog or federation edges present after rebuild: {sorted(final_checked - probed_links)}",
            )

        # Complete monotonicity check against the final graph (including derived edges).
        removed = [k for k in old_joins if k not in joins]
        modified = [k for k, v in old_joins.items() if k in joins and joins[k] != v]
        unexpected_removed = [k for k in removed if k not in allowed]
        _require(not unexpected_removed and not modified,
                 f"Removed or changed joins need review: {unexpected_removed + modified}")
        _require(allowed <= set(removed),
                 f"allow_removed_joins includes joins that were not removed: {sorted(allowed - set(removed))}")
        receipt = {"prior": parse_json(prior)["release_id"], "release": candidate["release_id"],
                   "members": {k: {"pointerSha256": sha256(v).hexdigest(), "lockSha256": resolved[k]["lockSha256"],
                                   "release": parse_json(v)["release_id"]} for k, v in inputs.items()},
                   "joins": len(joins), "records": records,
                   **({"removedJoins": sorted(removed)} if removed else {}),
                   "status": "unchanged" if unchanged else "checked"}
        recheck()
        write_federation({**files, "resolved.json": _bytes(pinned), "checks.json": _bytes(receipt)}, output)
        if storage is not None and not unchanged:
            _publish_files(base, files, storage=storage, expected_pointer=expected,
                           read_public=fetch, before_select=recheck)
            receipt["status"] = "published"
        return receipt
