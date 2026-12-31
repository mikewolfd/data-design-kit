# Connecting a catalog owner

The application composition root selects local catalog registrations and explicitly supported owner readers. A registration supplies a stable navigation ID, an allowlisted directory, an exact external `catalog.lock.json` SHA-256, and fixture/application mode. It does not supply replacement dataset definitions. Never accept filesystem paths, source URLs or a runtime executable from an HTTP request. Custom SQL is accepted only by an explicitly registered local adapter, against exact admitted catalog inputs.

Application metadata snapshots under `fixtures/applications/` retain their exact standard bytes and capture receipts; no application payload files are included. The navigation list reads no catalog bytes. The top-level snapshot API omits a duplicate copy of effective definitions: React resolves those directly from the assembly extension.

The standard lock output inventory binds `catalog.ddk.json`, `catalog.report.json` and all admitted companions. The loader verifies catalog and report bytes, matching inventories, audience and supported structural invariants for a full snapshot. It fetches and verifies other companions on request. The producer remains responsible for full DDK semantic admission. A digest verifies byte identity alone.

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

| Route                                         | Purpose                                                                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/catalogs`                           | Configured catalog choices and scoped unavailable-source diagnostics                                                                                                                                         |
| `GET /api/catalogs/:id`                       | One exact admitted snapshot with definitions, report, lock and explicit reader capabilities                                                                                                                  |
| `GET /api/catalogs/:id/reference?datasetId=…` | Up to ten disclosed records from a reviewed live table, for the one site a [feed](#reference-tables-for-another-site) names                                                                                  |
| `GET /api/combined-view?view=…&key=…`         | One page of the records two catalogs list for one group, from an index prepared ahead. See [combined views](../../docs/federation.md#list-records-of-two-catalogs-together)                                  |
| `GET /api/names`                              | For one dataset, each stated link from a column to another table's key: the exact table to read, the columns that name its rows, and whether it is small enough to look names up. It returns no names itself |
| `POST /api/read`                              | Bounded page for exact catalog/dataset/version/representation and optional release/filter/cursor                                                                                                             |
| `POST /api/query`                             | Explicit recipe, exact execution inputs, parameter values and optional complete release                                                                                                                      |
| `POST /api/files`                             | The public addresses, disclosed columns and sizes of the files behind exact bindings, for [answers worked out in a browser](#answers-worked-out-in-the-readers-browser)                                      |
| `POST /api/sql`                               | Authored read-only SQL and exact catalog input bindings, only when the local owner exposes SQL capability                                                                                                    |
| `POST /api/search`                            | Row search across indexed catalogs (sparse or hybrid, with optional facets and cursor pagination) when a search endpoint is configured                                                                       |
| `POST /api/facets`                            | Facet counts for one indexed dataset in a catalog when the configured search engine supports facets                                                                                                          |
| `POST /api/resolve`                           | Exact-key lookup against hash-sharded exact-key index tables (including composite keys and retired/successor status)                                                                                         |
| `POST /api/graph`                             | Bounded neighbor and path queries (`action: "neighbors"` or `"paths"`, `maxHops <= 2`) over a catalog's graph index                                                                                          |
| `GET /api/companion`                          | Requested admitted companion bytes, verified against exact inventory; no arbitrary path traversal                                                                                                            |
| `POST /api/evidence`                          | Exact registered owner record, verified against its retained digest                                                                                                                                          |
| `GET /api/impact`                             | Registered owner analysis bound to exact base/candidate/report; explicit unavailable otherwise                                                                                                               |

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

An assistant has no browser to work answers out in, so a small server does it: [`query-server/`](../query-server), a Cloudflare Container with DuckDB. A site has it when its Worker has a `QUERY_SERVER` service binding. The snapshot then says `capabilities.assistantSql`, and these answer: MCP `catalog_query`, `/api/sql`, `/api/query`, and `GET /api/ai?catalog=…&sql=…` for assistants that can only open links. Pages for people use the reader's browser, with two exceptions. `/ask` sends SQL that came in its address to `/api/sql` once, when it opens, so a link from an assistant shows its answer. And when someone looks for part of a value on Rows in a column with too much text for the site's own reader, `/api/read` asks this server for the matching rows. It can take ten seconds or more.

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

## Search, exact-key lookup, and graph queries

A site can answer full-text or hybrid row searches, exact-key resolutions, and bounded graph traversals from prebuilt index files stored in R2. Each plane is off unless configured in the federation profile (`rowSearch`, `exactKeyIndex`, `graphIndex`) or in the viewer's environment. When enabled, `/api/search`, `/api/resolve`, `/api/graph`, and the MCP tools (`catalog_search`, `catalog_facets`, `catalog_resolve_key`, `catalog_graph_neighbors`, `catalog_graph_paths`) serve results from those indexes while enforcing column- and dataset-level disclosure fail-closed.

**Edge search metadata.** Existing releases need no rebuild. For search, facets and passages, the Cloudflare viewer checks the lock and catalog, including the report pin. It downloads, verifies and counts the report against the cache limit only when a caller requests a full snapshot.

Publishers can opt into a smaller public search summary. Include `search-routing.json` in the pinned release manifest's `catalog_artifacts` with its `remote_key` and `sha256`, alongside pins for the lock and catalog. The UTF-8 file must be smaller than 8,192 bytes. The [routing reader](../src/server/search-routing.ts) accepts these fields only.

- Set `schema_version` to `ddk-search-routing-v1` and `audience` to `public`. Supply the canonical `catalogId`, the pinned catalog's `catalogSha256`, an HTTPS `rowSearchUrl` and a nonempty `datasets` array. The display `title` is optional.
- For each dataset supply its `id`, `alias`, selected `versionId`, ordered `keyColumns`, `disclosure` (`disclosed`, `partial` or `withheld`), `disclosedColumns` and `withheldColumns`. List only whole public columns as disclosed. Withheld datasets disclose none. Include `binaryKeyColumns` for keys stored as bytes.

The viewer reads this summary in place of the lock and catalog on the search path. It refuses an invalid or private summary. A missing index can trigger a full snapshot for read suggestions. An index pin mismatch requires a full catalog check before the viewer can retry against a different pin. The [route tests](../tests/unit/edge-latency-wave-a2.test.ts) exercise both paths.

[`search-server/`](../search-server) serves the index bucket through `searchGraphWorker` (with `rowSearchWorker` kept as a backward-compatible alias). **DDK doesn't include a search or graph engine.** You supply a pluggable engine implementing both halves:

- **Build time (Python):** a `ddk.index_engines` entry point or Python module implementing the v2 packer ports (`SearchIndexPackerPort`, `ExactKeyPackerPort`, `GraphIndexPackerPort`). Legacy v1 sparse-only modules exporting `pack(documents, folder)` remain supported via `ddk row-search-index`.
- **Serve time (TypeScript/ESM):** a `SearchGraphWorkerEngine` object implementing the capabilities you expose (`capabilities`, `search`, `searchV2`, `facets`, `resolve`, `graphNeighbors`, `graphPaths`). A bare legacy `Engine` function `(bucket, folder, words, limit, context) => Promise<string[]>` is still accepted for v1 sparse-only deployments. Export it as `engine` from `search-server/engine.mjs`, and keep any files it loads in `search-server/.engine/`. Git ignores both, and the site builds and passes its tests without them.

`searchGraphWorker` exposes seven routes, all returning `Cache-Control: no-store`:

- `GET /:catalog/capabilities` — supported capabilities, vector spaces, and indexed plane tables. With `?tables=1` it also says what each index was made from: every table's version and key, and how each link joins
- `POST /:catalog` — legacy v1 sparse row-search compatibility route
- `POST /:catalog/search` — v2 row search (`sparse` or `hybrid`, filters, date ranges, cursors; omitted `matching` normalizes to `"all"`)
- `POST /:catalog/facets` — facet counts for one indexed dataset
- `POST /:catalog/resolve` — exact-key lookup against hash-sharded lookup tables
- `POST /:catalog/graph/neighbors` — bounded one-hop neighbor traversal (`out`, `in`, or `both`)
- `POST /:catalog/graph/paths` — bounded path traversal (`maxHops <= 6`). Without a `target`, `minHops` leaves out shorter paths; an engine from before it ignores it

Both `/api/graph` actions and their MCP tools accept up to 64 `edgeIds` and an optional `fsgxPolicy` object. When the selected graph offer or its pinned manifest reports `hasExtMeta: true` or a positive `fsgxHeaderBytes`, omitting the policy lets a path end at a conduit, blocks travel through it, and leaves `excludeSentinels` unset so the engine excludes sentinel edges when present without rejecting conduit-only sidecars that lack sentinel metadata. Graphs without that signal keep their previous behavior.

An explicit policy replaces those defaults. For example, send `"fsgxPolicy": {"blockConduitTransit": true, "allowConduitEndpoints": false, "excludeSentinels": true}` to exclude conduit endpoints too. Unknown fields or invalid values return HTTP 400. The viewer keeps the engine's `edgeState` and hub classes on disclosed hops and reports supplied conduit skip counts. A missing `assumedOpen` flag leaves that state unknown.

`MANIFEST_TTL_MS` controls how long the Worker treats a verified `current.json` as fresh, up to 30 seconds. After that, the Worker can serve it for up to five minutes from the last successful check while refreshing in the background. Failed probes back off from one to 30 seconds. At five minutes a request must read the manifest again. A mismatched `x-ddk-catalog-sha256` can trigger one early check per catalog every five seconds. A mismatch still returns HTTP 409.

**Subrequest budgets (`45` single-table / Free vs `180` fanout / Paid).** `searchGraphWorker` enforces explicit integer env vars via `resolveSubrequestBudgets`:

- `MAX_SUBREQUESTS` (default `"45"`, allowed `1..45`): single-table operations (`/:catalog/facets`, `/:catalog/resolve`, `/:catalog/graph/neighbors`, `/:catalog/graph/paths`, and `/:catalog/search` scoped to a `dataset`). This leaves headroom below the 50-subrequest Cloudflare Workers Free limit so single-table operations never silently breach `45`.
- `MAX_FANOUT_SUBREQUESTS` (default `"180"`, allowed `MAX_SUBREQUESTS..180`): unscoped multi-table `/:catalog/search` fanout on Workers Paid.

Invalid or out-of-range settings fail closed with `503`. When an engine reports `subrequests` (or `rangeGets.total`) above the route's budget, the Worker returns `504` (`{ "problem": "interrupted" }`, mapped to `search_interrupted` by the viewer).

**Staging an external engine before deploy.** Keep Git free of `engine.mjs`, `.engine/`, `vendor/`, and `*.wasm` (enforced by `viewer/tests/unit/search-server-files.test.ts`). Use `search-server/stage.mjs` to copy an external engine entry and runtime package directory (for example an `engine-wasm-pkg` build) out-of-tree with SHA-256 verification before `wrangler deploy`:

```sh
node search-server/stage.mjs \
  --engine-entry /path/to/engine.mjs \
  --wasm-dir /path/to/engine-wasm-pkg \
  --manifest /path/to/engine.sha256.json

node search-server/stage.mjs --check --manifest /path/to/engine.sha256.json
```

Pass `--clean` to remove staged `engine.mjs` and `.engine/` artifacts after a deploy.

**When the catalog is newer than its index**, the viewer asks what the index was made from and compares it with the catalog. Facets and exact keys need the one table they read to have the same version and key. A graph question needs every table and link in the graph to be the same, because a path can cross any of them, and no link that the index hasn't seen, because it would call the rows that link joins unconnected. Links that a build leaves out on purpose are recorded as `linksLeftOut` and don't count as new. Then the viewer repeats the question for the release that the index was made from, so an index replaced in between is refused. It refuses with `catalog_mismatch` when anything differs or can't be compared: a missing version, a live file, an index built before links were recorded, or a search server from before `?tables=1`. Facets are also refused when the catalog now withholds a column that the index searches, and graph questions when it withholds a column copied into the links, such as `end_year` or `quarantined`. Other withheld columns, and links that join on them, are left out of the answer. A link left out because its column was withheld stays missing after the column is shown, until the index is built again.

**Cost.** Nothing runs while nobody queries. Prices were read on December 24, 2026. What you pay depends on your tables and your engine:

| What                                                                                                                       | Price                                                                              |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [Workers paid plan](https://developers.cloudflare.com/workers/platform/pricing/), which other Workers of the account share | $5 a month, with 10 million requests and 30 million milliseconds of processor time |
| [R2 storage](https://developers.cloudflare.com/r2/pricing/) for the indexes                                                | $0.015 per GB a month, first 10 GB free                                            |
| R2 reads. Each search reads the index of every table it covers                                                             | $0.36 per million, first 10 million a month free                                   |

**To build and publish v2 indexes**, with your Cloudflare login (or `--storage-root` for a local test bucket):

1. Add the relevant `rowSearch`, `exactKeyIndex`, and `graphIndex` entries to the federation profile, then build the artifacts locally. Unchanged plane outputs are reused across catalog releases. Pass `--edge-cap` to bound graph edge counts or `--no-include-external-stubs` to omit cross-catalog stub nodes.

   ```sh
   ddk index-build profile.json --catalog <name> \
     --peer-catalog <name>=<catalog folder> --engine <engine module or entry point> \
     --output out/indexes
   ```

2. Upload the immutable content-addressed artifacts first, swap `current.json` atomically with `Cache-Control: no-store`, and collect older releases with `--replace-all --keep-releases 2` (requires listing and deletion support, such as S3-compatible R2 credentials or `--storage-root`). Omit `--prefix` so `<name>/current.json` is written at the bucket root that `searchGraphWorker` reads (pass `--prefix` only for custom bucket layouts):

   ```sh
   ddk index-publish out/indexes --catalog <name> \
     --r2-bucket <index bucket> --replace-all --keep-releases 2
   ```

   The default keeps the current release and its predecessor, including shared files. A retry of the same release does not age out the previous one. Increase `--keep-releases` if more than one release can land while a Worker still holds a cached manifest. Collection runs only after a successful pointer swap.

   For local development, run `npm run upload -- <catalog index folder> <bucket>` and then `npm run dev` from `search-server/`. The uploader accepts v1 and v2 indexes, checks that each referenced file is under 300 MB, and uploads `current.json` last. Append `--remote` to write to the live bucket.

3. Put your engine in place, deploy the Worker from `search-server/` (`npm run deploy`; it stops if `engine.mjs` is missing) and publish the federation manifest pointing to the Worker's base URL followed by the catalog name.

**Title disclosure.** When a title hit comes from a partially disclosed table, the viewer checks its column mapping against the full pinned catalog and the routing snapshot. Public federation documents omit private service offers. If neither the federation nor the catalog supplies a mapping, the bound Worker accepts `GET /<catalog>/capabilities?tables=titles` with the catalog SHA-256 in `x-ddk-catalog-sha256`. The viewer skips a hit if the mapping is unavailable, stale or includes a withheld column.

**Exact-key sharding.** `sha256_be_u32_mod` hashes the original encoded key. `sha256_compact_be_u32_mod` normalizes the key with Unicode NFKC, applies case folding, and hashes only the remaining Unicode letters and numbers. It leaves the stored key intact. Both use the first four digest bytes as an unsigned big-endian integer modulo the shard count. Use the same routing rule in the reader and builder.

**Indexing public columns.** A search table can name official codes in `identifiers`. Both `text` and `identifiers` accept fully disclosed flat lists of strings or numbers. Keys, titles, facets and grouping fields still require scalar columns. Set `recencyPolicy` to `"none"` on a table to disable its date boost.

An internal graph node table can name a public `label` column. The packer trims labels to 120 characters. The viewer rechecks disclosure before displaying them. To choose conduits in `graphIndex`, list the internal tables in `conduitNodeTables`, or set minimum incoming edge type counts by table in `conduitThresholds`. A table-specific threshold takes priority over the list. `conduitOptOut` always wins. The corresponding repeatable build options are `--conduit-node-table DATASET`, `--conduit-threshold DATASET=N` and `--conduit-opt-out DATASET`.

**Connecting the viewer (Cloudflare and Node parity).** Both `cloudflare` and `node-local` viewer containers share the same client wiring for `rowSearch`, `exactResolve`, and `graphQuery`:

- Set `DDK_ROW_SEARCH_URL` to the Worker base URL to enable all three clients across catalogs on both Cloudflare and Node.
- For a public cross-catalog title index, stage the public `fs-all-titles-superindex-v1` bundle in `out/indexes/all-titles/` with its own `current.json`. Run the publish command above with `--catalog all-titles`. It uploads immutable assets to `all-titles/<digest>/` and conditionally replaces `all-titles/current.json`. A search with `useSuperIndex: true` uses `/all-titles/search` on the shared Worker. Set `DDK_SUPER_INDEX_URL` to the full prefix URL, such as `https://index.example/all-titles`, to use it automatically for unfiltered `catalogIds: "all"` queries. Set `useSuperIndex: false` to query individual catalogs. Each title needs a public dataset and key in the current selection.
- On Cloudflare, bind the Worker via a `ROW_SEARCH` Service Binding so same-account requests bypass public `workers.dev` routing. When present, the binding takes precedence over `DDK_ROW_SEARCH_URL`:

  ```json
  "services": [{ "binding": "ROW_SEARCH", "service": "ddk-row-search" }]
  ```

- For an individual catalog not on a federation list, set `rowSearchUrl`, `exactKeyUrl`, or `graphIndexUrl` on its entry in `DDK_CATALOG_REGISTRATIONS` (`http://localhost` works there too).
- A catalog may also self-advertise its offers inside `catalog.ddk.json` under `extensions["urn:ddk:catalog:index-offers"]` using the exact same `rowSearch`, `exactKeyIndex`, `graphIndex`, and `browserGraph` object shapes (with `catalog` optional). Precedence is `DDK_CATALOG_REGISTRATIONS` override > `federation.json` offer > `catalog.ddk.json` offer. `ddk` federation builds inherit non-overridden catalog offers automatically, and the viewer reads them fail-closed (including on cold-start `/api/search` and `/api/facets` requests).

**To keep it current**, re-run `ddk index-build` and `ddk index-publish --replace-all` after each release that changes rows, keys or links. A release that changes only descriptions doesn't need it. Only tables whose inputs or engine changed are rebuilt; immutable artifact objects carry `public, max-age=31536000, immutable` while `current.json` carries `no-store`. When a release hides a column or removes rows for privacy, rebuild and publish with `--replace-all` immediately so stale shards are deleted from the bucket: the viewer enforces disclosure fail-closed, but the Worker answers direct callers from whatever shards remain.

**To turn it off**, remove the profile entries and publish, then unset `DDK_ROW_SEARCH_URL` / remove the `ROW_SEARCH` binding and delete the Worker and bucket.

**Query limits and behavior**

- Sparse matching places exact title or key matches first, then rows containing every word. With `matching=any`, rows with some of the words follow; omitted `matching` defaults to `"all"`. Accents and case don't matter, and codes such as `106-hr-3244` and `106hr3244` match alike.
- Sparse search reads the 50 best candidates per table (`unread` stays true when a table hits that cap), queries are capped at 300 characters, row text is cut after 8,000 characters, and `rowSearch` allows up to 24 tables per catalog.
- Exact-key lookups and graph traversals enforce bounded result limits (`50` matches for `/resolve`, `100` neighbors and `maxHops <= 2` for `/graph`).
- Deploy the private shard Worker first from `viewer/search-server/` with `wrangler deploy --config wrangler.shard.jsonc`. Then deploy `ddk-row-search`. Its `SHARD_WORKERS` binding already names `ddk-row-search-shard`. The shard Worker refuses all manifests until the operator configures `SHARD_MANIFEST_ALLOWLIST_JSON`.
- The viewer strips withheld columns, skips tables with withheld declared `metadataFields` or lookup keys, and drops graph neighbors or paths touching withheld local datasets while preserving external stub references.

DDK's part of the Worker writes no search words or lookup keys to its log.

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
