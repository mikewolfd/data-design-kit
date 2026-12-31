# DDK verification

Checks that were actually run, newest first. Each result covers only the source, package and tools it names. Results from November 5–13 are in the [archived log](archive/verification-2026-11.md).

## December 31, 2026 search and rulemaking follow-up

Local verification for `vd-84u1` and `vd-eyjf` preserved the earlier changes. No Worker or index was deployed.

- Two graph stream runs on the same pinned release produced 14,854,408 nodes and [19,591,269 edges across 64 types](../deploy/spicygov/README.md#graph-capacity). Independent DuckDB joins agreed for every type. Reusing primary key lookups and storing node fields in slots reduced measured peak resident memory from 7.10 GiB to 6.63 GiB. The second run used the scheduled 30,000,000 edge cap. Both runs stopped before Fast Silicon packing. The complete build's memory use on an 8 GiB runner remains unverified.
- The full Python suite passed 2,582 tests and skipped 30. The 210 focused index and federation tests passed. The first full run exposed a conditional read that bypassed the local adapter’s ETag method, plus seven failures in remote publication and saved-plan checks. After correcting the read, the full rerun used a local development build of CI revision `da0b6ffcaa9be1aa9d47c3ee73643461ec5fa613` of DocSpec with `remote` and `substrait` enabled. The repository pins stayed unchanged.
- All 234 focused viewer tests passed. The full viewer run had 1,166 passes, two skips for external Commerce fixtures and no failures. Astro reported zero errors and zero warnings. Both builds and both multi-collection browser tests passed. These runs explicitly selected the installed DocSpec executable by its measured SHA-256.
- A synthetic title hit using the pinned `lobbying-filings` metadata passed with the approved mapping and was suppressed with a withheld title. The bound Worker supplied the column mapping under the exact catalog pin.
- Both workflow files parsed as YAML and all 16 shell steps passed `bash -n`. The encoder stage skipped a source-only tree with a warning, accepted a minimal WebAssembly fixture, and rejected both ambiguous packages and an invalid binary. The final Fast Silicon revision and live deployment remain untested.

## December 31, 2026 initial search deployment and rulemaking checks

Local checks for `vd-84u1` and `vd-eyjf` used the existing Stream 1B changes. No Worker, index or federation was published.

| Check | Result |
| --- | --- |
| Index and federation tests | 200 passed across eight Python modules. Four separate tests passed for schema provenance, requirement traceability and evidence boundaries. |
| Viewer | 216 focused Node tests and two multi-collection browser tests passed. Astro reported zero errors and zero warnings. The Node and Cloudflare builds completed. |
| Publication | Three CLI publishes to local storage left the second and third releases readable and selected the third. A separate concurrent-writer test admitted one pointer update. |
| Deploy configuration | All four Wrangler files that set variables preserve runtime variables. The query server sets none. Both workflows parsed as YAML and their run steps passed `bash -n`. |
| Public data | The pinned Federal Register row emitted `CMS-2442-F` as an identifier. On a filtered sample, the SpicyGov graph builder emitted 36 nodes and 108 edges. RefSpec emitted 11 nodes and 10 edges. The four part keys matched across catalogs. Authority links reached 42 U.S.C. §§ 1302 and 1396r-8. |
| Initial capacity check | Six joins in the original selection exceeded 15 million edges. The follow-up above measures the revised selection. |

The initial viewer run had nine failures in DocSpec fixtures. The repository default SHA-256 begins with `3733c0ee`. For a separate compatibility run, the process used the installed executable and its measured SHA-256, `86a29ea64bdc628e949ed0002af2e505640fb00eb3c1019cd1fd4b17d9819278`. The final full viewer run passed 1,162 tests with no failures. Two tests skipped because retained Commerce artifacts were unavailable. This result covers the installed binary only.

The full Python run started before the last fixture changes. It reported 2,424 passes, 111 skips, 12 failures and 53 setup errors. Both affected lane tests passed on rerun. Selecting the installed DocSpec binary explicitly resolved the 53 setup errors and two more failures. Six remote-publication checks still failed, including three with `remote_feature`. With the other suites finished, the 95th percentile for warm lookup was 183.2 ms against a 40 ms limit. Warm paging took 169.2 ms against a 90 ms limit. No thresholds or binary pins were changed.

## December 29, 2026 streaming quality checks with DuckDB 2.0.1

DuckDB kept the result of `SELECT count(*)` open after `fetchone()`. The next schema query failed. DDK now finishes both one-row count results before reusing the session. The local runs used Python 3.12.13, Data Contract CLI 1.2.11 and Ibis 12.0.0.

| Check | Result |
| --- | --- |
| Streaming tests | At `f3330448`, 26 passed, 30 failed and none skipped with `quality-cli` installed. The new regression also failed. After the counts were drained, 56 passed and one failed because Ibis lacked `pyarrow-hotfix`. Enabling Ibis's DuckDB extra added that package at 0.7 and kept all existing versions. All 57 then passed with zero skips. |
| Bounded read and session reuse | 128 synthetic batches supplied 131,072 rows under a 16 KiB decoded batch limit. The binder fetched two counts of 131,072 and inspected a zero-row schema. The same session returned a sum of 67,043,328, a minimum of 0 and a maximum of 1,023. |
| Continuous integration | The dedicated streaming job's test step ran locally. Its report check rejected an empty report and a real run where one test passed and the module skipped because Data Contract CLI was absent. |
| Other Python tests | With the original `quality-cli` lock, 2,506 passed, 29 skipped and 7 failed. All 7 passed together on rerun with the updated environment and a DocSpec build that supports functions. Five exercised functions, one checked a process timeout and one measured lookup latency. The lookup exceeded the cold or warm limit in some local runs. |
| Native worker | Five additional checks passed with the updated environment, including measured failures, unsupported rules and exact fixture comparisons. |
| Ruff | 327 findings across the repository, down from 353 at `f3330448`. No new findings or findings on changed lines. |
| Hosted workflow, production data and publication | `not_run` |

## December 29, 2026 exact Arrow types and inline concept links

The offline checker and catalog assembly each warned once for an unlinked inline concept. The saved catalog had no concepts. Registering and linking the definition produced one concept with the expected field and no warnings.

| Check | Result |
| --- | --- |
| Arrow and Parquet | Nested LargeList, LargeUtf8 and Null values survived a Parquet round trip. Arrow preserved all four timestamp units. The fixture writer refused seconds because Parquet would change the unit to milliseconds. Unsupported declarations reported `unknown`, and mismatched widths or units failed. |
| Focused Python suites | 342 passed with the pinned DocSpec executable and PyArrow for external file inspection. 11 skipped for unavailable native environments or builds. |
| Broader Python run | 1,252 passed, 23 skipped and 8 failed. The pinned DocSpec executable cleared 6 publication failures. With DocSpec on the search path, 2 external inspection tests also failed on the unchanged `a941c7dd` base. The executable returned `footer_sha256` and the adapter expected `footerSha256`. |
| Ruff | 353 findings across the repository, down from 355 at `a941c7dd`. No findings on added or replaced lines. |
| Documents | Verified 8 schema shapes, 12 upstream digests and 116 local links and anchors. The 339 cases cover all 85 requirements. |
| Production data, publication and deployment | `not_run` |

## December 29, 2026 catalog defaults for publisher terms

The viewer read the same six pinned public catalogs as `42e9c94`. Both readers accepted 53 of 69 existing terms records. The other 16 had labels longer than 256 characters. Adding defaults to the unchanged metadata caused two catalogs to refuse the discovery extension. The standard catalogs remained available.

| Check | Result |
| --- | --- |
| Candidate publisher metadata | All 18 variants passed validation in each of two local snapshots. The dataset page code matched the explicit terms for all 623 datasets in both. In the first snapshot (aggregate SHA-256 prefix `1eb740d7`), 247 inherited terms and 376 had exceptions. In the revised snapshot (`a03013c4`), 243 inherited terms and 380 had exceptions. |
| Viewer tests | 44 focused tests passed, including 17 invalid defaults and checks for stale and duplicate exceptions. The full run with the pinned DocSpec executable passed 1,031 and skipped 2 that need external Commerce fixtures. An initial run with a different executable on the search path failed 9 tests. |
| Viewer builds and Chrome | Type checking found 0 errors, 0 warnings and 8 hints. Cloudflare and Node builds passed. Five browser tests and six synthetic page checks passed. Chrome showed the inherited link, kept the other three missing facts visible, and withheld default terms for a restricted file, an unsafe link and a stale exception. |
| Python and documents | 159 tests passed, including both catalog-name checks. Verified 8 schemas, 12 upstream digests and 23 local links. The 337 registered cases reference all 85 requirements. |
| Production row reads, publication and deployment | `not_run` |

## December 28, 2026 graph traversal and composite keys

The viewer and search worker ran locally against a synthetic eight-node graph and a three-row lookup index. The installed engine packed and read both indexes. At `2fc9089`, five new viewer tests and the composite-key check failed. That revision already forwarded `edgeIds` and retained the supplied `edgeState` object.

| Check | Result |
| --- | --- |
| Five `/api/graph` requests | The default kept the conduit as a neighbor and blocked the only two-hop route through it. Explicit policies excluded the endpoint or reopened the route. Allowing sentinels restored exactly the four edges marked `-66`, `-77`, `-88` and `-99`. |
| Two `/api/resolve` requests | The `at` example matched only the row with both requested key parts. Substituting `colon` returned HTTP 400 and `invalid_search_request`. |
| Provenance and disclosure | An injected engine supplied `assumedOpen`, hub classes and conduit skip counts. Both routes kept them on disclosed results and withheld the hidden path. The installed engine did not supply those fields in this run. |
| Python | 7 naming and wire checks and 90 conformance, provenance, index and code checks passed. Ruff passed on the changed test. |
| Viewer unit and smoke tests | The two-worker run and 18 groups of `npm test` matched by test name and count. Each full run passed 987 tests and skipped 2 that require external Commerce fixtures. At default concurrency, 986 passed, 2 skipped and the ontology test exceeded its 150 ms deadline. All runs used the same deadline. |
| Viewer builds and browser | Type checking reported 0 errors, 0 warnings and 8 hints. Cloudflare and Node builds passed. All 4 focused Chrome tests passed with the hard-cases catalog enabled. Prettier passed on the changed TypeScript files. |
| Document checks | Verified 8 schemas, 12 upstream digests and 22 local links. The 337 registered cases cover all 85 requirements. |
| Production catalogs and deployments | `not_run` |

## December 28, 2026 search metadata and record facets

Both clients read a two-row test archive through local Python and Rust servers. All 226 filters had `expansionColumn: null`. At `f1e955d`, both clients rejected the metadata. Removing just those null keys exposed a second problem. Both clients returned empty lists for the 43 facets stored as scalar table columns.

| Check | Result |
| --- | --- |
| Record reads with the original metadata | Both clients returned all 43 scalar facets and 183 list facets on both rows. Withholding one of each left exactly 224 facets and no hidden values. |
| Filter and open the matching record on the Python server | Both clients matched 43 of 43 filters. Python also verified the facet counts. The viewer refused counts because the server omitted confirmation of the requested field scope. The Rust server rejected scoped searches and counts with HTTP 501. |
| Python search, policy, diagnostic and catalog-name suites | 121 passed, including both catalog-name checks. A wider test-name search had 147 passes and one managed update failure. The same test failed at `f1e955d` with `invalid_qualification_policy`. |
| Viewer unit tests | 979 passed, 2 skipped for missing external fixtures. A deadline test timed out during a concurrent run and passed alone and in the full rerun. |
| Viewer type checks, builds and browser tests | 0 errors, 0 warnings and 8 hints. The Cloudflare and Node builds passed. Both browser tests for multi-collection search passed. |
| Conformance, upstream provenance and code standards | 88 passed. Verified 8 schemas, 12 upstream digests and 16 local links in this document. The 337 cases cover all 85 requirements. |
| Ruff | All changed Python files passed. The full repository had 354 findings, down from 355 at `f1e955d`. |
| Production catalogs and deployments | `not_run` |

## December 27, 2026 an index that is older than its catalog

Facets, exact keys and graph lookups compare what an index was made from with the catalog shown, table by table and link by link, instead of the checksum of the whole catalog. `ddk index-build` records how each link joins, and accepts links that start from a public list of single values. Python 3.13 and Node 22 on Linux, without a DocSpec program or DuckDB, with a made-up engine and made-up tables.

| Check | Result |
| --- | --- |
| `viewer/tests/unit/index-match.test.ts`: the real search server and the three clients, for descriptions only, a changed table, key or link, a missing version, a live file, withheld columns, a new link, a column's new type, an index replaced in between, and an older search server | 15 passed |
| `tests/test_index_ports_and_policy.py`, `tests/test_row_search.py` and `tests/test_search_graph_v2_contract.py` | 44 passed. 1 failed for want of DuckDB, as on main |
| All Python and viewer unit tests | The failures left fail the same way without this change |
| Any live index or catalog, and a deployed search server | `not_run` |

## December 26, 2026 engine-agnostic v2 search, exact-key, and graph indexes

`ddk index-build`, `ddk index-publish`, `viewer/search-server/`, `/api/resolve`, `/api/graph`, and MCP tools (`catalog_resolve_key`, `catalog_graph_neighbors`, `catalog_graph_paths`) support declarative v2 search, hash-sharded exact-key, and graph planes through engine-agnostic Python and Worker DI ports (`examples/search-graph-v2-wire.json`). Python 3.12/3.13, Node 22, and Cloudflare Workers on macOS, without a DocSpec program.

| Check | Result |
| --- | --- |
| `tests/test_index_ports_and_policy.py`, `tests/test_search_graph_v2_contract.py`, `tests/test_no_catalog_names.py`, `tests/test_code_standard.py`, `tests/test_row_search.py`, `tests/test_federation*.py`, and `tests/core/test_conformance.py` | 269 passed, 2 skipped, 0 failed (`37/37` conformance, `C1` zero catalog names, `C11–C19` clean) |
| Viewer `npm run check`, `npm run build:cloudflare`, `npm run build:node`, and unit/smoke/formatting suites (`C20–C34`, `C27`) | 106 passed, 0 failed; `astro check` found 0 errors; both Cloudflare and Node bundles built |
| Three-phase cross-repo smoke check with a real entry-point engine (`ddk.index_engines`) and Worker + Viewer together | 21 of 21 checks passed in 2.25 s, including live column withholding (`0` leaked fields) and `GET`/`POST /api/mcp` tool parity with `0` cold R2 fetches |
| Two live public catalogs built declaratively with `ddk index-build` (no per-catalog scripts) and verified against DuckDB SQL on pinned Parquet files (50 stratified + 20 out-of-domain queries) | 50 of 50 exact parity and 0 of 20 false positives; `pinnedDirBytes == 0`, per-shard exact-key meta `<= 0.89 MiB`, per-shard graph node-key meta `<= 2.24 MiB` |
| Staging Cloudflare Worker + staging Viewer over a live `ROW_SEARCH` Service Binding and private R2 staging bucket (`20` live checks + `16×` concurrent mixed burst) | 20 of 20 passed, `16/16` burst HTTP 200 (`p50 = 490 ms`, `p95 = 1,435 ms`, `0` errors), including live `403 disclosure_refused`, `409` pin revalidation, and `GET`/`POST /api/mcp` parity |
| `npm run test:browser` | `not_run` |

## December 25, 2026 AI prompt that reads the files

The copied prompt leads an assistant that can run code to the catalogs and their Parquet files, with DuckDB SQL. Live checks ran on macOS with DuckDB 2.0.1, from a local copy of the site on the live published list.

| Check | Result |
| --- | --- |
| The SQL that lists tables, on all six live catalogs | 560 tables in 1.1 seconds, none twice. 13 have no files |
| The SQL for one table, on seven tables of 1 to 181 files | Worked. DuckDB refuses a table with no files, as the prompt says |
| 54 file addresses, 8 or 9 for each catalog | 53 opened. The other table is made of 8 files, and those opened |
| Fresh Claude Haiku models with a shell and an earlier draft of the prompt | 2 of 2 answers matched separate queries. Neither ran the listing SQL, so the prompt now says how to install DuckDB and gives each catalog's short name |
| The same with the changed prompt and two new questions | 2 of 2 answers matched separate queries. One of the two used the listing SQL |
| 13 ready-made addresses that count and rank, on the live site | All answered in 1 to 3.5 seconds. Five rankings were of no use, so a ranking now needs an amount with a name beside it |
| `tests/unit/assistant.test.ts` and the prompt's browser tests | Passed |
| ChatGPT, Gemini, Copilot and claude.ai | `not_run` |

## December 25, 2026 combined views and feeds from the published list

The FCC filings list and the tables spicygov.ai reads moved from code to `combinedViews` and `feeds` in the federation profile. Python and Node on Linux, without a DocSpec program.

| Check | Result |
| --- | --- |
| The general view and the FCC code it replaces, on 60 sets of random filings | The same rows and the same index document, so the published FCC index stays valid |
| `tests/test_federation*.py` and `tests/test_indexed_view.py`: misshapen views and feeds, a missing table, a file that moved | 149 passed |
| Viewer: paging, changed, withheld and damaged inputs of a view; another origin, a changed file and a list without feeds | Passed. `astro check` found 0 errors |
| `tests/browser/combined-view.spec.ts` in Chromium, with made-up filings | Passed |
| The rest of the viewer's unit tests | Failures only where a DocSpec program is needed |
| The live FCC index and spicygov.ai's reference tables | `not_run`: the live list has neither entry yet |

## December 25, 2026 front page and Find picks from the published list

The tables a site shows first moved from the viewer's code to `picks` in the federation profile. Python and Node on Linux, without a DocSpec program.

| Check | Result |
| --- | --- |
| The 13 picks in `deploy/spicygov/federation.json` against the public columns the live site listed on December 24 | All 13 tables and every column they name are there |
| `tests/test_federation_picks.py`, with real Parquet files: misshapen picks, a missing table or column, and a publisher that removes a column and brings it back | 20 passed |
| All `tests/test_federation*.py` | 110 passed |
| Viewer tests for picks, the published list, the front page, Find and the text for assistants | Passed. `astro check` found 0 errors |
| The front page on the live list | `not_run`: the live list has no picks yet |

## December 25, 2026 catalogs from the published list

The public viewer takes its catalogs, their names and the links between them from the published federation (`DDK_FEDERATION_URL`). Node 22 on Linux, without a DocSpec program or access to live data.

| Check | Result |
| --- | --- |
| `viewer/tests/unit/federation.test.ts`: a list with two, six and seven catalogs, one of them on a new host; a catalog removed; settings for a listed and an unlisted catalog; nine broken lists; bad addresses | 7 passed |
| Whole viewer unit suite, in three parts | The failures left need a DocSpec program and fail the same way without this change |
| `npm run build` with the Worker started locally, and `npm run build:node` | Both built, 0 type errors. The Worker test passed with no list set |
| The live list, and browser tests | `not_run` |

## December 24, 2026 search inside a catalog's rows

A `rowSearch` entry in the federation profile lets the viewer search a catalog's rows through `viewer/search-server/`, a Cloudflare Worker that uses a search engine the operator supplies. Python 3.13 and Node 22 on macOS, without a DocSpec program.

| Check | Result |
| --- | --- |
| `tests/test_row_search.py`, `viewer/tests/unit/row-search.test.ts` and additions to the federation and offers tests, with made-up rows and a stand-in for the engine | Passed. `astro check` found 0 errors, with no engine in place |
| `ddk row-search-index`, the Worker and the viewer together, started locally with a real engine on 4 public tables of a live catalog | Names and keys were found, and `/api/search` returned a bill by its number |
| All Python and viewer unit tests | The failures left need a DocSpec program or fail the same way without this change |
| A Worker with a public address, and a list with `rowSearch` on the live site | `not_run` |
| The browser tests, on GitHub | Passed |

## December 24, 2026 other names, stated dates and an Ossie file

Publishers can give other names, name the date that counts and mark numbers that must not be added up. `ddk ossie` writes a catalog as an Apache Ossie 0.3.0.dev0 draft file. Python and Node on Linux, without a DocSpec program.

| Check | Result |
| --- | --- |
| The six live catalogs of December 24 (560 tables, 12,834 columns), written as Ossie files and read by Ossie's own `validation/validate.py` at commit 5c13e62a | All six passed. One, `eavs-clc`, had warnings about links to a column that isn't its table's key |
| Links kept in those files | 470 of 736. The command names each of the others and why Ossie can't state it, such as many-to-many links and links with a condition |
| `tests/test_ossie.py` | 27 passed |
| All Python tests, in four parts | Most failures left need a DocSpec program. The other 31 fail the same way on main here: 30 in `test_streaming_quality.py`, where DuckDB 2.0.1 reports an unfinished result, and one because `viewer/node_modules` is installed. A count of vendored files was updated from 9 to 12 for the Ossie schema, license and notice |
| `viewer/tests/unit/publisher-words.test.ts`, formatting and closest tables | 14 passed |
| Whole viewer unit suite | The failures left need a DocSpec program. `tsc` and `astro check` found 0 errors |
| The pages on a live catalog that states any of this | `not_run`: no live catalog states it yet |
| Browser tests, and other programs that read Ossie files | `not_run` |

## December 24, 2026 closest tables when Find has no match

When no table has every typed word, Find offers those with at least two of them, or the closest in meaning when the site is given a model. Node 22 and Chrome on macOS, with the 560 public entries of December 24 and `bge-small-en-v1.5` served on the same computer.

| Check | Result |
| --- | --- |
| 27 searches that Find has no match for, out of 38 written for this check by one person before the code, each with the tables that would answer it | Some of the words: a right table in the first three for 11, and something shown for 14. Meaning: 20, and something shown for 26 |
| 25 searches on subjects the catalogs don't cover, such as "zebra crossings" | Some of the words: nothing shown for any. Meaning: something unrelated can still show, such as scorecard tables for "basketball scores" |
| The rule of two words and the cutoff for meaning | Chosen with the 27 and 25 searches above, so expect a little less on new ones |
| 108 older searches used to tune Find | 107 have a match, so this changes nothing for them |
| `viewer/tests/unit/closest.test.ts` | 7 passed |
| Whole viewer unit suite, against the same suite without this change | The same tests fail, because this computer has no DocSpec program. The content inventory also failed until it was regenerated |
| `screens.spec.ts` in Chrome | 97 passed |
| `npm run build` and `npm run build:node` | Both built, 0 type errors |
| Cloudflare's own copy of the model | `not_run`: it needs an account and counts toward its use. Its answers were imitated in tests |

## December 24, 2026 contract rules on wrong data

Rules that passed on wrong data, or failed on right data, found by an outside review of `ddk run` and the SQL runner. Python 3.12 on Linux, DuckDB 2.0.1 and a DocSpec build without Substrait.

| Check | Result |
| --- | --- |
| All Python tests, in three parts | 2,223 passed, 32 skipped. One failed because the DocSpec build had no Substrait, and one because `viewer/node_modules` was installed. Both fail the same way without this change |
| About 12,000 random rules on DuckDB and 7,800 on DocSpec, compared with results worked out in Python | No differences |
| The rules compiled for every contract table in this repository, before and after | The same SQL |
| 71 of dad_data's 72 source tables, built with this version | Passed. The other source refused the download |
| DuckDB 1.3 to 1.5 | About 82 of 102 runner tests fail, because the runner sets a memory limit those versions don't have. The lowest version is now 2.0 |
| A time limit without a zone, on a column in New York time | Known difference: DuckDB passes and DocSpec fails |

## December 23, 2026 table comparison

`ddk compare` finds what a new version of a table lost or changed. Python 3.13 on Linux.

| Check | Result |
| --- | --- |
| `tests/test_table_compare.py`, with results worked out by hand | Passed |
| 343 deliberate mistakes in copies of nine published election tables, grouped by state and year | 339 found. The other four raised small whole numbers by 30% and rounded down, which moved the average by 20% or less |
| A similar set, 347 mistakes, against the tables' 654 contract rules | 59 found. No lost state and year was among them |
| Each of the nine tables compared with itself | No findings, 7 seconds in all |

## December 23, 2026 review before publishing

Publishing warns about catalog entries that would mislead a reader, and `ddk review` runs the same review on compiled catalogs. Python 3.13 on Linux.

| Check | Result |
| --- | --- |
| `tests/test_catalog_review.py`, with one publication through `ddk publish-external` | 34 passed |
| Review, federation, code and data standard, diagnostic and CLI tests, after the last change | 206 passed, 5 skipped. They include a refresh that finishes when its title check fails |
| The current table definitions in the SpicyGov, Congressional Tech and SpicyEntities repositories: 408 tables, without their data | 59 tables list columns that SQL can't read. One count covers replaced rows: `organizations.appearance_count`. No conflicting notes, jargon titles or repeated titles inside a catalog. The 19 SpicyEntities definitions have no title in that file |
| All Python tests, run once | 1,895 passed. Two failed because of this change, were fixed and passed when run again. The other 8 failures and 63 errors need the DocSpec binary, which this computer doesn't have; CI does |
| Live catalogs, and notes compared with live data | `not_run`: this computer can't reach them |

## December 23, 2026 finding datasets by ordinary words

Dataset search on the Find page, `GET /api/ai?q=` and `catalog_browse` now matches other forms of a word, and also reads a dataset's stored name and whole description. Node 22 and Chromium on Linux.

| Check | Result |
| --- | --- |
| 100 hand-written everyday searches over the titles, descriptions and names of 557 datasets, taken from the six publisher repositories | The expected table was found for 93, and in the first three for 80. Before this change, 62 and 51. With the old titles, 67 and 65 |
| The same 100 searches with the short list of words that mean the same, such as legislators and members of Congress | 97 found, 81 in the first three. None of the 93 found before it moved |
| The same 100 searches with the election tables under titles made from their stored names, as on the public site | 97 found before and after counting those titles as stored names only. “votes” moved the roll-call table from third to first |
| Each stored name typed as a search | 557 of 557 found. Before, 128 |
| `astro check` | 0 errors |
| Viewer unit tests, without PyArrow or DocSpec | The same 126 tests fail with and without this change |
| `screens.spec.ts` and `information-architecture.spec.ts` | 69 and 10 passed |
| Live data | `not_run`: links between datasets, which break ties, were left out of the 100 searches |

## December 23, 2026 query server for AI assistants

A small server with DuckDB that runs one assistant's question at a time, for a site that is bound to it. Node 22 on Linux.

| Check | Result |
| --- | --- |
| `query-server/server.test.mjs`, on made-up local files: exact values, 11 refused statements, memory, time and queue limits | 6 passed |
| `tests/unit/query-server.test.ts`, with a stand-in server | 5 passed |
| `astro check`, and the server's own type check | 0 errors |
| Building the image and reading a file over the web | `not_run` on this computer, which can't reach DuckDB's extension site. CI does both |
| In a Cloudflare Container, and on live catalogs | `not_run`: nothing is deployed |

## December 23, 2026 answers worked out in the reader's browser

Where the server refuses SQL, the question page can run it in the reader's browser with DuckDB, straight from the publisher's files. Node 22 and Chromium on Linux with the bundled catalogs, plus the live catalogs' files in a Mac browser.

| Check | Result |
| --- | --- |
| `tests/unit/browser-engine.test.ts`: disclosed columns only, one statement, no other files | 9 passed |
| `tests/browser/screens.spec.ts`, two new tests with a stand-in engine | 68 passed |
| `astro check`, Node build and Cloudflare build | 0 errors, both built. The packed engine is 8.6 MB, under Cloudflare's 25 MiB limit |
| An earlier build of the engine code on live files, outside the page | Ordinary questions, hidden columns, other addresses, a second statement, cancel and restart behaved as intended |
| Tables of many files, live, with separate test code | One agency across 181 comment files: 16 seconds. Counting 37 campaign finance files: 22 seconds and 136 MB |
| The finished page on live data, and on a real phone | `not_run`: this change is not deployed |
| Whole viewer unit suite | 571 of 661 passed and 84 failed, before a fix to one expected list. Causes seen in the ones opened: no DocSpec program or Python environment on this computer |

## December 23, 2026 row search that doesn't wait for a slow catalog

`GET /api/ai?q=` asks each catalog by itself and stops after 10 seconds. It gives the rows that arrived and names each catalog that was not fully searched. Before, one slow catalog emptied the whole answer after 20 seconds. Node 22 on Linux.

| Check | Result |
| --- | --- |
| `tests/unit/assistant.test.ts`, with stand-in catalogs that never answer or fail | 10 passed |
| Live catalogs, and how the search server copes with one request for each catalog | `not_run` |

## December 23, 2026 wording fixes

Applies the content audit's findings to the viewer and the style guide. Node 22 and Chromium on Linux, with the bundled catalogs.

- **Behavior:** check results keep "not run" apart from "result not known". The dataset page names which date it shows. Copied code and AI text include the coverage note. A new citation credits the publishers the catalog names.
- **Tests:** a new test covers how check results are worded. Another fails when a retired phrase returns to a page or a style guide sample.
- **Not covered:** live catalogs, phones, a screen reader, and real readers.

## December 23, 2026 page review fixes

Fixes faults found by opening every tab of all 560 live datasets. Node and Chrome on macOS, without a DocSpec program.

| Check | Result |
| --- | --- |
| `astro check` | 0 errors |
| Viewer unit tests | 548 passed, 77 failed. The same number failed before this change on this computer |
| `tests/browser/screens.spec.ts` | 60 passed |
| Both information architecture browser specs | 13 passed, before the last wording and test edits |
| Live catalogs, local build | Find and Connections both say 29 for Congressional bills. Home and Ask both say 22 questions. Both precinct Changes pages run from 2024 to 2026 |
| Cloudflare build | `not_run` |

## December 23, 2026 row search for assistants

`GET /api/ai?q=` now also searches inside the rows of every catalog. Before, it read only titles, row descriptions and column names. Node 22 on Linux.

| Check | Result |
| --- | --- |
| `tests/unit/assistant.test.ts`, with a stand-in search service | 9 passed |
| The search it calls, `GET /api/search?catalogIds=all`, on the live test copy, five questions | All answered, in 0.2 to 17 seconds. “pfizer” found rows in 20 datasets of 4 catalogs |
| The new text on live data, and with ChatGPT, Gemini, Copilot or claude.ai | `not_run`: this change is not deployed |

## December 23, 2026 Explore with AI

Adds the "Explore with AI" button, the plain-text pages at `GET /api/ai`, and two MCP transport fixes: a notification now gets 202, and a request to listen for events gets 405. Node 22 and Chromium on Linux.

| Check | Result |
| --- | --- |
| `tests/unit/assistant.test.ts` | 7 passed |
| `screens.spec.ts` and `information-architecture*.spec.ts`, with the hard cases on | 73 passed, 1 failed because its text now appears twice on the page. Passed after the test asked for the exact line |
| `npm run guide:test` | 62 passed |
| The official MCP TypeScript client against `/api/mcp` | Connected, listed tools, browsed and read rows |
| Each copied prompt given to a fresh Claude Haiku model that could only open addresses | 2 of 2 usable. One found and showed the right rows. The other found the right datasets and said that their rows do not open here |
| Unit tests that need Python with pyarrow, or DocSpec | `not_run` here; continuous integration runs them |
| ChatGPT, Gemini, Copilot or claude.ai, and the published site | `not_run` |

### On live data

The test copy at 5dd29c6, opened through Claude Code's web fetch, which passes pages through a small model.

| Check | Result |
| --- | --- |
| The copied site prompt with a question about one federal rule, given to a fresh Claude Haiku model | Found the three organizations that asked for meetings, with dates and the column used. A separate lookup gave the same three |
| The same prompt with no question | Described the catalogs and offered three questions |
| Start page, search, two catalogs and three datasets, the largest with 27 million rows | Opened, with 20 rows for each dataset |
| Looking up a comment ID that does not exist | Failed: the fetch got a server error, on a page that took 16 seconds from another computer. An ID that exists took 7 and worked. Reading rows now stops after 8 seconds and the page says so, tested only with a stand-in reader |
| Row search at de88495, for three words | Opened each time with 20 matching rows, and named the two catalogs whose rows were not all searched |
| Dataset prompts, a live MCP connection, ChatGPT, Gemini, Copilot and claude.ai | `not_run` |

## December 23, 2026 content inventory

`viewer/scripts/content-inventory.ts` lists the text of the nine pages from their source. Node 22 and Chromium on Linux.

- **Coverage:** the text of 26 rendered addresses, from the bundled catalogs, was compared with the inventory. Every line not matched was read by hand. All were catalog content, or counts and labels built from it.
- **Tests:** the new inventory test and the page, style guide, code standard and formatting tests pass. `astro check` reports no errors.
- **Not covered:** text inside catalogs, messages from the search service and the server, and live catalogs. The verdicts are one reviewer's judgment and have not been tested with readers.

## December 23, 2026 content guide

Replaces the viewer's content guide. The guide's examples were compared with the vote sample and the Spicy Regs catalog capture in this repository. Node 22 and Chromium on Linux.

| Check | Result |
| --- | --- |
| Relative links in the changed Markdown files | All resolve |
| Style, page, formatting and code standard unit tests | 33 passed |
| `npm run guide:test` | 62 passed |
| Wording tried with newcomers or journalists | `not_run` |

## December 22, 2026 codes for older Python errors

Gives a code to 205 of the 251 plain `ValueError`s counted for rule C19 of the [code standard](standards/code.md). The other 46 report programming mistakes and stay as they are, listed with a reason in `tests/test_code_standard_proposed.py`. The baseline is now empty. Python 3.13 on Linux, without a DocSpec program.

| Check | Result |
| --- | --- |
| `tests/test_error_codes.py` | 15 passed |
| `tests/test_code_standard.py` and `tests/test_code_standard_proposed.py` | 50 passed |
| Whole Python suite | The same 71 tests fail or cannot start as before the change, because no DocSpec program is present; no other failure |
| Tests that run DocSpec | `not_run` here; continuous integration runs them |

## December 22, 2026 types for older Python code

Adds argument and result types to the 369 older public functions counted for rule C18 of the [code standard](standards/code.md), so its baseline is now empty. Types come from recorded calls in the test suite and from reading the code. Python 3.13 on Linux, without a DocSpec program.

| Check | Result |
| --- | --- |
| Syntax trees of every changed source file, with types and typing imports removed | Identical before and after, so behavior is unchanged |
| `tests/test_code_standard.py` and `tests/test_code_standard_proposed.py` | 50 passed |
| Whole Python suite | The same 71 tests fail or cannot start as before the change, because no DocSpec program is present; no other failure |
| `mypy --check-untyped-defs src/ddk` (not a project check) | 531 findings, against 358 before. Wrong annotations it exposed were corrected; the remaining new ones were not each investigated |
| Tests that run DocSpec | `not_run` here; continuous integration runs them |

## December 22, 2026 proposed information architecture rules

Adds checks for the proposed rules I13 (a new page needs a question of its own) and I21 (a connection shows from both ends). Every stated connection in the watershed, congress and spicy-regs catalogs already shows from both ends. Node 22 and Chromium on Linux.

| Check | Result |
| --- | --- |
| `information-architecture-proposed.spec.ts` | 3 passed; all 3 failed when one end was hidden on purpose |
| `tests/unit/pages.test.ts` | 1 passed |
| Whole suites | `not_run` here, because no page changed; continuous integration runs them |

## December 22, 2026 information architecture checks

Adds `viewer/tests/browser/information-architecture.spec.ts` for rules I8 to I10, I12, I14, I17, I19, I23, I24, I26 and I29, and turns on the hard-case catalog in the continuous integration browser run, so its tests stop being skipped. Written on `0f4a2aa` and rerun on `17c09f0`, with Node 22 and Chromium on Linux.

| Check | Result |
| --- | --- |
| `information-architecture.spec.ts` and `screens.spec.ts` with the hard cases on | 32 passed |
| After merging #48's later changes: `information-architecture.spec.ts`, with I26 added | 10 passed |
| After merging main with #48 landed: `information-architecture.spec.ts`, `screens.spec.ts` and `copy-records.spec.ts` | 43 passed |
| Three deliberate breaks: a third menu item, a link that drops the version, an unlabelled list in the map | Each failed its own test |
| Rest of the browser suite | `not_run` here; continuous integration runs it |

## December 22, 2026 error code families

Adds eight families that the code already uses to DDK-RESULT-005: `ACTION`, `AVAILABILITY`, `CLI`, `DOCSPEC`, `GAP`, `QUALITY`, `SQL` and `TEST`. No code changed. Python 3.13 on Linux.

| Check | Result |
| --- | --- |
| `tests/test_diagnostic_families.py` | Passed; failed against the old text, naming the same eight families |
| `tests/core/test_conformance.py` | Passed |
| Whole suites | `not_run` here; continuous integration runs them |

## December 22, 2026 formatting check for new viewer files

Adds a check for the proposed rule C27 in the [code standard](standards/code.md). It covers `.ts`, `.tsx`, `.mjs` and `.css` files. The 152 older files that Prettier would change are listed and left as they are. Node 22 on Linux.

| Check | Result |
| --- | --- |
| `viewer/tests/unit/formatting.test.ts` | 2 passed |
| Whole suites | `not_run` here, because no product code changed; continuous integration runs them |

## December 22, 2026 checks for the proposed code rules

Adds checks for the proposed rules C18, C19 and the `any` part of C26 in the [code standard](standards/code.md). Older code is counted in baseline files, not changed: 369 public functions without full types, 251 plain `ValueError`s in 98 places, and 213 uses of `any` in 30 files. Python 3.13 and Node 22 on Linux.

| Check | Result |
| --- | --- |
| `tests/test_code_standard_proposed.py` | 19 passed |
| `viewer/tests/unit/code-standard-proposed.test.ts` | 2 passed |
| Whole suites | `not_run` here, because no product code changed; continuous integration runs them |

## December 22, 2026 optional policies in the examples

Turns on the three optional policies of the [data standard](standards/data.md) in the layered and nested examples, and checks their titles against the proposed limit of 48 characters. No title had to change. Two tests of the layered example now allow for its new policy. Python 3.13 on Linux, without a DocSpec program.

| Check | Result |
| --- | --- |
| `tests/test_data_standard_proposed.py` and `tests/core/test_layered_imports.py` | Passed |
| Whole Python suite | One run, before the last edits: seven failures from the new policies, fixed and rerun. The other 71 failures are the known ones without DocSpec |
| Tests that run DocSpec, and viewer tests | `not_run` here; continuous integration runs them |

## December 22, 2026 home folder path removed

Replaces a real home folder path with `/Users/anonymous` in every tracked file, including captured conformance and viewer records. The new name has the same length, so file sizes stay the same. The 27 SHA-256 digests that depended on the changed bytes were recomputed from the new files, and every place that pins them was updated. These records therefore no longer match the bytes of the original runs. Their results are unchanged. Git history still holds the old path.

| Check | Result |
| --- | --- |
| `tests/test_code_standard.py`, which now reads every tracked file | Passed |
| Whole Python suite and viewer unit tests | The same tests fail or cannot start as before the change, because no DocSpec program is present; no other failure |
| Tests that run DocSpec, and browser tests | `not_run` here; continuous integration runs them |

## December 22, 2026 example catalogs and the data standard

Adds `tests/test_data_standard.py` for ten rules of the [data standard](standards/data.md) and fills the gaps it found in the commerce, layered and nested examples. The hard cases are unchanged. Python 3.13 on Linux, without a DocSpec program.

| Check | Result |
| --- | --- |
| `tests/test_data_standard.py` | 41 passed |
| Whole Python suite | The same 71 tests fail or cannot start as before the change, because no DocSpec program is present; no other failure |
| Tests that run DocSpec, and viewer tests | `not_run` here; continuous integration runs them |

## December 22, 2026 viewer code standard checks

Adds `viewer/tests/unit/code-standard.test.ts` for rules C20 to C24, C26, C28 and C34 of the [code standard](standards/code.md), and changes the code that broke C23, C24 and C34. Node 22 on Linux, without a DocSpec program.

| Check | Result |
| --- | --- |
| `code-standard.test.ts` | 9 passed |
| `npm run check` | 0 errors |
| Viewer unit tests | 500 passed, 8 skipped, 77 failed. The code before the change failed all 77 in the same environment, which has no DocSpec program |
| The same rules on [pull request 48](https://github.com/mikewolfd/data-design-kit/pull/48) at `0f4a2aa` | Its new files break none of them |
| `npm run build`, `npm run build:node`, browser tests | `not_run` here; continuous integration runs them |

## December 22, 2026 Python code standard checks

Based on `4fe4ae9`. Adds `tests/test_code_standard.py` for rules C7, C11 to C13, C15 to C17 and C34 of the [code standard](standards/code.md), and changes the code that broke them. Python 3.13 on Linux, without a DocSpec program.

| Check | Result |
| --- | --- |
| `tests/test_code_standard.py` | Passed; C12, C13, C15 and C16 failed before the fixes, and C7 found one private path in a test |
| `tests/test_bounded_processes.py`: a worker that stops answering, answers over the limit, and four inspection failures | Passed |
| Whole Python suite before and after the change | The same 71 tests fail or cannot start because no DocSpec program is present; no other failure |
| Tests that run DocSpec | `not_run` here; continuous integration runs them |
| Viewer tests | `not_run`; no viewer code changed |

Private paths remain in `conformance/` and `viewer/fixtures/applications/`. Those files are captured records, many pinned by digest, so the check leaves them out.

## December 22, 2026 code, data and information architecture standards

Based on `fa42663`. Adds three [standards](README.md#standards) and links to them. No code, test, schema, requirement or conformance case changed.

| Check | Result |
| --- | --- |
| Relative links and anchors in the changed pages, and every repository path the standards name | Passed |
| `ddk check` on the commerce and layered examples | Passed |
| `ddk check` on the nested and hard-case examples | Incomplete: no adapter was chosen |
| Altered copies of the layered example: underscore in an alias, original with a `rule` origin, relationship without a meaning, relationship to a missing column | Refused, as the data standard says |
| Relationship to a column that is not a key | Refused by `ddk catalog` |
| Model origin with no review | `ddk check` passed; `ddk catalog` passed with a `CATALOG-ORIGIN-METHOD` note |
| The policy shown in the data standard, in the root project | Passed on the clean example; refused a row count in prose and the status `live` |
| The same two rules in the sibling `governance` project, without `artifacts` | Passed on both altered copies, so they examined nothing there |
| `tests/core/test_conformance.py`, which includes requirement traceability | 37 passed |
| Rest of the Python suite, viewer and style guide tests | `not_run` |

Measured in the existing code, as the starting point for the new rules:

| Measure | Count |
| --- | --- |
| `ruff --isolated --select E9,F` on `src` | 27 findings: 26 unused imports and 1 empty f-string |
| Python functions with a return annotation | 378 of 1,456; 163 of 656 public functions |
| Viewer `src` TypeScript files that Prettier would change | 78 of 138 |
| Viewer `src` lines that use `any` | 171, of which 133 are in `src/server` |

Rules about the new viewer pages were read against [pull request 48](https://github.com/mikewolfd/data-design-kit/pull/48) at `0f4a2aa`, which had not merged.

## December 22, 2026 public SQL opt-in

A viewer on the Node server in `public` mode accepted custom SQL whenever a DocSpec owner was attached. It now needs `enablePublicSql` in the owner file. Local mode and the Cloudflare build are unchanged.

| Check | Result |
| --- | --- |
| New unit test, before the change | Failed: a public viewer advertised SQL and ran the query |
| New unit test, after the change | Passed: refused by default, allowed with the setting, local mode unchanged |
| Same test with the real DocSpec program, as a one-off | Passed: SQL refused by default, and real rows returned with the setting |
| `npm test` | 561 passed, 0 failed, 4 skipped |
| `npm run check` | Passed with 0 errors and 0 warnings |
| `npm run build`, browser tests and the full Python suite | `not_run` |

The four skipped tests need the retained Commerce files or the pinned Spicy catalogs, which are kept outside this repository.

These checks ran on macOS arm64 in a temporary copy outside this repository. They used the packages in `package-lock.json`, PyArrow 26.0.1, and DocSpec built from `b027a492dda8a099995999cfb5615df9c30982c8` with the same features as CI. Two differences from CI: Node 24.24.0 ran the tests instead of Node 22, and `blake3` was replaced by a stand-in that raises an error if called. The committed unit test uses a stand-in worker for DocSpec, so it runs anywhere.

## December 22, 2026 documentation consolidation

Based on `63123db`. Twelve release, plan and runbook pages were merged into two archive pages, four finished pages moved to the [archive](archive/README.md), and the November 5–13 results moved out of this page. The README, implementation status, operator guide and viewer guide were rewritten for 0.3.4. The runtime integration, implementation plan, workload budgets, catalog API and adapter pages were shortened or corrected. No code, test, schema, requirement or conformance case changed. The work-package registry changed only in three document paths.

| Check | Result |
| --- | --- |
| Relative links and anchors in every Markdown file | Passed, including seven links that were broken before |
| Tracked JSON files parse; registry document paths exist | Passed |
| `tests/core/test_conformance.py`, which includes requirement traceability | 36 passed, 1 failed because `blake3` was not installed |
| `ddk check` on the commerce example | Passed |
| README `ddk catalog` command | Passed with a stand-in for the missing `blake3` library, so this checks the options and flow, not content digests |
| DCAT export, viewer commands and benchmark command | `not_run` |
| Full Python and viewer suites, native execution | `not_run` |

Links to local evidence outside this repository were not checked. This change grants no release qualification.

## December 22, 2026 backlog and status update

The [backlog](work-backlog.md) now matches the ticket files at base commit `571b324`: 80 closed and one open. This change also corrects outdated status statements in the README, implementation plan, implementation status, cutover runbook, runtime plan, SpicyGov slice, product scope, catalog API and viewer guide. Dated historical results keep their original text and scope. It changes no ticket, schema, requirement, conformance case, code or test, and grants no release qualification.

A local document check passed. Every relative link and anchor in the edited documents resolves, as do the links to backlog sections from other documents and tickets. Every DDK ticket named in the backlog exists. All are closed except [ddk-5hj2](../.tickets/ddk-5hj2.md), and the November table contains all 24 original tickets.

The conformance and requirement-traceability tests are `not_run` for this change because the locked test dependencies were not available offline. Ticket status in other repositories is `unknown`. The check also found 219 absolute links in this record to local artifacts that are absent from this workspace. Those links are unchanged, so their retained evidence could not be reopened here.

## November 14, 2026 Wave 4.3 greenfield qualification

The Wave 4.3 greenfield release (`0.1.0.dev7`) completed full, zero-skip qualification across core, native execution, and viewer components. All distribution artifacts and verification suites ran outside the source repository against reproducible wheels in isolated virtual environments.

### Qualification Summary

- **Source Commit:** `bace42ac722e9fc1d620a0809555457ebfb8adb6` (`tree 068255c06aee20350cbd32fcbce3b679e009623d8b38b0e1e6de3bb338d81d4d`).
- **Reproducible Package Build:** The wheel (`data_design_kit-0.1.0.dev7-py3-none-any.whl`, SHA-256 `18237d1e06c0d658afc0f514aefc47bda40533610b78eded8429156228310eeb`) was built with fixed `SOURCE_DATE_EPOCH` and validated bit-for-bit across independent dual builds. All 171 non-`RECORD` members matched installed site-packages bytes identically. The source distribution (`data_design_kit-0.1.0.dev7.tar.gz`, SHA-256 `15f1a369eca9f4819964ccd391b9e9954b8682d4a362a35f1d2fd6b6a187cfab`) passed `twine check` cleanly.
- **Core-Only Qualification:** Installed into a minimal environment containing only `jsonschema==4.26.0` and `referencing==0.37.0` (plus transitive `attrs`, `jsonschema-specifications`, `rpds-py`, `typing-extensions`). `ddk check`, `ddk.locks.lock_project`, and `ddk check --locked --lock` passed cleanly. Optional native capability checks correctly returned `incomplete` status with `ADAPTER-CAPABILITY-MISSING` diagnostics rather than unhandled tracebacks.
- **Full Python Test Suite (Zero Skips):** 1,420 passed, 0 failures, 0 errors, 0 skipped. Ran under `archive_watchdog.py` with 0.729 GB peak RSS (against a 6.0 GB kill limit and 1.5 GB expected peak) over 302.3 seconds.
- **Native Runtime and Negative Control:** Unified Wave 4 native binary (`b7db534f6e2b73afff6c066e3c133cdb212e71f889c76da9e2ee6afa7365bcc2`, features `remote,substrait`) executed all bounded jobs and plan exports. The SQL-only negative-control binary (`9d67ac2201efd04edebce04a9be697efd7a76077562b4d16129b89c8ca9b81b5`, features `remote`) verified deterministic refusal of Substrait plan exports with `DOCSPEC-FORMAT-UNAVAILABLE` and `ADAPTER-EXPORT-UNAVAILABLE` while executing bounded SQL cleanly.
- **Viewer Typecheck and Server Build:** Astro check reported 0 errors, 0 warnings, 0 hints. Astro server build completed cleanly.
- **Viewer Unit Suite (Zero Skips):** 166 passed, 0 failed, 0 skipped.
- **Viewer Playwright Browser Suite (Zero Skips):** 95 passed in native mode; 95 passed in replay mode. Zero skipped or unexpected tests.
- **Consumer Acceptance:** Registered consumers SpicyGov (`ddk-x3uy`) and SpicyCongress (`ddk-8ror`) verified CAS publication lifecycle, lost acknowledgement reconciliation, successor advancement, stale conflict refusal, deliberate restore, HTTP readback, Clerk XML row action provenance, source gaps, and availability disclosure against this qualified surface.

Detailed operator procedures for running and verifying this release are documented in the [Greenfield Operator Guide](archive/local-releases.md#010dev7-operator-guide).

### Portable Handoff and Release Channel Verification (Wave 4.3-B)

The Wave 4.3-B portable handoff (`ddk-c7v1`) and release publication workflow (`ddk-or08`) completed offline package verification, relocation testing, SBOM schema validation, and clean-room consumer installation without developer workspace access.

#### 1. Software Bills of Materials (CycloneDX 1.6)
Complete dependency graphs and metadata across all five release surfaces were generated and schema-validated strictly against the CycloneDX 1.6 specification (`JsonStrictValidator`):
- `sbom-python-core.cdx.json`: Core Python installation (7 components: `data-design-kit==0.1.0.dev7` with `jsonschema` and `referencing` transitive locks).
- `sbom-python-full.cdx.json`: Full Python installation (95 components: all locked packages in `dependencies.txt`).
- `sbom-docspec-unified.cdx.json`: Unified native engine (`b7db534f...`, features `remote,substrait`, 545 crates).
- `sbom-docspec-sql-only.cdx.json`: SQL-only native engine (`9d67ac22...`, features `remote`, 522 crates; excludes Substrait and Prost crates, resolving the missing feature inventory).
- `sbom-viewer.cdx.json`: Generic Astro viewer (397 components from `viewer/package-lock.json`).

All SBOMs, notices (`NOTICE`, `LICENSE`, `PROVENANCE.md`), dependency locks (`Cargo.lock`, `package-lock.json`, `dependencies.txt`), and capability manifests (`CAPABILITY_MATRIX.json`, `EVIDENCE_INDEX.json`) contain zero developer paths.

#### 2. Deterministic Portable Bundle and Relocated Workflow (`ddk-c7v1`)
The portable archive `portable-ddk-0.1.0.dev7-macos-arm64.tar.gz` (163,997,058 bytes, SHA-256 `c9a55d6ea9973600646ea3121506a92fdde62f29b2b7b37f26347f261d501134`) was assembled with deterministic tar headers (`SOURCE_DATE_EPOCH=1794707189`, `uid=0`, `gid=0`, zero symlinks, executable modes `0755` on binaries, `0644` on data/docs).

- **Member Verification:** All 45 archive members matched bit-for-bit against `MEMBER_DIGESTS.json`.
- **Workspace Isolation:** Executed under Python `sys.addaudithook` denying file access, stat, or subprocess execution pointing to any developer repository or build checkout. Zero access violations occurred.
- **Relocation Invariance:** After initial extraction and verification, the entire extracted bundle was relocated to a separate directory path. The connected native workflow was executed identically across both locations:
  - `ddk check`, `ddk.locks.lock_project`, and `ddk check --locked --lock`: Clean zero-exit validation and deterministic lock generation.
  - `docspec inspect-external`: Validated external Parquet partition schema (6 rows, 5 columns).
  - `ddk managed observe`: Completed managed observation with status `passed` and decision `passed`.
  - `DocSpecAdapter` Native SQL Recipe: Executed physical SQL aggregation producing `daily_revenue.parquet` with status `succeeded`.
  - Negative-Control Refusal: `docspec-sql-only` deterministically refused Substrait plan export with `not_submitted` status and error code `DOCSPEC-FORMAT-UNAVAILABLE`.

#### 3. Qualified Release Channel and Clean-Room Consumer Verification (`ddk-or08`)
The canonical naming and publication destination decision (`DESTINATION_AND_NAMING.json`) established the local staged release channel (`release/channel/`) and recorded the strict three-way separation of outcomes:
1. `package_publication`: `staged_verified_local_channel` (framework packages, SBOMs, and locks staged and verified).
2. `application_publication`: `separate_application_authority` (SpicyGov and Congress acceptances retain independent commit pins and application release authority).
3. `hosted_service_deployment`: `not_deployed` (zero live cloud services or deployments initiated).

- **Packaging Pre-Flight:** `twine check` passed for wheel and source distribution; `npm pack --dry-run` passed for `ddk-viewer` (259 files, integrity `sha512-ohwZLGMnBCJxBAEzNFmsC31X9DErBOZbO/Q7VVUVnLkl+C/XsH7QRouN4Dai0EIsa84Ev3QppKMbi1ciYIiQYw==`).
- **Channel Checksum Verification:** All 23 release assets verified `OK` against `SHA256SUMS` and `RELEASE_MANIFEST.json`.
- **Consumer Installation:** In a completely fresh virtual environment outside any repository, `data-design-kit==0.1.0.dev7` was installed offline from the channel. `distribution_identity()` returned canonical version `0.1.0.dev7` and commit `bace42ac722e9fc1d620a0809555457ebfb8adb6`. Consumer CLI verification (`ddk --help`, `ddk check`, `docspec inspect-external`, `ddk managed observe`) and SQL-only negative-control refusal passed with zero errors.

Detailed operator and owner procedures are documented in the [Greenfield Operator Guide](archive/local-releases.md#010dev7-operator-guide) and [Release Publishing Runbook](archive/local-releases.md#010dev7-publishing-runbook).
