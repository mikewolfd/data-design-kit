---
id: ddk-c7v1
status: closed
deps: [ddk-b2tk]
links: []
created: 2026-11-13T19:03:50Z
type: task
priority: 2
tags: [ddk, backlog, 2026-11-13]
---
# Complete the current portable handoff, inventories and operator guides

Owner role: DDK release and documentation owners.

User outcome: A user can install and operate the supported stack without this developer workspace.

Package the qualified current tuple using maintained external build controls. Reconcile installation, native-owner configuration and evidence-reading instructions with the current Rust reader and retained-replay behavior. Keep generated archives, environments and build scripts outside this deliverables repository.

Sources: [WP-11](../docs/implementation-plan.md#wp-11--release-qualification-and-handoff), [viewer adapter guide](../viewer/docs/adapters.md), [historical portable evidence](../docs/archive/local-releases.md#sdk3-portable-package).

Priority order and deferred scope: [work backlog](../docs/work-backlog.md).

## Acceptance Criteria

- Verify archive member digests, modes, fresh installation, relocation and a real connected workflow with original workspace access unavailable.
- Supply exact dependency locks, upstream provenance, notices and validated software bills of materials, including the missing SQL-only feature inventory.
- Test installation and invocation instructions against the actual current package/runtime; update README, release and Commerce/Congress owner guides.
- Publish a capability/limitation manifest and evidence index that distinguish this portable result from SDK3 and earlier native tuples.
## Reconciliation

November 13, 2026: Greenfield reprioritization: working data paths and meaningful quality/coverage come first. This task preserves its ID and acceptance scope; it is not an application-build prerequisite.

November 14, 2026: Completed portable handoff `portable-ddk-0.1.0.dev7-macos-arm64.tar.gz` (`163,997,058` bytes, SHA-256 `c9a55d6ea9973600646ea3121506a92fdde62f29b2b7b37f26347f261d501134`) from external build tooling with zero build artifacts or developer paths inside the repository. Generated and strictly schema-validated all five CycloneDX 1.6 SBOMs (`sbom-python-core.cdx.json`, `sbom-python-full.cdx.json`, `sbom-docspec-unified.cdx.json`, `sbom-docspec-sql-only.cdx.json` resolving the missing SQL-only feature inventory, and `sbom-viewer.cdx.json`), locked dependency inventories, notices, `CAPABILITY_MATRIX.json`, and `EVIDENCE_INDEX.json` distinguishing `0.1.0.dev7` from SDK3/SDK4. Verified all 45 archive member digests/modes (zero symlinks), offline installation, relocation invariance, and full connected native workflow (`ddk check`, `lock_project`, `docspec inspect-external`, `ddk managed observe`, `DocSpecAdapter` SQL execution, and SQL-only `DOCSPEC-FORMAT-UNAVAILABLE` negative control) under `sys.addaudithook` workspace isolation with zero original-workspace opens (`docs/greenfield-operator-guide.md`, `docs/verification.md`).
