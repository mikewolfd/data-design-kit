# DDK work backlog

Updated December 22, 2026, against the ticket files at `571b324`. One DDK ticket is open and 80 are closed. The open ticket waits on source data owned by other repositories.

Repository-root [.tickets](../.tickets/) files own status, dependencies, assignees and acceptance criteria. This page owns delivery order and parked decisions. The [implementation plan](implementation-plan.md), [specification](specification.md) and [work-package registry](../implementation/work-packages.json) retain normative requirements and historical qualification. Closing or reprioritizing a ticket changes neither a requirement nor a runtime qualification claim.

Tickets named `ct-*`, `ss-*` and `dr-*` belong to other repositories. Their ticket stores were not available for this update, so this page gives their IDs without links and does not state their current status.

## Open work

| Order | User outcome | Ticket and blocker |
| --- | --- | --- |
| 1 | Connect a delegation request to the matching agency award, with a separate citation for each source. | [ddk-5hj2](../.tickets/ddk-5hj2.md), P3. Its DDK dependency, [ddk-kqw7](../.tickets/ddk-kqw7.md), is closed. As of its December 7 note, Congressional Tech published no delegation-letter or correspondence table (`ct-p69k`) and SpicyGov published no CMS/FHWA award-selection table (`ss-x6ga`). Recheck both before starting. |

### Known gaps without an open DDK ticket

File a scoped ticket when one of these is selected. They are recorded limits, not promised delivery.

| Gap | Current evidence |
| --- | --- |
| Package version for the latest changes | `pyproject.toml` still says 0.3.4, set in PR 41. PRs 42–45 landed afterward, including the conformance check-ID exports intended for `eavs_clc` and `spicy-regs`. The repository has no Git tags or GitHub releases. |
| Full release qualification after `0.1.0.dev7` | [Verification](verification.md#november-14-2026-wave-43-greenfield-qualification) records the last complete zero-skip qualification, for `0.1.0.dev7`. Later versions have CI, focused tests and live checks recorded in their tickets. Full qualification of 0.3.4 is `not_run`. |
| Public package distribution | [ddk-or08](../.tickets/ddk-or08.md) closed with a verified local staged channel. No public package publication is recorded. |
| Legacy domain cutover | [ddk-7kgq](../.tickets/ddk-7kgq.md) closed after strict live parity passed on December 4. The route change in the [cutover runbook](shadow-cutover-runbook.md) has not been made: on December 22, `/api/catalogs` returned 404 on both data hosts. |
| Deep page jumps in very large lookups | [ddk-27mc](../.tickets/ddk-27mc.md) records a stress test that exceeded the range budget when jumping to the last of 92,447 matching court-opinion rows. Pages one and two passed. |
| Code standard partly enforced | `tests/test_code_standard.py` and `viewer/tests/unit/code-standard.test.ts` check the rules that a tool can decide. CI still runs no formatter and no return-type check. Some existing code predates the [code standard](standards/code.md); [verification](verification.md#december-22-2026-code-data-and-information-architecture-standards) has the counts. |
| Code standard partly enforced | `tests/test_code_standard.py` and `viewer/tests/unit/code-standard.test.ts` check the rules that a tool can decide. New Python functions need types, and new plain `ValueError`s and new `any` types fail; the older ones are listed in `tests/baselines/` and `viewer/tests/baselines/`. New viewer scripts and styles must be formatted. CI runs no Python formatter or type checker. Some existing code predates the [code standard](standards/code.md); [verification](verification.md#december-22-2026-code-data-and-information-architecture-standards) has the counts. |
| Diagnostic families missing from the specification | The code emits `ACTION`, `AVAILABILITY`, `CLI`, `DOCSPEC`, `GAP`, `QUALITY` and `SQL` codes that DDK-RESULT-005 does not list. |
| Data standard policies in part of the examples | The layered and nested examples turn on `row-identity`, `prose-no-decaying-facts` and `status-vocabulary`. The commerce example does not, because tests use it as the case without them. In a project imported beside the datasets, the last two pass without examining them unless `artifacts` is listed. |
| Viewer has no product or publisher page | The [information architecture standard](standards/information-architecture.md) uses a filtered search for a publisher and has no page for a product. |

### Related work in other repositories

| Ticket | Why it matters to DDK |
| --- | --- |
| `ct-p69k`, `ss-x6ga` | Supply the source tables that block ddk-5hj2. `ss-omvh` would add facility evidence. |
| `ss-xfhw` | Tracks the intermittent CMS provider lookup slowdown. PR 43 added tracing and removed round trips. Its production acceptance replay is not recorded here. |
| `ss-6xcr`, `ss-12c8`, `ss-pkl8` | Track final counts on bounded scans, incomplete inputs and fresh-connection latency found by the [scheduled lookup survey](../.tickets/ddk-4wct.md). |
| `dr-agq0`, `dr-rtdp`, `dr-y2qm` | Own native page decoding, exact decimal parameters and bounded job witnesses. See [shared native work](#shared-native-work). |

## Greenfield delivery

This is all greenfield. Current user needs, source meaning and actual consumers determine what to build. Old applications, APIs, table inventories, intermediate formats and stopped branches supply research and evidence; they impose no automatic compatibility or migration requirement. Retain useful originals, independently expected results and demonstrated shared capabilities. Select keep, replace or intentional-drop decisions explicitly, including the final required source and consumer inventory.

Delivery priority is **performance, quality, then transparency**. Use maintained source libraries for acquisition, DocSpec for execution, durable recovery, protection and guarded selection, and DDK for definitions, catalog meaning and evidence mapping. Shared publication and serving adapters consume those owners. Products supply source scope, domain SQL, definitions and configuration. Measure total application-plus-shared-system cost: moving custom infrastructure into another repository does not establish simplification.

Coordinate implementation in its owning repository and link its concrete task here. Do not create a second implementation ticket for the same gap.


## Completed work

[November 2026 delivery](archive/november-2026-delivery.md) records the 24 tickets closed on November 14, the limits of their closure, and how earlier reviews and tickets map to them. Tickets created from November 25 onward cover bridges for existing catalogs, hosted search and reads, record links across catalogs, and key indexes. All are closed except ddk-5hj2, and the [ticket files](../.tickets/) hold their live evidence.

## Shared native work

DocSpec owns these native implementations. DDK coordination and consumer acceptance refer to them without creating another native owner. Their ticket status was not checked in this update.

| Native work | What DDK currently shows |
| --- | --- |
| `dr-agq0`: decode selected Parquet pages rather than all preceding rows. | [ddk-eu0k](../.tickets/ddk-eu0k.md) closed with bounded-read tests in both repositories. |
| `dr-rtdp`: exact decimal query parameters. | The default catalog SQL path no longer applies the earlier refusal of decimal outputs. Python SQL parameters still accept only null, boolean, integer and text values. |
| `dr-y2qm`: bounded references for large retained job witnesses. | [ddk-5svu](../.tickets/ddk-5svu.md) records externalized witness storage, and the DocSpec adapter reads it through `read-job-witness`. |

## Deferred extensions

These entries own parked decisions. Promote one to a scoped ticket when its need is selected, then replace the entry with its ticket link. They add no release requirement. The earlier metadata proposal redirects here.

| Capability and owner | Promotion condition and completion evidence |
| --- | --- |
| Property-level origin — DDK catalog and definition owners. | A consumer needs field attribution beyond dataset origin. Specify one maintained source; preserve paths/native IDs; verify independent examples and disclosure. |
| New descriptive DCAT mappings — DDK interchange owner. | A downstream catalog needs fields already retained by DDK. Define standard mappings and omissions; verify with an independent graph reader. |
| Output-port `context` — DDK product/catalog owner. | A consumer needs publisher port context. Define its source and propagation; exercise multiple ports and omitted context. |
| Additional graph/RML shapes and links — DDK graph owner with application rule owners. | A consumer needs arrays of arrays, nested array-item structures, paths crossing arrays, external targets or `project_rule` links. Update semantics, mappings and independent cases together. Missing definitions, withheld keys, unknown null rules and unresolved scope remain explicit limits. |
| Public OpenLineage export — DDK interchange and disclosure owners. | A publisher requires public lineage. Define disclosure of identities, paths and events; verify allowed fields, withheld data, deterministic output and atomic failure. Current public export remains `not_run`. |

These entries retain [WP-14 mapping limits](implementation-plan.md#wp-14--dcat-and-openlineage-interchange), [WP-15 deferred metadata](implementation-plan.md#wp-15--layered-data-map-extensions-specified-not-implemented) and the [public-lineage boundary](../src/ddk/catalog.py).

## Optional product extensions

| Capability and original proposal | Entry condition and evidence |
| --- | --- |
| Value synonyms and concept facets — `ss-j0xx`. | A fresh consumer needs this broader feature. Record/value navigation with existing keys and recipes was delivered under [ddk-pi9u](../.tickets/ddk-pi9u.md). Use one maintained definition source and preserve distinct publisher meanings. |
| Successor relationships and former names — `ss-djaw`. | A publisher-backed use case needs explicit relationships and stable identity. This metadata deferral does not defer correction/deletion semantics in acquisition and publication. |
| Broader generic distribution/statistics features — original `ss-u3v6`. | Focused date/category and field-availability summaries were delivered under [ddk-251s](../.tickets/ddk-251s.md). Additional statistics need a selected consumer and measurable benefit; observed distributions do not establish completeness. |
| `agent.md`/WebMCP helpers — original `ss-alp4`. | A consumer needs an additional access convention. Required shared HTTP/MCP/catalog access was delivered under [ddk-citj](../.tickets/ddk-citj.md). |

## Other optional or frozen work

These decisions need concrete consumers; they are not promised delivery or missing required tests.

| Work and responsible owner | Entry condition and evidence needed |
| --- | --- |
| Human usability study — product research owner. | Choose participant validation. Use retained tasks and answer key, record observations and retest misunderstandings. The accepted simulated study and closed tickets remain complete; human improvement is unmeasured. |
| Additional operating systems, architectures or Python versions — release owner. | An adopter needs a platform outside the qualified tuple. Supply exact package/native builds, dependency inventories, clean install and consumer acceptance. |
| Remote evaluator authentication — evaluator/application owner. | A required evaluator uses a remote service. Keep credentials with its owner; prove exact candidate identity, complete rule coverage, refusals and bounded execution. |
| Nested staging — ingestion owner. | A workflow requires it and ADR-015 scope is reconsidered explicitly. Preserve missing/null/empty, field identity and exact values through the maintained adapter. |
| Independent saved-Substrait validation — plan adapter owner. | A consumer needs standalone standard validity. Qualify the exact validator/extensions and independent invalid/unknown cases. Saved-plan execution remains a separate claim. |
| Second-engine portability — plan adapter owner. | A consumer needs another engine. Execute the same saved bytes and inputs against independent expected rows; separately compiled SQL does not establish portability. |
| Hosted registry, remote dependency fetching and organization-wide discovery — platform owner. | Select a multi-project discovery need. Define identity, authority, disclosure, failure and offline behavior. Configured-product serving and [published federation](federation.md) are already delivered. |
| Generic quality templates — definitions/policy owner. | ODCS definitions cannot express a required reuse need. Reuse the maintained language; prove expansion, identity and rule coverage. |
| General nested compatibility, generic SQL dependency inference and arbitrary schema containment — architecture owner. | Reconsider ADR-015 for a concrete need. Define a sound subset and independent refusal/unknown cases. |
| CUE policy execution and non-Python implementations — adapter owner. | Select an adopter and run the same independent conformance cases for the claimed subset. |
| New scheduling, deployment and credential frameworks — platform owners. | Existing maintained services cannot meet a selected operating need. Shared acquisition, remote publication and serving are already delivered; this deferral concerns additional infrastructure. Keep lifecycle in DocSpec and one selection authority. |
| Arbitrary managed SQL, automatic incremental planning, broader backends and a general quality-rule framework — native/evaluator owners. | Show a required operation outside current typed paths. Define evidence, limits, reuse and recovery before extending the maintained owner. |
| Additional bindings, speculative plugins and universal calculation formats — architecture owner. | Show a need beyond selected shared CLI/library/HTTP/MCP/viewer paths. Prefer maintained interfaces and require consumer evidence for a new boundary. |

The [implementation-plan deferrals](implementation-plan.md#10-decisions-intentionally-deferred) and [ADR-015](architecture-decisions.md#adr-015--keep-ddk-to-the-evidence-bound-catalog) govern these decisions. This register adds no approval requirement to authorized work.
