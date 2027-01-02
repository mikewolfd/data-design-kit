# Follow records across DDK catalogs

Start with the [public federation pointer](https://data.spicygov.ai/ddk-catalogs/federation/current.json).
A participating catalog may also advertise this address as `federation.url` on its own
`ddk-remote-pointer-v1` document. Read the `schema_version` at each step.

1. From `ddk-federation-pointer-v1`, fetch `federation.url`. Verify the byte size and SHA-256 against the pointer.
2. In `ddk-federation-v1`, inspect `catalogs`. Each registration has a release ID, catalog URL and lock URL with separate hashes. Use the pinned files for reproducible metadata. A member's `current` can advance independently.
3. Fetch `graph.url` and check its hash. Each edge in `ddk-record-graph-v1` represents an equality join. Each endpoint's `node` indexes the zero-based `nodes` array. Read the single `location` or pass the ordered `members[].path` list to `read_parquet`. A file may also carry the `footerSha256` and `etag` that its catalog pins, for readers that fetch only some columns. For partitioned files with `hiveTypes`, enable `hive_partitioning` and pass that map as `hive_types` to preserve virtual keys. Check pinned file hashes individually. Keep the version and representation IDs with the result. A `live_external` file can change independently of the lock. Its `observedByteSize` records an earlier observation. Save the identity of the bytes read if you need to replay a result.
4. Fetch `ontology.url` (when present) and verify its byte size and SHA-256. `ddk-federation-ontology-index-v1` carries the lightweight cross-stack concept index, summary counts, declared imports, viewer links, and content-addressed SHA-256 pins for concept shards (`objects/<sha256>/ontology-concepts-<NNN>.json`, `ddk-federation-ontology-slice-v1`, targeting `<= 240 KiB` and strictly `<= 256 KiB` per multi-item shard). Viewers and clients can read only the index (`GET /api/ontology?view=index`) or the exact shards needed for specific concepts (`GET /api/ontology?concepts=…`) without downloading full member catalogs.
5. Review the optional SQL examples, checking size and SHA-256 first. Run them in DuckDB with `httpfs`. Use a descriptive user agent for public reads. No graph service or DDK installation is needed.

## Two different questions

**Which paths exist?** Run `example.routes.url` to find a short candidate with a recursive common table expression (CTE). Edit the two dataset selectors and the hop limit to explore another pair. This query reads only the graph. It skips relationships that require explicit rejection of null keys and rules out contradictory equality tests on the same intermediate row. The shortest route can differ from the example path.

**Which records actually match?** Run both statements in `example.duckdb.url`. Each starts with its own key. In SpicyGov the longer example connects the EPA crosswalk to the congressional witness organization anchor through the regulatory statistics and RefSpec registry. The result shows up to 25 ordered key sequences and the number of joined row combinations for each (`matching_rows`). A successful return trip need not produce a unique row.

To use another route, keep each edge ID and direction returned by the CTE. With DDK installed, `ddk.federation.traversal_sql(graph, path, start="…", end="…")` returns the two SQL statements for a verified graph and path. Seeds filter the first join column at each end. The example generator accepts `skip` and `match` null handling. Handle `reject` explicitly in a consumer that reports invalid record keys.

When constructing joins yourself, swap the **entire** source and target for a reverse step. Compare every field pair in order. Apply a single `when` or every clause in `when.all` to its own dataset, including when walking backwards. Skip null keys for `skip`, reject them for `reject`, and use `IS NOT DISTINCT FROM` for `match`. Never infer identity from matching column names alone.

## Build and publish a federation

The [SpicyGov profile](../deploy/spicygov/federation.json) supplies the public base URL, exact registrations, supplemental relationships and an optional worked path. Run from the repository root with each locked public catalog output under its registration name.

```sh
ddk federation deploy/spicygov/federation.json --output out/federation \
  --peer-catalog congressional-tech=inputs/congressional-tech \
  --peer-catalog eavs-clc=inputs/eavs-clc \
  --peer-catalog refspec=inputs/refspec \
  --peer-catalog spicyentities=inputs/spicyentities \
  --peer-catalog spicygov=inputs/spicygov \
  --peer-catalog spicyregs=inputs/spicyregs
```

The build works offline and writes to a new directory. To add a catalog, register its public ID, title, lock hash, release catalog URL and current pointer. Supply its directory and rebuild. Prefer publisher-declared imports. For independently released catalogs, declare a supplemental link once with the ordered keys and identifier conditions on each endpoint. The index and viewer derive both directions. Test real records after changing a lock or adding a join.

### Opt-in cross-catalog join derivation

A federation profile may enable deterministic join derivation across member catalogs by setting `"deriveJoins": true` (default `false`). Derivation uses declared metadata only—never column-name heuristics or `exactMatch`/`closeMatch` traversal:

- Each side must declare `conceptKind: "identifier"` on its own catalog's concept row with exact concept IRI equality, identical top-level scalar `logicalType`, and public disclosure.
- At least one catalog in a pair must declare a non-virtual single-column `dataset_version` primary key (`identities[].kind == "key"` with one top-level disclosed field; composite keys, virtual keys, and non-version scopes never qualify). When both catalogs declare anchors for a concept, only anchor-to-anchor edges are emitted; when one catalog declares anchors, those anchors pair with all matching columns in the peer catalog; when neither declares an anchor, no edges are derived.
- Hand-written `relationships`, catalog links, and reviewed `federatedImports`—including `when`-guarded joins—always take precedence and suppress unconditional derived edges on the same endpoint pair. Derived edges carry `origin: "derived"`, `concept`, `nulls: "skip"`, and a deterministic `urn:ddk:federation:derived:<sha256[:16]>` ID.
- Scope and exclude derived edges explicitly (all references fail closed if unknown or padded with whitespace):
  - `"derivedConcepts": [...]`: exact concept IRI allowlist.
  - `"derivedAnchors": [...]`: optional allowlist of `{"catalog", "dataset"}` or `{"catalog", "dataset", "field"}` anchors. Pin canonical spine tables (for example `dim-county-2022`, `dim-state`, `irs-eo-bmf`) when a catalog also contains volatile, summary, or error/unresolved tables with single-column primary keys (such as `discovery-signals` or `agency-projection-unresolved`) that should not act as fan-out anchors.
  - `"excludeDerived": [...]`: entries may be a derived edge ID string, a concept IRI string, `{"catalog", "dataset"}`, `{"catalog", "dataset", "field"}`, or an unordered endpoint pair `{"source": {"catalog", "dataset", "field"}, "target": {"catalog", "dataset", "field"}}`.

The SpicyGov deployment uses the Data & Democracy state, county and congressional
district tables as geography anchors. Postal abbreviations and two-digit state
codes have separate keys. County boundaries and congressional district codes
must match the same vintage. A district number without a state cannot identify
a congressional district. The American Community Survey
county table identifies observations by vintage, county and measure. It can
refer to a county without serving as the county anchor.

When replacing a manual link, first publish the anchor policy with all explicit
links intact. Check both directions on real records. Compare the proposed
replacement with the pinned graph, including its key order, null handling and
conditions. Update any example steps to use the new ID and direction. Pass only
the reviewed former IDs to `allow_removed_joins` on that refresh, then check
both directions again. Keep links that have a condition, require multiple
fields, or lack a matching identifier and a single-field anchor.

A profile relationship with `graphIndexOnly: true` must name an explicit federation edge in the source catalog's `graphIndex`. Both endpoints must disclose the same number of key fields. The graph index compares canonical text components, preserving leading zeroes. The compiler excludes these links from `ddk-record-graph-v1` and its SQL overlap checks. When `_public_offers` strips private `.internal` `graphIndex` offers from the published `profile.json`, it also strips `graphIndexOnly: true` links that depended solely on those omitted offers so published profiles round-trip cleanly. Use this option for published keys that share a text representation but differ in logical type.

During `ddk federation refresh`, every explicit and derived cross-catalog link records distinct key counts, `sharedKeys`, `sourceOverlap`, and `targetOverlap` in `checks.json`. Explicit links with zero shared keys fail the refresh. For derived links, blank/whitespace-only string keys are excluded from matching, and edges with zero shared keys (`zero_overlap`) or physical text-vs-numeric mismatches (`type_mismatch`) are recorded under `droppedDerived` and pruned by endpoint pair via `excludeDerived` before rebuilding `record-graph.json`, `federation.json`, `ontology-index.json`, VoID linksets, and `current.json`; final monotonicity checks still guard against unexpected removals of previously published links, and reruns against unchanged member releases skip Parquet scans cleanly.

Use `ddk.federation_publish.publish_federation(profile, peers, storage=store, expected_pointer=expected, read_public=fetch)` to publish. The storage port addresses keys relative to the public host root. Provide an anonymous HTTPS reader returning bytes and an explicit `ExpectedPointer.absent()` for first publication or `ExpectedPointer.present(etag, sha256, size)` for replacement. The publisher verifies member metadata, creates immutable objects, checks their public bytes, then conditionally updates and reads back the pointer. If a post-write readback fails, inspect the live pointer before retrying.

Use `ddk publish-external <descriptor.json> --output <catalog-dir> --federation-url <URL>` on compact member publications to advertise the federation pointer on the member's `current.json` without overriding member release selection. For an existing release, `link_member(current_url, federation_url, storage=store, expected_pointer=expected, read_public=fetch)` requires the exact prior pointer and verifies the selected catalog and lock against the federation before adding the discovery link. Release selection stays with each publisher.

For a manual replacement, first compare each member’s active release and lock with the profile. Recheck any imports that name a changed lock. Review the staged graph, then replace the federation pointer using the previous object’s ETag, digest and size. If interrupted, compare the stored and public bytes with the staged pointer before retrying. If both match, continue with verification. If the stored pointer matches and the public copy lags, wait for delivery. Stop on an unexpected selection. Compare the viewer’s active lock hashes and record graph with the published graph before announcing the refresh.

## Refresh an existing federation

Run a dry check against a live published federation pointer without needing a local or packaged `federation.json` profile. Install the `federation` extra for DuckDB. The command discovers and verifies the reviewed declarative profile pinned under `profile` (`objects/<sha256>/profile.json`) on the published `ddk-federation-v1` release, checks public member metadata, and, for a changed candidate, reads only the key and condition columns needed to check joins. It makes no remote writes.

```sh
ddk federation --refresh --federation-url https://data.spicygov.ai/ddk-catalogs/federation/current.json \
  --output out/candidate --format json
```

Pass `--allow-origin https://data.spicygov.ai` (repeatable) to restrict the federation pointer, `parquetOrigins`, and catalog `current` URLs to trusted HTTPS origins, `--prior-checks <path>` (a prior `checks.json` receipt or directory) to reuse unchanged link checks when the receipt has `status != "unchanged"` and release, file, and link pins match (endpoints marked `live_external` are always re-checked), and reserve `--fallback-profile <path>` only for legacy releases published before `profile.json` was pinned. For a dry check against an explicit local profile file (such as [the SpicyGov profile](../deploy/spicygov/federation.json)), `ddk federation refresh <profile> --output out/candidate --format json` remains available.

1. The refresh fetches `current.json`, verifies the prior `ddk-federation-v1` manifest, `record-graph.json`, and pinned `profile.json`, then follows each registered `current` URL to the member release manifest and verifies its location, size and SHA-256. It checks the catalog lock and every file in the lock inventory. The public bytes determine the new pins. The profile's example `url` and `lockSha256` remain available for the offline build.
2. The builder checks each selected catalog ID, public audience, disclosed key, condition and field type. To share a publisher's keys between independent releases, list the reviewed relationship ID under `federatedImports` by source and target registration. The graph labels that join `federation` and binds it to the selected pair. A direct catalog query still requires the original `version_pair` pin. Use `relationships` for joins with no publisher declaration.
3. An unchanged graph and manifest skip record scans. Otherwise DuckDB follows each federation join and cross-catalog link, follows the same key back, then runs the example from each seed. One match establishes navigation for that path. It does not establish equal coverage or identical docket counts. For each link, `checks.json` also records the distinct keys on each side, how many they share, and the most rows that hold one key. Only rows that meet the link's conditions count. A link with no shared key fails. Shared values alone do not show that two columns mean the same thing: numeric identifiers from different tables often overlap by chance.
4. The refresh rechecks member pointers and the versions of mutable files. `resolved.json` records the selected profile. `checks.json` records the checked candidate, release IDs and evidence. Keep these files with the run. Only the discovery files belong on the public host.

The publisher calls `ddk.federation_refresh.refresh_published_federation(federation_url, output, storage=store, allowed_origins=...)` to discover the pinned profile from the live federation and select a checked candidate (or `ddk.federation_refresh.refresh_federation(profile, output, storage=store)` when supplying an explicit profile dict). It reads back immutable uploads before the final input checks and conditional pointer write. A changed predecessor, missing key, lost link or changed join stops automatic selection. Use the explicit reviewed build process above for intentional removals or changes. After a failed final readback, inspect the public pointer before retrying.

### What a record check verifies

The check fetches only the key and condition columns, by HTTP range, so a link can reach a table much larger than the check could download. DuckDB counts keys within a 512 MB memory limit. Single-column keys of 11 million distinct values fit. A two-column key of 78 million distinct pairs does not, and a link that runs out of memory fails the refresh. Reading by range gives up one guarantee: the SHA-256 of a whole file cannot be computed from part of it.

- A catalog must pin both the SHA-256 and the byte size of every file that it does not declare live, and the file must have that size. Every file must return one strong HTTP entity tag (ETag) for the whole read. Redirects, wrong sizes and changed tags fail the refresh.
- A server error or a cut response restarts that file's read once, and the second read must return the ETag already seen. `checks.json` counts these under `repeatedFiles`.
- Where any catalog pins a footer digest or an ETag for a file, the check compares it. A file of 64 KiB or less is read in full and still compared with its SHA-256.
- For other files this is **not a digest check**. Different bytes of the same size at the same URL would go unnoticed. `checks.json` says so, and lists the pins compared for each file under `checked`.

Before fetching a column, the check reads its size from the file's footer. It stops above 1 GiB of compressed key columns or 65,536 planned requests in total, reporting both counters on budget exhaustion. A partition column that exists only in the path costs no column bytes. [Indexed reads](#declare-a-join-once) are separate: they still read and hash whole files.

Register a new publisher by stable ID, title and `current` URL. A viewer that reads this list (`DDK_FEDERATION_URL`) shows the publisher with the next published selection, under the title given here, without a deployment. Titles and `current` addresses are therefore reviewed here. To add row search, register the same ID in the viewer's settings. Declare any additional HTTPS Parquet origins in `parquetOrigins` and list publishers that must advertise discovery in `requiredDiscovery`. Review a new relationship once. Routine member updates need no new viewer build or repinning of other publishers.

## Declare a join once

A Senate financial report page can contain several amounts. To find all
the amounts on one page, match both the PDF identifier and the page number.
Either table can span many Parquet files. The two tables can use different
partitions or even come from different catalogs.

Add one entry to `relationships` in the [federation profile](../deploy/spicygov/federation.json).
The profile already includes this example.

```json
{
  "id": "urn:ddk:viewer:spicygov:senate-summary-page-values",
  "source": {
    "catalog": "spicygov",
    "dataset": "senate-financial-summary-pages",
    "fields": ["source_file_id", "source_page"],
    "select": ["source_url", "printed_page", "report_year", "report_start_month"]
  },
  "target": {
    "catalog": "spicygov",
    "dataset": "senate-financial-summary-values",
    "fields": ["source_file_id", "source_page"],
    "select": ["organization", "label", "value_name", "raw_value", "value_unit", "value_status"]
  }
}
```

DDK compares the first field on each side, then the second, and so on.
Names can differ. Each pair must have the same logical type and refer to
public, top-level scalar fields. `select` lists extra fields to return.
Omit it to keep all disclosed scalar fields, or use `[]` for just the keys
and any fields used in a `when` condition. Profile links skip null keys.

### Read a page

```sh
ddk indexed-read deploy/spicygov/federation.json \
  --peer-catalog spicygov=inputs/spicygov \
  --output out/ddk-indexes \
  --relationship urn:ddk:viewer:spicygov:senate-summary-page-values \
  --values '["senate-2008-04-01-pdf-part-1",20]'
```

The first read builds one index for both directions. DDK reads the files
listed in each catalog in order. It uses declared partition values for
columns omitted from a file and rejects conflicts. Each result gives the
two matching records and their zero-based file (`member`) and `row` positions.
If two rows match three rows, the lookup can return six pairs. The index
stores the five original rows once each. Only the requested page expands
the pairs. Unmatched rows produce no pairs.

Use `--key` for one string or `--values` for a JSON array in key order.
Keep numeric identifiers that are strings in quotes. Timestamps compare
in UTC at nanosecond precision. A timestamp without an offset uses UTC.
For another page, repeat the lookup with `--offset` set to `nextOffset` and
`--version` set to the first response's `version`. Stop at `nextOffset: null`.

To compare the same FCC filing in two catalogs, supply both directories
and use `--relationship urn:ddk:viewer:spicygov:fcc-submission --key 26110086417`.
An existing catalog equality relationship also works by ID and keeps its own
null policy. The separate proceeding lookup below handles nested lists.

### Prepare indexes for the viewer

Omit the key to prepare a single index. To prepare the entries in the
profile's `relationships` list in order, run `ddk indexed-read` with `--all`
instead of `--relationship`, supplying all the peer directories from the
federation example. The offline `ddk federation` command still reads only
metadata.

- The builder reads public files over HTTPS and writes to a local directory
  with POSIX file locking. Each input file defaults to a 256 MiB limit.
  Adjust it with `--max-file-bytes`. Each index directory file (`current.json`)
  and Parquet footer must fit in 4 MiB. `--all` stops with an error at the
  first relationship that breaks a limit. Earlier indexes stay ready. Later
  ones are not prepared, so list relationships over large files last or
  prepare the others one at a time.
  In the SpicyGov profile, list large tables last (including the final five
  Data & Democracy to CourtListener opinion, decision cluster, and
  parenthetical links of 415 MB to 4 GB, and any IRS 990 filings or grants
  inputs that exceed the 256 MiB default).
- Each relationship has a separate index. A cold build can read the same file
  for different relationships. Later runs reuse unchanged indexes without
  fetching source bodies. They check the size and strong HTTP entity tag of
  each live file. A changed declaration, catalog selection or file version
  rebuilds that relationship in full. A failed build leaves its previous
  selection intact.
- To publish an index, keep the `join-<hash>` directory printed in `output`
  under `ddk-indexes/` in the viewer's object store. Upload and verify the
  named Parquet file first, then replace `current.json`. Keep the old file
  available for readers finishing a page. Deploy the same declarations
  with the viewer.

`/follow` uses a published index automatically from either table.
It reads the matching ranges and pages through the records on the other side.
Without an index it uses the ordinary relationship reader. If a selected
file changes, the viewer asks for a rebuild. It never starts a build in a
web request.

## Choose what a site shows first

A profile can say which tables a viewer of this federation leads with. The names belong here because the viewer's code knows no catalog. `picks` may hold an optional `lead` (up to 200 characters, shown under the front page headline instead of the generic default) and five lists of at most 24 entries. In all but `questions`, every entry names a `catalog` and `dataset`:

- `openingCharts`: tables the front page may show as its example, best first. `columns` are read, `newest` is the date to sort by, `only` narrows to one value, `told` says each row in words, and `labels` gives columns plainer names. `told` and `labels` may use only the columns listed.
- `tablesToOpen`: tables to offer on the front page. `holds` says in a few words what is in it.
- `everySubject`: tables that take in every subject, for a search no table is about. `column` holds a title in plain words. A column whose name ends in `name`, such as `generic_name`, is taken to hold names of things. That table is offered only when a row names what was searched for, in that column or in one of the next two whose names end the same way.
- `rowsToFollow`: a row whose links are worth following. `row` names it by its columns' values, and `says` is the text of the link, such as "Follow a bill from table to table". The front page and How it works offer the first one.
- `questions`: a question that takes several tables, already answered. `asks` is the question, `own` puts it to a reader about their own case, `read` says when the answers were read, and optional `tryLabel` sets the label for the button that copies `own` (defaulting to `"Ask your AI about your own"`). An optional `note` goes under that button and says what the example can't settle for everyone. Each of its `steps` names a `catalog` and `dataset`, the `column` and `value` that find its rows, the `link` that led there, what it `finds` and its `source`. Without more, the link lists every row that holds `value`. Add `row`, the values that name exactly one row (at most twelve, as text or whole numbers), and the link opens that row. `mark` is text in the row to open at and highlight. The question is shown whole or not at all, so it goes when one of its tables or columns does. Check every answer again when the data changes.

The manifest repeats the picks under `picks`. A viewer reads them there, so a changed pick needs a published federation and no viewer deployment. Open a table's rows on live data before you pick it.

A build or a refresh from a profile file stops when a pick names a table or column that isn't public. The routine refresh of a published federation can't stop there, or one publisher's change would hold back every catalog. It leaves the pick out of the manifest, names it under `leftOut` in `checks.json`, and brings it back when the table returns.

A DDK version older than this feature drops `picks` when it refreshes a federation. Update the job that refreshes yours before you publish the first ones. One that knows `picks` but not `questions`, `lead`, `tryLabel`, `rowsToFollow`, `row`, `mark` or `note` refuses the whole profile, so update it before you publish those too.

## State each catalog's public website

A catalog often has a website of its own beside its data. `websites` names it by registration, so that a viewer can send readers there and an assistant can tell them about it:

```json
"websites": {
  "example": {
    "url": "https://example.org/",
    "title": "Example",
    "description": "What the site offers, in its own words.",
    "logo": "https://example.org/favicon.svg"
  }
}
```

- `url` and `title` are needed. `description` (at most 300 characters) and `logo` are optional. Copy the site's own title and description where they are plain. To link a name in the description to its own site, write `[name](https://…)`. DCAT gets the words without the address.
- `logo` is the address of a square image. A visitor's browser loads it from there, so use an address the publisher controls.
- Addresses use HTTPS, with no query or fragment. Two catalogs can't state the same website.

The manifest repeats the entries under `websites`, and gives each as the catalog's `foaf:homepage`, which is where DCAT 3 puts it. `dcat:landingPage` stays the address of the catalog file. DDK never opens the website, so a build doesn't show that it works.

A DDK version older than this feature drops `websites` when it refreshes a federation. Update the job that refreshes yours before you publish the first ones.

## Let another site read a table

A profile can let one other website read chosen tables from its visitors' browsers. Each entry of `feeds` names a `catalog`, the `origin` of that site, such as `https://example.org`, and its `tables`. Each table has its `dataset` and the `location` of its file. A viewer answers only that origin, and only while the catalog still points at that exact file, so a publisher who moves a file closes the feed until someone reviews the new address. [The viewer guide](../viewer/docs/adapters.md#reference-tables-for-another-site) describes the requests.

Building from the profile stops when a table is not a public live file at its `location`. A routine refresh leaves the feed out and names it under `leftOut` in `checks.json`.

## Let readers search inside rows

An entry of `rowSearch` lets a viewer look for words inside the rows of one catalog. It costs storage and a small server, so [the viewer guide](../viewer/docs/adapters.md#search-inside-a-catalogs-rows) says what to run and what it costs. Without an entry nothing changes.

```json
"rowSearch": [{
  "catalog": "library",
  "url": "https://ddk-row-search.example.workers.dev/library",
  "tables": [{"dataset": "books", "title": "name", "text": ["author", "subject"], "date": "published", "link": "page_url"}]
}]
```

`title` is the column a hit is called by, and `text` lists other columns to search. `date` and `link` are optional and only shown. Every column must be public, and at most 24 tables can be named.

A build or refresh treats a row search with a missing table or column the way it treats a pick. A DDK version older than this feature drops `rowSearch` when it refreshes a federation.

An index can be older than the catalog. A search still answers, and names each table that changed since as `older_index`. Facets, exact keys and graph lookups answer only when [everything they read is unchanged](../viewer/docs/adapters.md#search-inside-a-catalogs-rows), and otherwise refuse with `catalog_mismatch` until the index is built again. A search that stops early names each table it did not search in full as `not_fully_searched`. So does one that ends because it ranks only so many rows of a table: more rows may match, so such a list is never a total. When the row search server fails or stops before it finds a row, the viewer asks its ordinary search, if that covers the catalog.

## List records of two catalogs together

Two catalogs can hold the same records and name the groups they belong to in different ways. An entry of `combinedViews` lists those records once per group, newest first:

- `id` names the view and its index. `recipe` is the version of the definition: change it whenever you change `columns`, `sources` or the word for a `group`, which names a column of the index. The index is then built again.
- `words` holds what people call a `group` and a `record`, with their plurals `groups` and `records`. The optional `at` follows the count in a heading, as in "21 filings at the FCC".
- `columns` names the record's `id`, `date` and `kind`. Both catalogs use the same names.
- `link` is optional: the HTTPS address of one record, with `{id}` in its path.
- `sources` has two entries. Each names a `catalog`, the `dataset` of records, and the `directory` table with a group's `name` and `id`. `groupsIn` says where a record names its groups: `{"json": "column"}` for JSON text, or `{"list": "column", "name": "…", "id": "…"}` for nested records. When both list a record, the first one's date and kind are used.

A build or refresh treats a view with a missing table the way it treats a pick. A DDK version older than this feature drops `feeds` and `combinedViews` when it refreshes a federation.

### An example: FCC filings by proceeding

A filing can name several proceedings. SpicyGov stores them as nested records.
SpicyRegs stores the names in a JSON string. To list the filings for one
proceeding, DDK reads those lists once and groups the results by proceeding
name. It records where each group starts in a local Parquet file and how
many rows belong to it.

Use the two locked catalog directories from the federation example above.
This command reads public data over HTTPS and writes only to the local output
directory. It needs a local filesystem with POSIX file locking.

```sh
ddk indexed-read deploy/spicygov/federation.json --view fcc-filings \
  --peer-catalog spicygov=inputs/spicygov \
  --peer-catalog spicyregs=inputs/spicyregs \
  --output out/ddk-indexes/fcc-filings --key 26-131
```

The first lookup builds the index. Later lookups check the catalog selections,
the index recipe and the live file versions before opening any source data.
If a file version changes or the index is missing, DDK builds a replacement.
Omit `--key` to prepare the index without returning a page.

The result gives the total for that proceeding, the first ten filings and
the index version. To continue, repeat the command with the same key and
pass `nextOffset` as `--offset` and `version` as `--version`. A null
`nextOffset` ends the list. If the version changes, start with the first page
again. A failed check returns an error. A successful lookup with zero rows
means neither source listed that exact name.

### How the two sources fit together

- The key is the exact proceeding name and submission ID. Different names
  sometimes share a proceeding ID. DDK keeps the IDs from both directories
  and flags disagreements. It preserves leading zeros.
- Each filing appears once per proceeding. Each source keeps its own count
  of mentions and zero-based file and row numbers. A null row means
  that source did not list the filing for this proceeding. The file hashes in
  `current.json` identify the inputs those positions refer to.
- Filings appear newest first, then by submission ID. When both sources list
  the same pair, the summary uses SpicyGov's date and type. A note identifies
  conflicting summaries or different lists of proceedings. The index keeps
  disputed associations. It excludes filings without a proceeding and counts
  them separately.
- Each table can use one file or an ordered list of files.
  DDK verifies the SpicyGov file hashes. For live SpicyRegs files it checks
  the size and strong HTTP entity tag, requests that exact version, and
  checks again before switching the local index. Missing field permissions,
  malformed lists and duplicate submission IDs within one source stop the build.

### Use the viewer

`/follow` offers a combined view on a row of either `directory` table, here
a proceeding, while the index matches both catalogs and the live source files.
An older index is not offered until it is built again. Each page repeats that
check, then reads only the required parts of the index. Each record opens at the view's `link`, here the FCC website.

The viewer reads the index from its own storage (`DDK_R2_BUCKET` or
`DDK_R2_PUBLIC_URL`). A viewer without either reads it from the host in
`DDK_FEDERATION_URL`.

Publication is a separate release step. In that storage, place
the generated `<sha256>.parquet` under `ddk-indexes/<view>/`, verify
its SHA-256, then select the matching `current.json` in that directory.
Keep earlier files available for in-flight reads. If a live file changes,
prepare and publish a fresh index. The web request never runs a build.
