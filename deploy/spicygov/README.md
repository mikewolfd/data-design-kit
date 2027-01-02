# SpicyGov Federation Index Profiles

This directory holds the six standalone catalog index profiles and the combined federation profiles (`federation.json` live v1 pins, `federation.se2.json` staged SE2 preview + current live catalog pins).

## Wave 1C Index Hygiene, Rule XXIII & SE2 Alignment

- **Live v1 vs. Staged SE2 identifier alias split:**
  - `federation.json` and `spicygov-index-profile.json` stay on the live v1 `spicyentities` release (`urn:spicyentities:catalog:public`, `04a4e069`), whose published catalog names the dataset **`entity-identifiers`**.
  - `federation.se2.json` pins SE2 preview `2026-12-28-preview-63x` (`urn:spicyentities:public-v0:catalog`), whose published `public_v0/catalog/catalog.ddk.json` names the dataset **`identifiers`**. All 27 SE2 references (relationships, `federatedImports`, `exactKeyIndex`, and `graphIndex`) use `identifiers`, with `visibility_rank == 0` guards enforced across `rowSearch`, `exactKeyIndex` (`suggestFilters: {"visibility_rank": ["0"]}` on `identifiers` and `entity-successions`), and `graphIndex` (`sourceWhen` on `entities`, `edges`, and `identifiers`, plus `targetWhen` on `refspec` cross-catalog stubs).
  - `federation.se2.json` advances `congressional-tech`, `spicygov`, `spicyregs`, `refspec`, and `eavs-clc` to verified current `current.json` pins while leaving `federation.json` on existing live pins for safe cutover sequencing.
- **Restored `6/6` `graphIndex` & `conduitNodeTables`:** Both `federation.json` and `federation.se2.json` include all six catalogs in `graphIndex` (restoring `refspec` in `federation.se2.json`, plus `executive-order-changes -> executive-orders`) and declare `conduitNodeTables` on all six catalogs.
- **Rulemaking, CBO, SCDB & CRS enrollment (`ddk-18mc`, `ddk-kwb7`):**
  - `spicygov` `rowSearch` uses `24/24` slots in `federation.se2.json` and `23/24` slots in live `federation.json` (`spicygov-index-profile.json`): demotes `agency-stats` (`text: []`), `regulatory-agenda-items`, `rule-targets` (bare integer CFR columns), `court-courts`, `lobbying-activities`, `documents`, `roll-call-votes`, and **`fec-committees`** (House Rule XXIII firewall — kept in `exactKeyIndex` only, zero Hill-to-campaign edges). Enrolls `committee-reports`, `sam-exclusion-observations` (`excludeFromSuperIndex: true`), `oira-reviews` (SE2 `e002374e` where `pk: ["review_key"]`; live `federation.json` uses `cbo-ten-year-budget` in slot #9 pending upstream PK), `oira-meetings` (SE2 `e002374e` where `pk: ["meeting_key"]`; deferred from live `federation.json` / `spicygov-index-profile.json` `rowSearch` because pinned `1c306c21` has no PK — kept in `exactKeyIndex`), `gao-decisions`, `cbo-cost-estimates`, `cbo-estimate-cards`, `scdb-cases`, `fjc-judges`, `sec-enforcement-actions`, `opm-plum-positions`, `administration-policy-statements`, `fara-registrants`, and `epa-tri-facilities` (`excludeFromSuperIndex: true`). Sets `group_by: "report_id"` on `crs-reports` and removes `modify_date` from `dockets.date`.
  - `spicygov` `exactKeyIndex` adds `by_rin`, `by_docket_id`, `by_cfr_ref`, `by_title_and_part` (`colon`), `by_proceeding_id`, `by_comment_period_id`, `by_report_number`, `by_award_key`, `by_uei`, `by_ein`, `by_opportunity_number`, `by_nomination_id`/`by_citation`, `cbo-cost-estimates`, `cbo-ten-year-budget`, and `scdb-cases`.
  - `federation.se2.json` `spicygov` `graphIndex` adds `federal-register-documents <-> federal-register` (`graphIndexOnly: true`, `Date32` vs `Utf8`), `state-program-approvals -> federal-register` (`graphIndexOnly: true`, `Date32` vs `Utf8`), `fr-docket-links -> dockets`/`federal-register`, `oira-reviews -> regulatory-agenda-items`, `rulemaking-lifecycles -> agency-stats`, and `cbo-cost-estimates -> congress-bills`.
  - `spicygov` `court-dockets -> court-courts` edges carry `sourceWhen: {"field": "blocked", "equals": false}` to block withheld dockets.
- **`eavs-clc`, `refspec`, `congressional-tech`, `spicyregs`:**
  - `eavs-clc` `rowSearch` (`12/24`) demotes ZIP/geo lookup dimensions (`usps-fast-facility-routing-2026`, `dim-state`, `dim-county-2020/2022`, `dim-cd-119`, all kept in `exactKeyIndex`), promotes `scotus-shadow-docket-elections`, `policy-survey`, `vra-sec203`, `openfema-disasters` (using `fema_declaration_string`, never bare `disaster_number`), and `dim-vcu-jurisdiction`, and marks micro-grain tables (`verified-voting-2024`, `timeseries`, `dim-vcu-jurisdiction`) `excludeFromSuperIndex: true`. `exactKeyIndex` (`26` tables) adds `dim-vcu-jurisdiction`, `verified-voting-dre-audit-2024-state`, `transparency-scorecard-state`, `mart-1..9`, and `eavs-geo-bridge`.
  - `refspec` drops `notations_json` and `source_release` from `atlas-concepts`, promotes `cfr-parts`, `omb-control-numbers`, `executive-orders`, `agency-registry-aliases`, `agency-registry-components`, `usc-section-names` (`excludeFromSuperIndex: true`), plus `naics`, `psc`, and `courtlistener-courts` (all `excludeFromSuperIndex: true`) in `federation.se2.json` (`12/24`), and adds bidirectional `usc-section-moves` and CFR/OMB/EO lookups to `exactKeyIndex`.
  - `congressional-tech` promotes `meetings`, `committees`, `nominations`, and `videos` (`8/24`), marking `witnesses`, `bills`, and `videos` `excludeFromSuperIndex: true`.
  - `spicyregs` narrows `rowSearch` to its 5 unique/FCC tables (`state-actions`, `state-stages`, `state-comments`, `fcc-proceedings`, `fcc-filings`), dropping all `*_json` strings and `modify_date`.
- **`derivedConcepts` (`15 -> 35`):** Both federation files enroll 35 schema-verified identifier concept URNs declared in the live catalogs (including `rin`, `federal-register-document-number`, `cfr-reference`, `usc-section`, `public-law`, `omb-control-number`, `executive-order-number`, `sec-cik`, `lei`, `cd-120`, `ccn`, `npi`, `committee-code`, `event-id`, `amendment-id`, `nomination-id`, `roll-call-id`, `witness-key`, `package-id`, and `candidate-id`).
- **Pending upstream schema items (not yet added to profiles so `check_index_hygiene` stays fail-closed):**
  - `spicyentities-v2:entities` `public_aliases[]` is pending upstream schema addition (currently only `canonical_name`, `normalized_name`, `entity_subtype`, and `entity_id` are present).
  - `refspec:usc-popular-names` remains out of `rowSearch` until an upstream primary key is declared (`pk: []`).
  - `spicygov:oira-reviews` and `spicygov:oira-meetings` enter `rowSearch` in `federation.se2.json` (`pk: ["review_key"]` / `["meeting_key"]`) and remain deferred from live `federation.json` `rowSearch` (`pk: []` on pinned `1c306c21`; `oira-meetings` stays in `exactKeyIndex`).
  - Staged-cutover upstream `federatedImports` dependency: pinned `refspec` (`95faae82`), `spicygov` (`e002374e`), and `eavs-clc` (`a9bf3162`) still emit pre-SE2 `spicyentities` relationship IRIs (`organization-crosswalk` / `entity-identifiers`), so live `build_federation` on `federation.se2.json` awaits upstream catalog republishing targeting SE2 `identifiers`.
  - `spicygov:court-opinion-clusters` remains out of `rowSearch` pending the clean `blocked=FALSE` projection (`ss-t5cr`).
- **Runtime coverage & truncation notices (`ddk-6h6j`):** Informational truncation notices (`<dataset>:long_rows`) are emitted dynamically by the viewer in `tableNotices` rather than stored as a profile key. UI/API surfaces should continue disclosing OIRA-exempt independent agencies, sampled HCRIS rows, excluded `blocked=TRUE` court opinions/dockets, and House Rule XXIII campaign-finance separation at query time.

## `spicyregs` vs. `spicygov` Overlap

- `spicyregs` exposes **31 datasets** and **17/17 live `federation.json` links** — all 31 datasets and all 17 links remain intact.
- **28 datasets** overlap with `spicygov` (canonical federal rulemaking, Congress, FEC, SAM, court docket, and report tables).
- **3 datasets** are unique to `spicyregs` and serve state-level regulatory workflows: `state-comments`, `state-stages`, and `state-actions`.
- `spicygov` `rowSearch` searches 23 canonical federal tables in live `federation.json` / `spicygov-index-profile.json` and 24 in staged `federation.se2.json` (including abstracts, agency slugs, docket IDs, rule identifiers, CBO, SCDB, GAO decisions, and rulemaking tables; `oira-reviews` and `oira-meetings` enter `rowSearch` in SE2 where primary keys are declared). `spicyregs` `rowSearch` focuses on its 5 unique state-rulemaking and FCC tables (`state-actions`, `state-stages`, `state-comments`, `fcc-proceedings`, `fcc-filings`) while preserving all 31 datasets and 17 federation links.

## `spicygov` Graph & Cross-Catalog Join Stubs

- Regulations.gov `dockets` (`key: ["docket_id"]`) and CourtListener `court-dockets` (`key: ["cl_docket_id"]`) remain strictly separate node tables and are never conflated.
- `spicygov` `graphIndex` includes verified cross-catalog stubs to:
  - `congressional-tech`: `bills` (`bill_id`), `members` (`bioguide_id`), `committees` (`system_code`), `witnesses` (`witness_key`).
  - `refspec`: `agency-projection` (`source_value`) from `agency-stats`, `agency-monthly-volume`, and `comments-index`.
  - `eavs-clc`: `dim-state` (`State_Abbr`) from `openstates-organizations`, `cisa-dotgov-domains`, and `epa-tri-facilities`.
  - `spicyentities` (live `federation.json` / `spicygov-index-profile.json`): `entity-identifiers` (`source_identifier`) from `congress-bills` (`sponsor_bioguide_id`), `court-courts` (`court_id`), `dockets` (`agency_code`), `fec-committees` (`committee_id`), `members` (`bioguide_id`), `usaspending-recipients` (`uei`), and `sec-dera-form345-owners` (`issuer_cik`). Because v1 `entity-identifiers` shares a single `source_identifier` column across identifier systems, every edge `37..43` carries an exact `targetWhen` (`{"all": [{"field": "entity_kind", ...}, {"field": "source_system", ...}]}`) until SE2 migrates all consumers to `identifier_value` + `scheme`.
- `spicygov-index-profile.json` embeds the 16 `spicygov` relationship declarations so standalone `ddk index-build deploy/spicygov/spicygov-index-profile.json --catalog spicygov` resolves every declared graph edge cleanly.
- `sam-entities` (`pk: ["uei", "entity_eft_indicator"]`) stays out of CSR node tables until `entity_eft_indicator` nulls are resolved (null PK parts drop rows during stream assembly). `irs990-filings.ein` is linked inbound from `eavs-clc` in `federation.json` without duplicating an undeclared outbound relationship.
- Geographic joins from `spicygov` attach at state grain (`State_Abbr`) to avoid county-vintage breaks. Any county-level join into `eavs-clc/dim-county-2022` (`county_fips_2022`) must stay vintage-pinned because post-2022 Connecticut replaced 8 counties (`09001..09015`) with 9 Planning Regions (`09110..09190`).
- `maxBlockShardBytes` (`209715200`, 200 MiB) declares the `graph_block_shards_v1` ceiling for `FSGD0003` block-sharded CSR output when scaling past the 5,000,000-edge unsharded cap (up to 50,000,000 edges).

## Following a rule

Search `CMS-2442-F` in the Federal Register docket identifiers. The pinned data identifies document `2024-08363` dated May 10, 2024 and regulation identifier number (RIN) `0938-AU68`. The RIN connects seven Unified Agenda editions, the Regulations.gov docket `CMS-2023-0070`, rule targets and eight OIRA meetings. Dockets, Federal Register documents, House communications, OIRA meetings and rule targets each join one `regulatory-agenda-items` node per matching RIN. The pinned table has 52,313 distinct RINs in 52,313 rows. A single relationship from the RIN node reaches every Unified Agenda edition in one hop. Row search retains the publisher's `agenda_item_id` key.

Both `rule-targets(cfr_title, cfr_part)` and `federal-register-cfr-references(title, part)` point to one RefSpec `cfr-parts(cfr_title, cfr_part)` node per matched part. For this document those parts are 431, 438, 441 and 447 of Title 42. Follow the reverse link to `cfr-part-authorities` and the forward link to `usc-section-names` for U.S. Code authority. Only authority rows with a complete U.S. Code key participate. Keep the part-to-section link E#840 out of the graph. It would connect a rule target to every section of a part.

The rule-target title is text and RefSpec's title is an integer. The two Federal Register tables store publication dates as a date and a string. Their `graphIndexOnly` links use canonical text keys in the graph index. The federation omits those links from typed SQL joins. The other part link uses integer titles on both sides.

House communications can lead from a RIN to a committee, its bills and their cosponsors. The pinned communications have no matching RIN for this example. In lobbying activities, 18 descriptions mention `CMS-2442-F` and one mentions the RIN. Search those descriptions to reach filings, registrants and clients. The graph omits `lobbying-activity-lobbyists` and both links to that table. The activity-to-filing link still carries 3,701,624 edges. A mention alone does not establish a formal link to the rule.

OIRA is the Office of Information and Regulatory Affairs. The pinned `oira-meetings` table has 1,197 distinct complete keys on `(rin, meeting_date, requestor_organization, requestor_name)`. Its `meeting_id` is missing on 839 rows. The `oira-reviews` table has no declared primary key. The candidate `(rin, received_date, stage)` has only 45,007 distinct combinations for 49,274 rows and one incomplete key. Reviews need a stable public review identifier before they can be separate graph nodes.

## Graph capacity

The pinned SpicyGov release emitted **19,591,269 directed edges across all 64 edge types** and registered 14,854,408 nodes, including external stubs. The scheduled build allows **30,000,000 edges**, rounding 1.5 times the measured count up to the next five million. The cap applies before publication. A manual `edge_cap` overrides it.

The count uses the catalog lock with SHA-256 `d5b5f265c823389056e53de35d6f1d3b2e95059625b86812b693b48644323784`. We verified the 54 Parquet files for all 52 internal tables, then counted the output of `iter_graph_streams` by edge type. Independent DuckDB joins matched each count. Internal links require a matching target node. External links count complete source keys as stubs and do not establish that a remote row exists. This measures graph construction before Fast Silicon packs the index.

<details>
<summary>Emitted edges by type in the standalone and live profiles</summary>

| Type | From | To | Edges |
| ---: | --- | --- | ---: |
| 0 | `crs-report-files` | `crs-reports` | 1 |
| 1 | `agency-monthly-volume` | `agency-stats` | 78,734 |
| 2 | `comments-index` | `agency-stats` | 145,733 |
| 3 | `comments-index` | `dockets` | 145,668 |
| 4 | `court-courthouses` | `court-courts` | 3,361 |
| 5 | `court-courts` | `court-courts` | 2,819 |
| 6 | `court-dockets` | `court-courts` | 11,838 |
| 7 | `fec-account-transfers` | `fec-committees` | 69 |
| 8 | `fec-allocated-disbursements` | `fec-committees` | 3,847 |
| 9 | `fec-allocation-bases` | `fec-committees` | 28 |
| 10 | `fec-contribution-profiles` | `fec-committees` | 18 |
| 11 | `fec-debts` | `fec-committees` | 4,220 |
| 12 | `fec-filing-report-observations` | `fec-committees` | 1,700 |
| 13 | `fec-filing-text-observations` | `fec-committees` | 748 |
| 14 | `fec-filings` | `fec-committees` | 159 |
| 15 | `fec-historical-ie-statistics` | `fec-committees` | 614 |
| 16 | `fec-lobbyist-registrations` | `fec-committees` | 13,990 |
| 17 | `fec-outside-spending-spenders` | `fec-committees` | 2,401 |
| 18 | `fec-reference-filing-feed-items` | `fec-committees` | 761 |
| 19 | `sector-classification-evidence` | `fec-committees` | 2 |
| 20 | `bill-vote-references` | `congress-bills` | 19,931 |
| 21 | `bill-vote-references` | `roll-call-votes` | 19,931 |
| 22 | `congress-bills` | `members` | 174,809 |
| 23 | `gao-recommendations` | `gao-reports` | 5,757 |
| 24 | `laws` | `congress-bills` | 2,205 |
| 25 | `org-committee-links` | `fec-committees` | 15,008 |
| 26 | `roll-call-votes` | `congress-bills` | 26,395 |
| 27 | `congress-bills` | `congressional-tech:bills` | 423,295 |
| 28 | `members` | `congressional-tech:members` | 12,771 |
| 29 | `committees` | `congressional-tech:committees` | 817 |
| 30 | `person-identity-decisions` | `congressional-tech:witnesses` | 3,370 |
| 31 | `agency-stats` | `refspec:agency-projection` | 318 |
| 32 | `agency-monthly-volume` | `refspec:agency-projection` | 78,734 |
| 33 | `comments-index` | `refspec:agency-projection` | 145,733 |
| 34 | `openstates-organizations` | `eavs-clc:dim-state` | 2,934 |
| 35 | `cisa-dotgov-domains` | `eavs-clc:dim-state` | 17,300 |
| 36 | `epa-tri-facilities` | `eavs-clc:dim-state` | 21,395 |
| 37 | `congress-bills` | `spicyentities:entity-identifiers` | 174,809 |
| 38 | `court-courts` | `spicyentities:entity-identifiers` | 3,361 |
| 39 | `dockets` | `spicyentities:entity-identifiers` | 282,605 |
| 40 | `fec-committees` | `spicyentities:entity-identifiers` | 90,205 |
| 41 | `members` | `spicyentities:entity-identifiers` | 12,771 |
| 42 | `usaspending-recipients` | `spicyentities:entity-identifiers` | 234,006 |
| 43 | `sec-dera-form345-owners` | `spicyentities:entity-identifiers` | 101,499 |
| 44 | `documents` | `dockets` | 1,873,791 |
| 45 | `documents` | `federal-register` | 437,587 |
| 46 | `dockets` | `regulatory-agenda-items` | 30,403 |
| 47 | `lobbying-activities` | `lobbying-filings` | 3,701,624 |
| 48 | `lobbying-filings` | `lobbying-registrants` | 2,005,594 |
| 49 | `lobbying-filings` | `lobbying-clients` | 2,005,594 |
| 50 | `regulatory-agenda-items` | `unified-agenda` | 241,726 |
| 51 | `rule-targets` | `dockets` | 620,614 |
| 52 | `federal-register` | `regulatory-agenda-items` | 119,021 |
| 53 | `house-communications` | `regulatory-agenda-items` | 2,311 |
| 54 | `house-communications` | `committees` | 5,708 |
| 55 | `bill-committees` | `congress-bills` | 288,352 |
| 56 | `bill-committees` | `committees` | 288,352 |
| 57 | `bill-cosponsors` | `congress-bills` | 2,112,659 |
| 58 | `bill-cosponsors` | `members` | 2,112,659 |
| 59 | `oira-meetings` | `regulatory-agenda-items` | 1,180 |
| 60 | `rule-targets` | `refspec:cfr-parts` | 442,755 |
| 61 | `federal-register-cfr-references` | `refspec:cfr-parts` | 291,074 |
| 62 | `federal-register-cfr-references` | `federal-register` | 296,374 |
| 63 | `rule-targets` | `regulatory-agenda-items` | 427,221 |
| | **Total** | | **19,591,269** |

</details>

## `congressional-tech` Bounded Facets

- `witnesses`: `facets: ["source", "witness_type", "match_basis"]` (`excludeFromSuperIndex: true`; verified low cardinality on 186,088 live rows: `source` = 4 values, `witness_type` = 11 values, `match_basis` = 13 values).
- `people`: `facets: ["grouping_basis"]` (verified low cardinality on 101,890 live rows: 4 values, 100% populated).
- `organizations`: `facets: ["kind", "taxonomy_category"]`.
- `bills`: `facets: ["policy_area", "stage"]` (`excludeFromSuperIndex: true`).
- `meetings`: `facets: ["chamber", "meeting_type", "status"]`.
- `committees`: `facets: ["chamber", "committee_type"]`.
- `videos`: `facets: ["handle"]` (`excludeFromSuperIndex: true`).
