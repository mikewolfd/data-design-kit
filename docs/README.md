# Documentation

## Use DDK

- [Quickstart](../examples/quickstart/README.md): describe a Parquet file you already host and ask for it to be included.
- [Operator guide](operator-guide.md): install, commands, native runtime, viewer setup and releases.
- [Catalog API](catalog-api.md): build, read and query a catalog from Python, and control public disclosure.
- [Federation guide](federation.md): publish links between catalogs and follow records across them.
- [Viewer guide](../viewer/README.md): run the viewer, connect data and use its record links.

## Reference

- [Specification](specification.md): the normative requirements, formats and algorithms. [Schemas](../schemas/0.1/) define document shape.
- [Adapter profiles](adapter-profiles.md): what each third-party integration does and does not cover.
- [Arrow declaration profile](arrow-declaration-profile.md): exact types for nested, numeric and temporal fields.
- [Workload budgets](workload-budgets.md): performance targets and November measurements.
- [Research and references](references.md): upstream sources, versions and licensing.

## Standards

- [Code standard](standards/code.md): how to write, test and change the Python package and the viewer.
- [Data standard](standards/data.md): how to name, describe, connect and publish a dataset.
- [Information architecture standard](standards/information-architecture.md): how publishers, datasets, columns and sources are organized, linked and shown.

## Design

- [Architecture decisions](architecture-decisions.md): the decisions in force and the alternatives considered.
- [Runtime integration](runtime-integration.md): how DDK and DocSpec divide the work.
- [Implementation plan](implementation-plan.md): work packages and their acceptance criteria.

## Status

- [Implementation status](implementation-status.md): what works now, and its limits.
- [Work backlog](work-backlog.md): open work, known gaps and parked decisions.
- [Verification](verification.md): checks actually run, newest first.
- [Domain cutover runbook](shadow-cutover-runbook.md): prepared but not executed.

## History

[Archived records](archive/README.md) hold the November 2026 releases, verification log and plans.

Each fact has one home. Status belongs in implementation status, open work in the backlog, test results in verification, and requirements in the specification. Other pages link there instead of repeating it.
