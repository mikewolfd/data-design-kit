# Early build plans, November 2026

Two superseded planning pages. The build strategy was completed. The pilots were deferred and later replaced by fresh SpicyGov and Congress applications.

## Build strategy without pilots

**Date: November 5, 2026. Status: local implementation and qualification complete; pilots remain deferred.**

The [local release](local-releases.md#010-dev2-november-6) records the completed result: 169 installed-package tests passed, 13 profiles qualified, identical repeat package builds, and retained native execution and recovery evidence. The sections below preserve the adopted build route and its acceptance criteria.

Build the full Data Design Kit (DDK) stack through four parallel implementation tracks, integrated through one local reference workflow. Remove pilot preparation, project-specific consumer adapters, and adoption demonstrations from the build dependencies. The scope includes core checking and impact analysis, catalogs and standards outputs, SQL and saved Substrait execution, data-quality checks, file intake, ingestion, and one managed operation/backend.

The largest scheduling change is to let execution, quality, and ingestion develop alongside impact analysis. The [adopted dependency graph](../implementation-plan.md#4-dependency-order-and-milestones) lets them develop against explicit inputs and shared result types while the core checks progress. Complete prerequisite checks still gate integrated execution and qualification.

### Strategy: Shared foundation

Start with document loading, resolved definitions, exact input references, result records, the decision reducer, and adapter interfaces. Reuse the existing schemas and independently authored [commerce fixtures](../../examples/commerce/README.md). Begin the DocSpec feasibility work immediately alongside this foundation.

Move input inventories and evidence identities into this foundation so adapters can produce reproducible receipts before impact analysis is complete. Preserve explicit `unknown` and `not_run` outcomes as capabilities are implemented.

### Strategy: Parallel implementation tracks

| Track | Deliverable | Current work packages |
| --- | --- | --- |
| Core and change analysis | Interface checks, dataset compatibility, graphs, policies, locks, and impact analysis | WP-01 through WP-06 |
| Execution and managed operations | SQL preparation, saved Substrait execution, receipts, and exact native reads; then one managed operation/backend with accepted quality evidence and recovery | WP-00B, WP-09A, WP-09B, WP-12 |
| Quality, intake, and fixtures | Data Contract CLI checks, Frictionless validation, dlt staging, and independently expected result comparisons | WP-07, WP-08, WP-10 |
| Catalog and standards | Open Data Product Standard (ODPS) resolution, catalog assembly, Data Catalog Vocabulary (DCAT) discovery, OpenLineage records, and exact-version access | WP-13, WP-14 |

For the catalog track, implement a small local metadata adapter that consumes the reference workflow's actual execution and quality receipts. This supplies an integration target without congressional-tech or SpicyRegs dependencies. Use Open Data Contract Standard (ODCS) dataset definitions across the checker, quality evaluator, and catalog.

Integrate working capabilities into the reference workflow as they become available. Shared records and explicit interfaces let each track progress without waiting for every command or diagnostic to be complete.

### Strategy: Local reference workflow

1. Validate and stage local fixture inputs.
2. Check their definitions and transformation interfaces.
3. Execute SQL, save Substrait, and execute the saved bytes.
4. Compare both results with independently authored expected rows.
5. Run quality checks against the exact output.
6. Generate the catalog, DCAT, and OpenLineage records from those receipts.
7. Resolve an exact version through the generated catalog and run a checked query.
8. Change a definition and verify the resulting impact and requalification requirements.

Add a small nested-data fixture for scoped identities and relationship paths. Retain negative cases for wrong versions, incomplete keys, and missing required evidence.

Exercise managed qualification separately using one existing typed DocSpec operation. Include stale evidence, lost responses, and guarded selection. Ordinary SQL jobs retain their bounded-execution meaning. The [runtime design](../runtime-integration.md#managed-quality-gated-path) defines the separate managed responsibilities and exact-native quality-access requirement.

### Strategy: Adopted dependency changes

- Remove WP-00A and WP-15 from implementation and release dependencies.
- Move input inventories and evidence identities early; let impact analysis follow.
- Make WP-07, WP-08, and WP-09A depend on the shared foundation.
- Start managed integration when execution and quality interfaces are usable. Qualification still requires demonstrated exact-native access and accepted evidence.
- Replace pilot-specific acceptance with the local reference workflow and conformance evidence. Synchronize the specification, work-package registry, conformance cases, and implementation status when adopting the change.

The governing [DDK-TEST-004 requirement](../specification.md#DDK-TEST-004) and work-package registry now use the connected local demonstration. The first-release profile matrix remains separate from the additional intake and managed-operation capabilities required to complete this strategy.

### Strategy: Completion and schedule risks

Use JSON, structured subprocesses, and one qualified DocSpec/backend combination initially. Complete every claimed profile's conformance cases, verify clean installation and reproducibility, and retain the required failure and uncertainty behavior before declaring the stack finished. Standalone Substrait validation and second-engine portability need their own tested combinations; agreement between engines does not replace independent expected results.

Saved-plan execution and exact-native quality acceptance are the likely schedule drivers. Test both uncertainties immediately and preserve the resulting evidence for integration and qualification.

## Deferred pilot adoption notes

These prior pilot preparations and replacement demonstrations are retained for future adoption work. They are outside the active local stack build and release dependencies. Native publisher and project owners retain their existing authority.

#### Pilots: WP-00A — Pilot baselines and independent expectations

**Dependencies:** WP-00. **Owners:** DDK and the pilot project maintainers. **Output:** a retained comparison record for each pilot before its metadata adapter is built.

- Use the two slices in the [pilot plan](#pilot-plan). Pin the authoring revision, exact native data versions, publisher controls, incumbent reader revision, and available evidence. Reference retained artifacts through their original identities and record their availability.
- Record one user task, the maintained declaration or check targeted for replacement, and independently expected results. Capture incumbent behavior on the same pinned scope and identify where an independent reference must cover additional candidate behavior.
- Record the existing metadata export, maintained mappings and checks, and observed setup and refresh work. Use that baseline to compare the DDK adapter with a thin export from the existing registry before expanding the format.
- Identify the project owner and preview selection/rollback controls for each replacement. Keep the incumbent selection serving users while candidates are developed in separate preview locations.

**Acceptance.** Each comparison record identifies retrievable inputs, source revisions, expected rows, incumbent behavior, scope differences, and the maintenance targeted for removal. Expected results exist before the candidate implementation. Missing comparison inputs remain explicit and must be resolved before accepting the affected pilot baseline. WP-13 consumes these records; WP-15 owns the final comparison, cutover, rollback, and demonstrated maintenance removal.

<a id="pilot-plan"></a>
#### Pilots: WP-15 — Parallel catalog replacements and full-stack pilot

**Dependencies:** WP-00A, WP-06, WP-10, and WP-14. **Owners:** DDK, SpicyGov, SpicyRegs/SpicyDocs, and congressional-tech maintainers. **Output:** two preview replacements and evidence of what each can retire.

##### Pilots: Use the frozen comparison

Use the comparison records captured in WP-00A before adapter development. Verify that their retained inputs and incumbent evidence remain available. Any change to scope or source revision needs an explicit baseline revision and comparable results for both paths; preserve the prior record. Both paths read the same authoritative facts. The DDK candidate generates its own metadata for the replacement boundary. Incumbent-generated metadata supplies the baseline comparison. The incumbent selection continues serving users while candidates run in separate preview locations.

| Pilot | Replacement boundary | Existing authority |
| --- | --- | --- |
| Federal Register | DDK design and checks, DocSpec transformation, catalog generation, and a SpicyGov preview that reads the DDK catalog directly | SpicyDocs and SpicyRegs supply retained pages, typed source tables, and capture/build receipts. DocSpec owns execution and output identity. SpicyGov owns preview selection and bounded data reads. |
| Congressional documents and meetings | DDK relationship checks and generation of the selected slice of `schema.json` for the existing archive and MCP readers | The congressional release registry owns authored facts. The publisher owns file membership, native file checks, release identity, and selection. |

##### Pilots: Full DDK stack for the Federal Register

1. Use the bounded retained input set pinned in WP-00A: `federal_register_documents`, `federal_register_docket_candidates`, and their SpicyRegs `inputs.json`. Trace records through `source_sha256` and `source_locator` to the retained API pages. Preserve the distinction between a candidate parsed from source text and a confirmed docket link.
2. Maintain the slice's ODPS product, ODCS dataset definitions, and one declared dated relationship. Check the design and assess the impact of a proposed key or rule change. Build a document-to-docket-candidate table using `(document_number, publication_date)` and selected scalar columns. Use independently expected rows with a document number repeated across dates, unmatched keys, and repeated occurrences.
3. Execute the SQL and replay the saved Substrait bytes through DocSpec on the same inputs. Compare each result independently. Run Data Contract CLI against the exact saved-plan output. Retain the plan digest, execution identity, exact input and output versions, and check results. Make that output eligible for the preview publisher after the required checks pass.
4. Generate the DDK catalog, DCAT 3 discovery, and OpenLineage records. Use the DDK catalog directly in the SpicyGov preview to find the product and bind its saved-plan output to the existing bounded data reader. Follow a docket candidate to the document and its retained source. Verify that the displayed output version, check subject, and run output agree.
5. Compare the existing explorer flow for the overlapping dated relationship on a common pinned input scope. Use the independent expected rows for typed candidates beyond the incumbent's scope and label that difference. Retire one maintained relationship mapping or overlapping structural check only for behavior covered by the comparison.

##### Pilots: Existing archive and MCP readers for congressional-tech

1. Use the retained release and registry revision pinned in WP-00A. Keep the existing registry as the authoring source. Use the meetings-to-documents slice, including `meeting_transcript_documents` from `meetings.transcripts[].list_row` to the document list in the same release.
2. Check the nested endpoint in DDK and generate the compatible `schema.json` for the slice. Keep the rest of the release schema available to the readers. Use the native metadata-only release path and the same Parquet members. Changed metadata receives a new release identity through the existing writer.
3. Open both the base release and the candidate with the archive and MCP readers. Verify the transcript reaches the same document, binary identifiers keep their values, and missing tables appear as unavailable. Check that the DDK binding rejects a position tied to the wrong release before the query runs. Generate the standards outputs from the same definitions and records. Replace the redundant nested-endpoint check for the pilot after parity. Retain native file and release validation.

##### Pilots: Preview cutover, rollback, and acceptance

| Gate | Evidence required |
| --- | --- |
| Correctness | Both candidates match independently expected rows and the incumbent behavior within the pinned overlap. Record any scope differences. Plant an incomplete dated key, a cross-release position, and wrong-version or missing required check evidence. The candidate must report the failure or unresolved check. A candidate with a failed or unresolved required check is ineligible for preview selection. |
| Refresh and change | Change one definition in each pilot and record the affected reader output and check obligations. In a fresh process, verify that an unchanged catalog refresh produces identical bytes with zero data-payload opens, copies, or repeated data checks. |
| Select and restore | Keep the prior preview selection and exact artifacts available. Select the candidate through the project-owned preview control and verify the version served by a new reader session. Restore the prior selection and verify its readback. During both switches, retained run and release references still resolve to their original inputs. |
| Maintenance | Record the declaration or check removed in each replacement path, the adapters and compatibility outputs retained, and the setup and refresh work observed. Keep the evidence with the release record. |

**Acceptance.** Both pilots must meet [DDK-TEST-004](../specification.md#DDK-TEST-004). The Federal Register proof follows one saved-plan output from retained sources to the preview reader. The congressional proof exercises catalog replacement through the existing consumer formats. Record any external adoption trial separately from these two project pilots.
