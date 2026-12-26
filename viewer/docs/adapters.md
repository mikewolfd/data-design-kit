# Connecting a catalog owner

The application composition root selects local catalog registrations and explicitly supported owner readers. A registration supplies a stable navigation ID, an allowlisted directory, an exact external `catalog.lock.json` SHA-256, and fixture/application mode. It does not supply replacement dataset definitions. Never accept filesystem paths, source URLs or a runtime executable from an HTTP request. Custom SQL is accepted only by an explicitly registered local adapter, against exact admitted catalog inputs.

Application metadata snapshots under `fixtures/applications/` retain their exact standard bytes and capture receipts; no application payload files are included. The navigation list reads no catalog bytes. The top-level snapshot API omits a duplicate copy of effective definitions: React resolves those directly from the assembly extension.

The standard lock output inventory binds `catalog.ddk.json`, `catalog.report.json` and all admitted companions. The loader verifies catalog and report bytes, matching inventories, audience and supported structural invariants. Other companions are fetched and verified when requested. Full DDK semantic admission remains the producer's responsibility. A self-consistent digest proves byte identity, not meaning, source completeness or qualification.

Public mode refuses internal catalogs. It does not try to reconstruct disclosure by deleting a few fields. The source must already be an admitted public result, including audience-safe diagnostics. The public view may contain partial field definitions or withheld assessments. Preserve those limits. Public report fields are safe to display only under the producer's disclosure guarantees.

## Data and query boundary

`CatalogAccess` accepts explicitly injected `OwnerReader` and `OwnerQuery` adapters. The adapter receives the admitted snapshot, exact dataset/version/representation/release binding, row limit, bounded offset or exact recipe parameters and verified SQL bytes. Resolve native scheme, authority, opaque version, view/group/table, schema interpretation and field identities before reading. Do not export/reimport a native dataset just to return browser rows.

An owner can provide `hasMore` without a total. The viewer issues the next bound cursor without demanding a count scan. If both total and continuation evidence are absent, it displays continuation as unknown instead of asserting the dataset ended.

Return exact typed values using the transport helpers. A read result must identify the exact consumed binding and owner evidence record, state its row-position meaning with `rowOrder`, obey the requested limit and byte budget, and make progress on every non-final page. Query results must retain exact bindings and a receipt naming the recipe and consumed SQL digest. The viewer validates these at the transport boundary; it cannot establish that an untrusted adapter physically read the claimed inputs.

A new adapter must qualify its native mappings with independent expected values, including unsafe integers, decimal scale, timestamp units/timezones, binary widths, nullability, nested/list occurrence context, schema/field IDs, exact version mismatch, last-page failure and cancellation. Metadata-only admission does not meet that requirement. Generic filtering is explicitly refused for owner adapters until supported; the synthetic reader implements the tested scalar/list equality subset.

Owner adapters receive an AbortSignal and an absolute deadline. A timeout returns unknown and requests cancellation. Two outstanding owner slots bound uncooperative asynchronous adapters; a timed-out slot stays occupied until its work settles. The viewer cannot prove that external/native work stopped. Generic owner totals and physical offsets support nonnegative safe integers; the 10,000-row materialization cap applies only to the fixture reader.

Owner operations remain read-only here. A later operator action must call the actual owner under its original operation identity and retain uncertain outcomes. It must not create a second journal, select a release, infer a completed operation after a timeout, or retry a side effect under a new identity.

Adapters may restrict `supportedDatasetIds` and `supportedRecipeIds`. The same registration controls the visible controls and server dispatch, so unsupported datasets and recipes refuse before native work. An optional evidence reader accepts an exact registered record URI and SHA-256; the client cannot supply an arbitrary filesystem path. Evidence reads share the catalog identity checks, byte limits and deadline budget.

An owner may call `onAttempt` with an immutable submitted-request reference before execution. Unknown results retain it separately from evidence of consumed inputs. A submitted attempt does not prove execution. Browser “Stop waiting” controls abort the response wait; they do not prove that owner work stopped.

The generic startup-pinned `DocSpecCatalogOwner` (`src/server/docspec-owner.ts` + native Rust `docspec owner-worker`) implements `OwnerReader`, `OwnerQuery` and `OwnerEvidenceReader` for local or paired DDK catalogs backed by Parquet representations and the `docspec` executable. Operators can register catalogs and owner bindings via `DDK_VIEWER_OWNER_CONFIG` without modifying source files; `commerce-native` and `congress-authored` also wrap `createDocSpecCatalogOwner`. It verifies the catalog lock digest and `docspec` binary SHA-256 once at startup in a persistent JSON-lines stdio Rust worker, paginates single-file or multi-shard `members[]` Parquet slices via Arrow row-group selection without whole-table materialization or Python subprocesses, executes checked DataFusion SQL recipes in-process inside `docspec owner-worker`, and returns a compact query provenance receipt (`recipeId`, `sqlSha256`, `engine: { id, version, binarySha256 }`, `consumedBindings`, `elapsedMs`). See [the connected commerce guide](owner-commerce.md) and [the Congress reader guide](owner-congress.md) for retained example configurations.

## Endpoints

| Route | Purpose |
| --- | --- |
| `GET /api/catalogs` | Configured catalog choices and scoped unavailable-source diagnostics |
| `GET /api/catalogs/:id` | One exact admitted snapshot with definitions, report, lock and explicit reader capabilities |
| `GET /api/catalogs/:id/reference?datasetId=…` | Up to ten disclosed records from a reviewed live table, for the one site a [feed](#reference-tables-for-another-site) names |
| `GET /api/combined-view?view=…&key=…` | One page of the records two catalogs list for one group, from an index prepared ahead. See [combined views](../../docs/federation.md#list-records-of-two-catalogs-together) |
| `GET /api/names` | For one dataset, each stated link from a column to another table's key: the exact table to read, the columns that name its rows, and whether it is small enough to look names up. It returns no names itself |
| `POST /api/read` | Bounded page for exact catalog/dataset/version/representation and optional release/filter/cursor |
| `POST /api/query` | Explicit recipe, exact execution inputs, parameter values and optional complete release |
| `POST /api/files` | The public addresses, disclosed columns and sizes of the files behind exact bindings, for [answers worked out in a browser](#answers-worked-out-in-the-readers-browser) |
| `POST /api/sql` | Authored read-only SQL and exact catalog input bindings, only when the local owner exposes SQL capability |
| `GET /api/companion` | Requested admitted companion bytes, verified against exact inventory; no arbitrary path traversal |
| `POST /api/evidence` | Exact registered owner record, verified against its retained digest |
| `GET /api/impact` | Registered owner analysis bound to exact base/candidate/report; explicit unavailable otherwise |

POST input/output types are exported from `src/domain/types.ts`. Numeric parameter values use exact numeric tags or the declared string type. The recipe form supports either one complete release or explicit exact versions, and asks for a representation when more than one is available. Unsupported required external/declared relationship resolution remains unknown before owner execution. `parameterOrder` determines presentation order; never infer positional order from `required`. `contextualRelationships` remain explanatory and never add unread endpoints to `bindings`.

Selection records are not sorted by time to choose “latest.” Only one applicable authority/purpose selection and one dataset version permit an automatic default. Explicit historical versions retain their original release context. Same-release relationships and queries resolve complete exact membership before use. Disjoint selections under one selector are valid; competing selections for the same dataset are ambiguous.

## Reference tables for another site

A published federation can let one other site read chosen live tables of a
catalog from the browser. Its [`feeds`](../../docs/federation.md#let-another-site-read-a-table)
name the catalog, the site and each reviewed file. The Cloudflare viewer
serves them at `/api/catalogs/:id/reference` through a credential-free GET,
and answers no other origin. Send only the exact `datasetId`, such as
`urn:ddk:dataset:agency-stats`, on the first request. Successful pages include `catalogId`,
`catalogSha256` and `fileVersion` alongside the usual `ReadResult`. Display rows only when
`status` is `ok`. Keep `refused` and `unknown` distinct from an empty result.

Keep `datasetId`, `catalogSha256` and `fileVersion` together for all further
requests. When `hasMore` is true, send `nextCursor` as `cursor` for the next
page. Omit the cursor to revisit page one of the same file.

The publisher can replace a live file between requests. The viewer derives
the opaque `fileVersion` from the approved URL, strong HTTP ETag and current
file size. It sends `If-Match` on every byte range and verifies the returned
tag and size. A changed file (`file_version_mismatch`), changed catalog
(`catalog_mismatch`) or mismatched cursor (`cursor_mismatch`) returns HTTP 409.
Clear the saved pages and request the first page again with only `datasetId`.
If the publisher cannot provide a strong tag, the viewer returns
`file_version_unavailable` without rows.

## Local SQL and originals

`/ask` runs read-only `SELECT` or `WITH` SQL in the native `docspec owner-worker`, the same worker that reads records and runs recipes. It needs a working DocSpec executable and depends on the audience:

- **Local mode:** on by default when the entry sets `permittedRoots` or `localSql`.
- **Public mode on the Node server:** off by default. Set `"enablePublicSql": true` on the entry to accept SQL from visitors.
- **Cloudflare build:** always refused.

`enablePublicSql` controls custom SQL only. Record reads and the catalog's own recipes work in public mode without it, whenever a public owner is attached. That happens when the entry sets `enablePublicOwner`, or when it has no `pairedLocalDirectory` and its catalog lists an available file that visitors may read. A local file also needs `permittedRoots`. The setting does not attach an owner by itself.

Public queries see only disclosed columns, and a dataset with none is refused. When SQL is off, `/ask` does not offer to change it, and `/api/sql` and the MCP `catalog_query` tool refuse SQL text.

A request names the catalog, its exact input versions, the SQL and a row limit. It cannot supply a file path or executable. Bind between 1 and 32 table names, and quote any that contain hyphens. Every input must be local Parquet; remote files are refused here even when record paging supports them. Pages default to 25 rows and allow 100. Results use the same exact number format as record reads, and carry a receipt with the SQL digest and input versions.

Older configurations may still have a `localSql` object from the retired Python bridge. The loader checks that its paths are absolute, but only `maxInputBytes` has an effect. It limits the size of a file whose digest is verified, up to the default of 4 GiB. `python`, `pythonPath`, `evidenceDirectory` and `maxMembers` do nothing.

`POST /api/evidence` reads only original URI/digest pairs declared by the pinned catalog, within permitted roots and byte limits. A known URI with a different digest refuses. Catalog-wide captured originals do not imply a link to every displayed row or version; missing version-level lineage stays explicit.

## Answers worked out in the reader's browser

Where the server can't run a query, `/ask` can work it out in the reader's own browser with [DuckDB](https://duckdb.org/docs/current/clients/wasm/overview.html). This is always the case on Cloudflare. On the Node server it applies when the owner has a reader and no SQL. The snapshot says so with `capabilities.inBrowser`. The server only says where the files are, and `/api/sql`, `/api/query` and the MCP tools still refuse, unless the site has the query server described next.

A question can run this way when every table it reads is one or more whole Parquet files at `https` addresses, 250 at most. The host must let other sites read its files and accept range requests. If it doesn't, the reader sees that the answer didn't arrive.

- **Nothing downloads until the reader asks for an answer.** The engine is about 9 MB, and the part that reads Parquet is about 3 MB more. That part comes from `extensions.duckdb.org`, and DuckDB checks its signature. The rest comes from this site.
- **A question stops** after 60 seconds, or after it has read 50 MB. The reader can let it go on to 300 MB. At most 100 rows are shown.
- **Only a question runs.** The reader's SQL runs as one prepared statement inside a `SELECT`. The engine may open the question's files and no other address, and these settings are locked before the SQL runs.
- **Columns the catalog hides are left out** of the tables, and so are lists and groups with hidden parts. The site sends the parts the catalog shows (`inside`), and the engine compares them with the file, so a part that only the file has keeps its column out too. This isn't access control: the files are public, so anyone can open them directly.

Tables split into many files are slow, because each file takes several requests. Counting 27 million comments in 181 files took longer than the limit.

**Spreadsheets.** The same engine makes a CSV file of a whole table, the rows of it that match an exact filter, or every row of an answer (`SheetDownload.tsx`, `makeSheet` in `src/lib/engine`). It streams rows, so none of them wait in the engine's memory. It stops at 1,000,000 rows, 300 MB read, 500 million characters or 10 minutes. A file with rows missing is saved only after the reader is told, or when the button already said "the first 1,000,000 rows", and its name says how many rows it has. A read that fails saves nothing. Dates are `2010-07-02`, times are `2025-01-02 03:04:05`, and a column whose times have a zone gets `(UTC)` after its name. Lists and groups are written as JSON. Where a browser can't open the files, the page saves only the rows it has opened, and the name says so.

## The query server for AI assistants

An assistant has no browser to work answers out in, so a small server does it: [`query-server/`](../query-server), a Cloudflare Container with DuckDB. A site has it when its Worker has a `QUERY_SERVER` service binding. The snapshot then says `capabilities.assistantSql`, and these answer: MCP `catalog_query`, `/api/sql`, `/api/query`, and `GET /api/ai?catalog=…&sql=…` for assistants that can only open links. Pages for people use the reader's browser, with one exception: `/ask` sends SQL that came in its address to `/api/sql` once, when it opens, so a link from an assistant shows its answer.

- **The cost is capped by the number of machines, which is one.** It has half a processor and 4 GiB, and sleeps two minutes after the last question. If it never slept it would cost about $59 a month, $5 plan included, at the prices read on December 23, 2026. Raising `max_instances` or `instance_type` raises that.
- **It has no public address.** The site's Worker checks the catalog, the versions and the columns, then sends it the files' addresses and the SQL. It holds no keys.
- **Each question gets a process of its own**, one at a time, for 25 seconds and 2.5 GiB at most. Up to five may be in line, and later ones are told to try again. An answer is 100 rows and 480 KB at most.
- **The same SQL rules apply** as in the browser: one prepared question, the named files, the columns the catalog shows, and nothing about the engine itself, such as its settings, secrets or lists of tables (`aboutData` in `src/lib/engine/sql.ts`). `explain` and `columnsByBinding` are refused.

To run it, deploy the server first, from `query-server/`. This needs Docker, and a Cloudflare token that may edit Workers and Containers. Name the settings file, because Wrangler otherwise finds the viewer's build settings:

```sh
npx wrangler deploy --config wrangler.jsonc
```

The viewer's `wrangler.jsonc` already has the binding, so deploy that next:

```json
"services": [{ "binding": "QUERY_SERVER", "service": "ddk-query-server" }]
```

Remove the line to turn it off, or if your site has no query server. A deploy takes bindings from this file alone, and `--keep-vars` keeps settings but not bindings.

## Search inside a catalog's rows

A site can look for words inside the rows of a catalog, such as a name, a title or a bill number. This is off unless the published list gives the catalog a [`rowSearch`](../../docs/federation.md#let-readers-search-inside-rows). Catalogs without one work as before. Find, `/api/ai`, `/api/search` and the MCP tool `catalog_search` then answer from these rows.

[`search-server/`](../search-server) answers. It is a Cloudflare Worker that reads index files in an R2 bucket. **DDK doesn't include a search engine.** You supply one that can read its files in parts from a bucket. It has two halves:

- a Python module with `pack(documents, folder)`, which writes one index. `documents` is a list of texts.
- `search-server/engine.mjs`, which exports `engine(bucket, folder, words, limit, context)` and returns the texts that have any of the words, best first. The type is `Engine` in [`serve.ts`](../search-server/serve.ts). Git ignores this file and the folder `.engine`.

**Cost.** Nothing runs while nobody searches. Prices were read on December 24, 2026. What you pay depends on your tables and your engine:

| What | Price |
| --- | --- |
| [Workers paid plan](https://developers.cloudflare.com/workers/platform/pricing/), which other Workers of the account share | $5 a month, with 10 million requests and 30 million milliseconds of processor time |
| [R2 storage](https://developers.cloudflare.com/r2/pricing/) for the indexes | $0.015 per GB a month, first 10 GB free |
| R2 reads. Each search reads the index of every table it covers | $0.36 per million, first 10 million a month free |

**To turn it on**, from `search-server/`, with your Cloudflare login:

1. Add the `rowSearch` entry to the federation's profile, and build the indexes on your computer. A table's rows are held in memory while it is indexed.

   ```sh
   ddk row-search-index profile.json --engine <python module> \
     --catalog <name> --peer-catalog <name>=<catalog folder> --output out/row-search
   ```

2. Put `engine.mjs` in place and try everything here. Without `--remote`, the upload goes to Wrangler's local copy of the bucket.

   ```sh
   npm run upload -- <full path>/out/row-search/<name> ddk-row-search
   npm run dev
   ```

3. Create the bucket, upload the same folder with `--remote`, and deploy.

   ```sh
   npx wrangler r2 bucket create ddk-row-search
   npm run upload -- <full path>/out/row-search/<name> ddk-row-search --remote
   npm run deploy
   ```

4. Publish the federation. Its `url` is the Worker's address followed by the catalog's name.

If the viewer runs on the same Cloudflare account and the Worker has a `workers.dev` address, the viewer can't call that address. Add a binding to the viewer's Worker. It is then used in place of the address:

```json
"services": [{ "binding": "ROW_SEARCH", "service": "ddk-row-search" }]
```

For a catalog that is not on a list, put `rowSearchUrl` in its entry of `DDK_CATALOG_REGISTRATIONS`. `http://localhost` works there too.

**To keep it current**, run steps 1 and 3 after a release, without creating the bucket again. Only tables that changed are rebuilt. Until then hits still open their rows, and the answer says that the table's index is older. When a release hides a column or removes rows for privacy, rebuild at once and delete the old index folder from the bucket: the viewer stops showing the table, but the Worker still answers anyone who asks it directly.

**To turn it off**, remove the `rowSearch` entry and publish. Then delete the Worker and the bucket.

**What it finds, and what it doesn't**

- A title or key that is exactly the search comes first, then rows that have every word. With `matching=any`, rows with some of the words follow. Accents and case don't matter, and `106-hr-3244` and `106hr3244` find the same bill.
- With `matching=all`, a row needs each whole word. Part of a word or a typing mistake finds nothing.
- It reads the 50 best candidates of each table. If a table had more, `hasMore` stays true, and a search without a match says `similar_rows_unread` instead of "none".
- It takes words, a dataset and a page. Filters, dates, sorting, counts and facets are refused.
- A search is 300 characters at most. A row's text is cut after 8,000 characters, and the answer names such tables.
- A table needs a public key of text, dates or whole numbers, or a found row could not be opened. A catalog can have 12 tables.
- The Node server reads catalogs from disk and doesn't offer this.

DDK's part of the Worker writes no search words to its log.

## Finding tables by meaning

Find looks for the words that were typed. When no table has all of them, it offers up to five that have at least two of them. With a language model it offers the closest in meaning instead, so "where did supreme court justices go to law school" leads to the schools table. The page says these are only the closest. `GET /api/closest?q=…` answers for the page, and `GET /api/ai?q=…` shows the same tables to assistants. MCP `catalog_browse` still looks for words only.

This is off unless the site is given a model, in one of two ways:

- **On Cloudflare**, add `"ai": { "binding": "AI" }` to the Worker's settings. It uses `@cf/baai/bge-small-en-v1.5`. Cloudflare gives each account 10,000 units a day free and charges $0.011 for each 1,000 after that on the paid plan (prices read on December 24, 2026). A million tokens is 1,841 units, so a search costs far less than one. Tables are sent once, then kept in Cloudflare's cache for up to 30 days. A binding used from `wrangler dev` counts too.
- **On the Node server**, set `DDK_MEANING_URL` to a server that answers like OpenAI's `/v1/embeddings`. It should run the same model, because the cutoff for "close" (0.6) was chosen with it.

Titles, row meanings and descriptions of tables are sent to the model, and so is what the visitor typed. Rows are not. Only searches that found nothing are sent. If the model doesn't answer, the page falls back to the tables with some of the words.

Remove the binding or the setting to turn it off.

## Work and retention limits

The implementation declares separate limits: 4 MiB per `catalog.lock.json`, 16 MiB per catalog control or companion file, 2,048 listed inventory files, 32 configured sources, at most 2 retained parsed catalog sets and 128 MiB of retained wire/serialized-metadata accounting, 64 KiB request bodies, 512 KiB read/query results, at most 100 requested rows, and 8 concurrent API requests. Control/row reads and request bodies have deadlines. The fixture reader alone may parse up to 10,000 rows from a small pinned JSON file; it is not the native scalability path.

These accounting limits are not a measured JavaScript heap or whole-process RSS guarantee. Parsed objects, active responses and concurrent calls add overhead. Native adapters own their own memory, read, scan, timeout and cancellation budgets. A row limit alone does not bound scanned bytes or guarantee streaming.

The browser retains only what the open page needs, including the query engine after a question has run in it, and the choice of light or dark, with no IndexedDB, service worker, persistent row cache or automatic prefetch. Incoming catalog responses are capped at 16 MiB, SQL previews at 1 MiB, and page/reference downloads at 1 MiB. Blob URLs are revoked. Switching exact contexts aborts requests, stale responses cannot overwrite the new task, and failures retain filters/parameters for retry. Server catalog cache retirement releases both raw bytes and parsed metadata. Disposable build and test files stay in this application workspace.

## Impact reports

`src/server/impact.ts` consumes a registration binding an exact report and base snapshot to the current candidate digest. It verifies every selected artifact within one deadline and under 16 MiB each (`MAX_ARTIFACT_BYTES`). The included example was produced by the supplied qualified DDK wheel; it is not a custom dependency algorithm. The report's `metadata.catalogChanges`, `catalogAffectedObligations`, `runtimeReuse` and unresolved scope are displayed without turning them into scheduler commands. Register another owner's immutable report through the same boundary.
