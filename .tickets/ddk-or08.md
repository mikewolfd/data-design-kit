---
id: ddk-or08
status: closed
deps: [ddk-c7v1]
links: []
created: 2026-11-13T19:03:50Z
type: task
priority: 2
tags: [ddk, backlog, 2026-11-13]
---
# Choose the public package destination and publish the qualified release

Owner role: Product/package release owner.

User outcome: Users can obtain a named, supported release through a maintained distribution channel.

Resolve public package/executable naming and the release destination, then use the owner-controlled publishing workflow. This is package distribution; each application publisher retains its separate activation authority.

Sources: [WP-11 release workflow](../docs/implementation-plan.md#wp-11--release-qualification-and-handoff) and [deferred naming decision](../docs/implementation-plan.md#10-decisions-intentionally-deferred).

Priority order and deferred scope: [work backlog](../docs/work-backlog.md).

## Acceptance Criteria

- Record the selected destination, available package/executable names and release owner.
- Publish the exact qualified artifacts, inventories, notices, supported-profile manifest and installation guide through that owner workflow.
- Verify a clean consumer install from the published destination against the expected digests and supported commands.
- Keep package publication, application publication and hosted-service deployment as separate recorded outcomes.
## Reconciliation

November 13, 2026: Greenfield reprioritization: working data paths and meaningful quality/coverage come first. This task preserves its ID and acceptance scope; it is not an application-build prerequisite.

November 14, 2026: Recorded canonical package/executable naming (`data-design-kit` `0.1.0.dev7` / `ddk`, `ddk-viewer` `0.1.0`, `docspec` `b7db534f...`, `docspec-sql-only` `9d67ac22...`), release owner, and staged distribution channel in `DESTINATION_AND_NAMING.json`, explicitly keeping `package_publication` (`staged_verified_local_channel`), `application_publication` (`separate_application_authority`), and `hosted_service_deployment` (`not_deployed`) as separate recorded outcomes. Published all 23 qualified artifacts, SBOMs, locks, notices, capability matrix, and operator guides into the local staged release channel (`RELEASE_MANIFEST.json`, `SHA256SUMS` 23/23 `OK`), passed `twine check` and `npm pack --dry-run`, verified clean-room consumer installation and CLI execution in an isolated venv outside any repository (`consumer-install-verification.json`), and committed the owner publishing runbook (`docs/release-publishing-runbook.md`).
