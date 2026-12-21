---
id: ddk-nx4s
status: closed
deps: []
links: [ddk-o804, ddk-27mc, ddk-62fv, ddk-sqes, ddk-er7g, ddk-nsjq]
created: 2026-12-20T14:22:36Z
type: feature
priority: 2
assignee: mikewolfd
tags: [publication, integrity, r2]
---
# Upstream local-preflight and multipart R2 If-Match remote verifier for publish-external

External catalog producers publishing Parquet tables to R2/S3 via publish-external currently have to write their own local-vs-public integrity verifier (~350 lines in eavs_clc companions/ddk_descriptor.py). Upstreaming a reusable verifier into data-design-kit prevents sibling catalogs (spicy-regs, spicycongress, spicyentities) from duplicating HTTP retry, ETag, and preflight logic.

## Design

Expose a reusable external-descriptor verification helper in src/ddk/publication.py (or companion module) supporting: (1) complete local preflight before any HTTP I/O (manifest, contract, and lineage SHA-256, Parquet metadata row_count, Hive partition labels, 1-to-1 manifest/project dataset correspondence, duplicate path rejection, and consistent partition_keys); (2) explicit User-Agent, Accept-Encoding: identity, bounded timeouts, and exponential-backoff retries on 429/5xx/transport errors; (3) lowercase strong ETag normalization and multipart (hex-N) ETag verification via Semaphore(2)-gated If-Match streamed response.iter_raw() SHA-256 with immediate overflow abort (seen_bytes > expected_size) and cancel-on-first-failure worker shutdown.

## Acceptance Criteria

1. Offline unit tests cover local preflight blocking before HTTP I/O, transient 429/503 retries, uppercase single/multipart ETag normalization, non-identity content-encoding rejection, and early stream abort on overflow without consuming trailing chunks.
2. Verified against an eavs_clc-shaped multi-table descriptor with partitioned tables, inputPorts/outputPorts, and alternate identities passing 100% checks.


## Notes

**2026-12-20T21:49:12Z**

Expanded scope from eavs_clc#5 (0410a33, live release 97e04900): upstream --url-overrides (fail-closed pre-HTTP key validation supporting content-addressed data/objects/<sha256>/<basename> for zero-overwrite R2 republishes), --public-only FK scrubbing (project + inline ODCS schema[0].relationships), pre-contraction Tarjan SCC on hidden+ lineage contraction with external_upstream propagation, uniform inline contract dicts (0 host paths), and observed Parquet row-group/state coverage derivation so sibling catalogs do not clone companions/ddk_descriptor.py.

**2026-12-21T00:56:35Z**

Shipped in PR #35 (mikewolfd/data-design-kit#35, 3b07208) and released in DDK 0.3.3 (PR #36, d0c5c09). Added reusable zero-extra-dep src/ddk/external_descriptor.py (re-exported from ddk.publication) with preflight_local_catalog, StdlibHttpTransport + normalize_strong_etag + Semaphore(2)-gated multipart If-Match streaming verify_remote_parquet_object/verify_remote_objects (immediate overflow abort, cancel-on-first-failure, non-identity Content-Encoding rejection), resolve_url_overrides, scrub_hidden_contract_relationships, pre-contraction Tarjan SCC assert_dag_tarjan + project_public_lineage, observe_parquet_coverage, and build_verified_external_descriptor. Verified via 43 new offline unit tests + 143 total publication tests and blind review APPROVE.
