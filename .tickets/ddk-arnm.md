---
id: ddk-arnm
status: closed
deps: []
links: [ddk-p6kl, ddk-5svu, ddk-citj, ddk-251s, ddk-pi9u, ddk-z8mp, ddk-h9l3, ddk-zxlb]
created: 2026-11-13T19:03:49Z
type: task
priority: 1
tags: [ddk, backlog, 2026-11-13]
---
# Define fresh product scope, source modes and the first complete user journeys

Owner role: Product owners for fresh SpicyRegs and Congress, with the DDK integration coordinator.

User outcome: Implementation starts from useful questions and required sources rather than inherited application machinery.

This is all greenfield. Select the new repository/product shape from current requirements, publisher evidence and real consumers. Old repositories, stopped branches, APIs, table inventories and intermediate formats are research and qualified-capability evidence, not the implementation baseline. Begin real application work while shared capabilities are built; this task is not a platform-first gate.

Sources: [Review](/Users/anonymous/Work/artifacts/ddk-lessons-review-2026-11-13/REVIEW.md), [assessment](/Users/anonymous/Work/artifacts/ddk-lessons-response-20261113/ASSESSMENT.md), [runtime plan](../docs/archive/replacement-runtime-plan.md).

Greenfield scope, priorities and evidence: [work backlog](/Users/anonymous/Work/data-design-kit/docs/work-backlog.md#greenfield-delivery).

## Acceptance Criteria

- Choose an initial real user question and complete source family per application, then enumerate every required family, history interval, relationship, consumer and acquisition mode for final acceptance.
- Record keep/replace/intentional-drop decisions from current requirements and the upstream/fork comparison; existing tables/endpoints create no automatic parity requirement.
- For each gap name one owner, current evidence and whether it needs implementation, integration, measurement or acceptance. Link the canonical ticket instead of duplicating work.
- Define a numerical performance/freshness/resource target set with ddk-zxlb before consequential experiments. Treat the review order as performance, quality, transparency.
- Keep valid retained originals and independently expected results; distinguish full application acceptance from a working early family and from shared package qualification.

- Include whole-table public browsing, an unprepared cross-table analytical question, date/field usability, source-gap discovery and record-to-related-record/original navigation in the selected fresh-product journeys. Existing screens and endpoints are examples, not parity requirements.
- Make an explicit product decision on record-content search for dockets/comments or other selected text. Catalog-name discovery does not satisfy it. For selected search scope, name the maintained search owner or bounded SQL route, required result quality, release/disclosure context and exact-hit navigation; avoid a second index or engine without measured need.
- Assess source-specific user tasks such as official passages, comment deadlines/submission links, OIRA review history and financial/legislative interpretation against current product scope. Keep selected meanings in maintained source libraries, reference data and SQL with independent checks; unavailable or malformed deadlines remain unknown.

Integrated [user-value review](/Users/anonymous/Work/artifacts/ddk-user-value-review-2026-11-13/REPORT.md) on November 13, 2026. These are planned acceptance requirements; the static review supplies no runtime or performance qualification.

## November 13 bounded vertical progress

The fresh regulatory application is named SpicyGov. Its initial selected journey is one historical docket, one rule and two comments with browser reading, source inspection, bounded content search and exploratory SQL. Pause after vertical validation for user review; the complete required family/mode/consumer inventory remains open. [Scope and evidence](../docs/archive/local-spicygov-slice.md).

November 14, 2026: User authorized lifting the vertical pause and proceeding horizontally. Wave 1 Seam A–D deliverables (`docs/workload-budgets.md`, `docs/greenfield-surface-map.md`, `src/ddk/keys.py` RFC 8141 + ODCS shared definitions `RegulatoryDocketKey`/`RegulatoryDocumentKey`/`RegulatoryCommentKey`, `status_vocabulary.py`, `dcat_series`, `catalog.definitions`) verified against Wave 1 unified binary (`a414da5437170f3f176980e57c73b27eaac4c478238dc82c54043bededeb0b5a`), SFAR Seam A–D addendum sign-off, `astro check` (`0` errors), `134` viewer unit tests, and `1,347/1,347` Python tests. Closed scope definition phase; horizontal execution continues under `ddk-z8mp`, `ddk-h9l3`, `ddk-zxlb`, `ddk-p6kl`, `ddk-eu0k`, `ddk-citj`, `ddk-5svu`, `ddk-251s`, and `ddk-pi9u`.
