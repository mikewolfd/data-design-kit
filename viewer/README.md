# DDK Data Warehouse

The DDK viewer, by TealWolf Consulting: a web catalog for finding datasets, understanding their fields and limits, and reading available records. It reads standard Data Design Kit catalogs and adds no metadata of its own. The hosted copy at [ddk.spicygov.ai](https://ddk.spicygov.ai) serves six catalogs.

- [Run locally](#run-locally) and [connect your own catalog](#show-your-own-catalogs)
- [What you can do](#what-you-can-do)
- [Follow a record](#follow-a-record-in-either-direction) and [find a path](#find-a-path-through-several-records)
- [Test it](#test-it)

## Run locally

You need Node 22.12 or later.

```sh
npm ci
npm run dev
```

Open http://127.0.0.1:4321. It starts with two synthetic catalogs, labelled as demonstration data: watershed observations and public-service grants.

To run the built Node server instead, stop the development server first:

```sh
npm run build:node
npm run preview
```

`npm run build` on its own targets Cloudflare Workers, which `npm run preview` cannot start.

### Show your own catalogs

Point `DDK_VIEWER_OWNER_CONFIG` at a JSON file and name the entries to show:

```sh
DDK_VIEWER_AUDIENCE=local \
DDK_VIEWER_OWNER_CONFIG=/absolute/path/to/viewer-owners.json \
DDK_VIEWER_APPLICATIONS=my-catalog \
npm run preview
```

Each entry pins an `id`, a catalog `directory` and its `lockSha256`. Add `permittedRoots`, `docspecBinary`, `docspecSha256` and `docspecLimits` to read records and run queries through DocSpec. The viewer checks the lock and executable when it starts. A missing or changed source is reported as unavailable, never replaced by sample data. The [adapter guide](docs/adapters.md) covers every option.

| Variable | Effect |
| --- | --- |
| `DDK_VIEWER_AUDIENCE` | `public` by default. `local` also permits internal catalogs; use it only on a private machine |
| `DDK_VIEWER_APPLICATIONS` | Comma-separated catalogs to show: IDs from your owner file, or the bundled `spicy-regs`, `congress`, `hard-cases`, `commerce-native` and `congress-authored` |
| `DDK_VIEWER_FEDERATION_PROFILE` | A federation profile on this computer whose [`picks`](../docs/federation.md#choose-what-a-site-shows-first) say what the front page and Find show first, and whose [`websites`](../docs/federation.md#state-each-catalogs-public-website) go beside each catalog. The Node server only; the public viewer reads them from the published list |
| `DDK_VIEWER_INCLUDE_EXAMPLES` | `0` hides the two synthetic catalogs |
| `DDK_VIEWER_THEME_CONFIG`, `DDK_VIEWER_THEME_JSON` | [Branding and colors](docs/themes.md), from a file on Node or inline JSON on either platform |
| `DDK_VIEWER_DOCSPEC_BINARY` | Default DocSpec executable. `DDK_DOCSPEC_BIN` and `DDK_DOCSPEC_BINARY` are also read |
| `DDK_SERENEDB_URL` | Full-text search service. Without it, record search is not configured. `wrangler.jsonc` leaves it out; `keep_vars` there keeps the value a running Worker has, and a new Worker needs it set once |
| `DDK_FEDERATION_URL` | Address of the published list of catalogs the Cloudflare build shows, ending in `/current.json`. Catalogs, their names and the links between them come from it, so adding one needs no deployment. `wrangler.jsonc` sets the SpicyGov list |
| `DDK_SITE_URL` | The public address search engines should list, where the site answers on more than one. `sitemap.xml`, `robots.txt` and each page's canonical link use it. Without it they use the address that was asked. `wrangler.jsonc` sets the SpicyGov site |
| `DDK_CATALOG_REGISTRATIONS` | Catalogs shown beside that list on the Cloudflare build. An entry with the ID of a listed catalog only adds what the list leaves out: its row search and a description |

The bundled `spicy-regs` and `congress` entries are captured metadata from November 2026 with no data files. `hard-cases` is real metadata chosen because it is hard to display, such as 700 columns or a 431-character title; its [guide](../examples/hard-cases/README.md) lists which dataset shows each case, and how to open it with messy rows, including 3 million in one table. `commerce-native` and `congress-authored` are saved examples that need extra local files; see the [Commerce](docs/owner-commerce.md) and [Congress](docs/owner-congress.md) guides.

## What you can do

Nine pages are for everyone: the front page, search (`/find`), a dataset (`/dataset`), its rows (`/table`), questions and their answers (`/ask`), one row and what it leads to (`/follow`), what a dataset connects to (`/connections`), how it changed (`/changes`) and where it came from (`/sources`). Another, `/how-it-works`, shows first-time visitors what the site is for and how to use it, by hand or with an AI assistant. `/add-data` tells publishers how to add their own. Every word and picture on the nine comes from the catalog or from rows it can open. Links made before these pages existed, such as `/?catalog=…&tab=Data`, `/workbench`, `/datamap` and `/ontology`, open the page that took their place.

- **Find data.** Search titles, descriptions and identifiers, browse collections and fields, and filter to datasets with records you can open.
- **Read records.** Pick an exact version, page and filter its rows, look one value up across the whole table, inspect nested values and export a page with its request.
- **Follow links.** Move between related records in one catalog or across several.
- **Run queries.** Run a catalog's recipes, or write SQL across any of its tables when a DocSpec executable is connected. Public viewers must [turn custom SQL on](docs/adapters.md#local-sql-and-originals). Without that, questions about public Parquet files run [in the reader's browser](docs/adapters.md#answers-worked-out-in-the-readers-browser).
- **Check the evidence.** See checks, sources, runs, releases and publisher selections. `unknown` and `not_run` are shown as they are, never as passes.
- **Compare versions.** See what a recorded change affects, and share a link to an exact catalog copy, dataset and version.
- **Use it from an AI assistant.** "Explore with AI" copies a prompt for any assistant. It leads one that can run code to the catalogs and their Parquet files, with DuckDB SQL to read them. `/skill.md` holds the same instructions as an [agent skill](https://agentskills.io), which an assistant can load again when it drifts; `/skill.md?catalog=…` is about one catalog. `npx skills add` with the site's address installs it, through `/.well-known/agent-skills/index.json`. The `/api/mcp` endpoint offers the same catalogs and record links to assistants that can connect. `GET /api/ai` gives the site as plain text to those that can only open links: every catalog, a search of the datasets and of the rows in every catalog that has a row search (`?q=`), a dataset with its first 20 rows and ready-made links that count and rank it (`?catalog=…&dataset=…`), and rows that hold one exact value (`&column=…&value=…`).

The viewer does not execute pipelines, schedule work, choose releases or publish data. An available file does not mean a reader is connected, and a successful read does not show that the data passed its checks.

The [style guide](docs/style-guide.md) sets how the pages look and behave, and the [content guide](docs/content-guide.md) sets the wording. The viewer imports its stylesheets, palettes and small components directly, so a change there changes the viewer.

## Follow a record in either direction

On `/table`, open a row and choose where it leads. `/follow` lists every stated
link from that row in both directions, and the rows at the other end. Each row
you follow joins a trail in the address, so you can go back to any of them or
share it. Shared concepts alone do not create record links.

DDK uses the original equality declaration and the ordered keys and conditions
on both endpoints. Cross-catalog links require a registered peer with the
declared catalog ID, audience and lock checksum. Discovery reads catalog
metadata only. Following a link checks the current versions and grants again.
Links with unavailable data, ambiguous versions or unsupported key paths may
be absent. A working link can still have no matches for a given key.

The [SpicyGov federation](../deploy/spicygov/federation.json) declares additional record links
for public catalogs released independently. `/connections` shows them beside
a catalog's own links. For example, open
SpicyRegs agency stats and follow an agency code to SpicyGov agency totals or
to SpicyEntities. Congressional Tech members use Bioguide IDs. Identifier
lookups check the entity kind and source system in both directions.

A public Cloudflare viewer with `DDK_FEDERATION_URL` loads the [selected federation](../docs/federation.md#refresh-an-existing-federation)
at runtime. The federation says which catalogs there are, what they are called and where they are, for up to 32 catalogs.
The viewer checks the manifest and graph digests, that each catalog lies below its own HTTPS address, and catalog identities and locks.
One entry that fails refuses the whole list. To pin a listed catalog to one release, leave `DDK_FEDERATION_URL` unset and register each catalog.
Every read in one request uses the same selection. A warm Worker checks the pointer again after
30 seconds. If verification fails, it retains its last verified selection. A cold Worker requires a
verified selection before serving these catalogs. Routine publications, new catalogs and changed links need no viewer deployment.

The viewer lists federation connections under `viewerLinks` in `/api/ontology`.
Original imports retain their publisher pins. Independent deployments and local snapshots
keep their own selection rules. After a join changes, check a known record both ways and
confirm that wrong-namespace lookups return no records.

For MCP clients, call `catalog_browse` with a catalog and dataset. Pass the
chosen `recordLinks.links` entry's `relationshipId`, `direction`,
`targetCatalogId` and `targetCatalogSha256` to `catalog_row_action` with
`action: "follow_relationship"`, the starting catalog and dataset, and
the starting row. Use the returned records and the link's destination binding
for the next step.

A page holds up to 25 matches, and fewer when the rows are large. If the result has a `cursor`,
more matches follow: send it back as `cursor` with the same arguments and row. The cursor fits only
that link, direction, key and pair of catalog versions. `/follow` does this too.

When the destination catalog names a key index for the lookup's columns
(`urn:ddk:catalog:key-indexes`), the viewer reads the matching rows directly
instead of scanning. It uses an index only if the files it was built from match
the files the catalog pins, and checks every row against the filters. Otherwise
it logs a warning and scans. Both return the same rows in the same order. Large rows can fill a
page early; `nextCursor` continues from there. `readEvidence.details.accessPath`
says which way a page was read.

Filters and links compare dates, timestamps and decimals exactly, down to the nanosecond. They
accept the values a read returns and ISO text. Text without an offset is UTC. A value finer than
its column's unit or scale equals no row.

The [public federation index](https://data.spicygov.ai/ddk-catalogs/federation/current.json) covers every catalog in the federation.
`GET /api/catalogs` and MCP `catalog_browse` advertise `federation.url` when the site reads one.
A single-catalog response includes the link only when the public catalog identity and lock match.
See [offline discovery and DuckDB queries](../docs/federation.md) for use outside the viewer.

## Connect another catalog

Register the catalog with a working row reader. Declare an equality relationship
using disclosed, ordered top-level keys on both datasets. Use a pinned
`version_pair` import for a cross-catalog relationship or a
[federation relationship](../deploy/spicygov/federation.json) when the publishers release independently.
Include conditions that distinguish identifier systems. The viewer discovers
both directions from that declaration. No browser catalog list or separate
graph export is required. Check a known record in each direction and confirm
that changing a lock or withholding a key removes the affected link.

## Timing a remote read

Send `X-DDK-Trace: ranges` on `POST /api/read` to get `Server-Timing` and
`X-DDK-Range-Timing` response headers. The JSON timing header reports the
handler duration (`totalMs`), request setup (`containerMs`), catalog loading
(`catalogMs` when available) and the first 32 remote requests. Each entry
identifies the index or source, byte offset and requested length (zero for
HEAD), start time relative to the handler and elapsed milliseconds. A pending
prefetch has no final duration. `truncated` counts omitted requests.
Concurrent ranges can overlap. Measure connection setup and end-to-end time
at the client.

A filtered read of a table in many Parquet files opens the files that probably
match first: those whose partition label fits the filter, or appears in the
identifier being looked up. Labels set only the order, because a file can hold
other values than its label says. If time runs out with rows in hand, the read
returns them with outcome `incomplete` and continuation `unknown`, and states no
total. With no rows it is an unfinished read, never an empty one. Looking up an
identifier that is not in the table still needs every file, or a published key
index.

For pinned HTTP key indexes, each Worker can reuse up to 32 ranges of at most
64 KiB each. Reuse requires a successful range response in the current read
with the same strong ETag, URL, file size and index file digest. Source rows still
come from the selected data file.

## Test it

```sh
npm test
npm run check
npm run build:node
npm run test:browser
```

The browser tests need a running preview and Google Chrome. They cover desktop and mobile layouts, keyboard use, exact values, paging, refusals, exports and automated accessibility checks. Set `PLAYWRIGHT_AUTO_SERVER=1` to have Playwright start the built server. Checks that depend on optional catalogs or saved evidence are skipped unless you enable them; [viewer evidence](docs/evidence.md#replay-the-commerce-checks) explains the Commerce settings.

After changing the synthetic fixtures, regenerate their receipts from the repository root:

```sh
uv run python viewer/fixtures/validate_shapes.py
uv run python viewer/scripts/build-impact.py
```

## How it is built

React components in `src/components/` use the interfaces in `src/domain/types.ts`. Astro routes only carry requests. `src/server/registry.ts` decides which sources and adapters are allowed on Node, and `src/server/cloudflare-platform.ts` handles the Cloudflare build. Domain code contains no knowledge of congressional or regulatory tables.

Numbers travel as `ddk-exact-json-v1`: each one is `{"$number":"original text"}`, so large integers and decimals survive the browser. Objects that already use a reserved tag are escaped as `{"$object":[["field",value],...]}`. Dates, timestamps and bytes read from a file keep a type tag, such as `{"type":"date","days":...}`. NaN and the infinities have no JSON number, so they travel as `{"type":"float","value":"NaN"}`, `"Infinity"` or `"-Infinity"`. `src/domain/exact.ts` parses, compares and rebuilds them. Missing fields, `null`, empty text and empty lists stay distinct.

| Guide | Covers |
| --- | --- |
| [Connecting a catalog owner](docs/adapters.md) | Registration, endpoints, local SQL and limits |
| [Content guide](docs/content-guide.md) | Writing about data for newcomers and data journalists |
| [Content inventory](docs/content-inventory.md) | Every line of text on the pages, and which should change |
| [Publisher extension](docs/publisher-extension.md) | Adding approved discovery content and record actions |
| [Themes](docs/themes.md) | Branding and colors |
| [Design](docs/design.md) | Reader tasks and information architecture |

## Evidence archive

The viewer began in a separate repository. Its generated research and run evidence stayed there, and `outputs/` paths in these docs refer to it. [Viewer evidence and early milestones](docs/evidence.md) says where it is and how to replay the saved Commerce checks.
