# DDK Greenfield Operator Guide

**Surface Version: `0.1.0.dev7`**  
**Date: November 14, 2026**

This guide provides instructions for installing, configuring, verifying, and operating the Data Design Kit (DDK) greenfield surface across standalone, host-connected, viewer-integrated, and portable air-gapped environments outside the source repository.

---

## 1. Architecture and Supported Surface

The DDK greenfield release (`0.1.0.dev7`) provides an offline-first, evidence-bound catalog system with native DataFusion/Arrow execution through DocSpec. Key architectural capabilities include:

- **Shared CAS Publication (`ddk.publication` & `docspec remote-publication`)**: Content-addressed storage (CAS) publication engine ensuring deterministic payload addressing and immutable release bundles.
- **Stage 1 External Lake Overlay (`ADR-016`)**: Native discovery and observation of external Parquet partitions (`ddk managed observe`, `docspec inspect-external`) without mandatory ingestion copies.
- **Publisher Navigation & Row Actions**: First-class row-level actions for publisher records (e.g., Congress & Clerk hearings, SpicyGov dockets and rules).
- **Transparency Disclosures**: Structured disclosure of source-level coverage gaps (`urn:ddk:source-gaps`) and data availability boundaries (`urn:ddk:availability`).
- **Portable Native Discovery (`DDK_DOCSPEC_BINARY`)**: Dynamic discovery of compiled DocSpec runtimes across standard cache roots, environment overrides, and system paths.

---

## 2. Release Distribution Channels and Verification

DDK artifacts are distributed through an owner-controlled staged release channel containing wheels, source distributions, portable archives, native binaries, dependency locks, and CycloneDX 1.6 Software Bills of Materials (SBOMs).

### Release Channel Layout

```
channel/
├── data_design_kit-0.1.0.dev7-py3-none-any.whl    # Python wheel distribution
├── data_design_kit-0.1.0.dev7.tar.gz              # Python source distribution
├── portable-ddk-0.1.0.dev7-macos-arm64.tar.gz      # Complete offline portable bundle
├── docspec                                        # Unified native runtime (remote,substrait)
├── docspec-sql-only                               # SQL-only negative-control runtime (remote)
├── sbom-python-core.cdx.json                      # CycloneDX 1.6 SBOM (Core Python)
├── sbom-python-full.cdx.json                      # CycloneDX 1.6 SBOM (Full Python)
├── sbom-docspec-unified.cdx.json                  # CycloneDX 1.6 SBOM (Unified docspec)
├── sbom-docspec-sql-only.cdx.json                 # CycloneDX 1.6 SBOM (SQL-only docspec)
├── sbom-viewer.cdx.json                           # CycloneDX 1.6 SBOM (Astro viewer)
├── Cargo.lock                                     # Pinned Rust dependencies
├── package-lock.json                              # Pinned Node.js dependencies
├── dependencies.txt                               # Locked 94 Python dependencies
├── dependencies-core.txt                          # Core Python lock
├── dependencies-full.txt                          # Full Python lock
├── CAPABILITY_MATRIX.json                         # Feature capability & limitation matrix
├── EVIDENCE_INDEX.json                            # Executed test & evidence ledger
├── BUILD_PROVENANCE.json                          # Toolchain and compiler provenance
├── NOTICE                                         # Third-party notices
├── LICENSE                                        # Apache 2.0 license
├── PROVENANCE.md                                  # Upstream supply-chain provenance
├── README.md                                      # Portable package overview
└── OPERATOR_GUIDE.md                              # Standalone operator instructions
```

### Channel Integrity Verification

Every artifact in the release channel is recorded with its SHA-256 digest in `SHA256SUMS` and `RELEASE_MANIFEST.json`. Verify the channel bit-for-bit:

```bash
cd path/to/release
shasum -a 256 -c SHA256SUMS
```

All 23 items must output `OK`.

---

## 3. Installation from Release Channel

### Core Installation (Minimal Footprint)

Core installation provides lightweight schema validation, deterministic project locking, and CLI inspection with minimal dependencies:

```bash
python3.12 -m venv env-core
source env-core/bin/activate
# Air-gapped install (point --find-links at the channel and your verified dependency wheelhouse):
pip install --no-index --find-links path/to/channel --find-links path/to/wheelhouse data-design-kit==0.1.0.dev7
```

**Verify Distribution Identity:**
```bash
python -c "from ddk.distribution import distribution_identity; print(distribution_identity())"
# Expected output: {'version': '0.1.0.dev7', 'commit': 'bace42ac722e9fc1d620a0809555457ebfb8adb6'}
```

### Full-Native Installation (Catalog and Native Toolchains)

Full-native installation activates the complete catalog, knowledge graph, and native metadata toolchains:

```bash
python3.12 -m venv env-full
source env-full/bin/activate
pip install --no-index \
  --find-links path/to/channel \
  --find-links path/to/wheelhouse \
  "data-design-kit==0.1.0.dev7[catalog,native-metadata]"
```

**Extras breakdown:**
- `catalog`: Installs RDF graph and RML mapping capabilities (`rdflib==7.2.1`).
- `native-metadata`: Installs Arrow IPC and BLAKE3 hashing utilities (`pyarrow==26.0.1`, `blake3==1.0.11`).
- Companion dependencies (DuckDB, Pydantic, fastjsonschema) enable end-to-end recipe verification and ODCS SQL counter lowering.

---

## 4. Standalone Portable Bundle Operation

The portable archive `portable-ddk-0.1.0.dev7-macos-arm64.tar.gz` (163,997,058 bytes, SHA-256 `c9a55d6ea9973600646ea3121506a92fdde62f29b2b7b37f26347f261d501134`) allows an operator to extract, install, and execute a fully connected native workflow on an isolated machine with **zero developer paths** and **zero network connectivity**.

### Extraction and Member Verification

```bash
# Extract into target directory and enter extracted root
mkdir -p /opt/ddk-portable && cd /opt/ddk-portable
tar -xzf path/to/portable-ddk-0.1.0.dev7-macos-arm64.tar.gz
cd portable-ddk-0.1.0.dev7

# Verify member digests and permissions against member manifest
python3 -c "
import json, hashlib
from pathlib import Path

manifest = json.loads(Path('manifests/MEMBER_DIGESTS.json').read_text())
for member in manifest['members']:
    p = Path(member['path'])
    assert p.is_file(), f'Missing member: {p}'
    h = hashlib.sha256(p.read_bytes()).hexdigest()
    assert h == member['sha256'], f'Hash mismatch on {p}'
print(f'All {manifest[\"total_members\"]} members verified bit-for-bit!')
"
```

### Running Connected Workflows from Portable Bundle

```bash
# 1. Create offline virtual environment
python3.12 -m venv venv
source venv/bin/activate

# 2. Install extracted wheel offline (with your verified dependency wheelhouse)
pip install --no-index --find-links wheel/ --find-links path/to/wheelhouse data-design-kit==0.1.0.dev7

# 3. Validate reference Commerce project
cd examples/commerce
ddk check project.ddk.json

# 4. Inspect external Parquet partitions using bundled native runtime
../../runtime/darwin-arm64/docspec inspect-external \
  --path data/orders.parquet \
  --permit-root data

# 5. Execute managed observation
ddk managed observe --format json data/orders.parquet \
  --docspec ../../runtime/darwin-arm64/docspec \
  --permit-root data
```

---

## 5. Runtime Discovery and Native Capabilities

DDK uses compiled DocSpec native binaries (`docspec`) for query planning, Substrait translation, and physical table execution.

### Pinned Unified Runtime (`remote,substrait`)

The production unified Wave 4 runtime provides full Substrait planning and Arrow streaming:
- **Capabilities**: `remote,substrait`
- **Execution**: Physical DataFusion execution, Arrow IPC streams, bounded Parquet filtering, and recursive CTE evaluation.

Configure the runtime by setting the environment variable:

```bash
export DDK_DOCSPEC_BINARY="/path/to/runtime/darwin-arm64/docspec"
```

If `DDK_DOCSPEC_BINARY` is unset, DDK searches:
1. `DDK_DOCSPEC_BIN` or `DDK_STREAM_NATIVE_BINARY`
2. `.cache/docspec-runtime/...` relative to known cache roots
3. Standard system `PATH`

### SQL-Only Negative-Control Runtime (`remote`)

For testing defensive degradation, an explicit SQL-only runtime is maintained:
- **Capabilities**: `remote` (SQL execution only; Substrait disabled)
- **Behavior**: Deterministically refuses Substrait plans with `DOCSPEC-FORMAT-UNAVAILABLE` while executing standard SQL queries.
- **Usage**: Verify that workloads requiring Substrait fail gracefully with typed diagnostics instead of silent corruption.

---

## 6. Publisher Operator Workflows

### A. Commerce Reference Workflow

The Commerce project (`examples/commerce/project.ddk.json`) serves as the baseline validation reference:
1. **Validation**: `ddk check project.ddk.json`
2. **Deterministic Locking**:
   ```python
   import json
   from pathlib import Path
   from ddk.locks import lock_project
   _, lock_data = lock_project(Path("project.ddk.json"))
   Path("project.lock.json").write_text(json.dumps(lock_data, indent=2))
   ```
3. **Locked Verification**: `ddk check --locked --lock project.lock.json project.ddk.json`
4. **Native Job Execution**: Run physical SQL recipes via `DocSpecAdapter` against `data/orders.parquet` and `data/customers.parquet`.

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

## 7. Shared Viewer Serving Configuration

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
