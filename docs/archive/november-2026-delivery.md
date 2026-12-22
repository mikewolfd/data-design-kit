# November 2026 delivery

Moved from the [work backlog](../work-backlog.md), which lists open work.

## Completed November delivery

All 24 tickets in the November 13 delivery order closed on November 14, 2026. This table keeps the original order and points to what each ticket recorded. A closed ticket does not extend its evidence beyond the scope named there.

| Order | User outcome | Closed tickets and recorded evidence |
| --- | --- | --- |
| 1 | Build the first complete, useful journey and define product scope and measurable workloads. | [ddk-arnm](../../.tickets/ddk-arnm.md): [product scope](greenfield-product-scope.md). [ddk-z8mp](../../.tickets/ddk-z8mp.md) and [ddk-h9l3](../../.tickets/ddk-h9l3.md): local slices, with production acceptance transferred to order 7. [ddk-zxlb](../../.tickets/ddk-zxlb.md): [workload budgets and benchmark baseline](../workload-budgets.md). |
| 2 | Find a record, page filtered results and query complete public tables predictably. | [ddk-citj](../../.tickets/ddk-citj.md), [ddk-eu0k](../../.tickets/ddk-eu0k.md), [ddk-p3mc](../../.tickets/ddk-p3mc.md), [dv-dnke](../../.tickets/dv-dnke.md): shared remote serving, bounded cold reads, owner isolation and default query capability. |
| 3 | Acquire and refresh real sources with shared readers and recovery. | [ddk-p6kl](../../.tickets/ddk-p6kl.md): `ddk.acquisition` composition over maintained readers and DocSpec jobs. |
| 4 | Publish one coherent remote data-and-catalog release and recover safely. | [ddk-5svu](../../.tickets/ddk-5svu.md): shared `ddk.publication` and `docspec remote-publication` lifecycle. |
| 5 | Decide which sources, periods and fields support an analysis. | [ddk-251s](../../.tickets/ddk-251s.md): source-gap and availability records (`0b933dd`, `18b9ed1`). [ddk-v2x8](../../.tickets/ddk-v2x8.md): scoped cross-product keys (`2970e01`). |
| 6 | Follow the current record to related records and exact originals. | [ddk-pi9u](../../.tickets/ddk-pi9u.md): typed compound-key row actions (`0b933dd`, `18b9ed1`). |
| 7 | Accept complete application releases through shared publication and actual consumers. | [ddk-x3uy](../../.tickets/ddk-x3uy.md): SpicyGov release. [ddk-8ror](../../.tickets/ddk-8ror.md): Congress release. |
| 8 | Obtain a smaller, clearly supported and reproducible package. | [ddk-aw0v](../../.tickets/ddk-aw0v.md), [ddk-w3df](../../.tickets/ddk-w3df.md), [ddk-b2tk](../../.tickets/ddk-b2tk.md), [ddk-c7v1](../../.tickets/ddk-c7v1.md), [ddk-or08](../../.tickets/ddk-or08.md): reduced surface, `0.1.0.dev7` qualification, portable handoff and local staged channel. |
| 9 | Validate a designed but unbuilt map without implying executed quality. | [ddk-nqut](../../.tickets/ddk-nqut.md): definitions-only qualification, WP-15 item 6. |
| 10 | Add useful metadata after working data delivery. | [ddk-ucoh](../../.tickets/ddk-ucoh.md): edition series. [ddk-i3g8](../../.tickets/ddk-i3g8.md): status vocabulary. [ddk-sf5m](../../.tickets/ddk-sf5m.md): ODCS schema deduplication. |

**Limits of the closure record.** Commit `536ef88` closed ddk-251s, ddk-pi9u, ddk-v2x8 and ddk-zxlb by changing only their status. Those four tickets contain no acceptance note, and the text of ddk-pi9u and ddk-zxlb still lists open items. The commits and documents above show the implementation; they do not show that every acceptance criterion was checked.

Tickets created from November 25 onward cover bridges for existing catalogs, hosted search and reads, record links across catalogs, and key indexes. All are closed except ddk-5hj2. The [ticket files](../../.tickets/) hold their live evidence, and the [federation guide](../federation.md) describes the published cross-catalog path.

## Review-to-work mapping

This mapping records how the November 13 reviews were assigned. Every DDK ticket it names is closed. The text states the requirement each ticket accepted; use the ticket for its recorded result.

| Feedback | Integrated decision and owner |
| --- | --- |
| F1: whole-job remote publication | Shared implementation in [ddk-5svu](../../.tickets/ddk-5svu.md); fresh-application acceptance in [ddk-x3uy](../../.tickets/ddk-x3uy.md) and [ddk-8ror](../../.tickets/ddk-8ror.md). Credit existing remote-storage mechanisms; local intent alone does not establish complete publication. |
| F2: generic serving | [ddk-citj](../../.tickets/ddk-citj.md) absorbs the prior inspector/MCP task. Select required named-query and bounded ad-hoc behavior from user questions. Keep DDK core offline. |
| F3: cold-read work | [ddk-eu0k](../../.tickets/ddk-eu0k.md) coordinates admitted immutable reads; `dr-agq0` owns page decoding; [ddk-zxlb](../../.tickets/ddk-zxlb.md) owns workload targets. |
| F4: owner startup isolation | [ddk-p3mc](../../.tickets/ddk-p3mc.md) owns the reproduced registry failure, with malformed-configuration and public-mode controls. |
| F5: acquisition and refresh | [ddk-p6kl](../../.tickets/ddk-p6kl.md) connects maintained source readers and native jobs. Application scope identifies required modes; use existing scheduling and recovery. |
| F6: answer-to-original proof | [ddk-pi9u](../../.tickets/ddk-pi9u.md) keeps existing artifact pins, the independent one-vote expectation and direct original pointers. No new citation format or retired receipt dependency is prescribed. |
| F7: frozen release burden | [ddk-aw0v](../../.tickets/ddk-aw0v.md) reconciles requirements, implementation and profiles together. Historical qualification stays historical; retiring a wrapper does not silently remove required saved-Substrait or standards behavior. |
| Missing/unassessed source coverage | [ddk-251s](../../.tickets/ddk-251s.md) includes required sources with no acquired versions, matching denominators and affected questions. |
| Avoid platform-first delivery | [ddk-arnm](../../.tickets/ddk-arnm.md) and the application epics start real consumer work alongside shared development. Whole-product acceptance remains distinct from the first useful journey. |

### User-value review integration

The later review refines existing owners. Its older `ss-*` references resolve through the current tickets and parked decisions; no duplicate implementation backlog is created.

| New or stronger requirement | Current owner and acceptance consequence |
| --- | --- |
| Query the whole public logical table | [ddk-citj](../../.tickets/ddk-citj.md): both viewer and native recipe bindings must admit the exact member set. Verify remote compound lookup, typed filtering, ordering, continuations and incomplete-member outcomes without combining files locally. |
| Ask an unprepared cross-table question | [ddk-citj](../../.tickets/ddk-citj.md): bounded read-only SELECT over disclosed providers, exact consumed versions and visible truncation. A row limit does not bound all query work; a browser editor is optional. |
| Understand usable dates and fields | [ddk-251s](../../.tickets/ddk-251s.md): promote focused availability summaries from the former ss-u3v6 deferral. Publisher SQL computes exact-version buckets, field states and unplaceable rows; current-page observations cannot describe the full release. |
| Explain missing sources with less infrastructure | [ddk-251s](../../.tickets/ddk-251s.md): publish owner-maintained inventories as ordinary datasets with checked queries and guides. Preserve expected/acquired/processed/published distinctions; add discovery behavior only for a demonstrated gap. |
| Navigate from the current record | [ddk-pi9u](../../.tickets/ddk-pi9u.md): fill existing recipes from complete typed keys and release context. Declared concepts alone do not prove record matches; general synonyms and facets remain deferred. |
| Find relevant record content | [ddk-arnm](../../.tickets/ddk-arnm.md) selects product search scope; [ddk-zxlb](../../.tickets/ddk-zxlb.md) compares a bounded SQL route with the maintained search owner. The application epics verify selected search tasks and exact-version hits. Catalog-name search does not satisfy text-content search. |
| Demonstrate complete user journeys | [ddk-z8mp](../../.tickets/ddk-z8mp.md) and [ddk-h9l3](../../.tickets/ddk-h9l3.md): find/page/query whole tables, ask an unprepared question, explain gaps and follow row actions on real selected data with independently expected outcomes. |

<a id="deferred-extensions-in-the-priority-review"></a>

## Reconciliation and preserved completion

**December 22, 2026.** This update moved the November delivery order to completed work, listed the one open ticket and recorded gaps that have no open ticket. It changed no ticket, requirement or runtime claim. It also removed links to local review files and external ticket stores that are absent from this workspace; the closed tickets and Git history keep the original paths.

**November 13–14, 2026.** These entries describe the earlier reconciliation:

- The earlier viewer-to-root move retained ticket identities and history. All 26 closed viewer tickets stay closed and unchanged by this reconciliation; the runtime bug remains the same `dv-dnke`.
- Existing coordination tickets were redefined around fresh product outcomes. Stopped application/runtime continuation tickets redirect as **superseded**, not completed. Retained branches and evidence receive no deletion or resumption instruction.
- Duplicate inspector, metadata, lineage, key-meaning, performance and job-policy requests redirect to one canonical owner as **merged**. Optional proposals redirect to the parked register as **deferred**. Original requests and notes remain in the closed tickets; closure establishes no implementation or acceptance claim.
- The user-value review moves the concrete availability-summary scope from ss-u3v6 into ddk-251s. The old ticket now resolves as merged and retains its earlier deferral and original request. Broader statistics stay parked. Shared serving, coverage, row actions, performance and application acceptance are refined in existing tickets.
- Job-input layer traversal already exists. Its independent job-specific example and traceability were delivered under [ddk-w3df](../../.tickets/ddk-w3df.md). Native page selection and decimal accuracy have separate native tasks.
- Recipe gates, job productions and ODCS zero-counter SQL remain implemented. Edition series, status vocabulary, definitions-only qualification and ODCS schema deduplication each had one ticket and are now implemented. Judgement crosswalks stay dropped.
- [November 13 test evidence](verification-2026-11.md#november-13-2026-zero-skip-installed-and-viewer-checks) retains 1,242 Python, 112 viewer unit, 65 browser and two historical replay passes, all zero-skip. It does not qualify planned work. [Greenfield reconciliation checks](verification-2026-11.md#november-13-2026-greenfield-feedback-integration) separately record fresh document, ticket and focused test checks.

The vertical site uses the generic DDK viewer with a reusable SpicyGov theme, page search, reading pane, source inspection and bounded local SQL. Its original standalone web server has been removed. Final evidence and native output-type limits are recorded in [the vertical scope](local-spicygov-slice.md). The user lifted the pause on horizontal work on November 14, as [ddk-arnm](../../.tickets/ddk-arnm.md) records.
