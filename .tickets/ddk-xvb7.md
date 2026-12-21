---
id: ddk-xvb7
status: open
deps: []
links: [ddk-xf2t, ddk-7j8q, ddk-4wct, ddk-27mc, ddk-ccmp]
created: 2026-12-20T00:14:30Z
type: task
priority: 3
assignee: mikewolfd
tags: [federation, performance]
---
# Skip unchanged links when refreshing the federation

When any member changes, the refresh re-reads the key columns of every link: 78 MB today, 250 MB with the CourtListener links. Files at content-addressed URLs with unchanged pins cannot have changed.

## Design

The prior graph is already loaded. Reuse a link's recorded result when the link, both endpoints' file pins and the check version are identical, and say so in checks.json. Live files are always read again.

## Acceptance Criteria

A refresh with one changed member reads only the links that touch it. A changed pin, link or check version re-reads. The receipt shows which results were reused.


## Notes

**2026-12-21T02:26:00Z**

Steal audit of ddk-ccmp found a dead live_external guard at src/ddk/federation_refresh.py:397: it checks n.get('access') == 'live_external' instead of n.get('sourceMode') == 'live_external' ('access' appears nowhere else in src/ddk/). Consequently has_live_external is always False, and a deriveJoins=True refresh will skip re-probing previously zero-overlap derived edges even when live_external Parquet bytes change. Fix line 397 to check n.get('sourceMode') == 'live_external' with a regression test before enabling deriveJoins=True on SpicyGov (ss-nsmn).

**2026-12-21T03:00:48Z**

Fixed dead live_external check in src/ddk/federation_refresh.py:397 (sourceMode == 'live_external' instead of 'access') with deriveJoins=True byte-update regression test in mikewolfd/data-design-kit (f04ae6f, blind review APPROVE). Remaining scope on ddk-xvb7: skip probing unchanged hand-written/federation links when source pins/bytes are unchanged.
