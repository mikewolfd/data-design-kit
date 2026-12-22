# Local releases, November 2026

All of these are historical, unpublished local packages. The current package version is in [implementation status](../implementation-status.md). Each section below is the original release page, with its headings prefixed by the release name.

| Release | Date | Installed tests | Case/profile checks | DDK source |
| --- | --- | --- | --- | --- |
| [dev1](#010-dev1-november-5) | November 5 | 169 passed | 154 | `d86a338` |
| [dev2](#010-dev2-november-6), portable | November 6 | 226 passed | 154 | `8e9a53e` |
| [dev3](#010-dev3-catalog-increment) | November 6 | 266 passed | 165 | `3823b24` |
| [dev4](#010-dev4-relationship-profiles) | November 6 | 320 passed | 177 | `fb70ab8` |
| [dev5](#010-dev5-catalog-and-managed-update) | November 6 | 358 passed | 187 | `5e90d70` |
| [dev6](#010-dev6-catalog-api) | November 6 | 385 passed | 142, four catalog profiles only | `b263727` |
| [SDK2](#sdk2-010dev6integrated2) | November 7 | 692 passed, 2 skipped; both skipped tests ran in a supplement | 265 | `5086bf4` |
| [SDK3](#sdk3-010dev6integrated3), portable | November 7 | 703 passed | 266 | `cc9c442` |
| [dev7](#010dev7-operator-guide), portable | November 14 | 1,420 passed | not listed here; see [verification](../verification.md#november-14-2026-wave-43-greenfield-qualification) | `bace42a` |

## 0.1.0-dev.1, November 5

**Qualified November 5, 2026, on macOS 26.6 arm64 and Python 3.12.13.** The complete local build strategy passed qualification: 169 installed-package tests, no skips, 137 applicable conformance cases, and 154 case/profile combinations across 13 profiles. The release decision is `passed`. The package remains an unpublished prerelease; pilots are deferred.

The package, build environments, source archives, and generated evidence are retained outside this repository in [the qualified release directory](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02). The Python package version is `0.1.0.dev1`; DDK documents use `0.1.0-dev.1`.

### dev1: Package and exact source versions

| Artifact | Tested identity |
| --- | --- |
| DDK source | `d86a3384ff7fe17101f34f92dda5422bb986864e` |
| DDK wheel SHA-256 | `36c79a8baf5c3d33f1db5ba047448ede76b38f0d2ceca85a40648a4f4c08c5de` |
| Source inventory SHA-256 | `2fb9890533d13f935b245c90c535899b09bea39bb28d6bc3c343e4f4f5557c84` |
| DocSpec source | `b1270b2e964becc5844bb6ca95ee5d605c7a3d79` |
| DocSpec executable SHA-256 | `b89b43e2d2bf17f8d87ff1d9a779e06c3a024f2777e2327a8f048c6cb00a2532` |
| DocSpec SQL-only executable SHA-256 | `f485a75b13268abdcec80680c526c34fa5d26d684a03bd9403d0e4232dd9ece8` |

Two independent package builds produced identical wheel bytes. Source, native executables, and captured external inputs remained unchanged during testing. The final documentation update records these results separately from the tested implementation commit.

- [Installable wheel](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/wheel-a/data_design_kit-0.1.0.dev1-py3-none-any.whl)
- [DDK source archive](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/ddk-source.tar.gz) and [DocSpec source archive](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/docspec-source.tar.gz)
- [Build and installation capture](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/run.json)
- [Complete tested tool versions](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/tested-tools.json)
- [Release artifact checksums](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/checksums.sha256)

### dev1: Qualified profiles

| Area | Profiles | Supported scope |
| --- | --- | --- |
| Offline checking and change analysis | `core`, `impact` | JSON documents, local definitions, bounded compatibility, graphs, policies, locks, and known consumers |
| Catalog and interchange | `catalog`, `catalog.dcat`, `lineage.openlineage` | ODPS and ODCS definitions, scoped identities, exact versions, owner receipts, DCAT 3, and OpenLineage |
| SQL, saved plans, and fixtures | `plan.docspec-sql`, `execute.docspec-job`, `plan.datafusion`, `test.fixtures` | Schema-only preparation, bounded execution, saved Substrait bytes, independent expected rows, and exact-output evidence |
| Data quality and intake | `odcs-cli`, `files.frictionless`, `ingest.dlt` | Pinned native quality checks, CSV validation, and flat scalar staging to local Parquet |
| Managed operation | `runtime.docspec-managed` | One typed local Build family with protected native reads, accepted quality evidence, guarded selection, and reconciliation |

The [release qualification report](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/release-qualification.ddk.json) has no unresolved required case/profile pairs. Its [evidence inventory](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/release-evidence.json) binds the case results to passed pytest outcomes, source and tool identities, independently authored expectations, and the connected workflow. [JUnit results](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/junit.xml) record 169 tests in 96.6 seconds.

Five [adapter manifests](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/adapters) identify their operations, limits, and evidence. [Core-only discovery](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/adapter-discovery.ddk.json) verified all five against the release report without importing native tools. Discovery does not activate an adapter.

The connected commerce workflow uses the staged files as actual SQL and saved-plan inputs, compares both exported results with independently authored rows, checks the exact output, generates discovery and lineage, and runs a catalog-bound query. A shared quality-definition change identifies the affected consumer and requalification obligations. [Connected workflow evidence](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/test-artifacts/test_connected_staged_saved_pl0/workflow-verification.json).

### dev1: Run the package

The retained core-only environment can run the checker immediately:

```sh
/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/env-core/bin/ddk check \
  /Users/mikewolfd/Work/data-design-kit/examples/commerce/project.ddk.json --format json
```

For a fresh core installation outside the repository, choose a new environment path and use the captured dependency lock:

```sh
ddk_release=/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02
ddk_environment=/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/ddk-user-env
uv venv --python 3.12 "$ddk_environment"
uv pip install --python "$ddk_environment/bin/python" --require-hashes \
  -r "$ddk_release/core-dependencies.lock"
uv pip install --python "$ddk_environment/bin/python" --no-deps \
  "$ddk_release/wheel-a/data_design_kit-0.1.0.dev1-py3-none-any.whl"
```

Catalog interchange and the full test runner are installed in `qualified-02/env-full`. The native Python tools run separately through `/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/envs/quality/bin/python`. Execution explicitly selects `/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/runtime/docspec-ddk-final` and a limits file. The [implementation status](../operator-guide.md#run-commands) explains the CLI boundaries; the retained build capture records the exact verification commands and environment.

### dev1: Dependencies and notices

| Component | Tested version |
| --- | --- |
| Python / JSON Schema / reference registry | 3.12.13 / `jsonschema` 4.26.0 / `referencing` 0.37.0 |
| RDFLib | 7.2.1 |
| Data Contract CLI / ODCS Python model | 1.2.9 / 3.2.0 |
| Frictionless / dlt | 5.21.0 / 1.32.0 |
| DuckDB / PyArrow / Ibis | 1.5.6 / 26.0.1 / 12.0.0 |
| Rust / DataFusion / datafusion-substrait | 1.94.0 / 53.1.0 / 53.1.0 |
| Arrow Rust / Substrait Rust / Iceberg Rust | 58.4.0 / 0.62.2 / 0.10.1 |

The maintained ODCS definition resolver comparison also uses development source `34b12923e0366fa4004c2f90644da41769699e0f`, with its archive digest captured in the tested tool inventory. DDK's local resolver remains independent and offline. [Schema provenance](../../PROVENANCE.md) records the exact vendored ODCS, ODPS, and OpenLineage revisions.

The release directory retains `core-dependencies.lock`, `full-dependencies.lock`, `native-tools.lock`, and `docspec-Cargo.lock`. CycloneDX software bills of materials are provided as `core-install.cdx.json`, `test-install.cdx.json`, `native-tools.cdx.json`, and `docspec.cdx.json`; all four passed schema validation. [Native dependency notices](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/NATIVE-DEPENDENCY-NOTICES.md) identify the selected distributions and their recorded licenses. Build scripts and installations remain outside the repository.

### dev1: Measured resources

These are measurements of the small independently authored commerce fixture on the qualified machine, with three repetitions. They establish local behavior, not large-scale capacity.

| Measurement | Result |
| --- | --- |
| Core check, median | 35 ms |
| Impact analysis, median | 74 ms |
| Metadata refresh, median | 95 ms |
| Peak process resident memory | 49 MiB |
| Data-payload opens during metadata refresh | 0 |

[Raw measurements and repetitions](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-02/resources/measurements.json). The proposed 1,000-artifact performance target remains unmeasured.

### dev1: Unclaimed capabilities

Four optional cases remain outside this release: independent Substrait validation (`CASE-ADAPTER-006`, `CASE-GITHUB-VALIDATOR-TUPLE`), second-engine execution of identical plan bytes (`CASE-PORTABILITY-SAME-BYTES`), and nested dlt ingestion (`CASE-GITHUB-DLT-NESTED`). Standalone plan validity remains `unknown`; portability remains `not_run`. Nested catalog identities are covered separately and passed.

The initial intake requires flat scalar names that native normalization preserves. Managed execution covers a trusted local Build and its tested Iceberg/SQLite backend. Public OpenLineage disclosure, arbitrary managed operations, remote evaluator authentication, general schema reasoning, production deployment, and pilot adoption are outside the qualified scope. Required unsupported checks continue to prevent a passing result.

## 0.1.0-dev.2, November 6

**November 6, 2026. Installed qualification and portable acceptance passed.** The installed package passed 226 tests with no failures, errors, or skips. Release qualification passed 154 case/profile combinations covering 137 cases and 13 profiles. A fresh installation from the portable bundle also passed lock verification and four selected connected-workflow cases. Publication remains incomplete while the destination is unresolved.

The Python package version is `0.1.0.dev2`; DDK documents use `0.1.0-dev.2`. The [dev1 release record](#010-dev1-november-5) preserves its earlier source and evidence separately. Full DDK stack replacements for SpicyRegs and congressional-tech remain separate, incomplete delivery work.

### dev2: Package and exact source versions

| Artifact | Qualified identity |
| --- | --- |
| DDK source | `8e9a53e81ec6258f2068557ff5e4788c80c32995` |
| DDK wheel SHA-256 | `b705e81c15636522c4e0e41f202ee3717d264800cdf0984c91f76ab925b4cd0e` |
| Source inventory SHA-256 | `83f71b98105afee79194010097925fa2ee952f210cb1ea6056b53ed437fd7717` |
| DDK source archive SHA-256 | `3d1f6a6e48001dcbf9669d2c96cb3c6de24ce0c442a114cae08c001ccd81870c` |
| DocSpec source | `b1270b2e964becc5844bb6ca95ee5d605c7a3d79` |
| DocSpec executable SHA-256 | `b89b43e2d2bf17f8d87ff1d9a779e06c3a024f2777e2327a8f048c6cb00a2532` |
| DocSpec SQL-only executable SHA-256 | `f485a75b13268abdcec80680c526c34fa5d26d684a03bd9403d0e4232dd9ece8` |
| Portable checksum inventory SHA-256 | `8269d0833b5128255f4d25e8df82aa06ae6e6be167ac0b2cc783f0d937eeddbd` |
| Portable archive SHA-256 | `ff801a1892c5e3f90787e52a26c1d5b322f65bcc2be3e04bc6752cf7a2bcf628` |

Two independent builds produced identical wheel bytes. All 134 captured source files match the selected Git commit; the actual code and resource files in both installed environments match the wheel. This documentation update follows qualification and leaves the tested source snapshot unchanged.

Local tags `v0.1.0-dev.2` in DDK and `ddk-v0.1.0-dev.2` in DocSpec identify those source commits. Both tags remain local.

- [Portable archive](/Users/mikewolfd/Work/artifacts/ddk-0.1.0.dev2-macos-arm64.tar.gz) and [SHA-256 sidecar](/Users/mikewolfd/Work/artifacts/ddk-0.1.0.dev2-macos-arm64.tar.gz.sha256)
- [Expanded bundle](/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2) and its [installation and verification guide](/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2/README.md)
- [Installable wheel](/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2/evidence/distribution/qualified-03/wheel-a/data_design_kit-0.1.0.dev2-py3-none-any.whl)
- [Bundle metadata](/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2/bundle.json) and [checksums](/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2/checksums.sha256)
- [DDK source archive](/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2/sources/ddk-source.tar.gz) and [DocSpec source archive](/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2/sources/docspec-source.tar.gz)
- [Build and installation capture](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-03/run.json) and [exact tool versions](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-03/tested-tools.json)

The compressed archive contains 312,921,108 bytes. Stream verification checked all 4,140 archive files against the frozen bytes: the 4,139 checksum-inventory members and the inventory itself, with no links or external members. [Archive verification](/Users/mikewolfd/Work/artifacts/ddk-release-validation-20261106/archive-verification.json).

### dev2: Qualified profiles

| Area | Profiles | Supported scope |
| --- | --- | --- |
| Offline checking and change analysis | `core`, `impact` | JSON documents, local definitions, bounded compatibility, graphs, policies, locks, and known consumers |
| Catalog and interchange | `catalog`, `catalog.dcat`, `lineage.openlineage` | ODPS and ODCS definitions, scoped identities, exact versions, owner receipts, DCAT 3, and OpenLineage |
| SQL, saved plans, and fixtures | `plan.docspec-sql`, `execute.docspec-job`, `plan.datafusion`, `test.fixtures` | Schema-only preparation, bounded execution, saved Substrait bytes, independent expected rows, and exact-output evidence |
| Data quality and intake | `odcs-cli`, `files.frictionless`, `ingest.dlt` | Pinned native quality checks, CSV validation, and flat scalar staging to local Parquet |
| Managed operation | `runtime.docspec-managed` | One typed local Build family with protected native reads, accepted quality evidence, guarded selection, and reconciliation |

The [qualification report](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-03/release-qualification.ddk.json) binds the five exact manifest digests to their captured support declarations and tested tools. Its [evidence inventory](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-03/release-evidence.json) binds maintained test selectors and expectation sources to the executed fixture and source inventory. [JUnit results](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-03/junit.xml) record 226 passes in 88.28 seconds, with 11 RDFLib deprecation warnings. [Independent review](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-03/reviews/independent-semi-formal-review.md) checked the installed files and actual output rows.

The connected workflow stages the commerce inputs, executes SQL and saved Substrait bytes, compares both outputs with authored rows, checks each output against 13 required quality checks, generates discovery and lineage, and runs a catalog-bound query against the exact saved-plan output. Managed selection and recovery use separate typed-operation evidence.

### dev2: Run the package

The bundle includes the wheel, source archives, both native executables, dependency hash locks, notices, software bills of materials, and retained evidence. Python dependency archives and build-tool distributions must come from an index or matching local wheelhouse. Python 3.12.13 and pip 24.3.1 were tested.

Set the bundle path and choose a new environment outside the repository:

```sh
ddk_bundle=/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2
ddk_environment=/absolute/path/to/ddk-user-env
python3 -B "$ddk_bundle/build-tooling/verify_portable_bundle.py" --root "$ddk_bundle"
python3.12 -m venv "$ddk_environment"
python3 -B "$ddk_bundle/build-tooling/install_portable_bundle.py" \
  --root "$ddk_bundle" --python "$ddk_environment/bin/python" --profile core
"$ddk_environment/bin/python" -I -B -m ddk --help
```

Use `--profile full` for catalog support and the qualified test dependencies. The helper uses pip's hash-qualified wheel URL so the installer records the exact wheel identity required by development locks. DDK ignores `DDK_SOURCE_COMMIT` and `DDK_DISTRIBUTION_SHA256`. An existing target environment without pip can use `--installer-python /path/to/python-with-pip`. Native Python tools use a separate environment installed from `dependencies/native-tools.lock`; execution requires explicit adapters, bindings, and limits.

The bundled native executables are the qualified macOS arm64 builds and depend on macOS system libraries. Other operating systems, architectures, and macOS versions require separate qualification.

### dev2: Portable acceptance and evidence relocation

Fresh full and native environments reproduced all 14 and 91 recorded dependency versions. The portable installer identified the exact wheel, ordinary lock creation and verification passed, and all 4,139 listed files passed checksum verification. The [release acceptance summary](/Users/mikewolfd/Work/artifacts/ddk-release-validation-20261106/release-acceptance.json) binds these checks to their retained evidence hashes.

Historical receipts preserve their original absolute paths. DDK maps those paths to copied evidence without rewriting the captured bytes:

| Root | Location |
| --- | --- |
| Original captured root | `/Users/mikewolfd/Work/artifacts/ddk-stack-20261105` |
| Copied evidence root | `/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2/evidence` |

Place a copied bundle outside its recorded `capturedRoot`; this release requires disjoint original and copied roots. After installation, the following command rechecks the historical qualification:

```sh
"$ddk_environment/bin/python" -I -B "$ddk_bundle/build-tooling/verify_portable_bundle.py" \
  --root "$ddk_bundle" --qualify
```

The [denied-original-path check](/Users/mikewolfd/Work/artifacts/ddk-release-validation-20261106/denied-original-relocation.json) opened zero original-tree files, regenerated the qualification report identically, and retained all five qualified manifests. This validates copied historical evidence. A separate [fresh connected replay](/Users/mikewolfd/Work/artifacts/ddk-release-validation-20261106/connected-junit.xml) executed four cases from two selectors, including three parameterized boundary cases, with the bundled DocSpec executable and fresh native environment: four passes, one RDFLib warning, 37.56 seconds.

Programmatic evidence readers must preserve exact JSON numbers with `ddk.documents.read_json`. Binary floating-point parsing can change measurement values and prevent exact evidence matching. Source records, installer identity, captured tests, fresh execution, and runtime protection establish separate facts.

### dev2: Dependencies and notices

| Component | Tested version |
| --- | --- |
| Python / JSON Schema / reference registry | 3.12.13 / `jsonschema` 4.26.0 / `referencing` 0.37.0 |
| RDFLib | 7.2.1 |
| Data Contract CLI / ODCS Python model | 1.2.9 / 3.2.0 |
| Frictionless / dlt | 5.21.0 / 1.32.0 |
| DuckDB / PyArrow / Ibis | 1.5.6 / 26.0.1 / 12.0.0 |
| Rust / DataFusion / datafusion-substrait | 1.94.0 / 53.1.0 / 53.1.0 |
| Arrow Rust / Substrait Rust / Iceberg Rust | 58.4.0 / 0.62.2 / 0.10.1 |

The bundle retains Python dependency hash locks, `docspec-Cargo.lock`, the exact development ODCS comparison source, and [dependency notices](/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2/notices/NATIVE-DEPENDENCY-NOTICES.md). [Schema provenance](../../PROVENANCE.md) records vendored revisions and digests. Source archives contain the selected source; rebuilding also needs build tools, dependencies, and a Git repository containing the selected commit for the Git-backed capture entry point.

Fresh core/full CycloneDX software bills of materials were generated and schema-validated for dev2. The native Python inventory was reused after its package versions matched the qualified environment. The full-feature DocSpec inventory identifies its source commit and Cargo lock. The SQL-only executable has an exact binary identity and Cargo dependency tree; its separate feature-specific software bill of materials remains `not_run`. [Inventory records](/Users/mikewolfd/Work/artifacts/portable-ddk-0.1.0.dev2/sbom).

### dev2: Measured resources

Three repetitions of the small commerce fixture on macOS 26.6 arm64 and Python 3.12.13 measured:

| Measurement | Result |
| --- | --- |
| Core check, median | 60 ms |
| Impact analysis, median | 82 ms |
| Metadata refresh, median | 98 ms |
| Peak process resident memory | 49.6 MiB |
| Data-payload opens during metadata refresh | 0 |

[Raw measurements](/Users/mikewolfd/Work/artifacts/ddk-stack-20261105/distribution/qualified-03/resources/measurements.json) apply to this fixture. The proposed 1,000-artifact performance target remains unmeasured.

### dev2: Remaining release and capability work

Publication awaits a destination. Full SpicyRegs and congressional-tech replacements remain separate, incomplete work with their requested scope intact.

Independent Substrait validation, its separately pinned validator combination, second-engine portability, and nested dlt staging remain outside the qualified capability set. Standalone plan validity remains `unknown`; portability remains `not_run`. Managed execution covers the documented trusted local Build and Iceberg/SQLite backend. Public OpenLineage disclosure, arbitrary managed operations, remote evaluator authentication, and general schema reasoning remain unavailable. Required unsupported checks prevent a passing result.

## 0.1.0-dev.3 catalog increment

Version `0.1.0-dev.3` is available as a locally qualified wheel. It introduces the [catalog API](../catalog-api.md), exact companion-byte reuse, scoped public definitions and extensions, contextual recipe metadata, explicit parameter order, and external-target loading. It retains the existing native runtime and source-only managed Build capability. Managed Update and the broader greenfield replacements remain separate work.

| Identity | Value |
| --- | --- |
| DDK source | `3823b24c2fff08da4da3ad7f6c6b79903ef2b372` |
| Wheel version | `0.1.0.dev3` |
| Wheel SHA-256 | `d42bc8788007f8a19f5df2cac6c52a41de2cfd055a8a50f6bb3902f154a7dcaf` |
| Native source | `b1270b2e964becc5844bb6ca95ee5d605c7a3d79` |
| Native executable SHA-256 | `b89b43e2d2bf17f8d87ff1d9a779e06c3a024f2777e2327a8f048c6cb00a2532` |

The [wheel](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-successor/distribution/qualified-02/wheel-a/data_design_kit-0.1.0.dev3-py3-none-any.whl) and [machine-readable handoff](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-successor/handoff.json) are outside the repository. Install the exact wheel in the application's selected environment using the handoff's hash-qualified `installRequirement`. Keep the existing dependency pins. The [dev2 guide](#dev2-run-the-package) describes native platform and installation limits; no dev3 portable archive is claimed.

Two independent wheel builds produced identical bytes. A fresh core-only installation passed offline checking, installation identity, lock creation and locked checking without native engines. The full installation passed all **266 tests**, with no failures, errors or skips and 11 existing RDFLib warnings. The [qualification report](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-successor/distribution/qualified-02/release-qualification.ddk.json) passes **165 case/profile combinations**, covering 148 cases and 13 declared profiles plus the implicit product-release gate.

The [independent review](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-successor/distribution/qualified-02/independent-acceptance.md) verified all 140 source files, wheel and installed bytes, source/tool bindings, and maintained case selectors. Native runtime code and the managed capability declaration remain unchanged from dev2. This review checked retained evidence and did not run native jobs.

An [actual installed consumer probe](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-successor/distribution/qualified-02/congress-installed-consumer.json) assembled the retained congressional definitions into an admitted catalog and 16 SQL companions. It preserved 38 passed and 32 unknown relationship checks, an incomplete decision, and no publishable controls. Domain relationship support and managed accepted-evidence mapping remain necessary before that application can qualify its complete release.

The small-fixture [measurements](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-successor/distribution/qualified-02/resources/measurements.json) recorded median core, impact, and catalog-refresh times of 36, 74, and 109 ms, with 51.5 MiB peak process memory and zero instrumented data-payload opens. These measurements describe this fixture and machine, not whole-application performance.

Both application teams received the same qualified wheel. Their greenfield migrations update producers and readers together. Exact new-stack data identity, complete qualification, durable recovery, and coordinated consumer readback remain required; old-reader compatibility and legacy-controller migration do not.

## 0.1.0-dev.4 relationship profiles

Version `0.1.0-dev.4` is available as a locally qualified wheel. It adds explicitly supplied application relationship profiles, root-only description grants, and impact analysis for profile provenance and assessments. Public output requires an explicit profile-ID grant, preserves redacted provenance, and keeps withheld assessment and consumer scope unknown. See the [catalog API](../catalog-api.md).

| Identity | Value |
| --- | --- |
| DDK source | `fb70ab825243235b4ecf77c5ebb8c636d0d06e2d` |
| Wheel version | `0.1.0.dev4` |
| Wheel SHA-256 | `7c4c6bb481316c95e13c5518089f90c71664ca7387c09eb1ae0f94219fe267b8` |
| Native source | `b1270b2e964becc5844bb6ca95ee5d605c7a3d79` |
| Native executable SHA-256 | `b89b43e2d2bf17f8d87ff1d9a779e06c3a024f2777e2327a8f048c6cb00a2532` |

Install the [wheel](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/relationship-profiles/distribution/qualified-01/wheel-a/data_design_kit-0.1.0.dev4-py3-none-any.whl) using the exact hash-qualified requirement in the [handoff](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/relationship-profiles/handoff.json). Keep the recorded dependency pins and installation identity. The existing [dev2 portable archive](#010-dev2-november-6) and [dev3 catalog capture](#010-dev3-catalog-increment) remain unchanged; no dev4 portable archive is claimed.

All **320 installed tests passed**, with zero failures, errors or skips and 11 existing RDFLib warnings in 122.83 seconds. The [qualification report](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/relationship-profiles/distribution/qualified-01/release-qualification.ddk.json) passes **177 case/profile combinations**, covering 160 cases and 13 declared profiles plus the implicit product-release gate. The core-only installation passed separately without native engines or catalog dependencies.

Two independent wheel builds produced identical bytes. The [identity verification](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/relationship-profiles/distribution/qualified-01/identity-verification.json) checks all 144 source files against the commit, all 108 non-RECORD wheel members against both installations, 102 code/resource members against source, and installer/build identities. Source and external inputs remained unchanged. Separate greybeard and ETL source reviews closed the profile disclosure, impact and resource findings; installed execution is recorded in [JUnit](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/relationship-profiles/distribution/qualified-01/junit.xml).

Small-fixture [measurements](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/relationship-profiles/distribution/qualified-01/resources/measurements.json) recorded median core, impact and catalog-refresh times of 43, 89 and 116 ms, with 51.3 MiB peak process memory and zero instrumented data-payload opens. These values describe this fixture and machine, not whole-application performance.

Static profile support establishes declared reasoning only. Each application's rules still need their own review and consumer checks; observed matches, cardinality, remote existence and data quality require separate evidence. Both greenfield replacement teams received this package. Their full native execution, qualification, recovery and reader acceptance remain incomplete.

Managed Update, the isolated streaming-reader helper, richer native types/views, complete multi-output evidence mapping and publication recovery are not included. Native runtime and source-only managed Build capability remain on the qualified dev2 tuple. Managed historical replay through lifecycle compaction is outside that retained qualification; current native work repairs its retention and decode-budget boundaries.

## 0.1.0-dev.5 catalog and managed Update

Version `0.1.0-dev.5` is a locally qualified wheel. It adds explicit permission for exact native type strings, separate private and public catalog views from one assembly, and native source-only managed Update. It also bounds subprocess cleanup and preserves uncertain outcomes after transport failure.

| Identity | Value |
| --- | --- |
| DDK source | `5e90d70f74ef88053a75b8d991caf262ad74bbd0` |
| Wheel version | `0.1.0.dev5` |
| Wheel SHA-256 | `b5b64cf8e670b9fb9a1546d4f3bc5aead70e47124f2acfb51cec9028286007eb` |
| Full native source | `d96e00172d7d4be26da4532cda35aa05f2a3709e` |
| Full native executable SHA-256 | `72f3aea76d102809b18c3cbc2187b4e4a1136966030b82296ab5043c3f50ed83` |

Install the [wheel](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/managed-public-dev5/distribution/qualified-02/wheel-a/data_design_kit-0.1.0.dev5-py3-none-any.whl) with the hash-qualified requirement and native executable in the [handoff](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/managed-public-dev5/handoff.json). Preserve the recorded dependency pins and installation identity. The SQL-only executable keeps its separately identified dev2 source and capability; it does not acquire managed Update support. The earlier [dev4 wheel](#010-dev4-relationship-profiles) and [dev2 portable archive](#010-dev2-november-6) remain unchanged. No dev5 portable archive is claimed.

All **358 installed tests passed**, with zero failures, errors or skips and 11 existing RDFLib warnings in 187.88 seconds. [Qualification](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/managed-public-dev5/distribution/qualified-02/release-qualification.ddk.json) passed **187 case/profile combinations**, covering 170 cases and 13 declared profiles plus the implicit product-release gate. [Identity verification](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/managed-public-dev5/distribution/qualified-02/identity-verification.json) matches 149 source files to the commit, 108 wheel members to both installations, and 102 code/resource members to source. Both builds produced identical wheel bytes; source and external inputs remained unchanged.

The core-only installation passed checking, lock creation and verification. It [recognized all five exact qualified manifests](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/managed-public-dev5/distribution/qualified-02/core-qualified-discovery.json) without importing native engines or catalog dependencies. The first capture's process-loss failure remains [recorded separately](verification-2026-11.md#november-6-2026-process-cleanup-repair); the second capture exercises the repaired owner. Separate greybeard and ETL reviewers closed the public-disclosure, private-view isolation and process-cleanup findings.

Public type strings require explicit `definitionPhysicalTypes` grants and complete disclosure of modeled children. Invalid grants preserve prior output. `CatalogResult.local_catalog` retains the admitted private view; `catalog` remains the requested audience's view. Both come from one captured source and one metadata read. See the [catalog API](../catalog-api.md).

Managed Update uses the existing DocSpec lifecycle for an independent source-only local base. Installed checks cover correction, explicit deletion, null and empty semantics, stale-base refusal, exact-candidate quality, rule-only reuse, original-ID recovery and historical replay. Runtime completion and protection determine payload lifetime. Retained audit metadata grants no new protection or retention promise. The [native handoff](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-update/final-handoff.json) retains the required compiler-pinned full gate separately.

Small-fixture [measurements](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/managed-public-dev5/distribution/qualified-02/resources/measurements.json) recorded median core, impact and metadata-refresh times of 53, 99 and 112 ms, with 52.8 MiB peak process memory and zero instrumented data-payload opens. These observations describe this fixture and machine, not whole-application performance or a measured speed improvement.

Streaming quality revision 2, whole-job schema preparation, richer native value mapping, complete multi-output quality acceptance, retained whole-job execution and publication recovery remain separate work. Public disclosure of a nested native type does not implement its execution or quality mapping. Full SpicyRegs and congressional-tech replacement acceptance remains incomplete.

## 0.1.0-dev.6 catalog API

Version `0.1.0-dev.6` is an installed development package qualified for `core`, `catalog`, `catalog.dcat` and `lineage.openlineage`. It adds captured native-job metadata, explicit application bindings from authored field rules to accepted native reports, and scoped export-key evidence. It does not claim another complete product release or extend the [dev5 native qualification](#010-dev5-catalog-and-managed-update).

| Identity | Value |
| --- | --- |
| DDK source | `b2637279beef7f30f23aba3ca2b8f50f7dc02d3f` |
| Wheel version | `0.1.0.dev6` |
| Wheel SHA-256 | `41dbccda3367ea794f0040c165abd86f43d918ecee036cbce7307a0b98b18149` |
| Local metadata adapter | `ddk.metadata.local` version `0.2.0` |
| Tested platform | macOS arm64, Python 3.12.13 |

Use the [wheel](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/distribution/qualified-02/wheel-a/data_design_kit-0.1.0.dev6-py3-none-any.whl) and exact installer requirement in the [handoff](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/handoff.json). The `catalog` extra supplies standards outputs; `native-metadata` supplies the maintained PyArrow 26.0.1 and BLAKE3 readers for native metadata. [Runtime constraints](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/distribution/dependencies/catalog-runtime.txt) and the [hash lock](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/distribution/dependencies/catalog-runtime.lock) retain exact versions. Existing dependencies are unchanged; the new optional dependency is `blake3==1.0.11`. Installation requires no source injection. Applications retaining PyArrow 25.0.1 can use the separately checked combination below.

All **385 installed tests passed**, with zero failures, errors or skips and ten existing RDFLib warnings in 41.82 seconds. The run includes 83 managed-metadata cases and the repaired relationship/row-position cases. Two existing bounded CLI cases use the already qualified dev5 native inputs; they do not qualify a native profile in this package. [JUnit results](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/distribution/qualified-02/junit.xml).

[Qualification](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/distribution/qualified-02/release-qualification.ddk.json) passed 142 case/profile combinations for exactly the four profiles above. `firstProductRelease` is false. No adapter manifest was promoted: the five shipped source declarations remain `experimental-unverified`, and native profiles remain unclaimed.

Two builds from the exact Git archive produced identical wheel bytes. Verification matched 112 wheel members to both installations and 106 code/resource members to the committed source. It checked the archive against Git, ordinary installer identity and installed consumer behavior with checkout/capture opens refused. The package excludes concurrent viewer descriptions and streaming changes. The primary integrator separately verified both wheel hashes and all 24 handoff evidence records. [Identity and consumer verification](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/distribution/independent-consumer/verification.json).

The first capture remains recorded as aborted: its external consumer probe incorrectly expected OpenLineage without metadata to pass. The corrected probe verifies that missing events remain incomplete and leave no artifacts. Positive lineage behavior has separate committed metadata cases. No package source changed to accommodate the faulty expectation.

Independent greybeard review closed four metadata gaps: nested primary-key coverage, incomplete-run production attribution, physical row-position scope, and contradictory authority conditions under the original native policy ID. Thirteen independent assembler probes checked the repairs. Distinct-policy requalification remains supported. These are metadata/translation checks; they do not establish native execution or the behavior of a concrete application generator.

The same wheel also passed **234 installed tests with PyArrow 25.0.1**, including all 83 managed-metadata cases. This [supplement](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/pyarrow25-supplement/supplement.json), SHA-256 `11916da6d7d5cc2639128a75230089c755baac8d5532c9860150763daca9ef85`, qualifies 79 case/profile combinations for catalog, DCAT and OpenLineage. It preserves Congress's existing Arrow pin and every other tested dependency version. Select `catalog`, install PyArrow 25.0.1 and BLAKE3 1.0.11 explicitly, and use the [Arrow 25 installation guidance](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/pyarrow25-supplement/README.md). The `native-metadata` extra and original constraints select Arrow 26 and are unsuitable for this combination.

The Arrow 25 consumer checks verified typed rule-artifact save/reload, two tamper refusals, nested/dictionary/fixed-binary schema round trips, and eight original retained native IPC schemas. An open audit recorded no payload or caller JobSpec access. No native job ran, and core CLI coverage was not repeated. The primary integrator verified all 41 supplement evidence records and the unchanged wheel and Arrow 26 handoff. Application environments, parser stamps and native qualification were unchanged.

Congress also retains PyParsing 3.2.5, while both earlier captures use 3.3.3. The [exact Congress dependency combination](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/congress-pins-supplement-02/handoff.json) separately passed the same 234 installed tests, typed-artifact checks and retained-IPC audit. All ten shared runtime dependencies and Python 3.12.13 match the application environment. Its handoff SHA-256 is `59cc6917c1d512c095265d27dab5c77f8ae4e27fc537620adbd2de9d31eebf38`; the primary integrator verified all 95 records. Congress should use this [installation guidance](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/catalog-api-dev6/congress-pins-supplement-02/README.md) and its constraints to preserve both pins. This adds 79 catalog, DCAT and OpenLineage case/profile combinations for those dependencies, with no native or application-execution claim. The wheel and both earlier captures remain unchanged.

Native retained-job execution, original producer-proof adoption, native input custody, streaming quality, concrete application generators, publication recovery and both full replacements remain unqualified. The native ETL findings and focused development evidence are recorded separately in [verification](../verification.md). No portable package, additional platform, hosted deployment or publication is claimed.

## SDK2, 0.1.0.dev6+integrated.2

Version `0.1.0.dev6+integrated.2` passes the complete local installed profile qualification, including DocSpec managed execution. All **265 required case/profile checks**, covering **248 distinct cases and 13 profiles**, pass. The connected commerce workflow includes ODPS/ODCS definitions, staged inputs, SQL, saved Substrait, exact-output quality checks, DCAT, OpenLineage and a bound catalog reader.

| Identity | Exact value |
| --- | --- |
| DDK source | `5086bf4cce6a6ad7314e248a6d447a4d3ee30f0e` |
| Wheel version | `0.1.0.dev6+integrated.2` |
| Wheel SHA-256 | `5a7e14211d01b46f27677874d1424b3b210fc2cce915df50a5b63972ef55f55b` |
| DocSpec implementation | `255c18489d224d095d4bd1d1edbdef5f5538bb3e` |
| DocSpec executable SHA-256 | `e2ed264617b878248b11436f061e73e748dfab9347c9ef9dd3e0b8a55565baa9` |
| Installed test platform | macOS arm64, Python 3.12.13 |
| Qualification report SHA-256 | `144dbd425a3b23b98767209b9ea47aaa3dd5909c2b376227a864b1434be685b4` |

Two independent builds produced identical [wheel bytes](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-02/build-01/wheel-a/data_design_kit-0.1.0.dev6+integrated.2-py3-none-any.whl). The [build handoff](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-02/build-01/handoff.json) records 174 frozen source files, 112 staged package members, 117 installed non-RECORD wheel members, and exact core/full dependency versions. The wheel was sealed after building; the [seal record](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-02/build-01/wheel-seal.json) records unchanged bytes and mode `0444`.

### SDK2: Evidence and supported profiles

The [original installed capture](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk2-complete-release-01/run-01/incomplete-handoff.json) contains 692 passes, two skips caused by omitted harness settings, zero failures/errors and 12 RDFLib warnings. After all tests finished, its zero-skip harness correctly withheld qualification as `not_run`. The [two-test supplement](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk2-complete-release-supplement-01/run-01/handoff.json) supplies fresh native nested-read and retained-inspection passes on the same source, wheel, executable and dependency tuple. It leaves the original records unchanged and selects the new results only for the affected physical-consumer case. This is 694 passing selected test outcomes across three actual pytest processes, not a rewritten zero-skip initial run.

[Release qualification](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk2-complete-release-supplement-01/run-01/release-qualification.ddk.json) and its [execution evidence](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk2-complete-release-supplement-01/run-01/release-evidence.json) pass these profiles:

- `core`, `impact`, `catalog`, `catalog.dcat`, `lineage.openlineage`;
- `files.frictionless`, `ingest.dlt`, `odcs-cli`, `test.fixtures`;
- `plan.datafusion`, `plan.docspec-sql`, `execute.docspec-job`, `runtime.docspec-managed`.

The release claim sets `firstProductRelease` to `true`. Five generated [adapter manifests](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk2-complete-release-supplement-01/run-01/adapters) match the captured declarations and exact executed evidence. Source declarations remain `experimental-unverified`; qualification applies when the generated manifests and their admitted evidence are supplied together. Missing or changed evidence cannot establish support.

Both [independent terminal reviews](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk2-complete-release-supplement-01/run-01/terminal-review.json) closed after checking the raw results, required case set, input identities and retained files.

The current native executable separately passed [1,011 Rust and 31 Dagster tests](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-retained-job/full-gate-s3-source-final-01-closeout.json), retaining 17 explicitly ignored Rust cases. Its local all-features build includes saved Substrait. A synthetic S3 fixture and installed same-candidate replay have their own [source recovery evidence](verification-2026-11.md#november-7-2026-installed-snapshot-source-and-native-replay). Native tests, installed profile qualification and application acceptance establish distinct claims.

### SDK2: Use the retained installation

The [existing full installation](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-02/build-01/env-full/bin/python) already contains the qualified wheel. Run its CLI against explicit project paths; keep generated files outside the repository:

```sh
DDK_PY='/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-02/build-01/env-full/bin/python'
"$DDK_PY" -m ddk check '/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-02/build-01/frozen-source/examples/commerce/project.ddk.json' --format json
```

DocSpec execution uses the [exact DocSpec executable](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-producer-prerequisite/runtime/docspec-managed-snapshot-s3-source-native-05) with `--docspec` and explicit `--limits`. Native intake and quality use the separately retained environment through `--tool-python`. The [capture controls](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk2-complete-release-supplement-01/plan.json) identify all native tools and versions, including the SQL-only negative-control executable and pinned ODCS resolver. The retained core-only installation passed API/CLI, lock creation and locked checking without optional engines.

For another environment, install the wheel through its SHA-256-qualified file URL and preserve the required versions from the build handoff; keep its ordinary installer identity. `catalog` does not impose an Arrow version. `native-metadata` explicitly selects PyArrow `26.0.1` and BLAKE3 `1.0.11`. Congress's existing Arrow `25.0.1` and PyParsing `3.2.5` checks have separate application evidence and do not inherit this complete profile result.

### SDK2: Measurements and remaining work

The initial capture observer recorded 493.995 seconds, maximum sampled process-family RSS of 380,747,776 bytes and maximum sampled net owned growth of 428,871,680 bytes. The supplement recorded 4.312 seconds over four samples, 160,415,744 bytes maximum sampled RSS and 3,203,072 bytes maximum sampled net growth. Both closed without a stop or surviving owned process. Shared environments and immutable inputs lie outside the owned-growth totals. These samples establish neither true peaks, total writes nor production-scale performance; the supplemental index and handoff were written after monitoring ended.

This is a qualified local wheel and native executable on the recorded platform. A new portable SDK2 archive, relocated installation and refreshed distribution inventory have not been accepted. The [dev2 portable archive](#010-dev2-november-6) retains its original scope, including its recorded software-bill-of-materials limitation. Additional platforms, actual-provider access, full Congress/SpicyRegs acceptance, large-candidate quality and external publisher activation remain separate work. No hosted deployment or publication is claimed.

## SDK3, 0.1.0.dev6+integrated.3

Version `0.1.0.dev6+integrated.3` passes all **266 required case/profile checks**, covering **249 distinct cases and 13 supported profiles**. One fresh installed run passed **703 tests with zero failures, errors or skips**. Separate offline-core API, CLI, lock creation and locked checks also passed. The connected commerce workflow includes ODPS/ODCS definitions, staged inputs, SQL, saved Substrait, exact-output quality checks, DCAT, OpenLineage and a catalog-bound reader.

| Identity | Exact value |
| --- | --- |
| DDK source | `cc9c44297fb78a6b061951462cd42541e98182bf` |
| Wheel version | `0.1.0.dev6+integrated.3` |
| Wheel SHA-256 | `bd3218fb8c95e54fbbb54711ba2913fc1a5ac27ca3473757065da7d1858f4486` |
| DocSpec implementation | `255c18489d224d095d4bd1d1edbdef5f5538bb3e` |
| DocSpec executable SHA-256 | `e2ed264617b878248b11436f061e73e748dfab9347c9ef9dd3e0b8a55565baa9` |
| Installed test platform | macOS arm64, Python 3.12.13 |
| Qualification report SHA-256 | `cc87f4f5f6b050faba37a0c7e960f045e0f29df0faaafd541de27bcead40e755` |

Two independent builds produced identical [wheel bytes](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-03/build-01/wheel-a/data_design_kit-0.1.0.dev6+integrated.3-py3-none-any.whl), sealed as mode `0444` before installation. The [build handoff](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-03/build-01/handoff.json) records 176 frozen source files, 112 staged package members, 117 installed non-RECORD wheel members, and unchanged core/full dependency versions. No native rebuild or dependency upgrade accompanies SDK3.

### SDK3: What changed

Applications with a process supervisor can use `DocSpecAdapter(..., new_process_group=False)` to keep structured commands and buffered native reads in their supervisor's process group. Standalone behavior stays enabled by default. The supervisor owns group-wide termination; an SDK timeout stops and reaps the direct child. Original operation identities and uncertain execution outcomes remain available for reconciliation through DocSpec.

Nine actual POSIX process probes cover host TERM/KILL, SDK timeout cleanup and an explicit read override. They passed from source and in this installed capture. These probes use harmless stand-ins; actual native execution has separate cases in the same capture. They do not establish cancellation or rollback of durable work. [Process behavior and limits](../runtime-integration.md#host-process-ownership).

### SDK3: Evidence and supported profiles

The [installed handoff](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-complete-release-01/run-01/handoff.json), [qualification report](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-complete-release-01/run-01/release-qualification.ddk.json) and [execution evidence](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-complete-release-01/run-01/release-evidence.json) bind all results to the recorded source, installation and tools. The fresh nested native read completed before retained-version inspection. Both used the exact runtime and owned fixture namespace. All 703 outcomes came from SDK3; the [SDK2 result](#sdk2-010dev6integrated2), including its original skipped outcomes and later supplement, remains unchanged.

Supported profiles are:

- `core`, `impact`, `catalog`, `catalog.dcat`, `lineage.openlineage`;
- `files.frictionless`, `ingest.dlt`, `odcs-cli`, `test.fixtures`;
- `plan.datafusion`, `plan.docspec-sql`, `execute.docspec-job`, `runtime.docspec-managed`.

The release claim sets `firstProductRelease` to `true`. Five generated [adapter manifests](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-complete-release-01/run-01/adapters) qualify together with their admitted evidence. Source declarations remain `experimental-unverified`; missing or changed evidence cannot establish support. The 12 recorded RDFLib deprecation warnings remain visible.

Both [independent terminal reviews](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-complete-release-01/run-01/terminal-review.json) passed. They reconstructed the required case set, checked exact source and installation identities, traced the connected workflow and reconciled the resource samples. A fresh targeted census found none of the 113 previously observed owned process identities.

The unchanged native executable separately passed [1,011 Rust and 31 Dagster tests](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-retained-job/full-gate-s3-source-final-01-closeout.json), retaining 17 explicitly ignored Rust cases. Synthetic S3 recovery and the installed SDK2 same-candidate replay retain their separate [source recovery evidence](verification-2026-11.md#november-7-2026-installed-snapshot-source-and-native-replay). Native tests, installed profile qualification and application acceptance establish distinct claims.

### SDK3: Use the retained installation

The [full installation](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-03/build-01/env-full/bin/python) contains the qualified wheel. Keep generated files outside the repository:

```sh
DDK_PY='/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-03/build-01/env-full/bin/python'
"$DDK_PY" -m ddk check '/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/integrated-successor-package-03/build-01/frozen-source/examples/commerce/project.ddk.json' --format json
```

DocSpec execution requires the [exact executable](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-producer-prerequisite/runtime/docspec-managed-snapshot-s3-source-native-05) through `--docspec` and explicit `--limits`. Native intake and quality use the separately retained environment through `--tool-python`. The [capture controls](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-complete-release-01/plan.json) identify the tools, dependency versions, SQL-only negative control and pinned ODCS resolver.

For another environment, install the wheel through its SHA-256-qualified file URL, preserve the required dependency versions and retain the installer's ordinary identity records. `catalog` imposes no Arrow version. `native-metadata` selects PyArrow `26.0.1` and BLAKE3 `1.0.11`. An application's different dependency tuple needs its own checks.

### SDK3: Portable package

The [SDK3 archive](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-portable-release-05/run-01/archive/portable-ddk-0.1.0.dev6+integrated.3-macos-arm64.tar.gz) contains 357,647,958 bytes. Its SHA-256 is `d36b82c68e4d9cb9b0288dead20e7e344cc0016504023dcf4e940204bf1db31b`. The [portable result](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-portable-release-05/run-01/result.json) and [closeout](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-portable-release-05/run-01/closeout.json) record passing archive, installation, relocation and connected-workflow checks.

All 11,317 regular archive files passed extraction verification. The expanded bundle contains the exact SDK3 wheel, both recorded native binaries and source commits, dependency locks, software inventories and original qualification records. It preserves the original 11,278-entry evidence index, copies its 11,276 regular files, and records exactly two omitted adversarial test-fixture links in a checksum-covered disposition. Both ordinary target files remain included. The archive contains no links.

Use Python 3.12.13 on macOS arm64. Follow the [bundled instructions](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-portable-release-05/run-01/extracted/portable-ddk-0.1.0.dev6+integrated.3/README.md) with the [separate verified wheelhouse](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/material-prepare-01/run-01/wheelhouse) and a trusted pip 24.3.1 runner. The wheelhouse contains 93 original archives; the exact BLAKE3 arm64 wheel is included in the bundle. The core, full and native profiles install into separate fresh environments. A Python interpreter and pip runner are prerequisites, not bundled runtimes.

Fresh installations matched the pinned 7 core, 16 full and 91 native distribution versions; the first two counts include DDK. Both DDK installations matched all 117 wheel members. Core API/CLI and ordinary lock checks passed. Evidence relocation reproduced the original qualification report and five adapter manifests with zero original-evidence file opens under the Python audit hook. Four fresh commerce cases then passed with the extracted native binary and new installations, with no failures, errors or skips. Installation identities remained unchanged before and after those cases. These checks retain the original 703-test result without rerunning it.

Current core/full Python inventories and the 533-component full DocSpec inventory passed CycloneDX schema validation. The native inventory covers the selected macOS arm64 normal/build dependency graph and exact full executable. The separate SQL-only executable retains its earlier source and dependency tree; its feature-specific software bill of materials remains `not_run`. [Distribution verification and preserved earlier attempts](verification-2026-11.md#november-7-2026-sdk3-portable-acceptance).

### SDK3: Measurements and remaining work

The [observer](/Users/mikewolfd/Work/artifacts/ddk-replacements-20261106/native-package-successor/sdk3-complete-release-01/run-01/observer.json) recorded 492.977 seconds over 446 samples, maximum sampled family RSS of 365,412,352 bytes and maximum sampled net owned growth of 429,858,816 bytes. It recorded no stop, error or surviving owned process. The growth includes the fixture's executable copy and excludes shared installations and immutable inputs. These samples establish neither true peaks, total writes nor production-scale performance. The 11,278-file index and handoff were written after monitoring ended.

The portable run separately took 73.518 seconds over 14 samples, with 362,790,912 bytes maximum sampled family RSS and 3,347,308,544 bytes maximum sampled net growth. Final observed allocation was 3,347,623,936 bytes before the closing record was written. Cleanup reported no surviving owned process. These observations establish neither true peaks nor total writes; retained prior attempts and wheel material remain outside that run's growth measure.

The [dev2 portable archive](#010-dev2-november-6) retains its original scope and recorded software-bill-of-materials limitation. Congress's [original eight-table source proof](verification-2026-11.md#november-7-2026-congress-retained-source-proof) separately passed against its retained S3 archive snapshots. Other provider workloads, complete Congress/SpicyRegs acceptance, large-candidate quality, additional platforms, the SQL-only feature-specific inventory and external publication remain separate work. The local DDK release does not depend on either application replacement.

## SDK3 status notes

Moved from the implementation status page. They describe the SDK3 packages above.

### SDK3 status: Historical SDK3 qualification

**November 7, 2026.** The integrated SDK3 package passed complete local installed profile qualification: 266 required case/profile checks across 249 distinct cases and 13 supported profiles, and 703 tests with zero failures, errors or skips. Earlier SDK2 skips and supplemental results remain unchanged. [Package identities, evidence and use](#sdk3-010dev6integrated3).

The connected workflow passes ODPS/ODCS resolution, file staging, SQL and saved Substrait execution, exact-output quality checks, DCAT/OpenLineage generation and a catalog-bound read. Five generated adapter manifests match the exact captured support declarations. The offline core remains separately installed and checked. The [portable SDK3 package](#sdk3-portable-package) also passes fresh installations, evidence relocation and four fresh workflow cases on macOS arm64. Its copied 703-test qualification remains distinct from these new distribution checks; the dev2 archive retains its earlier scope.

### SDK3 status: Historical SDK3 successor and application evidence

SDK3, from source `cc9c44297fb78a6b061951462cd42541e98182bf`, combines captured catalog queries, recursive native types, public release membership, retained jobs, native input custody, producer proof/model prerequisites and publication-intent recovery. It adds optional host-owned process groups, covered by nine installed POSIX stand-in probes. The unchanged DocSpec implementation `255c18489d224d095d4bd1d1edbdef5f5538bb3e` passed 1,011 Rust and 31 Dagster tests; 17 ignored Rust cases remain explicit. Both installed and native results retain their exact source and dependency identities. [Complete local qualification](verification-2026-11.md#november-7-2026-sdk3-complete-installed-qualification).

The optional `managed_job(..., snapshot_source=path)` forwards a private source configuration to DocSpec. Native code owns credentials, source reads and custody. A synthetic S3 provider exercises first reading, recovery after an input-read failure and offline acceptance; two installed SDK2 calls recover the same accepted candidate after the provider stops. This is separate evidence from access to an actual provider. [Source and replay evidence](verification-2026-11.md#november-7-2026-installed-snapshot-source-and-native-replay).

The qualified native paths preserve original operation and version identities across lost responses and cold recovery. Accepted proof-to-model bindings preserve source order, field identities, exact custody and required acceptance. A verified empty proof can produce an evidence catalog without claiming output data. Publication-intent recovery preserves the saved decision and audit; an external publisher still owns activation and destination-specific checks.

Congress installed SDK3 and passed seven retained-proof metadata checks plus five application factory/source checks. Its other 131 installed dependency versions stayed unchanged. Native producer adoption and the original eight-table provider proof then passed; the earlier capacity refusal and separate credential preflight failure remain retained. All nine required proof counters are zero. This verifies the selected retained archive snapshots; fresh official-source checks and the complete model/reader journey remain open. [Congress source proof](verification-2026-11.md#november-7-2026-congress-retained-source-proof). SpicyRegs retains SDK2 and passed four local imports, complete typed readback of 1,772 rows, native proof/model acceptance, cold model recovery and paired catalog checks bound to all four accepted output versions. Native acceptance covers the required counters; the original application policy separately validates the actual files. These are scoped [application results](verification-2026-11.md#november-7-2026-application-catalog-and-adoption-continuation). Installed readers, complete application acceptance and publication remain separate work.

Congress's selected recovery policy requires verified recovered originals and continued official-source checks. Historical recovery evidence and each actual source-check time must remain distinct; missing observations remain unknown.

Congress's retained-rules fix passed all 18 focused metadata cases and is committed as `3a7657a870ca945df88397ed89b3ea413c72532a`. It preserves the original rules bytes used by the adopted definition. SpicyRegs's corrected application package passes build, isolated installation, identity verification, lint and type checking. These [latest application checks](verification-2026-11.md#november-7-2026-application-and-viewer-follow-up) leave the complete Congress model and both applications' full reader journeys open.

The separate React/Astro viewer reads maintained catalog and receipt interfaces and displays processing acceptance separately from producer evidence and publisher selection. Its latest display correction passed six unit cases, type checking, build and desktop/mobile browser checks. Its retained local metadata/browser checks do not establish current source availability or production publication. [Latest viewer evidence](verification-2026-11.md#november-7-2026-application-and-viewer-follow-up).

Separate greybeard and ETL reviewers cover this runtime, the viewer and both applications. The [verification record](../verification.md) preserves earlier source-only checks, failed or interrupted captures and older package results under their original identities. No historical result has been restamped as SDK3 evidence.

### SDK3 status: Working paths

This table summarizes the recorded SDK3 qualification. Its native versions and limits are historical; the current state and later qualification are described above.

| Capability | What is implemented | Evidence boundary |
| --- | --- | --- |
| Offline checker | Strict JSON, local definitions, interfaces, dataset checks, graphs, policies, locks, and directional impact | Imports no native engines and reads no production rows |
| Catalog | ODPS and ODCS resolution, scoped relationships, native receipts, DCAT 3, OpenLineage, exact-version queries, and atomic refresh | A binding is separate from observed physical input consumption |
| Bounded execution | Schema-only SQL preparation, saved Substrait production and consumption, and identified Parquet outputs | DataFusion 53.1.0 through the isolated DocSpec build; standalone standard validity remains unknown |
| Quality | Pinned Data Contract CLI lint, version comparison, and actual native checks | Explicit resolved rules, required outcomes, source identities, and restricted data access |
| Intake and staging | Frictionless CSV validation and flat dlt filesystem/Parquet staging | Exact completed native load inventory; nested staging is unavailable |
| Managed operation | Local typed Build and based Update; retained local-file jobs with multiple outputs; local native snapshot custody; protected candidate access, native quality acceptance, guarded selection and same-ID reconciliation | SDK3 qualifies the exercised local paths with the exact current native executable. Actual-provider inputs, production scale and application publication require separate evidence |

The commerce workflow validates and stages the CSV inputs, executes SQL and the saved Substrait bytes, compares the exact exported files with independently authored expected rows, checks quality, generates discovery and lineage, and runs a catalog-bound query against the checked saved-plan output. Changing a shared quality definition identifies the affected consumer and its requalification requirements. The independent nested fixture exercises scoped identities and relationship paths. Native managed tests use a separate retained candidate.

The [SDK3 guide](#sdk3-010dev6integrated3) binds its installed claims to source `cc9c442`, wheel `bd3218fb…` and native executable `e2ed2646…`. The [SDK2 guide](#sdk2-010dev6integrated2) and [dev5 guide](#010-dev5-catalog-and-managed-update) retain their earlier source and runtime tuples. Documentation updates do not rebuild these packages or expand their recorded tests.

### SDK3 status: Measured behavior and limits

On the dev5 small commerce fixture, three repetitions produced median times of 53 ms for core checking, 99 ms for impact analysis and 112 ms for metadata refresh. Peak process memory was 52.8 MiB. Instrumented metadata refresh opened zero data payloads. These measurements apply to macOS 26.6 arm64 and Python 3.12.13; the larger synthetic-library performance targets remain unmeasured.

File intake and fixture bindings remain bounded to flat scalar staging and one exact Parquet file per fixture input. Bounded SQL components expose one output; retained native jobs support multiple named outputs. Managed Build, based source-only Update, input reuse and producer prerequisites retain their explicit tested scope. Unsupported required mappings, missing checks, and unavailable adapters prevent a passing result. Extra Substrait consumers and independent standalone validation remain separate optional profiles. Public OpenLineage disclosure is unavailable in the initial adapter.

Recorded tests establish the named cases on their exact source and dependency tuple. Remote evaluator authentication, arbitrary managed operations, and organization-wide consumer discovery remain unqualified. The `0.1.0.dev7` handoff added a separate software bill of materials for the SQL-only native executable. Application release acceptance is recorded in [ddk-x3uy](../../.tickets/ddk-x3uy.md) and [ddk-8ror](../../.tickets/ddk-8ror.md), and live bridge parity in [ddk-7kgq](../../.tickets/ddk-7kgq.md). Retirement of the legacy pipelines is not recorded here.

## 0.1.0.dev7 operator guide

**Surface Version: `0.1.0.dev7`**  
**Date: November 14, 2026**

This guide provides instructions for installing, configuring, verifying, and operating the Data Design Kit (DDK) greenfield surface across standalone, host-connected, viewer-integrated, and portable air-gapped environments outside the source repository.


### dev7: 1. Architecture and Supported Surface

The DDK greenfield release (`0.1.0.dev7`) provides an offline-first, evidence-bound catalog system with native DataFusion/Arrow execution through DocSpec. Key architectural capabilities include:

- **Shared CAS Publication (`ddk.publication` & `docspec remote-publication`)**: Content-addressed storage (CAS) publication engine ensuring deterministic payload addressing and immutable release bundles.
- **Stage 1 External Lake Overlay (`ADR-016`)**: Native discovery and observation of external Parquet partitions (`ddk managed observe`, `docspec inspect-external`) without mandatory ingestion copies.
- **Publisher Navigation & Row Actions**: First-class row-level actions for publisher records (e.g., Congress & Clerk hearings, SpicyGov dockets and rules).
- **Transparency Disclosures**: Structured disclosure of source-level coverage gaps (`urn:ddk:source-gaps`) and data availability boundaries (`urn:ddk:availability`).
- **Portable Native Discovery (`DDK_DOCSPEC_BINARY`)**: Dynamic discovery of compiled DocSpec runtimes across standard cache roots, environment overrides, and system paths.


### dev7: 2. Release Distribution Channels and Verification

DDK artifacts are distributed through an owner-controlled staged release channel containing wheels, source distributions, portable archives, native binaries, dependency locks, and CycloneDX 1.6 Software Bills of Materials (SBOMs).

#### dev7: Release Channel Layout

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

#### dev7: Channel Integrity Verification

Every artifact in the release channel is recorded with its SHA-256 digest in `SHA256SUMS` and `RELEASE_MANIFEST.json`. Verify the channel bit-for-bit:

```bash
cd path/to/release
shasum -a 256 -c SHA256SUMS
```

All 23 items must output `OK`.


### dev7: 3. Installation from Release Channel

#### dev7: Core Installation (Minimal Footprint)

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

#### dev7: Full-Native Installation (Catalog and Native Toolchains)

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


### dev7: 4. Standalone Portable Bundle Operation

The portable archive `portable-ddk-0.1.0.dev7-macos-arm64.tar.gz` (163,997,058 bytes, SHA-256 `c9a55d6ea9973600646ea3121506a92fdde62f29b2b7b37f26347f261d501134`) allows an operator to extract, install, and execute a fully connected native workflow on an isolated machine with **zero developer paths** and **zero network connectivity**.

#### dev7: Extraction and Member Verification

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

#### dev7: Running Connected Workflows from Portable Bundle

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


### dev7: 5. Runtime Discovery and Native Capabilities

DDK uses compiled DocSpec native binaries (`docspec`) for query planning, Substrait translation, and physical table execution.

#### dev7: Pinned Unified Runtime (`remote,substrait`)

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

#### dev7: SQL-Only Negative-Control Runtime (`remote`)

For testing defensive degradation, an explicit SQL-only runtime is maintained:
- **Capabilities**: `remote` (SQL execution only; Substrait disabled)
- **Behavior**: Deterministically refuses Substrait plans with `DOCSPEC-FORMAT-UNAVAILABLE` while executing standard SQL queries.
- **Usage**: Verify that workloads requiring Substrait fail gracefully with typed diagnostics instead of silent corruption.


### dev7: 6. Publisher Operator Workflows

#### dev7: A. Commerce Reference Workflow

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

#### dev7: B. SpicyGov Publisher Workflow

SpicyGov operates over large-scale federal regulatory dockets and public comments:
- **Flat Parquet Overlay (`ADR-016`)**: Direct query access over partitioned rulemaking datasets without intermediate warehouse ingestion.
- **Publisher Row Actions**: From a docket record, navigate directly to related public comments or original agency rule text via configured follow-up actions.
- **Session Task Retention**: The viewer workspace preserves up to six recent task views (draft queries, returned records, pagination state) in active memory with safe undo/redo.

#### dev7: C. SpicyCongress Publisher Workflow

SpicyCongress provides legislative and hearing analysis:
- **Multi-Table Evidence**: Bridges committee metadata, witness testimonies, and member roll-call ballots.
- **Clerk & Committee Actions**: Direct navigation across hearing sessions and legislative transcripts.
- **Disclosures**: Uses `urn:ddk:source-gaps` to declare unrecorded witness statements and `urn:ddk:availability` to specify temporal document coverage.


### dev7: 7. Shared Viewer Serving Configuration

The Astro/React shared viewer (`viewer/`) serves interactive catalog exploration and Query Lab capabilities.

#### dev7: Prerequisites
- Node.js `>= 22.23.4` (or `v26.x`)
- Built server package (`npm run build`)

#### dev7: Starting Preview Servers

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

#### dev7: Verification Endpoints
- Catalogs manifest: `GET http://127.0.0.1:4321/api/catalogs`
- MCP tool discovery: `GET http://127.0.0.1:4321/api/mcp`
- Health check: `GET http://127.0.0.1:4321/healthz`

## 0.1.0.dev7 publishing runbook

**Version: 0.1.0.dev7**  
**Audience: Product & Release Owners**  
**Target Release Tag: 0.1.0.dev7**  
**Built Git Commit: bace42a**


### dev7 publishing: 1. Overview and Scope

This runbook defines the owner-controlled procedures for publishing qualified Data Design Kit (DDK) artifacts to distribution channels (PyPI, npmjs, object storage mirrors). It enforces the strict separation of concerns established under the DDK architecture:

1. **Package Publication (`staged_verified_local_channel`)**: Distribution of framework packages (wheels, source archives, standalone viewer distributions, portable bundles, CycloneDX SBOMs, and dependency locks).
2. **Application Publication (`separate_application_authority`)**: Each consumer application (SpicyGov, Congressional Tech) retains independent release authority, lifecycle, and commit pins. Framework qualification does not mutate or trigger downstream application releases.
3. **Hosted Service Deployment (`not_deployed`)**: Zero live cloud services or hosted endpoints are deployed as part of framework packaging. Live cloud deployments require separate infrastructure orchestration and credentials.


### dev7 publishing: 2. Canonical Package and Executable Naming

| Asset Class | Distribution Name | Version | Entry Points / Executables | File / Integrity |
|---|---|---|---|---|
| **Python Package** | `data-design-kit` | `0.1.0.dev7` | `ddk` (`ddk.cli:main`) | `data_design_kit-0.1.0.dev7-py3-none-any.whl`<br>`data_design_kit-0.1.0.dev7.tar.gz` |
| **Viewer Distribution** | `ddk-viewer` | `0.1.0` | Node.js Astro SSR (`entry.mjs`) | `sha512-ohwZLGMnBCJxBAEzNFmsC31X9DErBOZbO/Q7VVUVnLkl+C/XsH7QRouN4Dai0EIsa84Ev3QppKMbi1ciYIiQYw==` |
| **Unified Native Engine** | `docspec` | `0.1.0` | `docspec` (features: `remote,substrait`) | Darwin arm64 SHA-256: `b7db534f6e2b73afff6c066e3c133cdb212e71f889c76da9e2ee6afa7365bcc2` |
| **SQL-Only Native Engine** | `docspec-sql-only` | `0.1.0` | `docspec-sql-only` (features: `remote`) | Darwin arm64 SHA-256: `9d67ac2201efd04edebce04a9be697efd7a76077562b4d16129b89c8ca9b81b5` |
| **Portable Archive** | `portable-ddk` | `0.1.0.dev7` | Self-contained offline distribution | `portable-ddk-0.1.0.dev7-macos-arm64.tar.gz` (163,997,058 bytes)<br>SHA-256: `c9a55d6ea9973600646ea3121506a92fdde62f29b2b7b37f26347f261d501134` |


### dev7 publishing: 3. Staged Release Channel Layout and Pre-Flight Checks

Before initiating any remote upload, verify the local staged release channel:

```bash
# Navigate to release directory
cd path/to/release

# 1. Verify bit-for-bit checksums for all 23 release channel assets
shasum -a 256 -c SHA256SUMS

# 2. Inspect the Release Manifest
cat RELEASE_MANIFEST.json

# 3. Confirm Twine packaging metadata check
twine check channel/data_design_kit-0.1.0.dev7-py3-none-any.whl channel/data_design_kit-0.1.0.dev7.tar.gz

# 4. Confirm clean-room consumer installation
cat consumer-install-verification.json
```

All checksums must output `OK`, twine check must report `PASSED`, and the consumer install report must show `"decision": "passed"`.


### dev7 publishing: 4. Owner Publishing Procedures

#### dev7 publishing: Step 4.1: PyPI Publishing (Python Core Package)

**Prerequisites:**
- Authorized PyPI maintainer credentials or scoped API token (`PYPI_API_TOKEN`).
- Environment variable `TWINE_USERNAME=__token__` and `TWINE_PASSWORD=<token>`.

**Execution:**
```bash
# Optional TestPyPI dry-run
twine upload --repository testpypi \
  channel/data_design_kit-0.1.0.dev7-py3-none-any.whl \
  channel/data_design_kit-0.1.0.dev7.tar.gz

# Production PyPI Upload
twine upload \
  channel/data_design_kit-0.1.0.dev7-py3-none-any.whl \
  channel/data_design_kit-0.1.0.dev7.tar.gz
```

#### dev7 publishing: Step 4.2: npmjs Publishing (Generic Astro Viewer)

**Prerequisites:**
- Authorized npm maintainer access to `@ddk` or `ddk-viewer` package scope.
- 2FA / WebAuthn token authentication (`npm login`).

**Execution:**
```bash
# Pre-flight pack dry run
cd path/to/viewer-stage/main
npm pack --dry-run

# Publish with provenance
npm publish --access public --provenance
```

#### dev7 publishing: Step 4.3: Binary / Portable Bundle S3 / R2 Mirroring

**Prerequisites:**
- AWS S3 or Cloudflare R2 bucket credentials with write access (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`).
- Destination bucket (e.g., `s3://releases.datadesignkit.org/0.1.0.dev7/`).

**Execution:**
```bash
# Sync channel assets to mirror
aws s3 sync channel/ s3://releases.datadesignkit.org/0.1.0.dev7/ \
  --exclude "*" \
  --include "*.tar.gz" \
  --include "*.whl" \
  --include "*.json" \
  --include "*.txt" \
  --include "SHA256SUMS" \
  --no-progress

# Verify remote digests match local SHA256SUMS
curl -s https://releases.datadesignkit.org/0.1.0.dev7/SHA256SUMS | shasum -a 256 -c
```


### dev7 publishing: 5. Separation of Outcomes Policy

DDK explicitly enforces a three-way outcome separation in `DESTINATION_AND_NAMING.json`:

1. **Package Publication Independence**: Packaging and publishing DDK wheels and runtimes provides tools to application authors; it does not constitute an application upgrade.
2. **Application Authority**: Applications such as SpicyGov (`spicygov`) and Congress (`congressional-tech`) qualify against specific DDK releases through their own acceptance suites and pin their required versions in their own repository locks. Upgrades are initiated, accepted, and deployed exclusively under application repository authority.
3. **Hosted Service Decoupling**: Framework distribution does not launch or alter cloud services. Cloud endpoints (APIs, web frontends, MCP sidecars) must be provisioned through explicit infrastructure pipelines with appropriate environment isolation.
