---
id: ddk-ucoh
status: closed
deps: []
links: []
created: 2026-11-13T19:03:50Z
type: feature
priority: 3
tags: [ddk, backlog, 2026-11-13]
---
# Represent periodic dataset editions as ordered DCAT series

Owner role: DDK catalog/interchange owner.

User outcome: Users can discover the latest declared edition and follow its predecessors.

Implement WP-15 item 2 using DCAT 3 DatasetSeries, inSeries and the appropriate predecessor/version relationships. Establish one maintained source for series membership and edition order. Observation time and array order confer no latest-edition authority.

Sources: [WP-15 item 2](../docs/implementation-plan.md#wp-15--layered-data-map-extensions-specified-not-implemented) and DDK-CATALOG-008.

Priority order and deferred scope: [work backlog](../docs/work-backlog.md).

## Acceptance Criteria

- Independently authored annual and biennial examples preserve series identity, member identity and declared ordering in catalog/DCAT outputs.
- Missing, tied or contradictory edition metadata does not invent an order or publisher selection.
- Independent graph-reader checks verify membership and predecessor links, including disclosed/public views.
- Update normative shape/semantics, case traceability and user documentation together.
## Reconciliation

November 13, 2026: Greenfield reprioritization: working data paths and meaningful quality/coverage come first. This task preserves its ID and acceptance scope; it is not an application-build prerequisite.

## Notes

**2026-11-14T13:00:00Z**

Implemented in source under `ddk-ucoh` on branch `wt/w1-ucoh`:
- Represented periodic dataset editions as DCAT 3 `dcat:DatasetSeries` with `dcat:inSeries`, `dcat:prev`/`dcat:previousVersion`, `dcat:first`, and `dcat:last`.
- Single maintained source for edition series and ordering from declared definition sources (`project.ddk.json` artifact series configuration, catalog series configuration, and ODCS contract customProperties).
- Observation timestamps, file mtimes, and array declaration order confer zero ordering authority (`test_series_order_and_timestamp_neutrality`).
- Ambiguous edition ordering (missing, tied) raises `CATALOG-SERIES-ORDER-AMBIGUOUS`; contradictory edition metadata raises `CATALOG-SERIES-CONFLICT`.
- Disclosed views correctly preserve disclosed series while withholding unpermitted series or members, and advance `dcat:first` to the earliest disclosed edition without dangling predecessor links (`test_public_disclosed_series_graph_reader`).
- SPARQL reader tests on rdflib graphs verify annual and biennial examples.
- Updated `schemas/0.1/catalog.schema.json`, `schemas/0.1/project.schema.json`, `docs/specification.md` (DDK-CATALOG-008), and `docs/implementation-plan.md` (WP-15 item 2).
