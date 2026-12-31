---
id: vd-eyjf
status: closed
deps: []
links: []
created: 2026-12-31T08:03:02Z
type: feature
priority: 0
assignee: mikewolfd
tags: [graph, spicygov, refspec, council, p0]
---
# Wire Civic Rulemaking Graph Spine, RefSpec 1:1 CFR-Parts Bridge (Exclude E#840 Bomb), & Deploy Workflow Hardening

User value: Searching a rule like CMS-2442-F connects end-to-end across dockets, RINs, OIRA reviews/meetings, Unified Agenda, lobbying, AND RefSpec 42 CFR Parts + authorizing U.S. Code statutes without exploding graph size.
Scope: deploy/spicygov/ regulatory-agenda-items(rin), rule-targets, federal-register-cfr-references -> refspec:cfr-parts 1:1 part-grain bridge (explicitly excluding E#840 rule-targets->cfr-sections 56.40M Part x Section bomb!), house-communications, bill-committees, bill-cosponsors, lobbying-activity-lobbyists, conduitOptOut:[fec-committees], conduitNodeTables:[agency-stats], hasExtMeta:true, missing identifiers; harden deploy-row-search.yml & refresh-search-indexes.yml (ddk-query-encoder deploy, --max-file-bytes 536870912, --edge-cap 15000000, updated fast_silicon_sha).


## Notes

**2026-12-31T09:19:04Z**

Completed and verified via 2-round blind Gemini Neon review + cold confirm PASS (64 edge types, 19,591,269 measured DuckDB-verified edges at 6.63 GiB peak, EDGE_CAP=30M, E#840 & lobbyist fanout excluded, 1:1 RIN & RefSpec cfr-parts bridges wired).
