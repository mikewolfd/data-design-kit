"""Resolve published members into a checked, reproducible federation candidate."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from hashlib import sha256
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from typing import Any, TYPE_CHECKING
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, build_opener

from .catalog_access import _norm_etag
from .catalog_delivery import OUTPUT_SET
from .catalog_review import review_shared_titles
from .documents import CodedError, DocumentError, ResourceLimit, parse_json, read_json
from .federation import _bytes, _https, _require, build_federation, write_federation
from .federation_picks import pick_name
from .federation_publish import _key, _publish_files, _verify
from .publication import ExpectedPointer, POINTER_SCHEMA_VERSION, _NoRedirectHttpHandler, _safe_rel_path

if TYPE_CHECKING:
    from .indexed_view import PublicFiles
    from .platform import ObjectStoragePort


def read_public(url: str, limit: int = 64 << 20) -> bytes:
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


def _parse_https_origin(value, label="origin"):
    _require(isinstance(value, str), f"Expected an HTTPS origin string for {label}")
    _https(value)
    parsed = urlsplit(value)
    _require(
        parsed.scheme == "https"
        and bool(parsed.hostname)
        and parsed.path == ""
        and not parsed.query
        and not parsed.fragment
        and "@" not in parsed.netloc
        and not parsed.netloc.endswith(":"),
        f"Expected an HTTPS origin (https://<host>[:port]) for {label}: {value!r}",
    )
    host = parsed.hostname.lower()
    if ":" in host:
        host = f"[{host}]"
    port = parsed.port
    return f"https://{host}" if port in (None, 443) else f"https://{host}:{port}"


def _url_origin(url):
    _https(url)
    parsed = urlsplit(url)
    host = parsed.hostname.lower()
    if ":" in host:
        host = f"[{host}]"
    port = parsed.port
    return f"https://{host}" if port in (None, 443) else f"https://{host}:{port}"


def load_published_profile(
    federation_url: str,
    *,
    fetch: Callable[[str], bytes] = read_public,
    allowed_origins: Iterable[str] | None = None,
    fallback_profile: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Load and verify the reviewed declarative federation profile from a published release."""
    try:
        profile, _, _, _ = _load_published_profile_state(
            federation_url,
            fetch=fetch,
            allowed_origins=allowed_origins,
            fallback_profile=fallback_profile,
        )
        return profile
    except (KeyError, TypeError, AttributeError, IndexError) as exc:
        raise CodedError("CATALOG-FEDERATION", f"Invalid published federation profile: {exc}") from exc


def _load_published_profile_state(federation_url, *, fetch=read_public, allowed_origins=None, fallback_profile=None):
    allowed = None
    if allowed_origins is not None:
        _require(
            not isinstance(allowed_origins, (str, bytes, bytearray, Mapping))
            and isinstance(allowed_origins, Iterable),
            "allowed_origins must be a non-empty collection of HTTPS origins, not a string or bytes",
        )
        raw_origins = list(allowed_origins)
        _require(bool(raw_origins), "allowed_origins must be a non-empty collection of HTTPS origins")
        allowed = {_parse_https_origin(item, "allowed_origins") for item in raw_origins}

    _https(federation_url)
    _require(
        federation_url.endswith("/current.json"),
        f"Expected a federation pointer URL ending in /current.json: {federation_url}",
    )
    base = federation_url.removesuffix("current.json")
    if allowed is not None:
        base_origin = _url_origin(base)
        _require(base_origin in allowed, f"Federation origin not in allowed_origins: {base_origin}")

    prior = fetch(federation_url)
    previous, old_graph = _previous(base, prior, fetch)
    prev_catalogs = previous["catalogs"]
    _require(isinstance(prev_catalogs, dict) and bool(prev_catalogs), "Invalid predecessor catalogs")

    if "profile" in previous:
        prof_ref = previous["profile"]
        _require(isinstance(prof_ref, dict), "Invalid predecessor profile pin")
        digest = prof_ref.get("sha256")
        _require(
            isinstance(digest, str)
            and bool(re.fullmatch("[0-9a-f]{64}", digest))
            and type(prof_ref.get("size")) is int
            and prof_ref["size"] > 0
            and prof_ref.get("url") == base + f"objects/{digest}/profile.json",
            "Invalid predecessor profile pin",
        )
        profile = parse_json(_pinned(fetch, prof_ref["url"], prof_ref))
        _require(isinstance(profile, dict), "Invalid published federation profile")
        _require(profile.get("id") == base, "Published federation profile id mismatch")
        _require(
            isinstance(profile.get("title"), str) and bool(profile["title"]),
            "Invalid published federation profile title",
        )
        specs = profile.get("catalogs")
        _require(isinstance(specs, dict) and bool(specs), "Invalid published federation profile catalogs")
        for name, member in prev_catalogs.items():
            spec = specs.get(name)
            _require(
                isinstance(spec, dict)
                and set(spec) == {"id", "title", "current"}
                and isinstance(spec["title"], str)
                and all(spec[k] == member[k] for k in ("id", "current")),
                f"Removed or redirected registration {name}",
            )
            _require(_https(spec["current"]).endswith("/current.json"), f"Invalid catalog pointer URL for {name}")
        _require(
            set(specs) == set(prev_catalogs),
            f"Published profile catalog set differs from release: {sorted(set(specs) ^ set(prev_catalogs))}",
        )
    else:
        _require(
            fallback_profile is not None,
            "Published federation release lacks a pinned profile; supply fallback_profile or --profile",
        )
        _require(isinstance(fallback_profile, dict), "Invalid fallback_profile")
        _require(fallback_profile.get("id") == base, "Fallback federation profile id mismatch")
        specs = fallback_profile.get("catalogs")
        _require(isinstance(specs, dict) and bool(specs), "Invalid fallback_profile catalogs")
        for name, member in prev_catalogs.items():
            spec = specs.get(name)
            _require(
                isinstance(spec, dict)
                and all(spec.get(k) == member.get(k) for k in ("id", "current")),
                f"Removed or redirected registration {name}",
            )
        for name, spec in specs.items():
            _require(
                isinstance(spec, dict)
                and isinstance(spec.get("current"), str)
                and _https(spec["current"]).endswith("/current.json"),
                f"Invalid catalog pointer URL for {name}",
            )
        profile = fallback_profile

    if "parquetOrigins" in profile:
        parquet_origins = profile["parquetOrigins"]
        _require(isinstance(parquet_origins, list), "parquetOrigins must be a list of HTTPS URLs")
        for url in parquet_origins:
            pq_origin = _url_origin(url)
            if allowed is not None:
                _require(pq_origin in allowed, f"Parquet origin not in allowed_origins: {pq_origin}")

    if allowed is not None:
        for name, spec in profile["catalogs"].items():
            cat_origin = _url_origin(spec["current"])
            _require(cat_origin in allowed, f"Catalog {name} origin not in allowed_origins: {cat_origin}")

    return profile, prior, previous, old_graph


def _load_prior_checks(prior_checks):
    if prior_checks is None:
        return None
    if isinstance(prior_checks, (str, Path)):
        path = Path(prior_checks)
        if path.is_dir():
            path = path / "checks.json"
        _require(path.is_file(), f"Prior checks file not found: {path}")
        try:
            loaded = read_json(path).value
        except (OSError, DocumentError, ResourceLimit) as exc:
            raise CodedError("CATALOG-FEDERATION", f"Invalid prior checks file {path}: {exc}") from exc
        _require(isinstance(loaded, Mapping), "Invalid prior checks document")
        return loaded
    _require(isinstance(prior_checks, Mapping), "prior_checks must be a mapping or path to checks.json")
    return prior_checks


def refresh_published_federation(
    federation_url: str,
    output: Path | str,
    *,
    fetch: Callable[[str], bytes] = read_public,
    storage: ObjectStoragePort | None = None,
    public_files: PublicFiles | None = None,
    allowed_origins: Iterable[str] | None = None,
    fallback_profile: dict[str, Any] | None = None,
    allow_removed_joins: set[str] | None = None,
    prior_checks: dict[str, Any] | Path | str | None = None,
) -> dict[str, Any]:
    """Discover the reviewed profile from a published federation release and refresh it."""
    try:
        loaded_prior_checks = _load_prior_checks(prior_checks)
        profile, prior, previous, old_graph = _load_published_profile_state(
            federation_url,
            fetch=fetch,
            allowed_origins=allowed_origins,
            fallback_profile=fallback_profile,
        )
        return _refresh(
            profile,
            output,
            fetch,
            storage,
            public_files,
            allow_removed_joins,
            predecessor=(prior, previous, old_graph),
            drop_missing_offers=True,
            prior_checks=loaded_prior_checks,
        )
    except (KeyError, TypeError, AttributeError, IndexError) as exc:
        raise CodedError("CATALOG-FEDERATION", f"Invalid federation input: {exc}") from exc


def refresh_federation(
    profile: dict[str, Any],
    output: Path | str,
    *,
    fetch: Callable[[str], bytes] = read_public,
    storage: ObjectStoragePort | None = None,
    public_files: PublicFiles | None = None,
    allow_removed_joins: set[str] | None = None,
    prior_checks: dict[str, Any] | Path | str | None = None,
    drop_missing_offers: bool = False,
) -> dict[str, Any]:
    """Dry run unless an explicit storage adapter is supplied. Only refresh an existing selection."""
    try:
        _require(isinstance(drop_missing_offers, bool), "drop_missing_offers must be a boolean")
        loaded_prior_checks = _load_prior_checks(prior_checks)
        return _refresh(profile, output, fetch, storage, public_files, allow_removed_joins,
                        prior_checks=loaded_prior_checks, drop_missing_offers=drop_missing_offers)
    except (KeyError, TypeError, AttributeError, IndexError) as exc:
        raise CodedError("CATALOG-FEDERATION", f"Invalid federation input: {exc}") from exc


def _refresh(
    profile,
    output,
    fetch,
    storage,
    public_files,
    allow_removed_joins=None,
    predecessor=None,
    prior_checks=None,
    drop_missing_offers=False,
):
    from .federation_probe import CHECK_VERSION, probe_records, reprobe_live_urls
    from .indexed_view import PublicFiles

    if public_files is None:
        public_files = PublicFiles()

    _require(not Path(output).exists(), "Choose a new federation output directory")
    base = _https(profile["id"])
    current = base + "current.json"
    if predecessor is None:
        prior = fetch(current)
        previous, old_graph = _previous(base, prior, fetch)
    else:
        prior, previous, old_graph = predecessor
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

    def _check_fresh(*, allow_live_retry: bool) -> dict[str, str]:
        for name, spec in specs.items():
            _require(fetch(spec["current"]) == inputs[name], f"Member selection changed for {name}")
        _require(fetch(current) == prior, "Federation changed during refresh")
        changed_etags: dict[str, str] = {}
        for url, observation in (records or {}).get("liveObservations", {}).items():
            observed_etag = public_files.head(url)["etag"]
            if observed_etag != observation["etag"]:
                if not allow_live_retry or _norm_etag(observed_etag) is None:
                    raise CodedError("CATALOG-FEDERATION", f"Live file changed for {url}")
                changed_etags[url] = observed_etag
        return changed_etags

    def recheck():
        _check_fresh(allow_live_retry=False)

    with TemporaryDirectory() as temp:
        peers = {name: Path(temp) / str(i) for i, name in enumerate(specs)}
        resolved = {name: _resolve(spec, inputs[name], peers[name], fetch) for name, spec in specs.items()}
        pinned = {**profile, "catalogs": resolved}
        files = build_federation(pinned, peers, drop_missing_offers=drop_missing_offers)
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
                has_live_external = any(n.get("sourceMode") == "live_external" for n in graph["nodes"])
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
                        skip_excludes = _pair_exclusions_for(extra_derived, graph)
                        skip_files = build_federation(
                            pinned,
                            peers,
                            derivation_candidate_sha256=cand_sha,
                            extra_exclude_derived=skip_excludes,
                            drop_missing_offers=drop_missing_offers,
                        )
                        if skip_files["current.json"] == prior:
                            files = skip_files
                            candidate = parse_json(files["current.json"])
                            graph = parse_json(next(v for k, v in files.items() if k.endswith("/record-graph.json")))
                            joins = _joins(graph)
                            unchanged = True

        prior_release_id = parse_json(prior)["release_id"]
        initial_files = files
        initial_candidate = candidate
        initial_graph = graph
        initial_joins = joins
        initial_derived = {e["id"] for e in initial_graph["edges"] if e.get("origin") == "derived"}
        records = (
            None
            if unchanged
            else probe_records(
                initial_graph,
                profile,
                public_files,
                prior_checks=prior_checks,
                old_graph=old_graph,
                prior_release_id=prior_release_id,
                federation_id=base,
            )
        )

        def finalize_candidate(current_records):
            cur_files = initial_files
            cur_candidate = initial_candidate
            cur_graph = initial_graph
            cur_joins = initial_joins
            cur_unchanged = prior == cur_files["current.json"]
            if current_records and current_records.get("droppedDerived"):
                edges_by_id = {e["id"]: e for e in initial_graph["edges"]}
                dropped_edges = [
                    edges_by_id[iri]
                    for iri in sorted(current_records["droppedDerived"])
                    if iri in edges_by_id
                ]
                dropped_excludes = _pair_exclusions_for(dropped_edges, initial_graph)
                cur_files = build_federation(
                    pinned,
                    peers,
                    derivation_candidate_sha256=cand_sha,
                    extra_exclude_derived=dropped_excludes,
                    drop_missing_offers=drop_missing_offers,
                )
                cur_candidate = parse_json(cur_files["current.json"])
                cur_graph = parse_json(next(v for k, v in cur_files.items() if k.endswith("/record-graph.json")))
                cur_joins = _joins(cur_graph)
                cur_unchanged = prior == cur_files["current.json"]

            if current_records is not None:
                probed_links = set(current_records["links"])
                final_nodes = cur_graph["nodes"]
                final_derived = {e["id"] for e in cur_graph["edges"] if e.get("origin") == "derived"}
                expected_derived = initial_derived - set(current_records.get("droppedDerived", ()))
                _require(
                    final_derived == expected_derived,
                    f"Final derived edge set diverged from probed set: {sorted(final_derived ^ expected_derived)}",
                )
                final_checked = {
                    e["id"]
                    for e in cur_graph["edges"]
                    if e["origin"] in ("federation", "derived")
                    or final_nodes[e["source"]["node"]]["catalogId"] != final_nodes[e["target"]["node"]]["catalogId"]
                }
                _require(
                    final_checked <= probed_links,
                    f"Unprobed cross-catalog or federation edges present after rebuild: {sorted(final_checked - probed_links)}",
                )

            # Complete monotonicity check against the final graph (including derived edges).
            removed = [k for k in old_joins if k not in cur_joins]
            modified = [k for k, v in old_joins.items() if k in cur_joins and cur_joins[k] != v]
            unexpected_removed = [k for k in removed if k not in allowed]
            _require(not unexpected_removed and not modified,
                     f"Removed or changed joins need review: {unexpected_removed + modified}")
            _require(allowed <= set(removed),
                     f"allow_removed_joins includes joins that were not removed: {sorted(allowed - set(removed))}")
            shown = parse_json(cur_files[cur_candidate["federation"]["url"].removeprefix(base)])
            left_out = [f"{kind}: {pick_name(pick)}"
                        for kind, chosen in profile.get("picks", {}).items()
                        if isinstance(chosen, list)
                        for pick in chosen if pick not in shown["picks"][kind]]
            left_out += [
                f"{field}: {offer.get('id') or offer['catalog']}"
                for field in ("combinedViews", "feeds", "rowSearch", "exactKeyIndex", "graphIndex", "browserGraph")
                for offer in profile.get(field, ()) if offer not in shown.get(field, ())
            ]
            cur_receipt = {
                "checkVersion": CHECK_VERSION,
                "federationId": base,
                "prior": prior_release_id,
                "release": cur_candidate["release_id"],
                "members": {
                    k: {
                        "pointerSha256": sha256(v).hexdigest(),
                        "lockSha256": resolved[k]["lockSha256"],
                        "release": parse_json(v)["release_id"],
                    }
                    for k, v in inputs.items()
                },
                "joins": len(cur_joins),
                "reusedCount": current_records["reusedCount"] if current_records is not None else 0,
                "probedCount": current_records["probedCount"] if current_records is not None else 0,
                "records": current_records,
                **({"removedJoins": sorted(removed)} if removed else {}),
                **({"leftOut": left_out} if left_out else {}),
                "status": "unchanged" if cur_unchanged else "checked",
            }
            return cur_files, cur_graph, cur_unchanged, cur_receipt

        changed_etags = _check_fresh(allow_live_retry=True)
        if changed_etags:
            records = reprobe_live_urls(initial_graph, profile, public_files, records, changed_etags)
        files, graph, unchanged, receipt = finalize_candidate(records)
        if changed_etags:
            recheck()
        review_shared_titles(((f"{node['catalogId']}/{node['alias']}", node["datasetTitle"])
                              for node in graph["nodes"]), base)
        write_federation({**files, "resolved.json": _bytes(pinned), "checks.json": _bytes(receipt)}, output)
        if storage is not None and not unchanged:
            _publish_files(base, files, storage=storage, expected_pointer=expected,
                           read_public=fetch, before_select=recheck)
            receipt["status"] = "published"
        return receipt
