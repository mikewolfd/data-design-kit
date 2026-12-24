# Data Design Kit

Data Design Kit (DDK) builds a data catalog from definitions you already maintain. It reads [ODCS](https://github.com/bitol-io/open-data-contract-standard) dataset contracts and [ODPS](https://github.com/bitol-io/open-data-product-standard) product definitions, checks them offline, and connects them to exact data versions, access methods, relationships and check results. Anything it cannot establish stays marked `unknown` or `not_run`.

DDK computes no rows. Transformations are SQL that runs as [DocSpec](https://github.com/Formspec-Labs/docspec-rs) job steps, and DDK reads their declarations and run records ([ADR-015](docs/architecture-decisions.md#adr-015--keep-ddk-to-the-evidence-bound-catalog)). `ddk run` can write and start that job from your contracts ([ADR-018](docs/architecture-decisions.md#adr-018--plan-and-start-a-build-from-contracts-with-ddk-run)).

**See it working:** the [DDK viewer](https://ddk.spicygov.ai) serves six live catalogs of congressional, regulatory, entity and reference data, with record links between them.

## Status

As of December 22, 2026, the package version is **0.3.4** and CI passes at `63123db`. Full release qualification of 0.3.4 is `not_run`; the last complete qualification covers `0.1.0.dev7`. No public package release is recorded, so install from this repository. The formats are still a draft.

[Implementation status](docs/implementation-status.md) covers what works and its limits. The [backlog](docs/work-backlog.md) covers what is open.

## Install

DDK needs Python 3.12 or later.

```sh
pip install .            # checks, catalog assembly and Parquet helpers
pip install ".[all]"     # adds every extra below
```

| Extra | Adds |
| --- | --- |
| `rdf` | DCAT 3 and knowledge-graph export and validation |
| `mcp` | The official MCP SDK stdio server. `ddk mcp --jsonl` works without it |
| `federation` | DuckDB checks of joins between catalogs |
| `s3` | S3-compatible storage through `boto3` |

## Try it

Check the example project, then build its catalog. Neither command opens data files.

```sh
ddk check examples/commerce/project.ddk.json

ddk catalog examples/commerce/project.ddk.json \
  --metadata examples/commerce/catalog/metadata.example.json --metadata-adapter example \
  --export openlineage \
  --output /tmp/commerce-catalog
```

The example metadata is illustrative and does not show that a real run happened. To add a DCAT 3 export, install the `rdf` extra and pass `--export dcat --current-selection https://data.example.org/commerce public-revenue`.

| Command | Use it to |
| --- | --- |
| `ddk check` | Validate a project offline |
| `ddk catalog` | Assemble a catalog, with optional DCAT, OpenLineage, graph and RML exports |
| `ddk run` | Build tables from the SQL, joins and rules in their contracts, with DocSpec, and catalog them |
| `ddk impact` | Compare two versions of a project and list what is affected |
| `ddk compare` | Compare a new version of a table with the one readers have, and fail on lost rows, blanks and large changes |
| `ddk mcp` | Serve a built catalog to an MCP client |
| `ddk describe` | Draft a description of public Parquet files, ready for `ddk publish-external` |
| `ddk publish-external` | Build and publish a catalog over existing Parquet files |
| `ddk review` | List what could mislead a reader in compiled catalogs, as warnings |
| `ddk ossie` | Write a compiled catalog as a draft Apache Ossie file, for AI and dashboard tools that read it |
| `ddk federation` | Build or refresh the index that links several catalogs |
| `ddk indexed-read` | Look up records by key in large public Parquet tables |
| `ddk quality-counters` | Run the quality checks written in ODCS contracts over local Parquet files |
| `ddk managed` | Observe an external file, or run a managed DocSpec operation |

The [operator guide](docs/operator-guide.md) has options, exit codes and native runtime setup.

## Documentation

| If you want to | Read |
| --- | --- |
| Add your own data without moving it | [Quickstart](examples/quickstart/README.md) |
| Run DDK or the viewer | [Operator guide](docs/operator-guide.md), [viewer guide](viewer/README.md) |
| Use a catalog from Python | [Catalog API](docs/catalog-api.md) |
| Follow records between catalogs | [Federation guide](docs/federation.md) |
| Look up a rule or format | [Specification](docs/specification.md), [schemas](schemas/0.1/) |
| Follow the project's standards | [Code](docs/standards/code.md), [data](docs/standards/data.md), [information architecture](docs/standards/information-architecture.md) |
| Understand a design choice | [Architecture decisions](docs/architecture-decisions.md) |
| See every page, including archived records | [Documentation index](docs/README.md) |

## Repository layout

| Path | Contents |
| --- | --- |
| `src/ddk/` | The Python package |
| `viewer/` | The React/Astro catalog viewer, a separate app with its own Node toolchain |
| `schemas/`, `vocab/`, `vendor/` | DDK formats, the graph vocabulary and pinned upstream schemas |
| `examples/` | Authored projects: [commerce](examples/commerce/README.md), [layered](examples/layered/README.md), [nested](examples/nested/README.md), [hard cases](examples/hard-cases/README.md) and the [quickstart](examples/quickstart/README.md) |
| `conformance/` | Requirements, independent cases and their evidence |
| `docs/`, `.tickets/` | Documentation and work items |

Build tools, environments and generated output stay outside the repository.

## License

Original material is licensed under Apache-2.0. Vendored schemas keep the attribution recorded in [NOTICE](NOTICE), [PROVENANCE.md](PROVENANCE.md) and [upstream-artifacts.json](docs/upstream-artifacts.json). This is an independent draft, not a W3C or standards-body publication, and "Data Design Kit" is a working name.
