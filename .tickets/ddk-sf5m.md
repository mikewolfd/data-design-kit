---
id: ddk-sf5m
status: closed
deps: []
links: []
created: 2026-11-13T19:03:50Z
type: chore
priority: 3
tags: [ddk, backlog, 2026-11-13]
---
# Maintain one ODCS 3.2.0 schema with its exact published-revision difference

Owner role: DDK schema/provenance owner.

User outcome: Maintainers avoid duplicate-schema drift while retaining exact upstream interpretation.

Implement WP-15 item 7: replace the duplicate 3.2.0-release copy with a recorded reconstruction/difference for DataQualityOperators oneOf versus anyOf. Reuse maintained schema/provenance mechanisms and preserve the comparison test.

Sources: [WP-15 item 7](../docs/implementation-plan.md#wp-15--layered-data-map-extensions-specified-not-implemented), [upstream inventory](../docs/upstream-artifacts.json).

Priority order and deferred scope: [work backlog](../docs/work-backlog.md).

## Acceptance Criteria

- Retain exactly one maintained full schema and a documented exact difference reproducing both original revisions.
- Verify reconstructed bytes/identities against the recorded upstream digests and update affected references/provenance atomically.
- Independent cases keep the release-tag versus pinned-revision behavior distinct, including the affected quality-operator case.
- Run shape, resolver/comparison, provenance, link and requirement-traceability checks; keep the declared ODCS API version unchanged.

## Implementation Notes

November 14, 2026: Implemented WP-15 item 7.
- Replaced the duplicate 110 KB `vendor/odcs/3.2.0-release/odcs-json-schema.json` with a deterministic recorded patch `vendor/odcs/3.2.0-release/odcs-json-schema.patch` capturing the exact `DataQualityOperators` `oneOf` vs `anyOf` difference.
- Single maintained full schema is `vendor/odcs/3.2.0/odcs-json-schema.json` (`015669375144f70d5b961dcfa0fdaad4a7f6c07e4cead34bd57402e5d466762d`).
- Bidirectional deterministic reconstruction reproduces both original upstream revisions with exact byte identities, SHA-256 digests (`edb41f33ec46e84780e99872ab2bd67f074959d2bf3e9c9fc54e61f8982b0d93` for release and `015669375144f70d5b961dcfa0fdaad4a7f6c07e4cead34bd57402e5d466762d` for pinned) and Git blob IDs (`f934075459fce0a20a3c8260dd2076872f91e2b9` and `d0e6ae0c150cf657f0186dddf71e1436f82c6794`).
- Added provenance and resolver helpers `reconstruct_odcs_release_bytes`, `reconstruct_odcs_pinned_bytes`, `odcs_release_schema`, `verify_upstream_artifacts`, and transparent fallback in `read_json`.
- Preserved comparison tests in `test_case_coverage.py` and verified that declared ODCS API version remains `v3.2.0`.
- Updated `docs/upstream-artifacts.json`, `NOTICE`, and `PROVENANCE.md` atomically.

## Reconciliation

November 13, 2026: Greenfield reprioritization: working data paths and meaningful quality/coverage come first. This task preserves its ID and acceptance scope; it is not an application-build prerequisite.
