---
id: ddk-m8rm
status: closed
deps: []
links: [ddk-5svu]
created: 2026-11-25T20:29:20Z
type: task
priority: 1
assignee: mikewolfd
tags: [ddk-migration, bridge, publication, iceberg]
---
# Add external-generation DDK bridge adapter for legacy R2 Parquet catalogs

Provide a reusable DDK helper in `src/ddk/publication.py` (and CLI subcommand) that ingests already-published immutable Parquet URLs/keys, digests, sizes, row counts, and ODCS `v3.2.0` contracts and emits a verified DDK release bundle (`current.json`, `ddk.lock.json`, `catalog.jsonld`, Iceberg v2 snapshots) without copying Parquet payloads. Eliminates duplicate bridge logic between `congressional-tech` and `spicy-regs` so both existing stacks can serve live shadow reads through DDK Viewer, DDK MCP, and SereneDB immediately.

## Design

Build directly on existing `ddk.publication` primitives (`build_remote_publication_plan`, `verify_parquet_schema_parity`, `dry_run_remote_publication`, `publish_and_verify_remote_publication`, `verify_http_consumer_readback`) and `docspec` external-overlay support. Keep zero legacy-repo-specific code inside `data-design-kit`.

## Acceptance Criteria

(1) Generic bridge API in `ddk.publication` builds, dry-runs, and publishes a DDK release catalog + Iceberg v2 metadata referencing pre-existing immutable Parquet objects with zero duplicate Parquet uploads. (2) Enforces `verify_parquet_schema_parity`, CAS `expected_prior_release_id` preconditions, and anonymous `verify_http_consumer_readback` before advancing `current.json`. (3) Unit and local-S3 E2E tests prove both `congressional-tech`-style release manifests and `spicy-regs`-style `generations/<family>/<sha256>/` layouts mount cleanly in DDK Viewer and DDK MCP.

## Verification
- Ported unified publication-guard primitives (`parquet_schema_diff`, `build_remote_publication_plan` schema hooks, `DryRunObjectStore`, batch + single-table `verify_parquet_schema_parity`, unified `dry_run_remote_publication`, `publish_and_verify_remote_publication`, `verify_http_consumer_readback`) and `tests/catalog/test_publication_guards.py` onto `feat/ddk-m8rm-external-bridge`.
- Verified `tests/test_external_generation_bridge.py` (11 passed), `tests/catalog/test_publication_guards.py` (4 passed), `tests/catalog/test_remote_publication.py` (6 passed), full `data-design-kit` suite, and Congressional Tech cross-repo `test_archive_odcs.py` (13 passed).

