# SpicyGov Federation Index Profiles

This directory holds the six standalone catalog index profiles and the combined federation profiles (`federation.json` live, `federation.se2.json` staged SE2).

## `spicyregs` vs. `spicygov` Overlap

- `spicyregs` exposes **31 datasets** and **17/17 live `federation.json` links** — all 31 datasets and all 17 links remain intact.
- **28 datasets** overlap with `spicygov` (canonical federal rulemaking, Congress, FEC, SAM, court docket, and report tables).
- **3 datasets** are unique to `spicyregs` and serve state-level regulatory workflows: `state-comments`, `state-stages`, and `state-actions`.
- The `spicygov` profile now searches 18 tables. It includes abstracts, agency slugs, docket IDs and rule identifiers. The eight `spicyregs` search tables still include the overlapping rulemaking sources pending publication and caller migration. The profiles retain all 31 datasets and 17 federation links.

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

- `witnesses`: `facets: ["source", "witness_type", "match_basis"]` (verified low cardinality on 186,088 live rows: `source` = 4 values, `witness_type` = 11 values, `match_basis` = 13 values).
- `people`: `facets: ["grouping_basis"]` (verified low cardinality on 101,890 live rows: 4 values, 100% populated).
- `organizations`: `facets: ["kind"]`.
- `bills`: `facets: ["policy_area"]`.
