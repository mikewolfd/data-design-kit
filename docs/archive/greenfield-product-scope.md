# Greenfield Product Scope: Fresh SpicyGov and Fresh Congress

> **Archived.** A November 2026 record, kept as written. See [implementation status](../implementation-status.md) and the [backlog](../work-backlog.md) for the current state.

**Date:** November 14, 2026  
**Status:** Canonical Greenfield Scope Decision (`ddk-arnm`)  
**Context:** Wave 1 Delivery for Data Design Kit (DDK), DocSpec, SpicyGov, and Congress  
**Governing Intent:** **Performance first, Quality second, Transparency third**

---

## 1. Executive Summary & Product Vision

This document defines the complete product scope, source families, history intervals, acquisition modes, relationships, consumers, and explicit keep/replace/drop boundaries for both greenfield applications:

1. **Fresh SpicyGov:** The greenfield regulatory research and public participation platform replacing the legacy SpicyRegs and experimental prototype implementations.
2. **Fresh Congress:** The greenfield legislative, oversight, and institutional accountability platform replacing legacy `congressional-tech`.

Both applications are built on the shared architectural foundation:
- **Maintained source readers** (`spicy_docs` and `congress_api`) own acquisition, parser byte custody, and publisher-specific format decoding.
- **DocSpec** owns native query planning, DataFusion SQL execution, durable lifecycle phases, protection, and selection authority.
- **DDK** owns authoritative ODCS dataset schemas, ODPS product definitions, catalog metadata resolution, and standards-compliant discovery/interchange (DCAT 3, OpenLineage).
- **Generic DDK Viewer** provides the shared web interface via theme configuration, parameterized lookup recipes, reading pane, source-original inspector, and bounded exploratory SQL lab.

Neither application maintains a custom web frontend, parallel publication controller, per-row receipt reconstruction engine, or shadow key registry.

---

## 2. Fresh SpicyGov Product Scope

### 2.1 Initial User Question & Vertical Slice
- **Initial User Question:** *"What public comments were submitted on proposed rule `ACF-2026-0595-0001` in docket `ACF-2026-0595`, what do the comment bodies say in plain English, and what exact publisher original bytes verify them?"*
- **Bounded Vertical Slice Status:** Delivered and verified on November 13, 2026. Binds 4 exact retained originals (1 docket, 1 proposed rule, 2 comments across separate Parquet members) through normalized text presentation, native DataFusion joins, ODPS/DCAT/OpenLineage catalogs, and the generic DDK viewer with theme configuration.

### 2.2 Complete Required Source Families
For final acceptance, SpicyGov requires the following source families:

1. **Regulations.gov (eRulemaking):**
   - *Entities:* Dockets, Documents (Proposed Rules, Final Rules, Notices, Supporting Materials), Public Comments, Comment Attachments.
   - *Fields:* Docket ID, Document ID, Comment ID, Agency Acronym, Title, Abstract, Full Text, Submit Date, Receive Date, Comment Due Date, Post Date, Organization, Attachment Metadata (file size, format, download URL).
2. **Federal Register (National Archives & Records Administration / GPO):**
   - *Entities:* Daily Issues, Proposed Rules, Final Rules, Notices, Presidential Documents (Executive Orders, Proclamations).
   - *Fields:* Document Number, Citation (Volume/Page), Publication Date, Effective Date, Comment Close Date, Regulation Identifier Number (RIN), CFR Titles/Parts affected, Agency codes, Full XML/HTML text.
3. **Office of Information and Regulatory Affairs (OIRA / RegInfo.gov):**
   - *Entities:* EO 12866/14094 Regulatory Reviews, Unified Agenda of Regulatory and Deregulatory Actions, Significant Regulatory Determinations (Section 3(f)(1) economically significant determinations).
   - *Fields:* RIN, Agency, Stage of Rulemaking, Title, Economic Significance status, Date Received, Date Completed, Review Outcome (Consistent without Change, Consistent with Change, Withdrawn).
4. **State Regulatory Catalogs (Qualified Extensions, e.g. Virginia Town Hall):**
   - *Entities:* State regulatory stages, chapters, and public comments.
   - *Status:* Classified as an ordinary optional/deferred source inventory dataset under `ddk-251s`. Not a blocking core gate for initial federal release.

### 2.3 History Intervals
- **Regulations.gov:**
  - Modern API v4 primary window: 2000 to present (active continuous refresh).
  - Retrospective historical dockets: 1995–1999 where digitised records exist.
- **Federal Register:**
  - Structured bulk XML & JSON: 1994 to present (daily update frequency).
  - Historical digitized issues: 1936 to 1993 (retained as document originals and locator citations).
- **OIRA Reviews & Unified Agenda:**
  - Regulatory reviews under EO 12291 & EO 12866: 1981 to present.
  - Semi-annual Unified Agenda editions: 1995 to present.

### 2.4 Core Entity Relationships
- **Docket to Document:** `dockets.docket_id = documents.docket_id` (One-to-Many).
- **Document to Comment:** `documents.document_id = comments.document_id` (One-to-Many).
- **Comment to Attachment:** `comments.comment_id = attachments.comment_id` (One-to-Many).
- **Rule to OIRA Review:** `documents.rin = oira_reviews.rin` (Temporal Many-to-Many linked across rulemaking stages).
- **Rule to Enabling Statute:** `documents.statutory_authority = public_laws.citation` or `bills.bill_id` (Many-to-Many).
- **Docket to Daily Comment Volume Summary:** `dockets.docket_id = docket_daily_volumes.docket_id` (One-to-Many precomputed summary).

### 2.5 Acquisition Modes
- **Immutable Bulk Data:**
  - Federal Register annual and daily bulk XML archives.
  - Regulations.gov bulk document and comment snapshots (where agency bulk dumps are provided).
- **Mutable Paged API:**
  - Regulations.gov API v4 endpoints (dockets, documents, comments) subject to per-key rate limits and comment modifications during open comment windows.
- **Dated / Versioned Document Releases:**
  - Federal Register daily issues and Public Inspection desk releases.
  - Unified Agenda semi-annual publication snapshots.
- **Unstructured / Semi-Structured Binaries:**
  - PDF/DOCX comment attachments and supporting economic analyses (requiring Docling/OCR extraction).

### 2.6 Required Consumers
- **HTTP API:** Fast read-only parameterized endpoints for docket lookups, comment pagination, and compact availability summaries.
- **Model Context Protocol (MCP):** AI agent tools for schema discovery, parameterized recipes, and bounded read-only analytical SQL queries.
- **Generic DDK Viewer:** Browser UI with SpicyGov theme, task-oriented docket search, reading pane, source inspector, and SQL query lab.
- **CLI & Immutable Downloads:** Command-line query tools and anonymous immutable Parquet downloads for independent researchers.

---

## 3. Fresh Congress Product Scope

### 3.1 Initial User Question & Core Legislative Journey
- **Initial User Question:** *"Which members of Congress voted against final passage of public law measures that were referred to the House Committee on Energy and Commerce during the 118th Congress, and what campaign finance contributions did they receive from affected PACs?"*
- **Legislative Journey:** Navigate from a bill (`118-hr-3590` or `118-hr-1`) → bill actions & committee hearings → roll call floor votes (`118-house-2-99`) → member voting ballots (`P000197`) → member Bioguide profile → FEC campaign committee receipts (`C00123456`) → underlying GovInfo package originals (`BILLS-118hr1ih`).

### 3.2 Complete Required Source Families
For final acceptance, Congress requires the following source families:

1. **Legislative Status & Bill Text (Congress.gov / GPO GovInfo):**
   - *Entities:* Bills, Resolutions, Amendments, Bill Status Actions, Summaries, Sponsors, Cosponsors, Public Laws.
   - *Fields:* Congress, Bill Type, Bill Number, Canonical Bill ID (`119-hr-1`), Title, Official Title, Short Title, Introduction Date, Current Status, Chamber of Origin, Policy Area, Legislative Subjects, Sponsor Bioguide ID, Text Versions (IH, RH, EAS, ENR).
2. **Floor Votes & Roll Calls (House & Senate Clerks):**
   - *Entities:* Roll Call Votes, Vote Summaries, Member Ballots.
   - *Fields:* Roll Call ID (`119-house-2-99`), Congress, Chamber, Session, Roll Call Number, Vote Date, Question/Issue, Result, Bill ID (if tied to a measure), Total Yea/Nay/Present/Not Voting, Party Breakdowns, Member Bioguide ID, Member Vote Cast (Yea, Nay, Present, Not Voting).
3. **Committee Hearings, Meetings & Transcripts (House, Senate, GPO CHRG):**
   - *Entities:* Committee Meetings/Hearings, Witness Rosters, Witness Statements, GPO CHRG Official Transcripts.
   - *Fields:* Event ID, Chamber, Committee Code, Sub-committee Code, Hearing Title, Date/Time, Room, Bill References, Witness Name, Witness Organization, Witness Position, Transcript GovInfo Package ID (`CHRG-118hhrg...`), Transcript Text.
4. **Congressional Biography & Directory (Bioguide & Clerk Rosters):**
   - *Entities:* Members, Terms of Service, Committee Assignments, Leadership Positions.
   - *Fields:* Bioguide ID (`P000197`), First Name, Last Name, Official Name, Party, State, District, Chamber, Term Start/End, Committee ID, Committee Role (Chair, Ranking Member).
5. **Financial Disclosures & Disbursements (House SOD, Senate Disbursements, Clerk OEC):**
   - *Entities:* House Statement of Disbursements (SOD) line items, Senate Disbursements, Member Financial Disclosures (Periodic Transaction Reports / Annual PTR).
   - *Fields:* Record ID, Chamber, Year, Quarter, Organization/Office, Program, Budget Category, Vendor/Payee, Description, Transaction Date, Amount (cents), Bioguide ID (where attributable to a member's office).
6. **Campaign Finance (Federal Election Commission / FEC Bulk):**
   - *Entities:* Candidates, Committees, Contributions, Disbursements, Independent Expenditures.
   - *Fields:* FEC Candidate ID (`H6CA05025`), FEC Committee ID (`C00123456`), Election Cycle (e.g. 2024), Office Sought, State, District, Bioguide Cross-reference, Contribution Date, Contribution Amount, Contributor Name, Contributor Employer/Occupation.
7. **Official Recordings & Broadcasts (House Video Streams, Senate Media):**
   - *Entities:* Hearing Recordings, Floor Proceedings, YouTube Video Metadata, Timestamps.
   - *Fields:* Recording ID, Event ID, Platform, Media URL, Duration, Published Date, Closed Caption / Subtitle Text.

### 3.3 History Intervals
- **Digitized Legislative Bills & Status:**
  - 103rd Congress (1993) to 119th Congress (present): Complete digitized bill text versions, actions, and committee referrals.
  - 93rd Congress (1973) to 102nd Congress (1992): Structured bill metadata, titles, and basic status history.
  - 1st Congress (1789) to 92nd Congress (1972): Historic public laws and statutes at large citations.
- **Roll Call Floor Votes:**
  - House electronic voting & Senate roll calls: 101st Congress (1989) to 119th Congress (present).
- **Committee Hearings & Transcripts:**
  - Modern GPO CHRG XML/PDF transcripts: 105th Congress (1997) to 119th Congress.
  - House committee meeting XML data: 113th Congress (2013) to present.
- **Bioguide Member Profiles:** Complete historic coverage (1789 to present).
- **Disbursements:**
  - House SOD: Q3 2009 to present (quarterly CSV and PDF files).
  - Senate Disbursements: 2011 to present.
- **Campaign Finance (FEC):** Two-year election cycles from 1979–1980 through 2025–2026.

### 3.4 Core Entity Relationships
- **Bill to Member (Sponsor/Cosponsor):** `bills.sponsor_bioguide_id = members.bioguide_id` (Many-to-One); `bill_cosponsors.bioguide_id = members.bioguide_id` (Many-to-Many).
- **Bill to Roll Call Vote:** `roll_calls.bill_id = bills.bill_id` (One-to-Many; measure may have multiple votes: passage, amendments, cloture).
- **Roll Call to Member Ballot:** `member_ballots.roll_call_id = roll_calls.roll_call_id` and `member_ballots.bioguide_id = members.bioguide_id` (Many-to-One composite).
- **Bill to Committee Hearing:** `hearing_bill_refs.bill_id = bills.bill_id` and `hearing_bill_refs.hearing_id = hearings.hearing_id` (Many-to-Many).
- **Hearing to Witness:** `hearing_witnesses.hearing_id = hearings.hearing_id` (One-to-Many).
- **Hearing to Transcript:** `hearings.package_id = transcripts.package_id` (One-to-One / Many-to-One).
- **Member to FEC Candidate:** `members.bioguide_id = fec_candidate_links.bioguide_id` (One-to-Many across offices and election cycles).
- **Member to Disbursements:** `members.bioguide_id = disbursements.office_bioguide_id` (One-to-Many).

### 3.5 Acquisition Modes
- **Immutable Bulk Data:**
  - GovInfo bulk data (BILLS, BILLSTATUS, CHRG, CRPT) via bulk downloads.
  - FEC master files and contribution ZIP files.
  - House SOD bulk quarterly CSV downloads.
- **Mutable Paged API:**
  - Congress.gov API v3 (for real-time current Congress updates, amendments, and floor schedules).
- **Dated / Versioned Document Releases:**
  - Congressional Record daily issues (CREC).
  - Daily House & Senate committee meeting calendar feeds.
- **Unstructured / Semi-Structured Binaries:**
  - Scanned PDF financial disclosures and legacy disbursement reports requiring OCR extraction.

### 3.6 Required Consumers
- **HTTP API:** High-throughput read endpoints for bills, roll-calls, members, and hearings.
- **Model Context Protocol (MCP):** AI tools providing legislative research, bill status checks, member voting records, and cross-table exploratory analysis.
- **Generic DDK Viewer:** Comprehensive congressional explorer with custom Congress theme, bill reading panes, roll call matrices, and SQL query lab.
- **CLI & Immutable Downloads:** Command-line interface and direct immutable Parquet downloads by Congress and collection.

---

## 4. Explicit Keep / Replace / Intentional-Drop Decisions

| System Area | Keep (Preserved Value) | Replace (Greenfield Modernization) | Intentional Drop (Superseded & Excluded) |
|---|---|---|---|
| **Ingestion & Readers** | Maintained readers (`spicy_docs`, `congress_api`) with byte-hashed parser version pins and raw original custody. | Ad-hoc Python downloaders and custom retry scripts → DocSpec managed acquisition and durable job execution (`ddk-p6kl`). | Brittle HTML DOM-scraping workarounds where official APIs or bulk data exist; uncoordinated client-side scraping loops. |
| **Data Modeling & Storage** | Immutable column-oriented Parquet files partitioned by stable domains (Congress, agency, docket year). | Legacy `legislative_data.py` Parquet copies and ad-hoc `SPICY_SCHEMAS` patches (`ss-k7jw`) → shared canonical ODCS schemas and pure DDK definitions. | Duplicate shadow Parquet tables copied between repositories; duplicate key registries. |
| **Catalog & Contracts** | ODCS v3.2.0 data contracts, ODPS v1.1.0 data product specifications, and strict JSON Pointer provenance. | Custom schema registry and hand-rolled table metadata → DDK evidence-bound catalog with native DocSpec directory observations. | Unbound design-graph artifacts (`design.schema.json`), bundle manifests (`bundle.schema.json`), and standalone Substrait validation requirements. |
| **Transformation Pipeline** | Exact DataFusion SQL transformations, explicit type casts, and deterministic numeric representations. | Custom multi-process pipeline runners and bespoke intermediate SQLite files → native DocSpec job steps with retained witnesses (`DDK-CATALOG-012`). | Unmaterialized duplicate CTE executions; intermediate transformation layers outside DocSpec custody. |
| **Quality & Verification** | Complete row/column coverage, non-null guarantees, independent oracle expectations, and raw check independence. | Repetitive full-dataset scanning on read → native SQL quality counters evaluated within the job run (`dr-y2qm`) and retained in catalog metadata. | Decaying prose facts in documentation; truthiness reductions masking null/empty errors; blind acceptance without negative cases. |
| **Serving & Delivery** | Bounded exploratory SQL, exact-release selection, and parameterized recipe lookups. | Separate custom web backends (Flask/FastAPI/Node servers) → unified generic DDK viewer and shared DocSpec HTTP/MCP serving adapter (`ddk-citj`). | Monolithic client-side search index downloads (upstream multi-hundred MB browser bundles); unauthenticated mutable write endpoints. |
| **Record Navigation** | Exact key navigation, row actions carrying release context into recipes, and answer-to-original verification links. | Hardcoded URL string concatenations → declarative row actions (`ddk-pi9u`) using canonical scoped keys and publisher-native locators. | Invented citation schemes lacking publisher byte custody; untyped generic string search pretending to be record linkage. |

---

## 5. Record-Content Search Ownership Decision

### 5.1 The Search Decision Framework
A key user need in regulatory and legislative research is discovering records by textual content (e.g., finding all comments addressing *"liquid natural gas export facilities"* or searching hearing transcripts for *"algorithmic pricing collusion"*).

Catalog-level name/metadata search does not satisfy this requirement. An explicit product decision is required between two viable candidates:

- **Candidate A: Bounded DataFusion SQL Route**
  - *Mechanism:* Execute streaming DataFusion SQL queries (`WHERE text ILIKE '%term%'` or regex matching) directly over partitioned Parquet members via DocSpec.
  - *Advantages:* Zero additional index build infrastructure; zero additional storage overhead; instantaneous freshness upon Parquet publication; 100% consistent with relational filtering; zero risk of index drift.
  - *Trade-offs:* Cold full-table scans over large text columns consume CPU and memory bandwidth; higher latency on multi-gigabyte text corpora (e.g. 5–10 seconds for 30 GiB of comments).
- **Candidate B: Maintained `spicysearch` Owner (Tantivy / BM25 Inverted Index)**
  - *Mechanism:* Maintain a specialized search owner compiling immutable inverted index shards (Tantivy / BM25) during catalog publication, published as companion artifacts.
  - *Advantages:* Sub-second query latency (p95 < 100 ms) across tens of millions of records; full BM25 term weighting, token stemming, and phrase matching.
  - *Trade-offs:* Additional publication phase; index disk footprint (typically 10–18% of raw text size); must be rebuilt or incrementally merged on updates; requires maintaining an index engine dependency.

### 5.2 Greenfield Decision
**Decision:** Adopt a **two-tier architecture with clean benchmark precommitments**:
1. **Default Path (Tier 1):** Implement and benchmark **Candidate A (Bounded DataFusion SQL Route)** as the baseline. For focused dockets, single Congresses, and targeted analytical queries, DataFusion SQL streaming scans with predicate pushdown are the simplest, most transparent architecture.
2. **Benchmark Gate (`ddk-zxlb`):** Candidate B (`spicysearch`) is promoted to production search owner **if and only if** benchmark evidence demonstrates that Candidate A violates the precommitted workload budgets (specifically: whole-corpus comment text search exceeding 5.0s p95 latency or 4 GiB peak memory under concurrent query load).
3. **No Dual Architecture:** Whichever candidate is selected based on `ddk-zxlb` measurements becomes the single authoritative search owner. No second search engine or parallel indexing framework shall be deployed without verified necessity.

### 5.3 Result Quality Criteria
Regardless of the underlying engine, the search interface must satisfy:
1. **Case-Insensitive Token & Phrase Matching:** Exact phrase matching (`"clean air act"`), Boolean operators (`AND`, `OR`, `NOT`), and prefix wildcards.
2. **Deterministic Ranking:** Relevance scores must be deterministic and transparent; secondary sort tie-breaker must default to record chronological date (`receive_date` or `vote_date`).
3. **Release & Disclosure Binding:** Search operations MUST bind strictly to the exact catalog release and respect field/row-level disclosure rules. Withheld or redacted fields (e.g. non-disclosed submitter PII) must never appear in search snippets.
4. **Exact-Hit Navigation:** Every search hit must return the complete canonical key (`docket_id` + `comment_id`, or `congress` + `bill_id`) and row position, enabling the user to transition with one click into the generic DDK viewer reading pane or inspect original source bytes.

### 5.4 Three-Tier Request & Routing Seam Contract (Viewer ↔ DDK ↔ DocSpec)
To ensure seamless execution without architectural orphans (SFAR Finding 11), the search path is strictly partitioned across three tiers:
1. **Viewer UI Tier (`Workspace.tsx` / Recipe Search Form):**
   - Captures user query terms `q`, scope constraints (`docket_id`, `congress`, `date_range`), and requested pagination limit (default 25, max 100).
   - Issues a structured JSON request to the DDK serving endpoint `GET /api/v1/search?q={query}&catalog={id}&release={rel}`.
   - Renders search result cards with highlighted matching snippets, relevance scores, and explicit 1-click drill-down links to the Reading Pane (`/record?dataset={ds}&key={key}`) and Source Original Inspector (`/original?uri={uri}`).
2. **DDK Serving & Catalog Tier (`ddk.catalog_query` / HTTP & MCP Serving):**
   - Validates that the requested `catalog` and `release` correspond to an admitted, immutable release.
   - Enforces the project's **Public Disclosure Policy**: redacts private/internal fields and masks PII before generating queries or returning snippets.
   - Resolves target dataset representations (e.g., Regulations.gov comment text or Congressional hearing transcript members).
   - Routes execution to the configured engine:
     - *Candidate A (DataFusion SQL):* Constructs a parameterized, bounded DataFusion SQL query with `ILIKE` / regex predicates, pushing filters into the native scan.
     - *Candidate B (`spicysearch` Owner):* Forwards the search request to the local `spicysearch` service, specifying the release index shard.
   - Formats the response into standard DDK search receipts containing matched record keys, score, snippet, and canonical URI (`urn:congress:bill:...`, `urn:spicygov:comment:...`).
3. **DocSpec Native Execution Tier (`owner_worker` / DataFusion Pipeline):**
   - *For Candidate A:* Streams row groups from partitioned Parquet files within the 12.0 GiB DataFusion memory pool, applies projection to read only text and primary key columns, enforces query deadlines (15s hard timeout), and returns Arrow record batches.
   - *For Candidate B:* Executes inverted index term lookups over memory-mapped Tantivy shards, retrieving posting lists and returning candidate document positions.
   - Under both paths, native execution is strictly read-only and respects resource kill limits.

---

## 6. Gap Ownership and Traceability

This table records the gaps and evidence as of the November 14 scope decision. Every DDK ticket it names has since closed. The status of the `dr-*` tickets was not checked. See the [backlog](../work-backlog.md) for later evidence and remaining gaps.

| Gap Identifier | Description | Owning Ticket | Primary Owner Role | Required Stage | Current Evidence |
|---|---|---|---|---|---|
| **GAP-SERV-01** | Whole public table remote browsing & member binding | `ddk-citj` | DDK / DocSpec Serving Owner | Implementation & Acceptance | Local flat Parquet directory reads verified; remote member resolution open. |
| **GAP-SERV-02** | Cold-read identity & selective page decoding | `ddk-eu0k` / `dr-agq0` | DocSpec Native Runtime Owner | Measurement & Acceptance | Parquet directory hashing requires full read; selective page decode in progress. |
| **GAP-SERV-03** | Exact decimal query parameters and outputs | `dr-rtdp` | DocSpec Native Runtime Owner | Implementation & Measurement | String cast workaround verified; native decimal parameter transport open. |
| **GAP-REFR-01** | Source acquisition and scheduled delta refresh | `ddk-p6kl` | Source / Pipeline Owner | Integration & Acceptance | Static historical cohorts verified; scheduled API refresh open. |
| **GAP-PUBL-01** | Coherent whole-job remote publication | `ddk-5svu` | Shared Publication Owner | Implementation & Acceptance | Local lock/catalog artifacts verified; remote atomic publish/readback open. |
| **GAP-COV-01** | Release-wide availability summaries vs page scans | `ddk-251s` | DDK Metadata / Product Owner | Implementation & Acceptance | Compact companion summaries designed; publisher SQL integration open. |
| **GAP-NAV-01** | Complete typed row actions to related records & originals | `ddk-pi9u` | Generic Viewer / DDK Owner | Integration & Acceptance | Flat text-key recipe actions verified; typed compound keys open. |
| **GAP-SURF-01** | Greenfield release surface simplification (F7) | `ddk-aw0v` | DDK Specification Owner | Implementation & Acceptance | Surface map authored (Phase 1); normative removals pending (Phase 2). |

---

## 7. Delivery Order & Next Steps

1. **Wave 1 Immediate:** Commit canonical product scope (`ddk-arnm`), precommitted workload budgets (`ddk-zxlb`), scoped cross-product keys (`ddk-v2x8`), and surface map (`ddk-aw0v`).
2. **Wave 2 Serving & Access:** Implement remote logical table member bindings, exploratory SQL, and compact availability summaries (`ddk-citj`, `ddk-251s`).
3. **Wave 3 Acquisition & Publication:** Connect maintained source readers to DocSpec lifecycle jobs and publish unified remote catalog releases (`ddk-p6kl`, `ddk-5svu`).
4. **Wave 4 Acceptance & Release:** Complete final application acceptance on real data cohorts for SpicyGov (`ddk-z8mp`, `ddk-x3uy`) and Congress (`ddk-h9l3`, `ddk-8ror`).
