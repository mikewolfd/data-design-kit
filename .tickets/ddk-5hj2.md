---
id: ddk-5hj2
status: open
deps: [ddk-kqw7]
links: []
created: 2026-12-04T20:50:32Z
type: task
priority: 3
assignee: mikewolfd
tags: [civic-evidence, mcp]
---
# Connect a delegation request to an agency award with separate source citations

Use Iowa to demonstrate a DDK question spanning Congressional Tech's correspondence and SpicyGov's agency award announcements. The upstream source tickets are ct-p69k and ss-x6ga. Use ddk-kqw7 for reopenable records. Add facility evidence when ss-omvh supplies it. See proposal 18 in /Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/PROPOSALS.md.

## Acceptance Criteria

From an ordinary question, display the signed request with its signers and dates and the matching CMS award with its amount, program, jurisdiction and funding round. Reopen both owners' sources. Surface ambiguous matches and distinguish chronology from causation. A later state implementation record must have its own citation.

Use the USAspending award key for federal transactions and reported subawards and the agency source for the separately dated selection. Cite the owner of the signed request. Reopen both original records from the question; if the funding round or agency identity remains ambiguous, label it. DDK can route to the published evidence without copying a transaction or agency announcement table.

[USAspending comparison](/Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/AWARD-SOURCE-DECISIONS.md)

Before directing a historical Iowa award question to the shared table, check its selected agency and years. The hosted Denali financial release and the recipient rankings have distinct coverage. Expose the direct federal award and the decision citation where the local release lacks the award. [Verification evidence](/Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/SPICYREGS-USA-SPENDING.md)

## Notes

**2026-12-04T20:58:08Z**

Use Iowa FAIN RHTCMS332065 as the award-side identity for the delegation request. Keep federal and state stages and publisher amounts independently citable. Kentucky’s original federal notice and Minnesota’s subrecipient lists provide alternate checks. [Follow-up source inventory](/Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/evidence/funding-followup-sources.md).

**2026-12-07T15:17:43Z**

Live validation 2026-12-07: Dependency ddk-kqw7 is closed and live-verified on https://ddk.spicygov.ai (catalog_row_action inspect_row returns singular Parquet rows), and spicygov:usaspending-awards now clearly discloses its FY2025 Denali Commission (agency 513) pilot scope in UI and MCP discovery. Remaining blocker is strictly upstream source data: Congressional Tech currently publishes 0 delegation-letter/correspondence tables (ct-p69k) and SpicyGov publishes no CMS/FHWA award-selection announcement table (ss-x6ga).
