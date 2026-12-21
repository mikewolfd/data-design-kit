---
id: ddk-4wct
status: closed
deps: []
links: [ddk-xf2t, ddk-xvb7, ddk-7j8q, ddk-27mc, ddk-ccmp]
created: 2026-12-20T00:14:30Z
type: task
priority: 2
assignee: mikewolfd
tags: [viewer, federation, performance, ci]
---
# Run the large-table lookup survey on the live viewer on a schedule

Nobody noticed that 17 of 66 link lookups on large SpicyGov tables failed on the live viewer until a one-off survey on 2026-12-19. A small scheduled check would show a reader-facing failure the day it starts.

## Design

Take every key that links use on SpicyGov tables of 64 MB or more from the live catalog, not a fixed list. For each, look up one absent ID (worst case for a scan) and one real ID with many matches (worst case for an index: absent IDs took at most 1.1 s in the combined test, repeated real ones up to 5.4 s) through POST /api/read, one at a time. Record status, seconds and whether readEvidence says key-index or scan. Keep it read-only and small.

## Acceptance Criteria

Fails when any lookup is not ok, takes over 8 seconds, returns the wrong number of rows for the real ID, or scans although the catalog names an index for its key. Until ss-901x ships, its three keys (opinions by author, parentheticals by described opinion, lobbying filings by registrant) are reported but do not fail the check: one took 10.5 s in the combined test. Reports the key. Runs daily after the catalog publishes.


## Notes

**2026-12-21T17:53:44Z**

[SpicyGov data #493](https://github.com/mikewolfd/spicy-regs/pull/493) integrated the read-only survey with the daily catalog bridge after publication and federation refresh. The caller passes the full published release ID. The survey checks the viewer selection, discovers local and cross-catalog keys from the current release, and compares serial requests with DuckDB counts from the selected source columns. Only unchanged inputs reuse samples. Each lookup still runs live. A failed check names the key, fails the job and preserves the report. All four newly indexed keys are enforced.

Two manual runs on main verified the hosted job against b65bb655b20a08c73c2de8fd. The [cold run](https://github.com/mikewolfd/spicy-regs/actions/runs/50860062484) completed in 11 minutes 3 seconds and the [cached run](https://github.com/mikewolfd/spicy-regs/actions/runs/50862307475) in 1 minute 56 seconds. Results matched apart from timing. Each checked 68 keys across 35 tables and passed 162 requests, including 26 final indexed pages. Of 68 real keys, 52 reached a verified final count. For 16 paged scans, the survey compared the returned page and continuation against the exact DuckDB count. The two slowest requests took 5.03 and 4.87 seconds. The next automatic daily trigger has yet to run.

**2026-12-21T19:06:13Z**

The [SpicyGov publication workflow](https://github.com/mikewolfd/spicy-regs/actions/runs/50869568886) automatically invoked the survey after a successful federation refresh. It selected the exact published release 26154975842f2c9651cf8c46c43b7b0617e27f5ec31f223ff9057b0861a73b9b and passed 162 requests across 68 keys. The bridge was dispatched manually. This verifies the automatic handoff, independent of the cron trigger. Spicy Stack ss-6xcr tracks terminal counts on bounded scans, ss-12c8 tracks incomplete inputs, and ss-pkl8 tracks fresh connection latency.
