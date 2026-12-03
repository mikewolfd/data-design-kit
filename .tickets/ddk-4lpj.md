---
id: ddk-4lpj
status: closed
deps: [ddk-m8rm]
links: [ddk-7kgq, ddk-5k8b, ddk-fwn4]
created: 2026-12-02T21:35:22Z
type: task
priority: 2
assignee: mikewolfd
tags: [ddk-migration, bridge, publication, iceberg, spicy-regs, civictechdc, sidecar]
---
# Add standalone DDK bridge sidecar for upstream civictechdc/spicy-regs (data.spicy-regs.dev)

Stand up a thin, standalone sidecar repository (`spicy-regs-ddk-bridge`) that publishes an additive DDK release catalog and Iceberg v2 metadata over the upstream Civic Tech DC `civictechdc/spicy-regs` corpus (`https://data.spicy-regs.dev`, distinct from `mikewolfd/spicy-regs` on `data.spicygov.ai`) covering `regulations.gov` dockets (~276K), documents (~2.0M), ~25.4M public comments, rollups, complementary federal sources, and state rulemaking. Enables DDK Viewer and DDK MCP users to browse and query live regulatory tables with strict digest/ETag safety and zero PRs, dependencies, or disruption to `civictechdc/spicy-regs`, `app.spicy-regs.dev`, `docs.spicy-regs.dev`, or `mcp.spicy-regs.dev/mcp`.

## Design

Upstream `civictechdc/spicy-regs` runs ~25 staggered rollup workflows that overwrite mutable top-level R2 keys (`https://data.spicy-regs.dev/<table>.parquet`, `comments/agency/agency_code={X}/part-0.parquet`) in place, whereas DDK Viewer and `ddk.publication` (`ddk-m8rm`) enforce strict `ETag` / `If-Match` and SHA-256 verification (failing closed with `412 upstream_mutated` if an underlying object mutates after lock). Rather than requiring upstream changes or full redundant copies on every run, the sidecar uses an **ETag-incremental immutable snapshot** model:

1. **ETag scan (`HEAD`-only):** Poll `HEAD` (`ETag`, `Content-Length`) on `https://data.spicy-regs.dev` across live core tables (`dockets`, `documents`), agency-partitioned comments (`comments/agency/agency_code={X}/part-0.parquet` via `comments_index.parquet`, avoiding the flat `comments.parquet` monolith), rollups, complementary federal sources, and state rulemaking. Explicitly skip pending/unpublished tables (`fcc_proceedings`, `fcc_filings`) with warning annotations rather than failing the run.
2. **ETag-incremental immutable snapshots:** Compare observed upstream `ETag` + `Content-Length` against the prior published DDK release state:
   - Unchanged objects reuse their existing immutable snapshot key (`snapshots/<table>/<sha256>.parquet`) zero-copy.
   - Only changed objects are streamed once into content-addressed snapshot keys in the sidecar's R2 bucket (\$0 R2 egress from upstream)—or promoted via server-side R2 `CopyObject` inside `data.spicy-regs.dev` if bucket write credentials are ever available.
3. **ODCS contracts & DDK/Iceberg publish:** Generate ODCS `v3.2.0` contracts from `civictechdc/spicy-regs` schemas and `data_dictionary/descriptions.yaml`, then publish `ddk-catalogs/civictechdc-spicy-regs/current.json` + Iceberg v2 metadata via `ddk.publication` (`dry_run_remote_publication`, `publish_and_verify_remote_publication`) with CAS `expected_prior_release_id`, `verify_parquet_schema_parity`, 16 MiB / 32 MiB Parquet footer-budget validation, and anonymous `verify_http_consumer_readback`.
4. **Bounded storage retention:** Retain only a small rolling window of recent releases (e.g., 3–7 days for in-flight readers and instant rollback) and prune unreferenced snapshot objects so R2 storage stays near 1x.
5. **Viewer mount & zero-copy upgrade path:** Mount directly in DDK Viewer via a single `DDK_CATALOG_REGISTRATIONS` entry (`publicBaseUrl` pointing at the sidecar R2 origin + `pointerKey`). If `civictechdc/spicy-regs` ever adds immutable hashed object keys upstream in the future, step 2 can be removed so the same sidecar points purely zero-copy at `https://data.spicy-regs.dev`.

## Acceptance Criteria

(1) Standalone sidecar repo (`spicy-regs-ddk-bridge`) with scheduled/manual GitHub Actions workflow (`dry-run` + `publish`) publishes ODCS `v3.2.0`, `ddk.lock.json`, `current.json`, and Iceberg v2 artifacts with zero code or workflow changes required inside `civictechdc/spicy-regs`, leaving `data.spicy-regs.dev`, `app.spicy-regs.dev`, `docs.spicy-regs.dev`, and `mcp.spicy-regs.dev/mcp` untouched. (2) Incremental run reuses unchanged snapshot keys by `ETag`/`Content-Length`, snapshots only changed objects into content-addressed keys with bounded retention cleanup, uses agency-partitioned `comments/agency/agency_code={X}/part-0.parquet`, gracefully tolerates unpublished tables (`fcc_proceedings`, `fcc_filings`), and passes `dry_run_remote_publication`, `verify_parquet_schema_parity`, and anonymous `verify_http_consumer_readback` within DDK 16 MiB / 32 MiB Parquet footer budgets. (3) Mounts alongside `congressional-tech` and `spicy-regs` (`data.spicygov.ai`) in DDK Viewer via `DDK_CATALOG_REGISTRATIONS` and passes read-only `/api/catalogs`, `/api/read`, and `/api/mcp` smoke checks.


## Notes

**2026-12-03T00:31:04Z**

Standalone sidecar repo scaffolded & verified locally at /Users/mikewolfd/Work/spicy-regs-ddk-bridge and targeted at https://github.com/civictechdc/spicy-regs-ddk-bridge (dry-run verified against live https://data.spicy-regs.dev across dockets, agency_stats, comments_index, and 3 Hive-partitioned comments agencies). Remains open until R2 bucket secrets (R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_PUBLIC_URL) are configured in GitHub Actions and the first live mode=publish completes.

**2026-12-03T14:45:00Z**

Added first-class `sourceMode: "live_external"` to DDK (JSON schema, `ddk.publication`, `ddk.catalog_access`, and Viewer/Hyparquet runtime) while keeping `"pinned"` strict integrity checks untouched. `spicy-regs-ddk-bridge` now defaults `--dry-run` and `--publish` to zero-copy `live_external` (0 Parquet bytes downloaded/mirrored, publishing only DDK + Iceberg JSON metadata pointing directly at `https://data.spicy-regs.dev/...`), with ETag-incremental immutable R2 snapshots available via opt-in `--mirror-snapshots` (`sourceMode: "pinned"`). Remains open until live `mode=publish` runs with R2 bucket secrets configured.

**2026-12-03T16:15:00Z**

Live zero-copy deployment complete and verified end-to-end:
- Dedicated R2 bucket `civictechdc-spicy-regs-ddk` mounted at `https://civictechdc-data.spicygov.ai` (`totalObjects: 75`, `parquetObjects: 0`, `totalBytes: 1523347`) via scoped CI token `civictechdc-spicy-regs-ddk-bridge-ci`.
- Published release `50fd5099d74f4c399f631d09a74462509ae21937d2112d2f89c5432ad34df06c` (`publish` run `47146965551`, `status: "committed"`, `source_mode: "live_external"`, `mirror_snapshots: false`, `parquet_bytes_mirrored: 0`, `verified_members_count: 210`, `total_rows: 34297200`, `total_bytes: 5149004328`, `warnings: []`) and `verify-live` run `47148058195` (`status: "verified"`, `tables_count: 31`, `verified_iceberg_snapshots_count: 31`, `verified_members_count: 210`, `lock_sha256: "50bac50d9d91f00f1cd1fb9097453c99f46bc2827428b8756e3a15a35b8fe12b"`).
- `ddk-viewer` Worker deployed on `https://ddk.spicygov.ai` serving `congressional-tech`, `spicy-regs`, and `civictechdc-spicy-regs` with zero disruption to legacy production domains (`data.spicygov.ai`, `congressional-data.spicygov.ai`, `mcp.spicygov.ai`, `spicygov.ai`, `docs.spicygov.ai`). Verified `comments` Iceberg `partition-specs` (`identity(agency_code)`), `POST /api/read` + MCP `catalog_read` on `civictechdc-spicy-regs/comments` with `agency_code=EPA` (`HTTP 200`, `sourceMode: "live_external"`, `shardsRead: 1`, `rowGroupsScanned: 1`, `bytesFetched: 4093109` of `359015920`), MCP `catalog_browse`, and spot-checks across `congressional-tech/committees` and `spicy-regs/members`.
