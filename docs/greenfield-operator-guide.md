# DDK Greenfield Operator Guide

**Surface Version: `0.1.0.dev7`**  
**Date: November 14, 2026**

This guide provides instructions for installing, configuring, verifying, and operating the Data Design Kit (DDK) greenfield surface across standalone, host-connected, and viewer-integrated environments outside the source repository.

---

## 1. Architecture and Supported Surface

The DDK greenfield release (`0.1.0.dev7`) provides an offline-first, evidence-bound catalog system with native DataFusion/Arrow execution through DocSpec. Key architectural capabilities include:

- **Shared CAS Publication (`ddk.publication` & `docspec remote-publication`)**: Content-addressed storage (CAS) publication engine ensuring deterministic payload addressing and immutable release bundles.
- **Stage 1 External Lake Overlay (`ADR-016`)**: Native discovery and observation of external Parquet partitions (`ddk managed observe`, `docspec inspect-external`) without mandatory ingestion copies.
- **Publisher Navigation & Row Actions**: First-class row-level actions for publisher records (e.g., Congress & Clerk hearings, SpicyGov dockets and rules).
- **Transparency Disclosures**: Structured disclosure of source-level coverage gaps (`urn:ddk:source-gaps`) and data availability boundaries (`urn:ddk:availability`).
- **Portable Native Discovery (`DDK_DOCSPEC_BINARY`)**: Dynamic discovery of compiled DocSpec runtimes across standard cache roots, environment overrides, and system paths.

---

## 2. Installation and Extras

DDK distributions are packaged as standard wheels (`data_design_kit-0.1.0.dev7-py3-none-any.whl`) and source archives (`data_design_kit-0.1.0.dev7.tar.gz`). Always install wheels inside an isolated virtual environment (`>= Python 3.12`) outside the repository tree.

### Core-Only Installation

Core installation provides lightweight schema validation, deterministic project locking, and CLI inspection with minimal dependencies:

```bash
python3.12 -m venv env-core
source env-core/bin/activate
pip install --no-deps data_design_kit-0.1.0.dev7-py3-none-any.whl
pip install jsonschema==4.26.0 referencing==0.37.0
```

**Core capabilities:**
- `ddk check`: Validates `project.ddk.json` against project and contract schemas.
- `ddk lock`: Computes deterministic tool and dependency hashes.
- Optional profile commands report `incomplete` or explicit missing-extra diagnostics rather than unhandled tracebacks.

### Full-Native Installation

Full-native installation activates the complete catalog, knowledge graph, and native metadata toolchains:

```bash
python3.12 -m venv env-full
source env-full/bin/activate
pip install "data_design_kit-0.1.0.dev7-py3-none-any.whl[catalog,native-metadata]"
```

**Extras breakdown:**
- `catalog`: Installs RDF graph and RML mapping capabilities (`rdflib==7.2.1`).
- `native-metadata`: Installs Arrow IPC and BLAKE3 hashing utilities (`pyarrow==26.0.1`, `blake3==1.0.11`).
- Companion dependencies (DuckDB, Pydantic, fastjsonschema) enable end-to-end recipe verification and ODCS SQL counter lowering.

---

## 3. Runtime Discovery and Native Capabilities

DDK requires an external compiled DocSpec native binary (`docspec`) for query planning, Substrait translation, and physical table execution.

### Pinned Unified Runtime (`remote,substrait`)

The production unified Wave 4 runtime provides full Substrait planning and Arrow streaming:
- **Capabilities**: `remote,substrait`
- **Execution**: Physical DataFusion execution, Arrow IPC streams, bounded Parquet filtering, and recursive CTE evaluation.

Configure the runtime by setting the environment variable:

```bash
export DDK_DOCSPEC_BINARY="/path/to/docspec-runtime/darwin-arm64/<sha256>/docspec"
```

If `DDK_DOCSPEC_BINARY` is unset, DDK searches:
1. `DDK_DOCSPEC_BIN` or `DDK_STREAM_NATIVE_BINARY`
2. `.cache/docspec-runtime/...` relative to known cache roots
3. Standard system `PATH`

### SQL-Only Negative-Control Runtime (`remote`)

For testing defensive degradation, an explicit SQL-only runtime is maintained:
- **Capabilities**: `remote` (SQL execution only; Substrait disabled)
- **Behavior**: Deterministically refuses Substrait plans while executing standard SQL queries.
- **Usage**: Verify that workloads requiring Substrait fail gracefully with typed diagnostics instead of silent corruption.

---

## 4. Retained-Replay vs. Fresh Native Verification

DDK supports two distinct verification postures to ensure reproducibility across development and production environments:

| Mode | Trigger / Variable | Primary Use Case | Network / Native Req |
|---|---|---|---|
| **Retained-Replay** | `DDK_VIEWER_REPLAY_COMMERCE=<path>` | Offline regression verification, CI builds, air-gapped evaluation | Zero external reads; reads recorded companion evidence |
| **Fresh Native** | `DDK_VIEWER_RUN_NATIVE_ACCEPTANCE=1` | End-to-end qualification against live Parquet/Arrow streams | Requires compiled DocSpec binary & valid local dataset |

### Running Retained-Replay Checks

To execute the offline acceptance suite against frozen publisher journeys:

```bash
export DDK_VIEWER_REPLAY_COMMERCE="outputs/publisher-commerce-journey.json"
export DDK_VIEWER_PROOF_FIXTURE_DIRECTORY="catalogs/local-proof"
npm run test:browser -- tests/browser/publisher-workflows.spec.ts
```

### Running Fresh Native Acceptance

To execute against live engine streams and local storage:

```bash
export DDK_VIEWER_RUN_NATIVE_ACCEPTANCE=1
export DDK_DOCSPEC_BINARY="/path/to/docspec"
export DDK_VIEWER_SPICY_PAIR_DIRECTORY="catalogs/pair"
npm run test:browser
```

---

## 5. Owner Workflows and Publishing

### A. Commerce Reference Workflow

The Commerce project (`examples/commerce/project.ddk.json`) serves as the baseline validation reference:
1. **Validation**: `ddk check --project examples/commerce/project.ddk.json`
2. **Locking**: `ddk lock --project examples/commerce/project.ddk.json --out examples/commerce/project.ddk.lock.json`
3. **Execution**: Evaluates SQL transformations and Substrait plan lowering against reference order and payment models.

### B. SpicyGov Publisher Workflow

SpicyGov operates over large-scale federal regulatory dockets and public comments:
- **Flat Parquet Overlay (`ADR-016`)**: Direct query access over partitioned rulemaking datasets without intermediate warehouse ingestion.
- **Publisher Row Actions**: From a docket record, navigate directly to related public comments or original agency rule text via configured follow-up actions.
- **Session Task Retention**: The viewer workspace preserves up to six recent task views (draft queries, returned records, pagination state) in active memory with safe undo/redo.

### C. SpicyCongress Publisher Workflow

SpicyCongress provides legislative and hearing analysis:
- **Multi-Table Evidence**: Bridges committee metadata, witness testimonies, and member roll-call ballots.
- **Clerk & Committee Actions**: Direct navigation across hearing sessions and legislative transcripts.
- **Disclosures**: Uses `urn:ddk:source-gaps` to declare unrecorded witness statements and `urn:ddk:availability` to specify temporal document coverage.

---

## 6. Shared Viewer Serving Configuration

The Astro/React shared viewer (`viewer/`) serves interactive catalog exploration and Query Lab capabilities.

### Prerequisites
- Node.js `>= 22.23.4` (or `v26.x`)
- Built server package (`npm run build`)

### Starting Preview Servers

Preview instances run in dual audience modes:

```bash
# Terminal 1: Local / Authenticated Operator Preview (Port 4321)
export PORT=4321
export DDK_VIEWER_AUDIENCE="local"
export DDK_VIEWER_APPLICATIONS="spicy-regs,congress,commerce-native,congress-authored"
export DDK_DOCSPEC_BINARY="/path/to/docspec"
node dist/server/entry.mjs

# Terminal 2: Public / Consumer Preview (Port 4322)
export PORT=4322
export DDK_VIEWER_AUDIENCE="public"
export DDK_VIEWER_APPLICATIONS="spicy-regs,congress"
node dist/server/entry.mjs
```

### Verification Endpoints
- Catalogs manifest: `GET http://127.0.0.1:4321/api/catalogs`
- MCP tool discovery: `GET http://127.0.0.1:4321/api/mcp`
- Health check: `GET http://127.0.0.1:4321/healthz`
