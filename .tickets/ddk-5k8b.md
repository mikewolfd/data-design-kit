---
id: ddk-5k8b
status: closed
deps: [ddk-m8rm]
links: [ddk-4lpj]
created: 2026-12-03T00:04:21Z
type: feature
priority: 2
assignee: mikewolfd
tags: [ddk-migration, viewer, publication, partitioning, hyparquet]
---
# Emit member partitionValues in external catalogs and prune partitioned shards in DDK Viewer

Lets users filter large multi-shard datasets such as civictechdc/spicy-regs's 179-agency comments table (e.g., agency_code = 'EPA') directly in DDK Viewer and MCP in ~2-3 Range requests instead of scanning unrelated shards and hitting the 64-request edge budget.

## Design

build_external_generation_bundle (src/ddk/publication.py:3304-3314) omits m.partition_values when serializing rep_entry['members'] into catalog.ddk.json, CatalogRepresentationMember (viewer/src/domain/types.ts:149-155) lacks partitionValues, and CloudflareEdgeCatalogService.read() (viewer/src/server/cloudflare-platform.ts:651-677) forwards all shards to queryRemoteParquetShards() (maxReq = 64 at viewer/src/server/hyparquet-shards.ts:1121). Changes: (1) emit optional partitionValues (dict[str, str]) on multi-member rep_entry['members'] when m.partition_values is nonempty (updating catalog schema validation if needed while staying backwards compatible); (2) add optional partitionValues?: Record<string, string> to CatalogRepresentationMember and preserve it during catalog loading; (3) prune rep.members in CloudflareEdgeCatalogService.read() against static partition-column predicates (eq, in, range comparisons), failing safe by retaining a shard whenever a predicate cannot be statically proven disjoint and respecting column disclosure rules.

## Acceptance Criteria

(1) build_external_generation_bundle preserves partitionValues on catalog.ddk.json representation members and Python catalog/publication tests pass. (2) Viewer unit test with 100+ shards (matching agency_code = 'EPA' at shard >= 80) touches only the matching shard (<= 3 Range requests) without hitting maxReq = 64, while unpartitioned or non-prunable filters fail safe and return exact rows. (3) Existing Python and Viewer test suites pass green.


## Notes

**2026-12-03T00:31:04Z**

Implemented partitionValues schema & emission in schemas/0.1/catalog.schema.json and src/ddk/publication.py, CatalogRepresentationMember validation in viewer/src/server/catalog-store.ts, pruneShardsByPartitionValues in viewer/src/server/cloudflare-platform.ts, and Hive-partition column synthesis in viewer/src/server/hyparquet-shards.ts. Verified via Python bridge tests + Viewer 100-shard partition-pruning unit tests and full builds.
