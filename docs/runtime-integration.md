# Runtime Integration Design

How DDK and DocSpec divide the work of preparing, running, checking and selecting data. The [specification](specification.md#integrations) holds the requirements, [implementation status](implementation-status.md) says what works, and the [November verification log](archive/verification-2026-11.md) holds the test evidence for the behavior below.

## Responsibility and ownership

DDK receives designs, dataset descriptions, parameters, and explicit bindings. It checks declarations offline. When requested, it asks an injected runtime to prepare or execute a calculation and asks a quality evaluator to check its exact output. It returns evidence with explicit coverage and uncertainty.

DocSpec owns calculation execution, native read views, protection of retained work, managed-operation recovery, and guarded dataset selection. DDK retains receipts and references. It does not maintain another lifecycle or mutable latest pointer.

DocSpec is team-owned and unreleased. Its public API can change to make this boundary simple. Preserve required behavior and retained identities; do not build compatibility shims for an unreleased interface merely because it exists today. The isolated DocSpec implementation supplies the required preparation, saved-plan, protected-read, and managed-qualification paths.

## Domain, application, and adapters

| Boundary | Owns | Dependencies |
| --- | --- | --- |
| Domain | Interfaces, declared datasets, compatibility, relationships, policies, check results | Standard concepts and simple typed records; no native implementation types |
| Application | Check a project, compare designs, prepare execution, run tests | Domain plus injected services needed by that use case |
| Adapters | Document parsing, CLI input/output, native validators, DocSpec transport | Their selected maintained tools |
| Composition root | Construct the requested use case and its concrete services | Explicit caller configuration and manifests |

Pass dependencies through constructors or function arguments. A general dependency container, plugin registry, universal plan representation, or empty package hierarchy adds no required behavior. Installed manifests remain data until a profile is selected.

## Application ports

| Port | What goes in | What happens | What comes out | How we check it |
| --- | --- | --- | --- | --- |
| `PlanService` | Implementation artifact, semantic profile, logical input schemas, effective parameters | Prepare through the chosen runtime without production rows | Supported/unsupported inventory, inferred output schemas, prepared artifacts and identities | Independent schema expectations; zero production scans |
| `JobExecutor` | Prepared calculation, exact bindings, limits, output destinations | Run a bounded job | Known outputs, native diagnostics, partial-failure information, execution receipt | Failure after one output; unknown outcome after process loss |
| `QualityEvaluator` | Exact dataset view, resolved rules, evaluator/mapping profile | Execute requested supported checks | Required-check inventory, individual outcomes, native evidence | Missing checks and unsupported rules cannot pass |
| `DatasetRuntime` | Supported managed request with stable operation ID and policy requirements | Admit, prepare, retain, inspect, reconcile, accept qualification, select under native authority | Candidate/operation references, accepted qualification reference, selection outcome | Cold recovery, lost response, mismatched evidence, authority races |

One DocSpec adapter implements preparation, bounded execution, and managed operations. The Data Contract CLI adapter implements quality evaluation for its supported access paths.

The adapters use structured subprocess requests and machine-readable responses. Do not add a server, network protocol, or Python extension merely to establish injection. A subprocess is a transport boundary, not proof of durable operation tracking.

## Implementation meaning and execution settings

Component `implementation` identifies `format`, `path` or `entrypoint`, optional format-specific dialect, and `semantics: {id, revision}`. SQL requires a dialect. The semantic profile defines relevant function, null, overflow, collation, temporal, and type-mapping behavior.

Binding `execution` selects `runtime`, `adapter`, and `mode`; `connection` and `limits` are adapter-owned operational settings validated only on explicit invocation. Managed mode additionally records `operationId`, `requestKind`, and `qualificationRequired`, with a resolved `rules` artifact when qualification is required. Preserve the original request artifact or equivalent native protocol state before submission so caller restart can recover the identity without a DDK lifecycle database. Credentials come from an explicit runtime source and never enter published artifacts. Unknown semantic profiles do not prevent structural core checks, but cannot establish runtime semantic support.

An endpoint move can preserve meaning only when the same immutable inputs and qualified semantics remain established. A changed engine or function build remains a computation dependency until equivalence is established. Package version numbers alone neither prove a semantic change nor prove equivalence.

## File and native inputs

File bindings use `kind: files`, format, and an explicit SHA-256 file inventory. Native bindings use `kind: native` and `nativeVersion`. These alternatives are mutually exclusive.

The native wrapper identifies runtime, scheme, scheme version, namespace, native digest algorithm, and the original native reference. The selected profile owns that reference's schema. Core checks the wrapper without dereferencing it. This avoids inventing a universal replacement for native dataset manifests.

The adapter resolves a native reference to an exact read view. `nativeReads` records its version, schema identity, field identities, names, order, types, and nullability. The DocSpec adapter must preserve complete dataset-version interpretation, not select one convenient underlying table and call it the whole dataset. Missing or ambiguous group mappings are unsupported.

`DocSpecAdapter.inspect_version(workspace, nativeVersion)` checks an exact protected source version through the maintained native job input-admission path, with no steps, queries or exports. It returns the same receipt and `nativeReads` schema observation as a bounded query. The explicitly selected `urn:ddk:docspec:source-arrow:2` profile preserves recursive Arrow types and native field paths. This metadata observation does not establish a complete row read, quality, permanent availability or a lease across calls; each later query passes native protection checks again. `prepare` remains schema-only inference over supplied `{name, schema}` inputs and does not silently resolve native versions.

When the native response supplies `native_versions[].physical_snapshot`, the adapter validates its exact selector, canonical table UUID, stored metadata SHA-256 and byte length before returning the original fields in `result`. The physical schema ID and snapshot may differ from the logical version after compaction; neither replaces the original `VersionRef` or observed Arrow schema. An absent observation remains compatible with older receipts but supplies no physical pin for producer admission. Malformed observations and duplicate or mismatched input identities produce `unknown`, with raw evidence retained as `unverifiedResult` and admitted results withheld. Later native producer admission must independently verify and protect the observed bytes. This metadata check grants no custody, producer authority, acceptance or selection.

The initial proposed DocSpec reference scheme wraps its existing version reference, including the manifest identity. Its native object digests use BLAKE3; DDK artifact digests remain SHA-256. The scheme must reject a contradictory algorithm declaration. The [native examples](../conformance/archive/examples/native/README.md) use fictional references and do not demonstrate resolution.

Protect inputs and candidates through DocSpec's existing native protection ownership. An immutable identifier does not promise future availability. Expiration or missing protection causes an explicit unavailable outcome, never a fallback to latest. No export/reimport is required merely to pass a reference through DDK. An explicitly requested export is its own file artifact.

## Host process ownership

`DocSpecAdapter(..., new_process_group=False)` keeps its native commands in a supervising application's process group. Use this only when that host owns group-wide cleanup, including forced caller termination. The default remains a separate group for standalone calls. `read_version` inherits this setting unless its existing per-call option explicitly overrides it.

The adapter's own timeout still stops and reaps its direct native child. In host-owned mode, the supervisor remains responsible for other descendants. Terminating a process does not prove that durable native work was cancelled or rolled back. Preserve the original request and operation ID and reconcile through DocSpec; timeout reports keep execution unknown. This placement setting changes no data definition, native request identity or selection authority.

The `CASE-DOCSPEC-PROCESS-OWNERSHIP` probes use harmless stand-ins. Native placement under each supervising application needs its own check.

## Bounded SQL path

1. DDK performs offline checks and selects the explicit SQL profile.
2. DocSpec prepares SQL against schema-only inputs and reports output inference.
3. DDK supplies exact file/native bindings and fixture expectations.
4. DocSpec executes the bounded job under its runtime limits and input/function checks.
5. The fixture runner compares outputs with independent expected rows.
6. Data Contract CLI evaluates supported output rules against the exact identified output.
7. DDK reports check coverage and the native execution outcome separately.

This path does not select a managed dataset release. Returned partial output identities are useful evidence but do not establish process-loss recovery. A timeout records what is known; it does not create a new operation or declare that nothing ran.

Current ordinary DocSpec inputs include Parquet, explicitly schematized JSON Lines, and native table references. They do not establish direct CSV support. The fixture runner materializes authored rows as explicitly typed temporary Parquet. The bound commerce workflow validates CSV with Frictionless and stages it with dlt, then passes the exact completed Parquet inventory to DocSpec. Receipts preserve this conversion and mark the declared reader output as injected data.

## Managed quality-gated path

DDK submits typed requests to DocSpec's managed lifecycle, checks the records that come back, and reports them. DocSpec owns the candidate, its protection, quality acceptance and selection.

1. Record the stable operation ID and native request identity before submission. Capture required rules and applicable policy preconditions.
2. DocSpec admits and prepares a retained candidate through its native lifecycle.
3. Inspect that candidate through an exact, protected read view.
4. The configured evaluator checks the resolved rule-set artifact, including inherited definitions and effective parameters.
5. DocSpec accepts the evidence only after validating candidate identity, evaluator identity, semantics, and complete required-check coverage.
6. DocSpec checks accepted qualification and current authority conditions in its guarded selection decision.
7. On a lost response, reconcile the original operation. Never create a replacement merely because the caller timed out.

Keep accepted qualification separate from the candidate's computation identity. A new rule set can qualify values that were already computed, through an explicit qualification request with its own policy binding. It must not silently change an admitted request. Missing, duplicate, stale, wrong-candidate, or incomplete required results cannot qualify selection.

Quality evidence must come from the exact candidate. A check that passed on an exported file does not show that the evaluator can read an unselected DocSpec candidate. Without a supported exact-version read path, keep managed selection unqualified and use the file-backed path. Do not build a general quality language in DDK.

### Build and Update

The adapter supports a typed Build and a based, source-only Update. `prepare_update` carries `update` (a native `UpdateSpec`) and `policy`; the native command remains `managed-build`. DDK preserves the original dataset, operation, and native request identity on retry. DocSpec owns correction, replacement, explicit deletion, and inherited-row behavior.

A completed historical retry returns its original result without selecting it over a successor. A changed base refuses selection. Computed or related groups, Refresh, Backfill, and arbitrary managed SQL need separately qualified capabilities, request kinds and tests.

### Retained jobs

`managed_job` runs a whole job with several named outputs under its own native candidate scheme. It keeps the exact prepare request and requested native identity through a lost response, verifies the original bytes DocSpec retained, and keeps a confirmed historical selection separate from the latest command outcome. Admitted work that has not started stays `pending`. Schema-only `prepare_job` evidence establishes inference, not input admission or execution.

`managed_job(..., snapshot_source=path)` names a private configuration for reading remote snapshots. The adapter passes the path as `--snapshot-source` without opening it or copying its contents into requests or public receipts. The configuration names one S3 prefix, endpoint, region, path style and the environment variables that hold credentials. DocSpec owns source reads, limits and retained custody. A sealed replay can omit it.

### Witnesses, reuse and producer proofs

The adapter checks the witness records DocSpec returns and opens no payloads to do it.

| Record | What DDK checks | What stays with DocSpec |
| --- | --- | --- |
| `native_table` inputs (version 2 witnesses) | Exact selectors, pinned metadata identities, original member locations and operation IDs. Malformed or mismatched copies refuse, and an empty snapshot is distinct from missing evidence | Read closure, delete processing and custody |
| Reused inputs (`reuse_from`) | The exact issued reference, table UUID and record generation; a `custody_reference` in both witnesses and the receipt; a `custody_grant` matching the request | Resolving the reference and protecting transferred copies after the original operation retires |
| Producer proofs (version 3 witnesses) | One `producer_evidence` record bound to one retained witness, with its adoption, role and model prerequisite | Definition interpretation, proof resolution and availability |

An earlier witness version cannot gain producer authority through extra fields, and a historical candidate cannot acquire new custody handles. A proof cannot be selected as data. The catalog records these observations as [native-table versions](catalog-api.md#native-table-catalog-observations) and [producer evidence](catalog-api.md#native-producer-evidence-in-local-catalogs), and claims no current availability.

`producer_model_bindings(proof, prerequisite_inputs=adopted_input_names)` turns an accepted version 3 proof into `inputs`, `schemas` and `request` values for the model job. The names must be the complete set of proof inputs, each once, in the adopted definition's order. The helper opens no artifacts and resolves no authority. The caller still verifies its model inventory, adopted definition, receiving owner and operation, and supplies its own epoch and selection conditions.

### Publication intent

`publication_intent` asks DocSpec to freeze or inspect the decision to publish an accepted whole-job candidate. It does not contact a publisher, and a saved decision is neither external authorization nor publication. DDK keeps the original freeze request, checks repeated identities and reports a separate `publicationIntent` observation. Native digests and references are not recomputed.

- Keep the private evidence directory for recovery. After a lost first response, replay the exact saved request, including its original paths.
- Once a full intent reference is verified, later inspections must match its audit. An unbound inspection can observe another request that won under the same operation.
- A missing response leaves the historical reference in place with payload state `unknown`. Verified retirement reports `retired`, and a fresh inspection can report `not_found`.
- `capture_bytes` limits the native reply and `metadata_bytes` limits requests and receipts. Each defaults to 8 MiB. An oversized request refuses before submission. A receipt that cannot fit raises an error and leaves the original request and raw reply in place.

Tested scope for each part is in the November log: [snapshot custody](archive/verification-2026-11.md#november-6-2026-local-native-snapshot-custody), [input reuse](archive/verification-2026-11.md#november-6-2026-native-input-reuse-through-ddk), [producer prerequisites](archive/verification-2026-11.md#november-7-2026-producer-prerequisites-through-ddk), [model bindings](archive/verification-2026-11.md#november-7-2026-accepted-proof-model-bindings) and [publication intent](archive/verification-2026-11.md#november-7-2026-native-publication-intent-through-ddk). Those results used local fixtures and synthetic providers, not a production source.

## Reuse, provenance, and uncertainty

`reuseRecords` references runtime-issued computation and qualification keys. DDK does not calculate an alternative native phase key. Locks and reports retain full provenance independently of the keys relevant to reuse.

`operations` reports `execution` independently from `selection` and check status. For example, a caller timeout can produce an error report, an unknown execution/selection outcome, and a not-run quality check. The original native operation ID remains available for reconciliation. An empty output list under uncertainty means no outputs were observed, not proof that no outputs exist.

The runtime accepts qualification; a caller cannot establish acceptance by writing a valid report or supplying a boolean. A selected quality-gated operation records the accepted native qualification identity. Same-ID resubmission is allowed only under native idempotency guarantees; a different request under that identity must be refused.

## Saved Substrait in the first product release

The qualified local DocSpec source pins DataFusion and datafusion-substrait 53.1.0 and supports the bounded saved-plan path. The earlier DataFusion Python GitHub snapshot remains research evidence for a separate candidate.

DocSpec consumes saved plans through the same context it uses for SQL. It applies function and input checks after decoding and keeps the admitted memory, spill, and concurrency limits. Parsing a different format must not bypass execution restrictions.

The first product release requires saved-plan consumption and fixture correctness on the qualified DocSpec path. Keep compiler success, consumer support, standalone standard validity, output inference, and fixture correctness independent. A second engine must consume the same bytes and match independently authored expectations before portability is claimed.

## Records for catalog and lineage

The catalog consumes exact native metadata through a separate adapter. Link the execution receipt, original operation reference, input and output versions, and check evidence. Generate OpenLineage run events from supported observed lifecycle records and retain the native identity mapping. Declared production definitions supply separate job events. Metadata assembly reads existing records and preserves unknown outcomes and custody assumptions. The native runtime owns recovery and retained version protection.

## Source evidence

The [local source inventory](docspec-evidence.json) records the DocSpec revision and code inspected for this design in November 2026. It is a source observation, not a runtime qualification. The [implementation plan](implementation-plan.md) assigns work to DDK and DocSpec separately.
