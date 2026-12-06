---
id: ddk-s0qv
status: closed
deps: []
links: [ddk-kqw7]
created: 2026-12-04T17:26:44Z
type: task
priority: 2
assignee: mikewolfd
tags: [catalog, search]
---
# Carry the external descriptor search source map into the catalog

Have `build_external_generation_bundle()` copy a declared `urn:ddk:search:source-map` into the top-level `extensions` of `catalog.ddk.json`. The publisher can then maintain the mapping in the external descriptor without repeating it in Worker registration.

## Acceptance Criteria

A bundle fixture retains the exact map alongside existing catalog extensions. A descriptor without the map produces no map entry. With the registration override omitted, the Viewer resolves a search hit to the declared dataset and key.

Use the published owner table and key in the catalog mapping. Verify that a result for a recipient ranking reopens a recipient and a result for a federal award reopens the corresponding award. [Audit evidence](/Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/SPICYREGS-USA-SPENDING.md)

## Notes

**2026-12-06T04:17:00Z**

Closed on `origin/main` (commits `09019e6`, `262c9dd`, `c0eab40`; `ddk-viewer` Worker version `469a7ded-8763-4c76-b0b3-33b685976bc3`).

- `build_external_generation_bundle()` now copies and disclosure-validates `urn:ddk:search:source-map` into top-level `extensions` of `catalog.ddk.json`, normalizing table names to dataset aliases and sanitizing undisclosed entries for public views (`src/ddk/publication.py`, `src/ddk/catalog.py`).
- Viewer resolves catalog-carried `urn:ddk:search:source-map` without requiring a Worker registration override while keeping explicit overrides supported (`viewer/src/server/search.ts`, `viewer/src/server/cloudflare-catalog.ts`).
- Verified by `tests/test_p2_remediations.py` + `tests/test_external_generation_bridge.py` (31/31) and `viewer/tests/unit/p2-remediations.test.ts` (266/266 full Viewer suite). `schemas/0.1/catalog.schema.json` SHA-256 unchanged (`c64af81a26368bfe2c0c1a777895b1814768065a8b9fe37cea2223aad73e5404`).
