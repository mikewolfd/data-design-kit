---
id: ddk-z8mp
status: closed
deps: []
links: [ddk-arnm, ddk-zxlb, ddk-v2x8, ddk-x3uy, ddk-eu0k, ddk-p3mc, ddk-5svu, ddk-citj, ddk-p6kl, ddk-251s, ddk-pi9u]
created: 2026-11-13T19:03:49Z
type: epic
priority: 1
tags: [ddk, backlog, 2026-11-13]
---
# Build and accept the fresh SpicyGov application through complete real user journeys

Owner role: SpicyGov application owner, with shared DDK/DocSpec/source owners.

User outcome: Users obtain fresh, useful regulatory-data answers through SpicyGov, a small application built on maintained shared capabilities.

Create the fresh implementation from source selections, definitions, domain SQL, source-specific checks and product configuration. Reconcile required regulatory/federal families and consumer questions from publisher and upstream evidence. Work alongside shared capability owners; never wait for a complete generic platform before beginning. Reuse qualified components and exact source evidence without resuming the stopped replacement architecture. This epic stays ready while linked implementation work proceeds.

Sources: [Greenfield requirements](/Users/mikewolfd/Work/artifacts/ddk-lessons-review-2026-11-13/REVIEW.md), [independent examples](../docs/archive/replacement-runtime-plan.md#independent-acceptance-examples).

Greenfield scope, priorities and evidence: [work backlog](/Users/mikewolfd/Work/data-design-kit/docs/work-backlog.md#greenfield-delivery).

## Acceptance Criteria

- Start with a real source family and actual consumer; complete acquisition, normalization, linking, checks, publication, query, update and intentional restore, then repeat for materially different selected modes.
- Close every required scope in ddk-arnm with independent expected values, exact source/runtime/package identities and bounded original-source visual review when accepting a source.
- Demonstrate original-to-answer lineage and missing/unassessed coverage, including zero-acquisition sources, incomplete crawls and unknown relationships.
- Finish the shared capability and performance obligations linked below and application publication acceptance in ddk-x3uy; required unknown/not_run or skipped checks prevent closure.
- Use one selected release across the required API/MCP/browser/index consumers; exercise correction, deletion, cold recovery, lost responses and concurrent successors.
- The new repository contains no copied legacy controller, receipt reconstruction, schema registry, product-specific publisher or generic-server branches. Measure total shared-plus-application complexity and operating cost; optional historical readers remain outside ordinary use.

- On real selected SpicyRegs data, find a known docket and its comments, page filtered/ordered results and query a logical table across its required partitions. Independently verify complete rows, missing-member outcomes, cold/warm latency, requests and bytes; exercise the disclosed immutable download route.
- Ask an unprepared cross-table question through shared read-only access; verify exact results and consumed versions, disclosure and resource bounds. A prepared-query-only demo does not satisfy this journey.
- Explain an acquisition gap, retained-but-unpublished content, an unusable date/field and an unknown denominator. Show release-wide availability by period and selected field from bounded precomputed results, without scanning the corpus on page open.
- Follow a current row through a configured recipe action to related records and an original locator, retaining complete keys/release context and ambiguous/unresolved outcomes. Where record-content search is selected in ddk-arnm, prove relevant exact-version hits through its maintained owner.

Integrated [user-value review](/Users/mikewolfd/Work/artifacts/ddk-user-value-review-2026-11-13/REPORT.md) on November 13, 2026. These are planned acceptance requirements; the static review supplies no runtime or performance qualification.

## November 13 vertical slice checkpoint

The fresh application is `/Users/mikewolfd/Work/spicygov`. [Local vertical scope and evidence](../docs/archive/local-spicygov-slice.md) cover one historical docket, one rule and two comments, exact multi-file query access, source links, quality checks and the local browser. The user requested a pause after vertical validation to review the site. Horizontal source implementation has not started. This epic remains open for its full selected scope and release acceptance.

## Generic viewer handoff

The duplicate application server/web files were removed. SpicyGov now supplies source choices, definitions, SQL, operator configuration and a reusable theme to the generic DDK viewer. Maintained metadata supplies useful titles and field meanings, a cohort guide, a root docket lookup and version-scoped actions to the related rule and exact original. The shared UI preserves research state within bounded session views, keeps raw text beside a safe readable presentation, and separates SQL insertion from replacement with undo. The original catalog-wide capture observations still do not establish normalized-version lineage.

The [workflow repair acceptance record](/Users/mikewolfd/Work/artifacts/spicygov-workflow-fixes-20261113/ACCEPTANCE.md) records the exact publisher/shared sources, final combined checks, native receipt access and actual browser journeys. Its local text-key lookup/action scope leaves broader typed keys, complete source families, updates, publication, recovery, remote consumers and performance acceptance open. Preserve earlier vertical evidence separately. The user-directed pause remains: show this repaired slice before any horizontal source implementation.

## Closure Reconciliation

Commit `536ef88` closed this greenfield epic after the shared DDK core/viewer handoff and local SpicyGov vertical slice landed. Production `spicy-regs` bridge publication transferred to `ddk-x3uy` (closed, backed by `ss-16ch` / `ss-ixig`), while live multi-consumer shadow parity and cutover readiness live in `ddk-7kgq` (open).
