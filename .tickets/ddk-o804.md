---
id: ddk-o804
status: closed
deps: []
links: [ddk-nx4s, ddk-27mc, ddk-62fv]
created: 2026-12-20T14:22:36Z
type: bug
priority: 2
assignee: mikewolfd
tags: [catalog, identities]
---
# Preserve ODCS primaryKey additively when catalog.identities declares alternate unique keys

Downstream catalogs declaring an alternate unique key in project.ddk.json (catalog.identities) currently lose their ODCS primaryKey because derive_identity() returns early whenever any kind=='key' identity is listed. Every many_to_one or one_to_one FK targeting the primary key then fails CATALOG-KEY-INCOMPLETE unless every emitter manually re-emits the primaryKey alongside alternate keys (observed in eavs_clc 3c87b78 on dim_state, irs_990_funder_filings_summary, and precinct_2024_expansion).

## Design

Update src/ddk/catalog.py:derive_identity() so explicit catalog.identities entries merge additively with the ODCS primaryKey rather than suppressing it (skipping the derived PK only when an explicit identity already declares the exact same ordered field paths). Preserve fail-closed conflict checks if an explicit identity contradicts the declared PK scope/types.

## Acceptance Criteria

1. A dataset with an ODCS primaryKey plus an alternate kind=='key' entry in catalog.identities retains both identities and passes many_to_one FKs targeting either key without duplicating the PK in catalog.identities.
2. Duplicate explicit PK declarations remain idempotent (no duplicate identity entries).
3. Existing catalog identity and CATALOG-KEY-INCOMPLETE tests pass with zero regressions.


## Notes

**2026-12-20T18:33:43Z**

Greenfield note: fix before onboarding additional external catalogs so future publishers never copy eavs_clc's manual primaryKey re-emission workaround.

**2026-12-20T21:07:20Z**

Resolved in mikewolfd/data-design-kit#28 (merged to main): Assembly.derive_identity() now merges ODCS primaryKey/rowIdentity additively with declared alternate catalog.identities, deduplicating when co-emitted.
