---
id: ddk-vovp
status: closed
deps: []
links: [ddk-hc8d]
created: 2026-12-20T23:11:36Z
type: bug
priority: 2
assignee: mikewolfd
tags: [viewer, disclosure, products, series, dry]
---
# Unify Viewer product-port resolution and isolate withheld members in DatasetSeries indexing

User Outcome: Catalog Viewer browse groups, DataMap families, and series badges stop displaying withheld products, stop misbinding withheld ports onto public datasets, and stop leaking withheld series titles or unreleased newer-edition state.

Context: PR #31 (a50b7d7, ddk-hc8d) hardened product-port resolution inside viewer/src/pages/api/mcp.ts, but sibling resolvers in viewer/src/lib/discovery.ts (datasetProducts, lines 75-100) and viewer/src/lib/layers.ts (datasetFamily, lines 150-174) still omit disclosure !== 'withheld', pre-filter or suffix-match naively (allowing a withheld 'turnout' port to hijack visible 'answers/turnout' and ambiguous 'bills' ports to attach to multiple layers), and lack Array.isArray(ports)/non-empty target guards. Separately, viewer/src/lib/dataset-series.ts (buildCatalogSeriesIndex, lines 67-188) leaks a withheld member's series.title into filterDeclaredSeries and lets a withheld newer edition flip isLatestEdition from true to false on the latest visible edition.

Target Seams & Cross-Catalog Scope:
- Part A (Shared DRY product index): Extract buildCatalogProductIndex(catalog) in viewer/src/lib/dataset-products.ts (or dataset-layer.ts) resolving exact -> normalized -> unique suffix (length === 1, non-empty target) against full catalog.datasets before rejecting withheld matches, and wire it into viewer/src/pages/api/mcp.ts, viewer/src/lib/discovery.ts, and viewer/src/lib/layers.ts. Applies automatically to all catalogs served by ddk-viewer (eavs-clc, spicygov, spicycongress, refspec, spicyentities).
- Part B (DatasetSeries withheld isolation): Exclude withheld datasets before computing shared series titles and isLatestEdition pointers in viewer/src/lib/dataset-series.ts.

## Acceptance Criteria

Part A: mcp.ts, discovery.ts, and layers.ts share buildCatalogProductIndex; unit tests prove withheld products are omitted, withheld exact/normalized port refs never hijack visible suffix-matched datasets, ambiguous suffixes return empty, and malformed non-array/empty ports do not throw.
Part B: unit tests in viewer/tests/unit/browse-ux-mcp.test.ts prove a withheld series member's title never leaks into filterDeclaredSeries and does not suppress isLatestEdition on the latest visible edition; astro check and Cloudflare Worker smoke pass.


## Notes

**2026-12-20T23:39:50Z**

Shipped in PR #32 (mikewolfd/data-design-kit#32) and deployed live on ddk-viewer version f1018bd0-4b89-4320-a847-f4f0c6ee2456 (100% traffic, exact 5-binding parity verified via --keep-vars). Unified buildCatalogProductIndex in viewer/src/lib/dataset-products.ts across mcp.ts, discovery.ts, layers.ts, and MetadataPanels.tsx; isolated withheld datasets in viewer/src/lib/dataset-series.ts. Verified via 377 unit tests, astro check (0 errors/warnings), Cloudflare Worker smoke test, blind review APPROVE, and live /api/catalogs + /api/mcp smoke checks.
