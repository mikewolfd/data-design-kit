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

<a id="active-work-in-user-value-order"></a>

## Completed November delivery

All 24 tickets in the November 13 delivery order closed on November 14, 2026. This table keeps the original order and points to what each ticket recorded. A closed ticket does not extend its evidence beyond the scope named there.

| Order | User outcome | Closed tickets and recorded evidence |
| --- | --- | --- |
| 1 | Build the first complete, useful journey and define product scope and measurable workloads. | [ddk-arnm](../.tickets/ddk-arnm.md): [product scope](greenfield-product-scope.md). [ddk-z8mp](../.tickets/ddk-z8mp.md) and [ddk-h9l3](../.tickets/ddk-h9l3.md): local slices, with production acceptance transferred to order 7. [ddk-zxlb](../.tickets/ddk-zxlb.md): [workload budgets and benchmark baseline](workload-budgets.md). |
| 2 | Find a record, page filtered results and query complete public tables predictably. | [ddk-citj](../.tickets/ddk-citj.md), [ddk-eu0k](../.tickets/ddk-eu0k.md), [ddk-p3mc](../.tickets/ddk-p3mc.md), [dv-dnke](../.tickets/dv-dnke.md): shared remote serving, bounded cold reads, owner isolation and default query capability. |
| 3 | Acquire and refresh real sources with shared readers and recovery. | [ddk-p6kl](../.tickets/ddk-p6kl.md): `ddk.acquisition` composition over maintained readers and DocSpec jobs. |
| 4 | Publish one coherent remote data-and-catalog release and recover safely. | [ddk-5svu](../.tickets/ddk-5svu.md): shared `ddk.publication` and `docspec remote-publication` lifecycle. |
| 5 | Decide which sources, periods and fields support an analysis. | [ddk-251s](../.tickets/ddk-251s.md): source-gap and availability records (`0b933dd`, `18b9ed1`). [ddk-v2x8](../.tickets/ddk-v2x8.md): scoped cross-product keys (`2970e01`). |
| 6 | Follow the current record to related records and exact originals. | [ddk-pi9u](../.tickets/ddk-pi9u.md): typed compound-key row actions (`0b933dd`, `18b9ed1`). |
| 7 | Accept complete application releases through shared publication and actual consumers. | [ddk-x3uy](../.tickets/ddk-x3uy.md): SpicyGov release. [ddk-8ror](../.tickets/ddk-8ror.md): Congress release. |
| 8 | Obtain a smaller, clearly supported and reproducible package. | [ddk-aw0v](../.tickets/ddk-aw0v.md), [ddk-w3df](../.tickets/ddk-w3df.md), [ddk-b2tk](../.tickets/ddk-b2tk.md), [ddk-c7v1](../.tickets/ddk-c7v1.md), [ddk-or08](../.tickets/ddk-or08.md): reduced surface, `0.1.0.dev7` qualification, portable handoff and local staged channel. |
| 9 | Validate a designed but unbuilt map without implying executed quality. | [ddk-nqut](../.tickets/ddk-nqut.md): definitions-only qualification, WP-15 item 6. |
| 10 | Add useful metadata after working data delivery. | [ddk-ucoh](../.tickets/ddk-ucoh.md): edition series. [ddk-i3g8](../.tickets/ddk-i3g8.md): status vocabulary. [ddk-sf5m](../.tickets/ddk-sf5m.md): ODCS schema deduplication. |

**Limits of the closure record.** Commit `536ef88` closed ddk-251s, ddk-pi9u, ddk-v2x8 and ddk-zxlb by changing only their status. Those four tickets contain no acceptance note, and the text of ddk-pi9u and ddk-zxlb still lists open items. The commits and documents above show the implementation; they do not show that every acceptance criterion was checked.

Tickets created from November 25 onward cover bridges for existing catalogs, hosted search and reads, record links across catalogs, and key indexes. All are closed except ddk-5hj2. The [ticket files](../.tickets/) hold their live evidence, and the [federation guide](federation.md) describes the published cross-catalog path.

## Shared native work

DocSpec owns these native implementations. DDK coordination and consumer acceptance refer to them without creating another native owner. Their ticket status was not checked in this update.

| Native work | What DDK currently shows |
| --- | --- |
| `dr-agq0`: decode selected Parquet pages rather than all preceding rows. | [ddk-eu0k](../.tickets/ddk-eu0k.md) closed with bounded-read tests in both repositories. |
| `dr-rtdp`: exact decimal query parameters. | The default catalog SQL path no longer applies the earlier refusal of decimal outputs. Python SQL parameters still accept only null, boolean, integer and text values. |
| `dr-y2qm`: bounded references for large retained job witnesses. | [ddk-5svu](../.tickets/ddk-5svu.md) records externalized witness storage, and the DocSpec adapter reads it through `read-job-witness`. |

## Review-to-work mapping

This mapping records how the November 13 reviews were assigned. Every DDK ticket it names is closed. The text states the requirement each ticket accepted; use the ticket for its recorded result.

| Feedback | Integrated decision and owner |
| --- | --- |
| F1: whole-job remote publication | Shared implementation in [ddk-5svu](../.tickets/ddk-5svu.md); fresh-application acceptance in [ddk-x3uy](../.tickets/ddk-x3uy.md) and [ddk-8ror](../.tickets/ddk-8ror.md). Credit existing remote-storage mechanisms; local intent alone does not establish complete publication. |
| F2: generic serving | [ddk-citj](../.tickets/ddk-citj.md) absorbs the prior inspector/MCP task. Select required named-query and bounded ad-hoc behavior from user questions. Keep DDK core offline. |
| F3: cold-read work | [ddk-eu0k](../.tickets/ddk-eu0k.md) coordinates admitted immutable reads; `dr-agq0` owns page decoding; [ddk-zxlb](../.tickets/ddk-zxlb.md) owns workload targets. |
| F4: owner startup isolation | [ddk-p3mc](../.tickets/ddk-p3mc.md) owns the reproduced registry failure, with malformed-configuration and public-mode controls. |
| F5: acquisition and refresh | [ddk-p6kl](../.tickets/ddk-p6kl.md) connects maintained source readers and native jobs. Application scope identifies required modes; use existing scheduling and recovery. |
| F6: answer-to-original proof | [ddk-pi9u](../.tickets/ddk-pi9u.md) keeps existing artifact pins, the independent one-vote expectation and direct original pointers. No new citation format or retired receipt dependency is prescribed. |
| F7: frozen release burden | [ddk-aw0v](../.tickets/ddk-aw0v.md) reconciles requirements, implementation and profiles together. Historical qualification stays historical; retiring a wrapper does not silently remove required saved-Substrait or standards behavior. |
| Missing/unassessed source coverage | [ddk-251s](../.tickets/ddk-251s.md) includes required sources with no acquired versions, matching denominators and affected questions. |
| Avoid platform-first delivery | [ddk-arnm](../.tickets/ddk-arnm.md) and the application epics start real consumer work alongside shared development. Whole-product acceptance remains distinct from the first useful journey. |

### User-value review integration

The later review refines existing owners. Its older `ss-*` references resolve through the current tickets and parked decisions; no duplicate implementation backlog is created.

| New or stronger requirement | Current owner and acceptance consequence |
| --- | --- |
| Query the whole public logical table | [ddk-citj](../.tickets/ddk-citj.md): both viewer and native recipe bindings must admit the exact member set. Verify remote compound lookup, typed filtering, ordering, continuations and incomplete-member outcomes without combining files locally. |
| Ask an unprepared cross-table question | [ddk-citj](../.tickets/ddk-citj.md): bounded read-only SELECT over disclosed providers, exact consumed versions and visible truncation. A row limit does not bound all query work; a browser editor is optional. |
| Understand usable dates and fields | [ddk-251s](../.tickets/ddk-251s.md): promote focused availability summaries from the former ss-u3v6 deferral. Publisher SQL computes exact-version buckets, field states and unplaceable rows; current-page observations cannot describe the full release. |
| Explain missing sources with less infrastructure | [ddk-251s](../.tickets/ddk-251s.md): publish owner-maintained inventories as ordinary datasets with checked queries and guides. Preserve expected/acquired/processed/published distinctions; add discovery behavior only for a demonstrated gap. |
| Navigate from the current record | [ddk-pi9u](../.tickets/ddk-pi9u.md): fill existing recipes from complete typed keys and release context. Declared concepts alone do not prove record matches; general synonyms and facets remain deferred. |
| Find relevant record content | [ddk-arnm](../.tickets/ddk-arnm.md) selects product search scope; [ddk-zxlb](../.tickets/ddk-zxlb.md) compares a bounded SQL route with the maintained search owner. The application epics verify selected search tasks and exact-version hits. Catalog-name search does not satisfy text-content search. |
| Demonstrate complete user journeys | [ddk-z8mp](../.tickets/ddk-z8mp.md) and [ddk-h9l3](../.tickets/ddk-h9l3.md): find/page/query whole tables, ask an unprepared question, explain gaps and follow row actions on real selected data with independently expected outcomes. |

<a id="deferred-extensions-in-the-priority-review"></a>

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

## Reconciliation and preserved completion

**December 22, 2026.** This update moved the November delivery order to completed work, listed the one open ticket and recorded gaps that have no open ticket. It changed no ticket, requirement or runtime claim. It also removed links to local review files and external ticket stores that are absent from this workspace; the closed tickets and Git history keep the original paths.

**November 13–14, 2026.** These entries describe the earlier reconciliation:

- The earlier viewer-to-root move retained ticket identities and history. All 26 closed viewer tickets stay closed and unchanged by this reconciliation; the runtime bug remains the same `dv-dnke`.
- Existing coordination tickets were redefined around fresh product outcomes. Stopped application/runtime continuation tickets redirect as **superseded**, not completed. Retained branches and evidence receive no deletion or resumption instruction.
- Duplicate inspector, metadata, lineage, key-meaning, performance and job-policy requests redirect to one canonical owner as **merged**. Optional proposals redirect to the parked register as **deferred**. Original requests and notes remain in the closed tickets; closure establishes no implementation or acceptance claim.
- The user-value review moves the concrete availability-summary scope from ss-u3v6 into ddk-251s. The old ticket now resolves as merged and retains its earlier deferral and original request. Broader statistics stay parked. Shared serving, coverage, row actions, performance and application acceptance are refined in existing tickets.
- Job-input layer traversal already exists. Its independent job-specific example and traceability were delivered under [ddk-w3df](../.tickets/ddk-w3df.md). Native page selection and decimal accuracy have separate native tasks.
- Recipe gates, job productions and ODCS zero-counter SQL remain implemented. Edition series, status vocabulary, definitions-only qualification and ODCS schema deduplication each had one ticket and are now implemented. Judgement crosswalks stay dropped.
- [November 13 test evidence](verification.md#november-13-2026-zero-skip-installed-and-viewer-checks) retains 1,242 Python, 112 viewer unit, 65 browser and two historical replay passes, all zero-skip. It does not qualify planned work. [Greenfield reconciliation checks](verification.md#november-13-2026-greenfield-feedback-integration) separately record fresh document, ticket and focused test checks.

The vertical site uses the generic DDK viewer with a reusable SpicyGov theme, page search, reading pane, source inspection and bounded local SQL. Its original standalone web server has been removed. Final evidence and native output-type limits are recorded in [the vertical scope](local-spicygov-slice.md). The user lifted the pause on horizontal work on November 14, as [ddk-arnm](../.tickets/ddk-arnm.md) records.
