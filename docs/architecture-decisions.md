# Architecture Decisions

**Status:** decisions proposed by the November 5, 2026 engineering draft. They guide implementation and remain subject to review before a conforming release.

## ADR-001 — Keep the shared checker and catalog core offline

**Problem:** replacing an early design checker with a transformation engine loses the ability to validate interfaces before code exists.

**Decision:** component implementations are optional. Core evaluates declarations, bindings, compatibility, dependencies, and explicit policies offline. Optional profiles add inferred and executed evidence.

**Alternatives:** require every component to be executable; use only a dataset-quality CLI; compile every design to Substrait immediately.

**Reason.** Maintainers can review a shared interface before execution. Consumers can discover already available data from definitions and admitted metadata. An explicit test request runs the relevant tools and adds version-bound evidence.

**Consequence:** core results remain conditional on declarations. Reports and documentation must preserve that boundary.

**Requirement links:** [DDK-CONF-002](specification.md#DDK-CONF-002), [DDK-CALL-001](specification.md#DDK-CALL-001), [DDK-MODEL-002](specification.md#DDK-MODEL-002).

## ADR-002 — Reuse standards and keep the new format narrow

**Problem:** a new checker could recreate field vocabularies, quality syntax, parameter validators, and transformation operators.

**Decision.** Use ODPS product definitions, ODCS datasets, JSON Schema parameters, DCAT 3 discovery, OpenLineage events, and supported Substrait plans. DDK documents connect these to exact native records, project interfaces, policies, and results.

**Alternatives:** invent a full unified data language; put all interfaces inside ODCS custom properties; use Substrait as the sole authoring format.

**Reason:** the proposed connections are not all dataset properties or relational calculations. Keeping them explicit avoids overloading another standard while preserving maintained vocabularies.

**Consequence:** the small composition format still has a maintenance cost. Every new field needs a concrete user task and conformance case.

**Requirement links:** [DDK-SYNTAX-002](specification.md#DDK-SYNTAX-002), [DDK-CALL-004](specification.md#DDK-CALL-004), [DDK-GRAPH-003](specification.md#DDK-GRAPH-003).

## ADR-003 — Treat unknown coverage as an explicit outcome

**Problem:** unsupported inference and unavailable adapters can produce a misleading green report if skipped work is indistinguishable from success.

**Decision:** check statuses are passed, failed, unknown, and not-run. Required indeterminate or unexecuted checks make the overall report incomplete. Operational errors remain separate.

**Alternative:** warnings plus a boolean pass/fail result.

**Reason:** users need to know which promises were checked and at what evidence level. Required coverage must survive output filtering and integration boundaries.

**Consequence:** callers must handle exit code 2 and review their required groups. The default core profile does not implicitly promise execution validation.

**Requirement links:** [DDK-RESULT-001](specification.md#DDK-RESULT-001), [DDK-RESULT-002](specification.md#DDK-RESULT-002), [DDK-CLI-002](specification.md#DDK-CLI-002).

## ADR-004 — Use a sound bounded compatibility model

**Problem:** arbitrary JSON Schema containment, physical-type compatibility, and business semantics are too broad for a dependable first implementation.

**Decision:** implement the specified scalar and parameter subset with explicit direction, exact numeric reasoning, and unknown results outside supported coverage.

**Alternatives:** compare type names only; claim full generic type compatibility; add operation-specific column guessing.

**Reason:** false confidence would undermine the tool's purpose. Meaningful bounded checks are preferable to broad undocumented approximations.

**Consequence:** some valid projects require more information or a plan/runtime profile. Unsupportedness is a product result, not an exception to hide.

**Requirement links:** [DDK-CALL-005](specification.md#DDK-CALL-005), [DDK-DATA-003](specification.md#DDK-DATA-003), [DDK-IMPACT-003](specification.md#DDK-IMPACT-003).

## ADR-005 — Execute SQL and saved Substrait through DocSpec

**Problem:** adopting a plan standard does not supply an authoring experience or execution engine.

**Decision.** Qualify SQL and saved Substrait through the same DocSpec context for the first product release. Saved-plan tests consume the exact plan bytes. Readers remain dlt or native acquisition and preparation outside the calculation.

**Alternatives:** write a new YAML-to-Substrait compiler; use Ibis as a mandatory core language; require the DuckDB extension as the only runtime.

**Reason:** DocSpec already owns maintained execution, native readers, limits, and function checks. Sharing that path avoids a mandatory second Python engine and does not make Substrait compatibility a prerequisite for useful SQL tests. DocSpec is team-owned and unreleased; its API and dependency baseline can change after testing.

**Consequence:** supported dialects, extensions, encoded versions, and physical types must be measured for the chosen tuple. Decoded plans must preserve applicable runtime guards. No universal portability claim follows from the format name. Ordinary jobs do not acquire managed lifecycle guarantees.

**Requirement links:** [DDK-ADAPTER-005](specification.md#DDK-ADAPTER-005), [DDK-ADAPTER-006](specification.md#DDK-ADAPTER-006), [DDK-ADAPTER-007](specification.md#DDK-ADAPTER-007), [DDK-ADAPTER-014](specification.md#DDK-ADAPTER-014).

## ADR-006 — Inspect GitHub development and pin evidence

**Problem:** release metadata misses merged correctness fixes and active interoperability work; branch names and package versions can also conceal changing source.

**Decision:** research published releases, exact default-branch commits, and selected relevant pull requests. Ship only tested tuples. Record commit and distribution digests for development builds. Treat unmerged work as an experiment candidate.

**Evidence:** the ODCS schema has a combined-operator correction under the same API version; CLI main fixes inherited constraint merging; validator main uses newer bindings than its release; open Frictionless fixes affect constraint enforcement and error completeness.

**Consequence:** the draft intentionally pins a public ODCS development schema revision and retains the release snapshot for comparison. Optional engine tuples remain unqualified until built and tested.

**Requirement links:** [DDK-LOCK-001](specification.md#DDK-LOCK-001), [DDK-VERSION-003](specification.md#DDK-VERSION-003). See [GitHub research](references.md#github).

## ADR-007 — Keep runtime adapters optional

**Problem:** mandatory engine and ingestion dependencies increase installation cost and can trigger imports or network behavior during basic checking.

**Decision:** discover manifests as data; install and import runtime integrations separately. Native tools own their runtime behaviors and are invoked only for explicit profiles.

**Consequence.** Qualification depends on evidence for the requested capability. A core-only installation supports offline checks. The first product release qualifies the standard catalog outputs, the bounded SQL and Substrait execution paths, and their tests together.

**Requirement links:** [DDK-ADAPTER-001](specification.md#DDK-ADAPTER-001), [DDK-ADAPTER-008](specification.md#DDK-ADAPTER-008), [DDK-VERSION-002](specification.md#DDK-VERSION-002).

## ADR-008 — Independent implementation and public provenance

**Problem:** the user cannot use the predecessor implementation because of licensing constraints.

**Decision:** write the new implementation, examples, schemas for new formats, tests, and documentation from independently specified requirements and public standards. Preserve public upstream material with source, revision, digest, and notices. Do not import predecessor artifacts.

**Consequence:** prior discussion supplies functional goals, not permission to reuse source. This authorship record is not a claim of a formal isolated clean-room process. Upstream dependency licensing must be rechecked on the actual distributions selected for release.

**References:** [PROVENANCE.md](../PROVENANCE.md), [NOTICE](../NOTICE), [upstream inventory](upstream-artifacts.json).

## ADR-009 — Inject services at useful application boundaries

**Decision:** separate domain rules, application use cases, and external adapters. The composition root explicitly constructs services. Implement `PlanService`, `JobExecutor`, and `QualityEvaluator` with the first SQL path; introduce `DatasetRuntime` with a concrete managed workflow. A single adapter may implement several ports.

**Reason:** offline design checking needs no engine implementation types. Preparation, bounded execution, managed selection, and quality evaluation have distinct guarantees and independent tests.

**Consequence:** no generic plugin registry, dependency container, universal plan model, or separate server is required. Use simple typed records and structured process communication first.

**Requirement links:** [DDK-ARCH-001](specification.md#DDK-ARCH-001), [DDK-ADAPTER-011](specification.md#DDK-ADAPTER-011).

## ADR-010 — Separate implementation semantics from placement

**Decision:** components identify artifact format, dialect where applicable, and a versioned semantic profile. Bindings/caller configuration select runtime, adapter, mode, connections, and limits.

**Reason:** moving an endpoint need not change calculation meaning. Function, overflow, null, collation, temporal, or mapping changes can change it even when SQL bytes stay the same.

**Consequence:** reuse requires established semantic equivalence and exact inputs. Full provenance remains available independently. Unverified equivalence prevents reuse.

**Requirement links:** [DDK-CALL-007](specification.md#DDK-CALL-007), [DDK-LOCK-005](specification.md#DDK-LOCK-005).

## ADR-011 — Preserve native identities and runtime protection

**Decision:** support mutually exclusive file and native-version bindings. Preserve native reference scheme/version, namespace, digest algorithm, schema interpretation, and field identities. Let the runtime validate and protect native data.

**Reason:** crossing the DDK boundary should not require copying a dataset into files. Native identities are not interchangeable with DDK artifact hashes, and immutable reference metadata alone does not promise availability.

**Consequence:** core validates a native wrapper without dereferencing it. Selected runtime profiles validate the native reference and record exact read observations. Missing data does not fall back to latest. DDK does not replicate native object inventories or retention decisions.

**Requirement links:** [DDK-ADAPTER-012](specification.md#DDK-ADAPTER-012), [DDK-RESULT-004](specification.md#DDK-RESULT-004).

## ADR-012 — Qualify retained candidates before managed selection

**Decision:** keep native computation identity, qualification identity, and full provenance distinct. Add a bounded DocSpec extension to accept exact-candidate quality evidence and check it within guarded selection for one supported operation/backend family.

**Reason:** changed rules should requalify unchanged values. Built-in native routine validation does not establish external quality-rule acceptance. A post-selection test supplies audit evidence.

**Consequence:** complete required-rule coverage, evaluator identity, and evaluation semantics bind the evidence. A report or success boolean cannot establish runtime acceptance. Direct native CLI access remains an experiment; file-backed success does not qualify a native gate. Do not add a general quality-rule framework.

**Requirement links:** [DDK-LOCK-005](specification.md#DDK-LOCK-005), [DDK-ADAPTER-013](specification.md#DDK-ADAPTER-013).

## ADR-013 — Preserve uncertain native execution outcomes

**Decision:** report check status, execution outcome, and selection outcome separately. Preserve the original managed operation ID and request identity before submission and after response loss. Reconcile through the native runtime.

**Reason:** an admitted worker can continue after the caller stops waiting. Ordinary returned partial outputs provide less recovery evidence than a managed lifecycle.

**Consequence:** no replacement operation is created automatically on uncertainty. Bounded jobs advertise only their demonstrated tracking guarantees. Report errors can coexist with unknown execution. Cleanup remains limited to runner-owned temporary files.

**Requirement links:** [DDK-RESULT-006](specification.md#DDK-RESULT-006), [DDK-ADAPTER-011](specification.md#DDK-ADAPTER-011), [DDK-SAFE-003](specification.md#DDK-SAFE-003).

## ADR-014 — Generate catalogs from authoritative definitions and native records

**Decision.** Maintain each intended fact once. The catalog resolves product and dataset definitions, native version records, check results, and publisher selections. It generates DCAT, OpenLineage, and existing reader metadata from that resolved view.

**Reason.** SpicyRegs can consolidate repeated schema and relationship declarations. Congressional-tech already generates metadata from a maintained release registry. Both need exact identities, scoped keys, and separately observable access and confidence. A shared checker and generated catalog allow each project to preserve these semantics and replace duplicate authoring.

**Consequence.** Build the independent local reference workflow through the catalog, standards exporters, and exact-output reader. Prove a separately managed candidate through DocSpec's native quality gate. Keep pilot replacement and maintenance-removal demonstrations in [deferred adoption notes](archive/early-build-plans.md#deferred-pilot-adoption-notes). The first product release includes the required standards and tested execution profiles in [DDK-VERSION-003](specification.md#DDK-VERSION-003).

## ADR-015 — Keep DDK to the evidence-bound catalog

**Status:** accepted November 9, 2026; proposed November 8. The user decided every open item on November 9.

**Problem.** The first real map, SpicyRegs (194 datasets, 14 products, one policy document), uses DDK's catalog, policies, results, references and versioning. It declares no components or designs and runs only `ddk check` and `ddk catalog`. DDK's components, designs, saved plans and fixtures duplicate what dbt and SQLMesh do for SQL, while DocSpec already runs SQL as job steps. Developing both halves splits maintenance between the catalog people use and a transformation layer nobody uses.

**Decision.** DDK is the evidence-bound catalog: ODCS and ODPS definitions resolved to exact versions, with origin, disclosure and explicit `unknown` and `not_run` outcomes. Transformations are SQL files that run as DocSpec job steps. DDK reads their declarations, job definitions and run records; it does not author transformations. [DDK-CONF-005](specification.md#DDK-CONF-005) makes the ownership sentence in §1.2 normative.

- **Keep and extend:** §3, §5, §13 and §17; the policies in use, DDK-POLICY-001, 002, 004, 006 and 007; DDK-CATALOG-001 to 014; managed qualification; and `plan.docspec-sql`. The RML mappings of DDK-CATALOG-014 stay inside the boundary: DDK does not run them, and their DuckDB views only select declared fields, unnest declared arrays, number keyless rows, join along declared relationships and split a declared decision table by decision. They re-express rows and derive none; a mapping that needs another filter, an aggregate or a computed value belongs in a DocSpec job.
- **Freeze:** §6, §8, §11 and §12; DDK-DATA-001 to 005; DDK-ADAPTER-004 to 007, 009 and 010; the `build` and `test` commands; and the profiles they define. The catalog lock, which moved into DDK-CATALOG-007, stays live. Frozen parts keep their text, cases and the commerce qualification and gain no requirements. Each becomes a removal candidate once its replacement is live:

| Frozen | Named replacement | Live now |
| --- | --- | --- |
| §6 components and §8 designs | DocSpec jobs as catalog productions ([DDK-CATALOG-012](specification.md#DDK-CATALOG-012)) | Yes (source): `kind: "job"` productions bind bounded, direct `JobResult`, and managed runs without components or designs. |
| DDK-ADAPTER-009 bundles, 010 bindings, `build` and `test` | DocSpec jobs as productions (DDK-CATALOG-012), with fixtures beside the SQL | Job productions live in source; project-owned SQL fixtures live beside the SQL |
| DDK-DATA-001 to 005 | Nested output comparison in the recipe checks (DDK-CATALOG-011) | For recipe outputs, yes |
| §12 locks and `ddk lock` | The catalog lock in [DDK-CATALOG-007](specification.md#DDK-CATALOG-007) | For catalogs, yes: every build writes `catalog.lock.json`, and the reader verifies outputs against it. Locked verification for other commands has no replacement. |
| §11 change impact | DDK-CATALOG-010, plus Data Contract CLI version classification (`odcs.versions`) | Partly. DDK-CATALOG-010 runs inside `ddk impact`, alongside the frozen checks. |
| DDK-ADAPTER-005 and 006; `plan.datafusion` and `plan.substrait-validator` | DocSpec's own plan qualification, read as run records | No |
| DDK-ADAPTER-007; `test.fixtures` and `test.portability` | Fixtures kept beside the SQL in project code | No |
| DDK-ADAPTER-004; `files.frictionless` and `ingest.dlt` | Acquisition records read as catalog metadata | No |


**Alternatives:** keep developing both halves; remove the frozen parts now; move transformations into dbt or SQLMesh models that DDK reads.

**Reason.** Freezing stops new investment without discarding qualified work that the commerce release and DDK-VERSION-003 still cite. Removal waits for a named, live replacement, so no capability disappears without a successor. DocSpec already owns execution, so reading its job records avoids a third transformation format.

**Consequence.** Until DDK-CATALOG-012 is implemented, run evidence still needs a frozen artifact kind; case `CASE-CONF-005-RUN-NEEDS-PRODUCTION` records that gap. Removing a frozen part also changes DDK-CHECK-001's stages and DDK-POLICY-006's component and design edges. The `layered` example keeps one component, which exercises that edge.

**Decided November 9, 2026: build records ([DDK-CATALOG-012](specification.md#DDK-CATALOG-012)).** DocSpec jobs count as productions, so every built table in a catalog like SpicyRegs can show its build record: job, inputs, time and check results.
- **Declaring a job.** A project declares each job as an artifact of kind `job`. It maps the JobSpec's inputs and outputs to catalog datasets, and each step to the recipe that holds its SQL. The job becomes one production, versioned by the JobSpec's SHA-256.
- **Binding runs.** A bounded or managed run binds to the job when its pinned request keeps the job's inputs, ordered steps and outputs; only input bindings (file paths or native versions) and scratch paths may differ.
- **Status.** Specified now, and implemented after the DocSpec engine line lands ([WP-15](implementation-plan.md#wp-15--layered-data-map-extensions-specified-not-implemented) item 8). The alternative, interface-only components as productions, was not chosen.

**Decided November 9, 2026: fingerprints. Keep the list, drop verification.**
- **The list stays.** Every catalog build keeps writing `catalog.lock.json`, and the catalog reader keeps checking outputs against it. Those clauses moved from DDK-LOCK-001 into [DDK-CATALOG-007](specification.md#DDK-CATALOG-007), so they stay normative.
- **The options go.** `ddk catalog` now refuses `--lock` and `--locked` as invalid usage (exit 64) instead of silently ignoring them.
- **The rest of §12 is frozen,** including the standalone `ddk lock` command and locked verification for other commands. Frozen DDK-LOCK-005 keeps its text and cases, including the managed reuse cases that cite it.

**Decided November 9, 2026: recipe checks ([DDK-CATALOG-011](specification.md#DDK-CATALOG-011)).** A recipe passes only when both the sqlglot binder and DocSpec's planner pass it; a job step passes the same two checks through its recipe (DDK-CATALOG-012). The user chose this over the trial's advice to gate on DocSpec alone and keep sqlglot advisory. A one-day trial on six SpicyRegs SQL files and 14 faults found that each checker caught 6 of the 11 faulty cases, and they caught different ones:

- *The sqlglot binder (implemented)* caught comparisons across type families that DataFusion coerces silently. An integer = string join key and `date >= 20200101` both passed `job-plan` and `prepare-job`, then returned zero rows on real data.
- *DocSpec (WP-15 item 3, specified)* plans each recipe with `job-plan` (`prepare-job` for a whole job) and runs it once on empty typed inputs. It caught what the binder passed: a function DataFusion lacks (PostgreSQL `format()`), `array_has` on a string, and `?` placeholders DocSpec cannot bind. Both planners passed a DataFusion 53.1 optimizer failure in a query over a view. Only an empty-input run of the whole job exposed it, so per-recipe checks cannot catch that class.
- Neither check sees grain, null-key or other semantic faults; those need checks on real rows.

*Consequence.* A binder `unknown` keeps a required `catalog.recipes` from passing ([DDK-RESULT-002](specification.md#DDK-RESULT-002)). So the binder now carries a pinned table of DataFusion 53.1 and datafusion-functions-json signatures (DDK-CATALOG-011). Measured on the SpicyRegs map at spicy-stack `9db1f0c`, the binder's `unknown` results fell from 2 to 0. On the trial's faults, everything it caught before is still caught; it now also catches `array_has` on a string and repeated output names, which DataFusion refuses. A function outside the table still keeps the group from passing. The trial lives on spicy-stack branch `codex/datamap-sql-trial-20261108` (`b56c42a`, `datamap/experiments/sql-check/README.md`), which stays unmerged.

**Decided November 9, 2026: the remaining scope.**
- **Execution paths: freeze build and test, keep managed.** Bundles (DDK-ADAPTER-009), bindings (DDK-ADAPTER-010) and the `build` and `test` commands freeze with §8. Managed qualification (`runtime.docspec-managed` and the `managed` command) stays live, because it is catalog evidence. `plan.docspec-sql` stays live, because the recipe gate uses its `job-plan` call. `execute.docspec-job` keeps its qualification under DDK-VERSION-003; its entry point is the frozen `test` command.
- **Requirements: keep the release, drop dead checks.** DDK-VERSION-003's qualified first-release definition is unchanged. DDK-CHECK-002 now requires `core.graph` and `core.calls` only while the loaded scope declares a component or design, whether or not a project lists them. A catalog-only map lists, and is reported against, only the groups it uses.
- **Nested compatibility: leave it unbuilt.** DDK-DATA-001 to 005 freeze with §8 and §11, the only parts that use them. [WP-15](implementation-plan.md#wp-15--layered-data-map-extensions-specified-not-implemented) item 4 stays unimplemented, and the DocSpec recipe and job gates compare nested outputs recursively with their declared datasets.

**Decided November 11, 2026: single-engine DocSpec recipe gate (`1A`, superseding the November 9 dual-engine check) and job productions with zero-counter SQL lowering (`3A`).**
- **Single-engine DocSpec recipe gate ([DDK-CATALOG-011](specification.md#DDK-CATALOG-011)).** Once DocSpec landed cross-family implicit-cast refusal (`dr-kg49`) in `job-plan` and `prepare-job`, the standalone `sqlglot` recipe binder (`native_recipes.py`) and its parallel Python DataFusion signature table became pure drift maintenance. `catalog.recipes` now uses `DocSpec` (`--docspec`) as its single owner: it synthesizes zero-row typed Parquet inputs recursively from ODCS declarations, runs `prepare-job` plus a zero-row `docspec job` run (catching DataFusion optimizer faults that schema-only planning misses), and compares recursive output schemas against `resultDataset`. Without `--docspec`, `catalog.recipes` remains `not_run`.
- **DocSpec job productions and zero-counter SQL lowering ([DDK-CATALOG-012](specification.md#DDK-CATALOG-012)).** Projects declare `kind: "job"` artifacts (`schemas/0.1/job.schema.json`) admitted as `kind: "job"` catalog productions with ordered `steps`, `catalog.jobs` whole-job zero-row SQL gating, and `job_id` / `job_spec_sha256` run receipt verification (`CATALOG-JOB-SPEC-MISMATCH`). `ddk.odcs_sql_counters.compile_odcs_quality_counters` lowers ODCS `required`, `unique`, `primaryKey`/`rowIdentity`, `enum`, numeric-range, and SQL rules into deterministic DataFusion zero-counter SQL queries executed inside `JobSpec.queries`, qualifying output versions with zero DuckDB Parquet re-scans while standalone `native_quality.py` retains `256 MiB` spill scratch and batched `odcs-lint`.

**Decided November 14, 2026: Phase 2 greenfield release-surface cutover (`ddk-aw0v`).**
- **Specification & profile cutover:** [DDK-VERSION-003](specification.md#DDK-VERSION-003) and [DDK-CONF-005](specification.md#DDK-CONF-005) are reconciled on the ratified 10-profile first-release set (`core`, `impact`, `catalog`, `catalog.dcat`, `catalog.graph`, `catalog.rml`, `lineage.openlineage`, `odcs-cli`, `plan.docspec-sql`, `execute.docspec-job`; 15 active profiles total). Saved Substrait compilation/execution and runtime guards qualify directly through `plan.docspec-sql` and `execute.docspec-job` with pinned `stepPlans` binding (`CATALOG-NATIVE-RECEIPT`).
- **Command, schema, and conformance archival:** Dropped CLI subcommands (`build`, `test`, `lock`, `files`, `stage`, `quality`) return invalid usage (exit `64`, `CLI-USAGE`), leaving `check`, `impact`, `catalog`, and `managed`. Five retired schemas (`component`, `design`, `bundle`, `bindings`, `fixture`), superseded examples, 22 retired requirements, 27 retired conformance cases (including all 4 previously unexercised cases), and `urn:ddk:adapter:local-intake` are archived under `conformance/archive/` without rewriting historical release artifacts (`implementation/work-packages.json` qualification records, `docs/archive/local-releases.md`, `docs/verification.md`). Active conformance runs with zero skips (`0` unexercised active rows).

**Requirement links:** [DDK-CONF-005](specification.md#DDK-CONF-005), [DDK-CATALOG-005](specification.md#DDK-CATALOG-005), [DDK-CATALOG-007](specification.md#DDK-CATALOG-007), [DDK-CATALOG-011](specification.md#DDK-CATALOG-011), [DDK-CATALOG-012](specification.md#DDK-CATALOG-012), [DDK-LOCK-001](specification.md#DDK-LOCK-001), [DDK-VERSION-003](specification.md#DDK-VERSION-003).

## ADR-016 — External Lake Overlay and Managed Observe

**Status:** accepted November 14, 2026; amends ADR-015 for external read-only lake integration.

**Problem.** External data lakes (such as SpicyRegs with hundreds of thousands of public docket/comment records in remote HTTP/S3 stores) need to be cataloged, observed, and queried alongside active local data without downloading whole remote datasets, without duplicating storage, and without compromising the cryptographic evidence-bound catalog guarantees of ADR-015.

**Decision.** Amend ADR-015 to support registration of observed external tables and the `ddk managed observe` command:
1. **Managed Observe Workflow (`ddk managed observe`):** A thin CLI command delegating physical inspection to DocSpec's native inspection engine (`docspec inspect-external`). It inspects remote Parquet footers and schemas using HTTP Range requests without downloading row groups, capturing schema, `footerSha256`, `statSig`/`ETag`, partition bounds, and column contracts.
2. **Observed external tables:** Register them with an ordinary dataset `role`, which says what the data is for, and record how rows are read as source mode `live_external`. The observation report still labels its own descriptor `external-observed`. That label is not a dataset role, and the project schema refuses it (amended December 23, 2026). The tables are verified by `(statSig / ETag, footerSha256)` via DocSpec's ObjectStore. External observed datasets bypass the 256 MiB full-file SHA-256 requirement (`DEFAULT_VERIFY_DIGEST_MAX_BYTES`) and local file sandbox checks, while remaining strictly read-only.
3. **Upstream Mutation Guarding:** Remote reads enforce HTTP `If-Match: <etag>`. An upstream modification returns HTTP 412, which maps to a typed bridge refusal `upstream_mutated` to prevent torn reads and stale observations.
4. **Dynamic Shard-Scoped Disjoint Union:** Overlay execution against external-observed tables partitions shards into `local_active`, `remote_disjoint`, and `remote_overlap` (`local_active ∪ remote_disjoint ∪ (remote_overlap \ local_keys)`). Remote disjoint shards execute with zero remote key-column reads, column aliasing bridges local/remote schema drift, and local tombstones deterministically filter deleted records.
5. **SereneDB Tiered Indexing Contract:** Contract declarations emit native Parquet `PageIndex` metadata as the default Stage 1 fast path and valid SereneDB indexing declarations (`USING inverted (...) INCLUDE (...)`) matching `spicyengine` conventions without importing Tantivy or external routing sidecars.

**Reason.** ADR-015 established DDK as the evidence-bound catalog where execution belongs to DocSpec. `ddk managed observe` extends this principle to remote object storage by using cryptographic footer digests (`footerSha256`) and HTTP `ETag` precondition headers as the catalog evidence for remote immutable datasets. Shard-scoped disjoint union guarantees sub-30 MiB query memory by skipping anti-joins over disjoint partition bounds.

**Consequence.** External lakes can be registered into DDK catalogs with zero raw data copy and zero full-table transfer. Stale catalog entries fail safely on `upstream_mutated` (HTTP 412). ADR-015 remains fully intact; DDK generates catalog definitions and metadata while DocSpec handles query execution and physical inspection.

**Requirement links:** [DDK-CATALOG-005](specification.md#DDK-CATALOG-005), [DDK-CATALOG-012](specification.md#DDK-CATALOG-012), [DDK-ADAPTER-011](specification.md#DDK-ADAPTER-011), [DDK-SAFE-003](specification.md#DDK-SAFE-003).

## ADR-017 — Record catalog functions; let DocSpec run them

**Status:** accepted December 23, 2026; amends ADR-015.

**Problem.** Some transformations do not fit in SQL: code that already exists in Python, a Rust program, a source that must be fetched. Others are SQL, but the same expression repeats across steps and jobs. ADR-015 allows only SQL files as job steps, so this work runs outside the job and DDK cannot say which code made a table.

**Decision.** DocSpec has a catalog of functions, and DDK records which ones a run used.

1. **One entry format.** A function is a folder with a `function.json`: name, version, typed columns, tests, and either a program (any language) or SQL. Each one can be written and tested alone with `docspec test-functions`.
2. **Two uses.** A table function is a job step. A scalar function is called inside SQL. SQL functions become part of the calling query.
3. **DocSpec owns execution.** It copies the listed files, fingerprints the copy, runs that copy, and checks the returned columns.
4. **DDK owns the record.** A job production shows its function steps. A run shows each function's name, version and fingerprint ([DDK-CATALOG-012](specification.md#DDK-CATALOG-012)). DDK never runs a function, so `catalog.jobs` plans jobs that declare functions instead of running them.

**Alternatives:** keep SQL only; add pandas or another DataFrame library to DocSpec; let DDK run Python itself.

**Reason.** A program boundary that passes Parquet and Arrow accepts pandas, Polars, Rust or a scraper without tying DocSpec to one of them. Keeping execution in DocSpec leaves ADR-015's ownership line where it was.

**Consequence.** Function programs run with the permissions of the person who runs the job. They are not sandboxed, and `repeatable` is the author's statement. Retained managed jobs refuse functions until their inputs can be sealed with the job.

**Requirement links:** [DDK-CATALOG-012](specification.md#DDK-CATALOG-012), [DDK-CONF-005](specification.md#DDK-CONF-005).

## ADR-018 — Plan and start a build from contracts with `ddk run`

**Status:** accepted December 23, 2026; amends ADR-015. Implemented as [DDK-CATALOG-016](specification.md#DDK-CATALOG-016).

**Problem.** A project that builds many tables repeats the same steps around DocSpec: read the contracts, write a JobSpec, start DocSpec, check the results against the contracts, and assemble the catalog. The contracts already hold what those steps need, and DDK already has most of the parts: contract resolution, rule lowering to SQL ([DDK-CATALOG-012](specification.md#DDK-CATALOG-012)), the DocSpec adapter and the catalog build. The first dad_data build needed about 350 lines to connect them. Every other project would write them again.

**Decision.** `ddk run PROJECT [DATASET ...]` turns a project's contracts into one DocSpec job, starts it, and builds the catalog from its record.

1. **The contract is the definition.** A property's standard ODCS `transformLogic` is its SQL. A property without one reads the raw column of the same name as its declared type. Row filters, grouping and joins to a shared lookup are one project setting on the ODCS object. A table that needs more is a SQL file.
2. **A project program gets the files.** DDK gives the project's reader each ODCS server address and its settings, and gets back a Parquet file of text columns and a download record: address, time, size and SHA-256. DDK opens no publisher file and ships no reader.
3. **DocSpec computes.** DDK writes the JobSpec, with each contract's rules as `JobSpec.queries`, and starts DocSpec through the existing adapter. No DDK code computes a row.
4. **A broken rule stops the run.** An output that breaks a contract rule is not cataloged as passing. The report names the rule and the number of rows.
5. **The record is the evidence.** The JobSpec becomes a job production and the `JobResult` its run, under the binding rules of DDK-CATALOG-012. A `ddk run` gets no weaker checks than a job started by hand.

`ddk check` stays offline and never starts a job. `ddk run` has no schedule, retries, publishing or release selection.

**Alternatives:** keep the connecting code in each project; put it in DocSpec, which would then need to read ODCS; use dbt or SQLMesh, which would add a third transformation format.

**Reason.** The connecting code reads contracts and writes catalog records, which is DDK's subject. Execution stays in DocSpec, so ADR-015's ownership line moves in one place only: DDK may now write and start a job, not just read one.

**Consequence.** ADR-015's sentence that DDK "does not author transformations" and [DDK-CONF-005](specification.md#DDK-CONF-005) have an exception for JobSpecs generated from declared `transformLogic`. The reader runs with the permissions of the person who starts the run.

**Added December 23, 2026: rules that list rows.** A rule that compares rows, such as "this count does not fit the years around it", is useful only when the report names the rows and a person can answer each one. ODCS leaves `type: custom` to the engine that runs it, so DDK takes `engine: ddk` with a query that lists the wrong rows. Answers are an ordinary table with its own contract, read by the same query. The alternatives were a checking script in each project, or an exceptions list in DDK. The script is a second system beside the contracts, and the list would be a second format for data that a contract already describes.

**Changed December 24, 2026: these rules are standard SQL checks.** The first version used `type: custom` with `engine: ddk`, which only DDK could run. A rule that lists rows is now a `type: sql` check that counts them, and the DDK part is a `customProperties` entry that other tools ignore. The custom form is removed, because only dad_data used it. DDK also follows every ODCS comparison and `percent` in SQL and library rules. Before this, some were read as "must be 0" without a warning.

**Changed December 24, 2026: refuse what a rule can't judge.** An outside review found rules that passed on wrong data because of how a number was stored, not because of the rule. A run now stops on NaN in a column of floats, and on a finished table whose decimals or 32-bit floats differ from the type its contract declares. This can stop a project that ran before: a sum of decimals has more digits than its column, so its SQL file needs a cast. Letting such a table pass would put "checked" on a rule that had compared other numbers. DuckDB 2.0 is now the lowest version, because the runner's memory limits need it.

**Evidence so far.** dad_data builds three real sources this way (a CSV, an Excel file and a data service) with 116 contract rules checked in DocSpec. The CDC table matches its Python version on every value, and the two Pennsylvania tables match except for an intended change to county names.

**Requirement links:** [DDK-CATALOG-012](specification.md#DDK-CATALOG-012), [DDK-CATALOG-016](specification.md#DDK-CATALOG-016), [DDK-CONF-005](specification.md#DDK-CONF-005).
