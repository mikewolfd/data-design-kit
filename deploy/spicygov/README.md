# SpicyGov Federation Index Profiles

This directory holds the six standalone catalog index profiles and the combined federation profiles (`federation.json` live, `federation.se2.json` staged SE2).

## `spicyregs` vs. `spicygov` Overlap

- `spicyregs` exposes **31 datasets** and **17/17 live `federation.json` links** — all 31 datasets and all 17 links remain intact.
- **28 datasets** overlap with `spicygov` (canonical federal rulemaking, Congress, FEC, SAM, court docket, and report tables).
- **3 datasets** are unique to `spicyregs` and serve state-level regulatory workflows: `state-comments`, `state-stages`, and `state-actions`.
- In `rowSearch`, `spicyregs` currently keeps `8` tables including `dockets` and `federal-register` because those entries index `abstract`, `agency_slugs`, and `docket_ids_json` fields not yet present in `spicygov`'s `rowSearch` definitions. Once `spicygov` publishes matching fields and callers switch over, `spicyregs` `rowSearch` can trim to unique state tables while preserving all 31 datasets and 17 federation links.

## `spicygov` Graph & Cross-Catalog Join Stubs

- Regulations.gov `dockets` (`key: ["docket_id"]`) and CourtListener `court-dockets` (`key: ["cl_docket_id"]`) remain strictly separate node tables and are never conflated.
- `spicygov` `graphIndex` includes verified cross-catalog stubs to:
  - `congressional-tech`: `bills` (`bill_id`), `members` (`bioguide_id`), `committees` (`system_code`), `witnesses` (`witness_key`).
  - `refspec`: `agency-projection` (`source_value`) from `agency-stats`, `agency-monthly-volume`, and `comments-index`.
  - `eavs-clc`: `dim-state` (`State_Abbr`) from `openstates-organizations`, `cisa-dotgov-domains`, and `epa-tri-facilities`.
  - `spicyentities` (live `federation.json` / `spicygov-index-profile.json`): `entity-identifiers` (`source_identifier`) from `congress-bills` (`sponsor_bioguide_id`), `court-courts` (`court_id`), `dockets` (`agency_code`), `fec-committees` (`committee_id`), `members` (`bioguide_id`), `usaspending-recipients` (`uei`), and `sec-dera-form345-owners` (`issuer_cik`). Because v1 `entity-identifiers` shares a single `source_identifier` column across identifier systems, every edge `37..43` carries an exact `targetWhen` (`{"all": [{"field": "entity_kind", ...}, {"field": "source_system", ...}]}`) until SE2 migrates all consumers to `identifier_value` + `scheme`.
- `spicygov-index-profile.json` embeds the 8 outbound `spicygov` federation `relationships` so standalone `ddk index-build deploy/spicygov/spicygov-index-profile.json --catalog spicygov` resolves every declared graph edge cleanly.
- `sam-entities` (`pk: ["uei", "entity_eft_indicator"]`) stays out of CSR node tables until `entity_eft_indicator` nulls are resolved (null PK parts drop rows during stream assembly). `irs990-filings.ein` is linked inbound from `eavs-clc` in `federation.json` without duplicating an undeclared outbound relationship.
- Geographic joins from `spicygov` attach at state grain (`State_Abbr`) to avoid county-vintage breaks. Any county-level join into `eavs-clc/dim-county-2022` (`county_fips_2022`) must stay vintage-pinned because post-2022 Connecticut replaced 8 counties (`09001..09015`) with 9 Planning Regions (`09110..09190`).
- `maxBlockShardBytes` (`209715200`, 200 MiB) declares the `graph_block_shards_v1` ceiling for `FSGD0003` block-sharded CSR output when scaling past the 5,000,000-edge unsharded cap (up to 50,000,000 edges).

## `congressional-tech` Bounded Facets

- `witnesses`: `facets: ["source", "witness_type", "match_basis"]` (verified low cardinality on 186,088 live rows: `source` = 4 values, `witness_type` = 11 values, `match_basis` = 13 values).
- `people`: `facets: ["grouping_basis"]` (verified low cardinality on 101,890 live rows: 4 values, 100% populated).
- `organizations`: `facets: ["kind"]`.
- `bills`: `facets: ["policy_area"]`.
