# Greenfield Release Surface Map & Framework Retirement Plan

> **Archived.** A November 2026 record, kept as written. See [implementation status](../implementation-status.md) and the [backlog](../work-backlog.md) for the current state.

**Date:** November 14, 2026  
**Status:** Executed Greenfield Release Cutover (`ddk-aw0v` Phase 2)  
**Governing Context:** Lessons Review Finding F7, ADR-015, SFAR Findings 1 & 2  
**Consuming Tasks:** `ddk-aw0v` Phase 2 Specification, CLI, Schema & Conformance Cutover  
**Governing Intent:** **Performance first, Quality second, Transparency third**

---

## 1. Executive Summary & Intent

During initial prototyping, Data Design Kit (DDK) accumulated substantial framework machinery for transformation design graphs, component interfaces, intermediate bundle manifests, and multi-engine Substrait validation wrappers. 

As established in **ADR-015** (*"Keep DDK to the evidence-bound catalog"*) and **DDK-CONF-005**:
- Project transformations are SQL files executed as native **DocSpec job steps**.
- DDK is strictly the **evidence-bound catalog**: it resolves ODCS dataset definitions and ODPS data product specifications to exact versioned observations, generates standards-compliant discovery metadata (DCAT 3, OpenLineage), and tracks verification evidence.
- DDK does **not** author, orchestrate, or compile transformations.

Retaining the frozen framework creates severe release overhead (Finding F7 of the Lessons Review) and generates normative contradictions between specification sections (SFAR Finding 1). This document delivers the comprehensive item-by-item disposition mapping for `ddk-aw0v` Phase 1:
1. Every frozen component, design, fixture, lock, bundle, and CLI verb is mapped to **retained behavior**, **greenfield replacement**, or an **explicit documented drop**.
2. **SFAR Finding 1** is normatively resolved: `DDK-VERSION-003` is aligned with `DDK-CONF-005` by removing frozen `plan.datafusion` and `test.fixtures` from the mandatory first-release matrix, routing saved-Substrait qualification through DocSpec job run records (`execute.docspec-job` / `plan.docspec-sql`).
3. **SFAR Finding 2** is normatively resolved: dead CLI verbs (`build`, `test`, `lock`, `files`, `stage`, `quality`) are scheduled for atomic excision in Wave 2.
4. Non-negotiable standards are preserved: **ODPS v1.1.0**, **DCAT 3**, **OpenLineage**, and **saved Substrait execution** remain fully supported through clean, unencumbered native paths.

---

## 2. Normative Profile Reconciliation: DDK-VERSION-003 vs DDK-CONF-005 (SFAR Finding 1)

### 2.1 The Normative Conflict
- `docs/specification.md:104-110` (**DDK-CONF-005**) normative rule explicitly freezes:
  > *"Sections 6, 8, 11 and 12, DDK-DATA-001 through DDK-DATA-005, DDK-ADAPTER-004 through DDK-ADAPTER-007, DDK-ADAPTER-009 and DDK-ADAPTER-010, and the `build` and `test` commands are frozen, with the profiles they define: `files.frictionless`, `ingest.dlt`, `plan.datafusion`, `plan.substrait-validator`, `test.fixtures` and `test.portability`."*
- `docs/specification.md:708-712` (**DDK-VERSION-003**) conflicting rule stated:
  > *"The first DDK product release MUST qualify `core`, `impact`, `catalog`, `catalog.dcat`, `lineage.openlineage`, `odcs-cli`, `plan.docspec-sql`, `execute.docspec-job`, `plan.datafusion`, and `test.fixtures`. It MUST demonstrate ODPS resolution, DCAT discovery, OpenLineage design and run events, and execution of saved Substrait bytes."*

This conflict meant DDK-VERSION-003 demanded qualifying two profiles (`plan.datafusion` and `test.fixtures`) that DDK-CONF-005 had already frozen!

### 2.2 Normative Resolution & Disposition
To eliminate this contradiction cleanly while preserving all required user capabilities:
1. **Amend DDK-VERSION-003 Profile Matrix:**
   - Remove `plan.datafusion` and `test.fixtures` from the mandatory release profile matrix.
   - Formally ratified first-release profile matrix:
     $$\text{Profiles} = \{\text{core}, \text{impact}, \text{catalog}, \text{catalog.dcat}, \text{catalog.graph}, \text{catalog.rml}, \text{lineage.openlineage}, \text{odcs-cli}, \text{plan.docspec-sql}, \text{execute.docspec-job}\}$$
2. **Preserving Saved Substrait Execution:**
   - Saved Substrait bytes execution is qualified directly through `plan.docspec-sql` and `execute.docspec-job` run records: DocSpec DataFusion natively compiles and replays saved Substrait plans as job steps (`DDK-CATALOG-012`). DDK verifies the execution receipts and input/output bindings without requiring the frozen `plan.datafusion` wrapper adapter.
3. **Preserving Fixture Verification:**
   - Test fixtures are maintained as project-owned SQL fixtures beside project code, verified by native job execution receipts and checked output comparisons (`DDK-CATALOG-011` / `DDK-CATALOG-012`). The framework-level `test.fixtures` runner is dropped.

---

## 3. CLI Command Surface Excision (SFAR Finding 2)

The DDK CLI parser (`src/ddk/cli.py`) currently exposes subcommands that belong to the frozen framework layer. In Wave 2 (`W2-E`), these dead commands will be atomically excised:

| CLI Command | Status in Greenfield | Disposition | Replacement / Justification |
|---|---|---|---|
| `ddk check` | **RETAINED** | Active core command | Verifies document syntax, references, policies, schemas, and catalog definitions. |
| `ddk catalog` | **RETAINED** | Active core command | Assembles evidence-bound ODPS/ODCS catalog, writes `catalog.lock.json`, and generates DCAT/OpenLineage/RML companions. |
| `ddk impact` | **RETAINED** | Active core command | Computes semantic change-impact analysis between catalog revisions (`DDK-CATALOG-010`). |
| `ddk managed` | **RETAINED** | Active core command | Inspects, reconciles, and qualifies DocSpec native managed job operations (`DDK-ADAPTER-013`). |
| `ddk build` | **DROPPED** | Dead command (ADR-015) | Legacy design-graph compiler and bundle packager. Transformations run natively as DocSpec job steps. |
| `ddk test` | **DROPPED** | Dead command (ADR-015) | Standalone fixture runner for design steps. Project tests use native pytest and DocSpec job execution. |
| `ddk lock` | **DROPPED** | Dead command (ADR-015) | Standalone lock file generator. Subsumed into `ddk catalog`, which atomically generates and pins `catalog.lock.json`. |
| `ddk files` | **DROPPED** | Dead command (ADR-015) | Frictionless file format checker. Replaced by native Parquet inspection and maintained source readers. |
| `ddk stage` | **DROPPED** | Dead command (ADR-015) | dlt ingestion wrapper. Replaced by direct source reader pipelines (`spicy_docs`, `congress_api`). |
| `ddk quality` | **DROPPED** | Dead command (ADR-015) | Standalone DCC runner. Replaced by native SQL quality counters evaluated within the job run (`dr-y2qm`). |

---

## 4. Item-by-Item Surface Mapping Table

The following table provides the exhaustive mapping of every specification section, requirement, schema, adapter, and profile affected by the greenfield transition:

| Item Identifier | Specification Reference | Current Category | Greenfield Disposition | Greenfield Replacement & Justification |
|---|---|---|---|---|
| **DDK-DATA-001** | `specification.md:263` | Data contract schemas | **REPLACED** | Upstream ODCS v3.2.0 schemas directly interpreted by DDK definitions resolver (`ddk.definitions`). |
| **DDK-DATA-002** | `specification.md:263` | Component interfaces | **DROPPED** | Legacy component abstraction dropped; transformations run as native DocSpec SQL job steps. |
| **DDK-DATA-003** | `specification.md:263` | Design graphs | **DROPPED** | Transformation graph authoring in DDK dropped; DocSpec pipeline owns step execution order. |
| **DDK-DATA-004** | `specification.md:263` | Parameter declarations | **RETAINED** | Parameter declarations preserved in catalog recipes (`DDK-CATALOG-006`) with explicit parameter order. |
| **DDK-DATA-005** | `specification.md:263` | Named exports | **REPLACED** | Replaced by DocSpec job outputs mapped to catalog dataset versions (`DDK-CATALOG-012`). |
| **DDK-ADAPTER-004** | `specification.md#DDK-ADAPTER-004` | Frictionless files & dlt ingestion | **ARCHIVED** | Archived to `conformance/archive/`; maintained readers (`spicy_docs`, `congress_api`) own source parsing and Parquet staging. |
| **DDK-ADAPTER-005** | `specification.md#DDK-ADAPTER-005` | Saved Substrait production & consumption | **RETAINED** | Preserved active via `plan.docspec-sql`, `execute.docspec-job`, and pinned `stepPlans` receipts (`DDK-CATALOG-012`). |
| **DDK-ADAPTER-006** | `specification.md#DDK-ADAPTER-006` | Substrait external validator (`plan.substrait-validator`) | **ARCHIVED** | External validator wrapper archived (`conformance/archive/`); saved Substrait executes directly through DocSpec DataFusion. |
| **DDK-ADAPTER-007** | `specification.md#DDK-ADAPTER-007` | Fixture & portability framework (`test.fixtures`, `test.portability`) | **ARCHIVED** | Archived to `conformance/archive/`; project SQL/Substrait tests bind outputs directly against independent business expectations. |
| **DDK-ADAPTER-009** | `specification.md#DDK-ADAPTER-009` | Bundle manifest adapter | **ARCHIVED** | `bundle.schema.json` archived; `catalog.ddk.json` and `catalog.lock.json` are the sole maintained manifests. |
| **DDK-ADAPTER-010** | `specification.md#DDK-ADAPTER-010` | Bindings & fixture manifest adapter | **ARCHIVED** | `bindings.schema.json` and `fixture.schema.json` archived; inputs bind via DocSpec `JobSpec` and catalog metadata records. |
| **DDK-CATALOG-001–004** | `specification.md:750–805` | Catalog core, ODPS, datasets | **RETAINED** | Core evidence-bound catalog: resolves ODPS products, ODCS datasets, concepts, and scoped keys. |
| **DDK-CATALOG-005–007** | `specification.md:807–860` | Runs, selections, delivery | **RETAINED** | Binds native DocSpec runs, release selections, public disclosure redactions, and lock verification. |
| **DDK-CATALOG-010** | `specification.md:920` | Catalog change impact | **RETAINED** | Semantic catalog impact analysis comparing releases, versions, schema fields, and relationships. |
| **DDK-CATALOG-011** | `specification.md:935` | Recipe query checks | **RETAINED** | Validates recipe SQL against declared datasets and verifies output columns/types via DocSpec preparation. |
| **DDK-CATALOG-012** | `specification.md:950` | DocSpec job productions | **RETAINED** | Binds `kind: "job"` productions, native SQL quality counters, and candidate outputs into the catalog. |
| **DDK-CATALOG-013–015** | `specification.md:965–1005` | DCAT, RML, federation | **RETAINED** | Generates DCAT 3 discovery, zero-scan RML, candidate linksets, and validates cross-catalog federation. |
| **Schema: component** | `schemas/0.1/component...` | Document schema | **DROPPED** | Archived to historical conformance; removed from active schema validation. |
| **Schema: design** | `schemas/0.1/design...` | Document schema | **DROPPED** | Archived to historical conformance; removed from active schema validation. |
| **Schema: bundle** | `schemas/0.1/bundle...` | Document schema | **DROPPED** | Archived to historical conformance; release inventory owned by `catalog.ddk.json`. |
| **Schema: bindings** | `schemas/0.1/bindings...` | Document schema | **DROPPED** | Archived to historical conformance; native inputs owned by JobSpec. |
| **Schema: fixture** | `schemas/0.1/fixture...` | Document schema | **DROPPED** | Archived to historical conformance; SQL test fixtures owned by project test suites. |
| **Schema: adapter** | `schemas/0.1/adapter.schema.json` | Document schema | **RETAINED** | Preserved for adapter capability manifest discovery (`DDK-ADAPTER-001`, `examples/adapter-manifest.ddk.json`, `conformance/adapter-capabilities.json`). |
| **Profile: plan.datafusion** | `DDK-VERSION-003` | Release profile | **REPLACED** | Replaced by `plan.docspec-sql` and `execute.docspec-job` run record verification. |
| **Profile: test.fixtures** | `DDK-VERSION-003` | Release profile | **DROPPED** | Dropped from release claim; project test suites provide independent expected-result verification. |
| **Profile: test.portability** | `DDK-VERSION-003` | Optional profile | **DROPPED** | Dropped; dual-engine execution without an adopter is an anti-pattern. |
| **Profile: files.frictionless**| `DDK-VERSION-003` | Optional profile | **DROPPED** | Dropped; superseded by native Parquet inspection and maintained source readers. |
| **Profile: ingest.dlt** | `DDK-VERSION-003` | Optional profile | **DROPPED** | Dropped; superseded by maintained source readers and DocSpec pipelines. |
| **Profile: plan.substrait-validator**| `DDK-VERSION-003`| Optional profile | **DROPPED** | Dropped; external validator compatibility is deferred until a concrete adopter requires it. |

---

## 5. Preserved Standards & Non-Weakening Invariants

Pruning the frozen transformation framework strengthens the platform by concentrating maintenance on the load-bearing standards that consumers actually rely on:

1. **Open Data Product Standard (ODPS v1.1.0):**
   - Fully preserved. DDK validates registered ODPS product documents against the official schema, resolves input and output ports to ODCS dataset contracts, and copies purpose, limitations, domain, and SLA metadata without alteration (`DDK-CATALOG-002`).
2. **Open Data Contract Standard (ODCS v3.2.0):**
   - Fully preserved. DDK strictly resolves dataset definitions, inheritance hierarchy, field types, primary keys, custom properties, and quality rule definitions (`DDK-CATALOG-003`).
3. **W3C Data Catalog Vocabulary (DCAT 3):**
   - Fully preserved. Catalog assembly generates rich DCAT 3 discovery graphs (`discovery.dcat.json` and `discovery.graph.jsonld`), lifting dataset versions, temporal coverage ranges, distributions, and byte sizes (`DDK-CATALOG-013`).
4. **OpenLineage (v1.0.0):**
   - Fully preserved. Run events, dataset inputs/outputs, and job steps are emitted directly from native DocSpec execution receipts, maintaining full governance interchange (`DDK-CATALOG-014`).
5. **Saved Substrait Execution:**
   - Fully preserved. DocSpec compiles SQL into Substrait plan bytes and executes saved Substrait plans directly through DataFusion. DDK binds the saved plan bytes and verifies execution evidence without requiring intermediate wrapper layers (`DDK-CATALOG-012`).

---

## 6. Maintenance & Surface Reduction Impact

Executing this greenfield cutover yields measurable architectural reductions while preserving historical evidence in `conformance/archive/`:

| Surface Dimension | Pre-Cutover (`08b3701`) | Active Greenfield | Archived / Dropped |
|---|---|---|---|
| CLI subcommands | 10 (`check`, `impact`, `catalog`, `managed`, `build`, `test`, `lock`, `files`, `stage`, `quality`) | 4 (`check`, `impact`, `catalog`, `managed`) | 6 dropped (exit `64` / `CLI-USAGE`) |
| Document schemas (`schemas/0.1/*.schema.json`) | 13 | 8 | 5 archived (`bindings`, `bundle`, `component`, `design`, `fixture`) |
| Core check groups (`CORE_GROUPS`) | 6 | 4 (`core.documents`, `core.references`, `core.datasets`, `core.policies`) | 2 retired (`core.calls`, `core.graph`) |
| Supported profiles | 21 (including 6 retired) | 15 (10 first-release ratified) | 6 dropped (`files.frictionless`, `ingest.dlt`, `plan.datafusion`, `plan.substrait-validator`, `test.fixtures`, `test.portability`) |
| Conformance requirements | 104 | 82 | 22 archived (`conformance/archive/requirements.json`) |
| Conformance cases | 341 (4 unexercised) | 317 (including 3 new cutover refusal cases; 0 unexercised) | 27 archived (`conformance/archive/cases.json`) |
| Registered adapters | 5 | 4 | 1 archived (`urn:ddk:adapter:local-intake`) |

- **Zero Transformation Ambiguity:** Eliminates overlap between DDK components/designs and DocSpec jobs. DocSpec executes SQL and saved Substrait jobs; DDK maintains the evidence-bound catalog.
- **Zero Skipped / Unexercised Cases:** All 4 previously unexercised cases belonged to dropped intake/validator/portability paths and are archived under `conformance/archive/`, leaving `0` unexercised active conformance cases.
