---
id: ddk-erdu
status: closed
deps: []
links: []
created: 2026-12-04T17:26:41Z
type: feature
priority: 2
assignee: mikewolfd
tags: [catalog, viewer]
---
# Declare one-to-many and partial lookup keys in the Viewer

Add an optional catalog extension for lookup fields that repeat or cover only some rows. Show disclosed lookup fields with a Viewer badge distinct from `PK`. Keep the uniqueness requirement for `kind: key`.

## Acceptance Criteria

A fixture with repeated `oira_reviews.rin` values returns both matching reviews. A fixture with a missing docket ID still loads and supports lookup for docketed rows. Only strict keys receive the `PK` badge, and duplicate strict keys still fail validation.

## Notes

**2026-12-06T04:17:00Z**

Closed on `origin/main` (commit `09019e6`).

- Added optional `urn:ddk:catalog:lookup-keys` catalog extension (`one-to-many` | `partial` | `many-to-many`) with disclosure validation in `src/ddk/publication.py` and public-view extension sanitization in `src/ddk/catalog.py`, preserving `kind: key` strict uniqueness and leaving `schemas/0.1/catalog.schema.json` untouched (`c64af81a26368bfe2c0c1a777895b1814768065a8b9fe37cea2223aad73e5404`).
- Added Viewer parsing (`viewer/src/domain/read-presets.ts`) and distinct `Lookup` badge rendering (never `PK`) in the Viewer UI.
- Verified with fixtures covering repeated `oira_reviews.rin` values, nullable partial docket IDs, and strict `PK` uniqueness failures (`tests/test_p2_remediations.py`, `viewer/tests/unit/p2-remediations.test.ts`).
