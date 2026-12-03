---
id: ddk-fwn4
status: closed
deps: [ddk-m8rm]
links: [ddk-4lpj]
created: 2026-12-03T00:04:21Z
type: task
priority: 2
assignee: mikewolfd
tags: [ddk-migration, publication, performance, bridge]
---
# Add bounded concurrency to external bridge schema-parity and HTTP readback checks for high-shard catalogs

Keeps bridge dry-runs and live publishes fast and reliable for catalogs with hundreds of partitioned Parquet shards (such as civictechdc/spicy-regs's 179 agency comments partitions plus ~30 other tables) instead of timing out across hundreds of sequential HTTP round-trips.

## Design

Both build_external_generation_bundle (src/ddk/publication.py:2992-3034) and verify_http_consumer_readback (src/ddk/publication.py:1397-1490) execute per-member HEAD, footer Range reads, and verify_parquet_schema_parity strictly sequentially (~450-650 HTTP calls for ~210 members). Add optional bounded concurrency (max_workers, e.g. ThreadPoolExecutor, defaulting safely to sequential when custom fetch/storage callables are not explicitly marked thread-safe) while preserving deterministic report/member ordering, exact fail-closed error semantics, and existing 16 MiB Parquet footer budgets.

## Acceptance Criteria

(1) Both build_external_generation_bundle and verify_http_consumer_readback support bounded concurrent per-member verification with deterministic output order and identical fail-closed error semantics to sequential execution. (2) Local-HTTP benchmark/test with 100+ mock Parquet shards confirms speedup with zero race conditions or schema/digest drift. (3) Existing tests/catalog/test_publication_guards.py and tests/test_external_generation_bridge.py suites pass green.


## Notes

**2026-12-03T00:31:04Z**

Added bounded ThreadPoolExecutor max_workers=8 concurrency with deterministic ordering, fail-closed earliest-member semantics, and safe single-worker fallback for non-thread-safe custom callables across build_external_generation_bundle, dry_run_remote_publication, publish_and_verify_remote_publication, and verify_http_consumer_readback in src/ddk/publication.py. Verified via 104-shard ThreadingHTTPServer concurrency tests in tests/catalog/test_publication_guards.py.
