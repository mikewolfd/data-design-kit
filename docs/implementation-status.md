# Implementation status

As of December 22, 2026.

| | |
| --- | --- |
| Package version | 0.3.4 |
| CI | Passing at `63123db` |
| Full qualification of 0.3.4 | `not_run` |
| Last complete qualification | `0.1.0.dev7`, November 14: 1,420 Python tests, 166 viewer unit tests and 95 browser tests in each of two modes, with zero skips ([scope and identities](verification.md#november-14-2026-wave-43-greenfield-qualification)) |
| Hosted viewer | [ddk.spicygov.ai](https://ddk.spicygov.ai), serving six catalogs |
| Public package release | None recorded |

Changes since dev7 have CI, focused tests and the live checks recorded in their tickets. A closed ticket or a passing test does not extend an earlier qualification. The [backlog](work-backlog.md) lists open work and known gaps.

## What works

| Capability | What it does | Limits |
| --- | --- | --- |
| Offline checks | Validates documents, references, policies, locks and dataset compatibility. Imports no engine and reads no production rows | Unsupported reasoning returns `unknown` |
| Layered projects | Aggregator projects, shared imports loaded once, layer order, view sources, dataset origin and a pinned status vocabulary | Comparing nested fields for compatibility was not built |
| Catalog | Resolves products, datasets, versions, relationships, recipes and check evidence. Writes output atomically | `ddk catalog` writes a lock but does not verify an earlier one |
| Table comparison | `ddk compare` finds lost groups, blanks, zeros and large changes between two Parquet files of one table | Two local files, up to 50 million rows each. `ddk run --previous` does it for each table it builds |
| Runs from contracts | `ddk run` writes one DocSpec job from the SQL, joins and rules in the contracts, starts it and catalogs the result | Builds whole tables. A rule can list the wrong rows, and the report shows up to 200 of them. No schedule, publishing or optional sources |
| Recipe and job checks | Prepares recipe SQL and jobs in DocSpec over zero-row inputs | Needs `--docspec`; otherwise `not_run` |
| Exports | DCAT 3, OpenLineage, a JSON-LD or Turtle knowledge graph, and RML mappings | Public OpenLineage export is `not_run`. RML does not map arrays of arrays, arrays inside array items, external targets or `project_rule` links |
| Impact | Lists definitions, consumers and checks affected by a change | Covers only the consumers it loads |
| Catalog queries | Runs bounded read-only SQL over exact versions, keeping decimals, floats, timestamps, lists and structs exact | Python SQL parameters accept only null, boolean, integer and text |
| External catalogs | Publishes a catalog over existing Parquet files without copying them | The publisher keeps control of its files and release selection |
| Federation and key indexes | Links records between separately published catalogs and finds keys in large tables | Jumping to the last page of a very large match exceeded the read budget in one stress test |
| Data quality | Runs supported ODCS checks through Data Contract CLI, or as SQL counters inside a DocSpec job | Rules without a supported mapping stay visible and cannot pass |
| Managed operations | Build, source-only Update and retained multi-output jobs, with accepted evidence before selection | Tested on local DocSpec paths. Arbitrary managed SQL is unsupported |
| Viewer | Search, record reading, record links, paths, recipes and a local SQL editor | See the [viewer guide](../viewer/README.md) |

## Not qualified

- Platforms other than the ones named in a qualification record. The dev7 portable package covers macOS arm64.
- Independent validation of saved Substrait plans, and running the same plan in a second engine.
- Nested dlt staging, remote evaluator authentication and organization-wide consumer discovery.
- Large synthetic project performance. The [workload budgets](workload-budgets.md) were measured on small fixtures.

`ddk build`, `test`, `lock`, `files`, `stage` and `quality` were retired on November 14 and now exit with `64`. The [release surface map](archive/greenfield-surface-map.md) lists their replacements.

## Data quality boundary

File checks bind exact Parquet paths and digests. Native checks read the exact version through DocSpec's protected reader and keep its schema and field identities. DuckDB can open only the admitted files or view.

DDK calls Data Contract CLI's own check compiler and executor instead of its public file path, because that path casts columns before checking their types. DDK adds no quality language of its own. A passing evaluator report is still separate from DocSpec accepting that evidence for selection.
