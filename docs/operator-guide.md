# Operator guide

How to install DDK, run its commands, connect a native runtime and serve the viewer. Written for version 0.3.4.

## Install

Use Python 3.12 or later. No public package release is recorded, so install from a checkout:

```sh
python3 -m venv .venv
source .venv/bin/activate
pip install ".[all]"
ddk check examples/commerce/project.ddk.json
```

The base install covers checks, catalog assembly and Parquet helpers. The [README](../README.md#install) lists the extras. For development, `uv sync --frozen --extra dev --extra conformance` installs what CI uses.

## Run commands

`check`, `impact`, `catalog`, `managed`, `describe` and `federation` print a readable summary; add `--format json` for one machine-readable report. `publish-external` defaults to JSON.

| Exit code | Meaning |
| --- | --- |
| 0 | Passed |
| 1 | Failed |
| 2 | Incomplete: a required check is missing evidence |
| 3 | Operational error |
| 64 | Invalid usage |

Common options for `check`, `impact`, `catalog` and `managed`:

- `--require GROUP` makes a check group mandatory. A required group without enough evidence prevents a pass.
- `--permit-root DIR` allows reads outside the project folder.
- `--output PATH` saves the result. `ddk catalog` requires it.

### Build a catalog

```sh
ddk catalog project.ddk.json \
  --metadata metadata.json --metadata-adapter local \
  --current-selection https://data.example.org/authority public \
  --export dcat --export graph \
  --output out/catalog
```

The DCAT and graph exports need the `rdf` extra. `--current-selection` applies only to the DCAT, graph and RML exports.

The output directory holds `catalog.ddk.json`, `catalog.report.json`, `catalog.lock.json` and any exports. If a required check fails, the previous output stays in place. To make a public view, pass `--disclosure-policy`; the [catalog API](catalog-api.md#public-views) explains the grants.

To serve the result to an MCP client:

```sh
ddk mcp out/catalog --audience public
```

### Publish over existing Parquet files

`ddk publish-external` builds a catalog from a descriptor of files that are already published. `ddk describe URL... --output descriptor.json` drafts that descriptor from the files' own columns and marks the texts a person must write. Publishing refuses a descriptor that still has a mark. The [quickstart](../examples/quickstart/README.md) shows both. `--dry-run` compares against storage without uploading. `--publish` uploads the metadata, reads it back and then advances the live pointer.

```sh
ddk publish-external descriptor.json --output out/catalog --destination destination.json --dry-run
```

### Compare a table with the one readers have

Contract rules test the rows that arrived, so they can't notice a state that is missing. Before you replace a published table, compare the two files:

```sh
ddk compare released/turnout.parquet built/turnout.parquet --group state --group year --accept expected.json
```

The command exits with 1 if a group of rows or a column is gone, a column went blank or turned to zeros, blanks were filled in, or an average moved by more than 20%. `--row-tolerance`, `--filled-tolerance` and `--value-tolerance` change the limits. Always pass `--group`: without it, a lost state is only a small change in a large table.

These limits let one wrong number through. If two builds from the same sources give the same table, add `--key county --key year`, the columns that identify a row. Every changed value and every row that came or went then needs a reason.

When a difference is right, say so in the file passed to `--accept`. The report repeats the reason. `base` is the SHA-256 of the older file, so the list stops working once the new table is released:

```json
{
  "base": "b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c",
  "accept": [
    {"rule": "IMPACT-DATA-FILLED", "column": "mail_ballots", "group": {"state": "PA"}, "reason": "Pennsylvania's 2020 file is now included"}
  ]
}
```

`ddk run --previous released/` makes the same comparison for every table it builds. Each table's `build` setting must then name its groups, such as `"compare": ["state", "year"]`.

To catch rows that no single value gives away, give the table a rule that lists them. The run stops and shows each one until the query leaves it out:

```json
{"id": "steady_votes", "type": "sql", "mustBe": 0,
 "query": "SELECT COUNT(*) FROM (SELECT place, year, votes FROM {object} WHERE votes < votes_before * 0.5 AND place NOT IN (SELECT place FROM answers)) AS wrong_rows",
 "customProperties": [{"vendor": "ddk", "property": "wrongRows", "value": {"from": ["answers"]}}]}
```

This is a standard ODCS check that counts the wrong rows, so other tools can run it too. The `wrongRows` entry tells DDK to show the rows, and which other tables the query reads.

`answers` is a table with its own contract, so each exception has a reason that a reader can see.

### Review what readers will see

Publishing also reviews the catalog and warns about what could mislead a reader. The command puts the warnings in the `catalog.review` check of its report. Python callers find them in `review` on the publication plan and in the `ddk.review` log, which goes to standard error unless they set it up. They never change the decision, the exit code or the published files. `ddk review` runs the same review on compiled catalogs, except for the comparison with the data, and compares titles across the ones you name:

```text
ddk review spicy=out/spicy-gov regs=out/spicy-regs
```

| Code (`CATALOG-REVIEW-…`) | What it found |
| --- | --- |
| `COLUMN-UNREADABLE` | A listed column that SQL on the site can't read, because it holds groups of values |
| `COLUMN-UNTYPED` | A listed column with no type that DDK knows, which SQL on the site may leave out |
| `NOTES-CONFLICT` | Two notes on one table give different start or "current through" values |
| `NOTES-OUTDATED` | A note says "current through" one value, and a release column holds another on every row. This reads Parquet footers, never rows, and needs the schema check to be on |
| `TITLE-SHARED` | Several tables with one title |
| `TITLE-JARGON`, `TITLE-MISSING` | A title that describes storage or is over 70 characters, or no title |
| `COUNT-UNEXPLAINED` | A count column whose note only repeats its name |
| `COUNT-REPLACED` | A count column or saved question that covers a table with replaced rows, such as those marked by `superseded_by`, without saying whether they are counted |
| `INCOMPLETE` | The review itself failed, so nothing was checked |

A federation refresh logs `TITLE-SHARED` for the whole federation. The review recognizes patterns in names and notes, so no warning is not proof that a catalog is clear.

Give `--expected-prior-release-id` when publishing, so a concurrent release is refused instead of overwritten. The [federation guide](federation.md) covers `ddk federation` and `ddk indexed-read`.

### Give a catalog to a tool that reads Apache Ossie

Ossie is a shared format for describing data to AI and dashboard tools. `ddk ossie` writes one compiled catalog as an Ossie 0.3.0.dev0 file:

```text
ddk ossie out/spicy-gov --output spicy-gov.ossie.json
```

The report lists what the file leaves out and why, such as links to other catalogs and links that hold only under a condition. The format is an unreleased draft, so make the file again after an upgrade and don't publish it as a stable address. To adopt a newer draft, replace `vendor/ossie`, change `src/ddk/ossie.py`, and compare the allowed values in `src/ddk/column_semantics.py`; the tests name what no longer fits.

## Connect DocSpec

Recipe checks, job checks, catalog queries and managed operations need the `docspec` executable. Offline checks do not. DDK does not install it; build it from [docspec-rs](https://github.com/Formspec-Labs/docspec-rs) at the revision pinned as `DOCSPEC_RS_REV` in [ci.yml](../.github/workflows/ci.yml):

```sh
cargo build --locked --release --features remote,substrait --bin docspec
```

| Where | How the executable is chosen |
| --- | --- |
| `ddk managed`, `ddk mcp` | `--docspec PATH`, which also requires `--limits FILE` |
| `ddk run` | `--docspec PATH` and `--limits FILE`, both required |
| `ddk catalog` | `--docspec PATH`, with limits from `--docspec-limits` or `--limits` |
| `ddk managed observe` | `--docspec PATH`, or `docspec` on `PATH` |
| Viewer | `docspecBinary` in the owner file, then `DDK_VIEWER_DOCSPEC_BINARY`, `DDK_DOCSPEC_BIN`, `DDK_DOCSPEC_BINARY`, the local `.cache/docspec-runtime/`, then `PATH` |

Without the executable, a requested native check is `not_run` and the command exits with 2. `ddk managed observe` exits with 3.

To inspect one external Parquet file without ingesting it:

```sh
ddk managed observe data/orders.parquet --docspec /path/to/docspec --format json
```

After a timeout, keep the evidence directory and reconcile the original operation with `--prior`. A timeout does not prove that nothing ran, so do not start a replacement under a new ID.

## Serve the viewer

The [viewer guide](../viewer/README.md#run-locally) covers local setup and configuration. Two settings matter most for operators:

- `DDK_VIEWER_AUDIENCE` is `public` unless set to `local`. Use `local` only on a private machine, because it permits internal catalogs.
- `DDK_VIEWER_OWNER_CONFIG` points at a JSON file that pins each catalog directory, lock digest and executable. Browser requests cannot change those paths. In public mode, visitors cannot send custom SQL unless an entry sets `enablePublicSql`; see [local SQL](../viewer/docs/adapters.md#local-sql-and-originals).

The hosted viewer is the Cloudflare Worker `ddk-viewer`. Its [domain cutover runbook](shadow-cutover-runbook.md) needs owner approval before any route change.

## Prepare a release

No release after `0.1.0.dev7` has been fully qualified or staged. The [dev7 publishing runbook](archive/local-releases.md#010dev7-publishing-runbook) records the channel layout, checksums and upload steps used then; its version numbers and digests apply only to dev7. For a new release:

1. Run the full qualification on the exact package you will ship, with zero skips, and record it in [verification](verification.md).
2. Build the package, dependency locks, software bills of materials and checksums outside this repository.
3. Install from that channel in a clean environment and check its version and commit.
4. Publish only with the owner's explicit approval.

Publishing DDK does not upgrade SpicyGov or Congress. Each application pins and accepts its own DDK version.
