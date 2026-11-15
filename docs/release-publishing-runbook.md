# DDK Release Publishing Runbook

**Version: 0.1.0.dev7**  
**Audience: Product & Release Owners**  
**Target Release Tag: 0.1.0.dev7**  
**Built Git Commit: bace42a**

---

## 1. Overview and Scope

This runbook defines the owner-controlled procedures for publishing qualified Data Design Kit (DDK) artifacts to distribution channels (PyPI, npmjs, object storage mirrors). It enforces the strict separation of concerns established under the DDK architecture:

1. **Package Publication (`staged_verified_local_channel`)**: Distribution of framework packages (wheels, source archives, standalone viewer distributions, portable bundles, CycloneDX SBOMs, and dependency locks).
2. **Application Publication (`separate_application_authority`)**: Each consumer application (SpicyGov, Congressional Tech) retains independent release authority, lifecycle, and commit pins. Framework qualification does not mutate or trigger downstream application releases.
3. **Hosted Service Deployment (`not_deployed`)**: Zero live cloud services or hosted endpoints are deployed as part of framework packaging. Live cloud deployments require separate infrastructure orchestration and credentials.

---

## 2. Canonical Package and Executable Naming

| Asset Class | Distribution Name | Version | Entry Points / Executables | File / Integrity |
|---|---|---|---|---|
| **Python Package** | `data-design-kit` | `0.1.0.dev7` | `ddk` (`ddk.cli:main`) | `data_design_kit-0.1.0.dev7-py3-none-any.whl`<br>`data_design_kit-0.1.0.dev7.tar.gz` |
| **Viewer Distribution** | `ddk-viewer` | `0.1.0` | Node.js Astro SSR (`entry.mjs`) | `sha512-ohwZLGMnBCJxBAEzNFmsC31X9DErBOZbO/Q7VVUVnLkl+C/XsH7QRouN4Dai0EIsa84Ev3QppKMbi1ciYIiQYw==` |
| **Unified Native Engine** | `docspec` | `0.1.0` | `docspec` (features: `remote,substrait`) | Darwin arm64 SHA-256: `b7db534f6e2b73afff6c066e3c133cdb212e71f889c76da9e2ee6afa7365bcc2` |
| **SQL-Only Native Engine** | `docspec-sql-only` | `0.1.0` | `docspec-sql-only` (features: `remote`) | Darwin arm64 SHA-256: `9d67ac2201efd04edebce04a9be697efd7a76077562b4d16129b89c8ca9b81b5` |
| **Portable Archive** | `portable-ddk` | `0.1.0.dev7` | Self-contained offline distribution | `portable-ddk-0.1.0.dev7-macos-arm64.tar.gz` (163,997,058 bytes)<br>SHA-256: `c9a55d6ea9973600646ea3121506a92fdde62f29b2b7b37f26347f261d501134` |

---

## 3. Staged Release Channel Layout and Pre-Flight Checks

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

---

## 4. Owner Publishing Procedures

### Step 4.1: PyPI Publishing (Python Core Package)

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

### Step 4.2: npmjs Publishing (Generic Astro Viewer)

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

### Step 4.3: Binary / Portable Bundle S3 / R2 Mirroring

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

---

## 5. Separation of Outcomes Policy

DDK explicitly enforces a three-way outcome separation in `DESTINATION_AND_NAMING.json`:

1. **Package Publication Independence**: Packaging and publishing DDK wheels and runtimes provides tools to application authors; it does not constitute an application upgrade.
2. **Application Authority**: Applications such as SpicyGov (`spicygov`) and Congress (`congressional-tech`) qualify against specific DDK releases through their own acceptance suites and pin their required versions in their own repository locks. Upgrades are initiated, accepted, and deployed exclusively under application repository authority.
3. **Hosted Service Decoupling**: Framework distribution does not launch or alter cloud services. Cloud endpoints (APIs, web frontends, MCP sidecars) must be provisioned through explicit infrastructure pipelines with appropriate environment isolation.
