# Greenfield Workload Budgets: Precommitted Performance & Resource Targets

**Date:** November 14, 2026  
**Status:** Precommitted Workload Specification (`ddk-zxlb` Phase 1)  
**Target Environment:** 48 GiB Host Memory, 32 GiB Scratch/Retained Disk Budget, Apple Silicon / Modern Linux x86_64  
**Governing Intent:** **Performance first, Quality second, Transparency third**

---

## 1. Operating Environment & System Constraints

All greenfield development, native engine execution, serving adapters, and refresh pipelines operate under strict numerical budget caps. Experiments and benchmarks must verify compliance before architectural promotion or release acceptance.

### 1.1 Machine & Storage Tuple
- **Total Host Memory:** 48.0 GiB.
- **Application Process RSS Budget:** Peak aggregate RSS $\le$ **24.0 GiB** (leaving $\ge$ 24.0 GiB for OS page cache, system buffers, and runtime headroom).
- **Watchdog Execution Policy:** Jobs run under `scripts/archive_watchdog.py`:
  - `--start-available-gb`: $\ge$ **6.0 GiB** free memory before admission.
  - `--rss-gb` (Hard Kill Limit): **24.0 GiB**.
  - Minimum machine memory threshold: **4.0 GiB**.
- **Peak Disk Budget:** Total working disk $\le$ **32.0 GiB**:
  - *Scratch Space:* $\le$ **16.0 GiB** (temporary spill files, sorting buffers, build artifacts).
  - *Retained Cache / Working Set:* $\le$ **16.0 GiB** (pinned release members, local catalog artifacts).

### 1.2 Concurrency Caps
- **Interactive Point Lookups:** Max **32** concurrent requests.
- **Filtered / Ordered Paging:** Max **16** concurrent requests.
- **Whole-Table Analytical Queries:** Max **4** concurrent queries.
- **Unprepared Ad-Hoc Cross-Table SELECT:** Max **2** concurrent queries.
- **Pipeline Refresh / Build Workers:** Max **1** active writer per catalog release.

---

## 2. Serving & Query Workload Targets

The table below specifies concrete, binding numerical targets across all primary user query paths. Measurements distinguish cold execution (empty OS page cache, unparsed metadata) from warm execution (cached metadata and hot pages).

| Workload Route | Scenario / Description | Cold p50 | Cold p95 | Warm p50 | Warm p95 | Max Client Payload | Max Scanned Bytes | Max Files Opened | Hard Timeout |
|---|---|---|---|---|---|---|---|---|---|
| **WL-LOOKUP-COLD** | Compound-key lookup (e.g., `docket_id` + `comment_id`, or `congress` + `bill_id`) | $\le$ 150 ms | $\le$ 350 ms | — | — | $\le$ 64 KiB | $\le$ 2.0 MiB | $\le$ 2 | 2.0 s |
| **WL-LOOKUP-WARM** | Repeated compound-key lookup (hot metadata & schema) | — | — | $\le$ 12 ms | $\le$ 40 ms | $\le$ 64 KiB | $\le$ 256 KiB | $\le$ 1 | 1.0 s |
| **WL-PAGE-FIRST** | Filtered/ordered paging: first page (e.g. 50 comments for a docket, ordered by `receive_date`) | $\le$ 250 ms | $\le$ 650 ms | $\le$ 30 ms | $\le$ 90 ms | $\le$ 512 KiB | $\le$ 8.0 MiB | $\le$ 4 | 5.0 s |
| **WL-PAGE-NEXT** | Filtered/ordered paging: continuation token page | $\le$ 180 ms | $\le$ 450 ms | $\le$ 20 ms | $\le$ 60 ms | $\le$ 512 KiB | $\le$ 4.0 MiB | $\le$ 2 | 3.0 s |
| **WL-TABLE-SCAN** | Whole-table cross-partition query (e.g., count/aggregate across all bills in a Congress, $\sim$10k rows) | $\le$ 2.0 s | $\le$ 5.0 s | $\le$ 600 ms | $\le$ 1.5 s | $\le$ 2.0 MiB | $\le$ 80.0 MiB | $\le$ 64 | 15.0 s |
| **WL-UNPREPARED** | Unprepared cross-table SELECT (e.g., ad-hoc join: `bills` $\Join$ `hearings` $\Join$ `roll_calls`) | $\le$ 4.5 s | $\le$ 10.0 s | $\le$ 1.2 s | $\le$ 3.0 s | $\le$ 5.0 MiB | $\le$ 200.0 MiB | $\le$ 128 | 30.0 s |
| **WL-SUMMARY-READ** | Compact availability summary read (precomputed companion JSON/Parquet) | $\le$ 25 ms | $\le$ 75 ms | $\le$ 5 ms | $\le$ 15 ms | $\le$ 64 KiB | $\le$ 64 KiB | $\le$ 1 | 500 ms |
| **WL-OPEN-SCAN** *(Refusal Guard)* | Naive page-open corpus scan (prohibited anti-pattern; MUST be replaced by companion summary) | Refused / Prohibited | Refused / Prohibited | Refused / Prohibited | Refused / Prohibited | N/A | N/A | N/A | Immediate Refusal |

---

## 3. Record-Content Search Workloads: Candidate Comparison

As decided in `ddk-arnm`, record-content search requires an empirical comparison between Candidate A (Bounded DataFusion SQL) and Candidate B (Maintained `spicysearch` Inverted Index). Both candidates are bound to the following precommitted targets on a representative 30 GiB raw comment/transcript text corpus ($\sim$2.5 million text records):

| Metric / Dimension | Candidate A: Bounded DataFusion SQL Route | Candidate B: Maintained `spicysearch` Owner | Decision Boundary Criteria |
|---|---|---|---|
| **Query Latency (Cold p50 / p95)** | $\le$ 2.5 s / $\le$ 6.0 s | $\le$ 80 ms / $\le$ 250 ms | Candidate A must stay within 6.0 s p95 cold. |
| **Query Latency (Warm p50 / p95)** | $\le$ 800 ms / $\le$ 2.0 s | $\le$ 20 ms / $\le$ 60 ms | Candidate A must stay within 2.0 s p95 warm. |
| **Peak Query RSS** | $\le$ 4.0 GiB | $\le$ 1.5 GiB | Neither may exceed 4.0 GiB per query. |
| **Query Scratch Disk** | $\le$ 500 MiB | $\le$ 50 MiB | Candidate A must not exceed 500 MiB spill. |
| **Index Build / Refresh Time** | **0.0 s** (No index to build) | $\le$ 120 s (Incremental) / $\le$ 15 min (Full) | Candidate B build must not exceed 15 minutes. |
| **Index Storage Footprint** | **0.0 MiB** (Zero overhead) | $\le$ **4.5 GiB** ($\le$ 15% of raw text bytes) | Candidate B index must remain $\le$ 15% of text. |
| **Freshness Delay** | **Instantaneous** upon Parquet write | Requires search index build step | Candidate B must refresh within 5 min of release. |
| **Concurrency Ceiling** | 4 concurrent search scans | 32 concurrent search queries | Evaluated under 8 concurrent requests. |

### Evaluation Protocol
- **Selection Rule:** If Candidate A achieves cold p95 $\le$ 5.0 s and warm p95 $\le$ 1.5 s while remaining within 4.0 GiB RSS under 4 concurrent queries, Candidate A is selected for production to eliminate index build infrastructure and secondary storage. If Candidate A fails these limits, Candidate B is accepted provided its index footprint is $\le$ 4.5 GiB and its build time is $\le$ 15 minutes.

---

## 4. Pipeline Refresh & Maintenance Workloads

Refresh and maintenance workloads must run predictably within host memory and disk envelopes, bounding processing duration and freshness lag:

| Workload Route | Scenario / Scope | Freshness Lag Budget | Max Wall Time | Peak RSS Budget | Peak Scratch Disk | Max Bytes Written |
|---|---|---|---|---|---|---|
| **WL-REFRESH-UNCHANGED** | Unchanged source refresh (idempotent no-op check; 0 new records) | $\le$ 5 min | $\le$ 15 s | $\le$ 1.0 GiB | 0 bytes | 0 bytes |
| **WL-REFRESH-DELTA** | Small delta refresh (e.g. daily comments batch, $\sim$5,000 comments, 20 dockets) | $\le$ 15 min | $\le$ 90 s | $\le$ 4.0 GiB | $\le$ 2.0 GiB | $\le$ 25.0 MiB |
| **WL-REFRESH-BACKFILL** | Targeted backfill (e.g. 1 complete agency annual docket set or 1 Congress bill update) | $\le$ 2 hours | $\le$ 20 min | $\le$ 12.0 GiB | $\le$ 8.0 GiB | $\le$ 1.5 GiB |
| **WL-REBUILD-FULL** | Full historical rebuild (complete historical corpus for an application) | $\le$ 12 hours | $\le$ 120 min | $\le$ 20.0 GiB | $\le$ 24.0 GiB | $\le$ 15.0 GiB |
| **WL-RECOVERY-RESUME** | Interrupted resume & reconciliation (restarting after crash or network timeout) | $\le$ 30 min | $\le$ 60 s | $\le$ 2.0 GiB | $\le$ 500 MiB | $\le$ Recomputed delta only |

---

## 5. Memory & Process Allocation Breakdown

To guarantee that total system consumption never exceeds the 24.0 GiB application RSS budget, memory is strictly partitioned among components:

```
+-------------------------------------------------------------------+
| Host Physical Memory: 48.0 GiB                                    |
+---------------------------------+---------------------------------+
| Application Budget: 24.0 GiB    | OS Page Cache & System: 24.0 GiB|
+---------------------------------+---------------------------------+
| - DocSpec Native Engine: 16 GiB |                                 |
|   * DataFusion Memory Pool: 12G |                                 |
|   * Worker Cache: 4 GiB         |                                 |
| - DDK Server & Serving:  4 GiB  |                                 |
| - Quality Evaluators:    3 GiB  |                                 |
| - Headroom / Buffers:    1 GiB  |                                 |
+---------------------------------+---------------------------------+
```

- **DocSpec Native Engine Allocation:** Maximum **16.0 GiB**:
  - Pinned DataFusion memory pool cap: `12.0 GiB`.
  - Worker transport and Arrow stream decoding: `4.0 GiB`.
- **DDK Serving Adapter & Web UI:** Maximum **4.0 GiB**:
  - Request state, LRU metadata cache, companion summaries: `3.0 GiB`.
  - Node/Astro server process: `1.0 GiB`.
- **Quality Evaluator & Native Check Scratch:** Maximum **3.0 GiB**:
  - Streaming Arrow batches into DuckDB check table: `2.0 GiB`.
  - Native SQL report counters: `1.0 GiB`.
- **Unallocated Operational Headroom:** **1.0 GiB**.

---

## 6. Exact Quality & Precision Guarantees

Performance optimizations must never compromise data correctness or transparency:

1. **Zero Decimal Corruption (`dr-rtdp`):**
   - Floating-point coercion of currency amounts, vote percentages, or fine calculations is prohibited.
   - All financial amounts must be preserved as exact integers (minor currency cents) or explicit decimal strings (`VARCHAR`). Query parameters representing exact currency must never undergo binary float rounding.
2. **Bounded Witness Retention (`dr-y2qm`):**
   - Execution witnesses and receipts retained in catalog metadata must be strictly bounded. Inline execution receipts exceeding **64 KiB** must be externalized to disk-backed evidence references (`urn:ddk:witness:<sha256>`), preventing catalog metadata bloating.
3. **Mandatory Explicit Refusals:**
   - Any query exceeding `100,000` scanned partitions or returning $> 100$ unpaged rows must refuse explicitly before execution (`DDK-CATALOG-QUERY-OVERFLOW`).
   - Any query attempting to read a nested Parquet directory without an explicit member catalog mapping must refuse immediately with `DOCSPEC-PARQUET-DIRECTORY-SCOPE`.
   - Any query taking longer than the hard deadline (Section 2) must terminate cleanly, free memory buffers, and emit an explicit timeout diagnostic.

---

## 7. Verification & Measurement Harness

During Phase 2 implementation, compliance with these precommitted workload budgets will be verified via:
1. **Automated Benchmark Suite:** Running repeated query workloads with warm/cold cache controls, measuring wall-clock timings with microsecond precision.
2. **Watchdog Timeline Logging:** Running under `scripts/archive_watchdog.py --timeline --report <report.json>` with memory samples recorded every 200 ms.
3. **Step Memory Profiling:** Executing `python3 scripts/measure/step_memory.py` on pipeline execution traces to identify exact statement-level peak allocations.
4. **Zero-Skip Qualification:** Benchmark reporting must record exact candidate SHAs, tool versions, and system environment details without skipping negative or refusal cases.
