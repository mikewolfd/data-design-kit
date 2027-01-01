# `ddk-vpack-container` — Optional ENAM `vpack-server` Cloudflare Container

Read-only horizontal accelerator for `ddk-row-search`, backed by `vpack-server` (`crates/vpack-server/Dockerfile.vpack-server`, `#![forbid(unsafe_code)]`). It has **no public address** (`workers_dev: false`, `preview_urls: false`) and is **disabled by default** (`VPACK_CONTAINER_ENABLED: "false"` in `viewer/search-server/wrangler.jsonc`).

When enabled, `ddk-row-search` races eligible public `search_v2` (and `all-titles`) requests against this container with a strict **200 ms timeout** and **0 retries**, transparently falling back to the stateless R2 Worker path on any timeout, `409`, `5xx`, network error, or malformed payload.

> **Current acceleration scope:** Only `search_v2` (single-table sparse non-literal queries on v2 catalogs) and `all-titles` super-index queries are accelerated today. `graph_neighbors`, `graph_paths`, non-`all-titles` `mode: "hybrid"`, multi-table searches omitting `dataset`, `ENABLE_AI_RERANK: "true"`, and filtered/cursor/identifier/literal queries remain on the R2 Worker path until `ddk_adapter.rs` implements matching v2 translation.

## Security & Wire Contract

- Exposed internal gateway routes:
  - `GET /healthz`
  - `GET /v1/ddk/<catalog>/capabilities` -> `GET /<catalog>/capabilities`
  - `POST /v1/ddk/<catalog>/search` -> `POST /<catalog>/search`
  - `POST /v1/ddk/<catalog>/graph/neighbors` -> `POST /<catalog>/graph/neighbors` (reserved; not enabled in `container-accelerator.ts` yet)
  - `POST /v1/ddk/<catalog>/graph/paths` -> `POST /<catalog>/graph/paths` (reserved; not enabled in `container-accelerator.ts` yet)
- Every request fails closed with HTTP `403 disclosure_refused` before touching the container if `AUDIENCE_SCOPE`, `x-audience-scope`, query parameters, or JSON body fields carry any non-`public` audience scope.
- Every `/v1/ddk/*` call requires a valid 64-hex `x-ddk-catalog-sha256` pin; `Authorization`, `Cookie`, and arbitrary client headers are never forwarded into the container.
- Outbound container internet access is disabled (`enableInternet = false`), and `observability.redact_query_string` is `true`.

## Instance Sizing & Cost Ceiling Math

Based on published Cloudflare Containers rates on Workers Paid (`$5/mo` base; CPU `$0.000020/vCPU-s` active only with `375 vCPU-min` included; memory `$0.0000025/GiB-s` with `25 GiB-h` included; disk `$0.00000007/GB-s` with `200 GB-h` included):

| Profile | Spec (`instance_type`) | `sleepAfter` | `max_instances` | Estimated Monthly Cost (1 warm/active instance) |
| --- | --- | --- | --- | --- |
| **Idle-sleep default** | `4 vCPU / 4096 MiB / 25000 MB` | `15m` | `2` | **`~$12/mo`** (light/bursty US traffic; sleeps when idle) |
| **24/7 warm full catalog** | `4 vCPU / 4096 MiB / 25000 MB` | Always warm | `1–2` | **`~$36–$38/mo`** (`1` warm instance; CPU inside free tier) |
| **Predefined non-Enterprise** | `"standard-1"` (`0.5 vCPU / 4 GiB / 8 GB`) or `"standard-4"` (`4 vCPU / 12 GiB / 20 GB`) | `15m` | `2` | Use if account plan restricts custom `instance_type` |

> **Kill gate:** Keep `max_instances` capped at `2` until live load justifies scaling, and abort rollout if container RSS exceeds `3.2 GiB / 4 GiB` or projected monthly spend exceeds the approved budget.

## Container Snapshot Warming Procedure

Baking or snapshotting the read-only catalog root (`/data/ddk`) and optional in-process FSQ1 query encoder (`/models/champion_bge_4l_h384_256d.fsq1`) removes cold-start network downloads so `vpack-server` binds port `8080` immediately with `mmap`/`pread`:

1. **Build `linux/amd64` `vpack-server` image** (from `fast-silicon/packages/fast-search/`):
   ```bash
   docker build --platform=linux/amd64 \
     -f crates/vpack-server/Dockerfile.vpack-server \
     -t ddk-vpack-server:<git-sha> .
   ```
2. **Stage the public catalog snapshot** (`16.51 GiB` read-only subset from R2 bucket `ddk-row-search`, excluding any non-public catalogs and verifying `current.json` SHA-256 digests match live R2):
   - Mount `/data/ddk/<catalog>/current.json` and shard binaries read-only.
   - Optionally bake `/models/champion_bge_4l_h384_256d.fsq1` and set `VPACK_FSQ1_MODEL` + `VPACK_FSQ1_SHA256` on `VpackContainer.envVars`.
3. **Cloudflare Container Snapshots (Public Beta note):**
   - `constraints.regions: ["ENAM"]` applies to `scheduling_policy: "default"` (current default in `wrangler.jsonc`).
   - To create/restore runtime filesystem snapshots via `snapshotContainer()`, switch `scheduling_policy` to `"durable_object"`, manage ENAM placement via the Durable Object location hint/jurisdiction API, capture a snapshot handle after warming `/data/ddk` from `ROW_SEARCH_BUCKET`, and verify `GET /healthz` reports every public catalog digest `ready: true`.

## Deploy & Cutover Checklist

Do **not** deploy until the image, budget, and blind review gates are approved:

1. Push the verified `linux/amd64` image to the account's Cloudflare container registry and replace the placeholder `"image"` field in `viewer/vpack-container/wrangler.jsonc`.
2. Confirm `instance_type` eligibility on the account plan (custom `4 vCPU / 4096 MiB / 25000 MB` vs predefined `"standard-1"` / `"standard-4"`).
3. Install dependencies and type-check this package:
   ```bash
   cd viewer/vpack-container && npm install && npm run check
   ```
4. Deploy `ddk-vpack-container` first (remains completely unreachable until bound by `ddk-row-search`):
   ```bash
   npx wrangler deploy --config viewer/vpack-container/wrangler.jsonc
   ```
5. Verify `/healthz` reports `"ok": true`, `"enclavePrivateBlocked": true` for any excluded catalog, and matching `catalogSha256` values.
6. In `viewer/search-server/wrangler.jsonc`, uncomment `{ "binding": "VPACK_CONTAINER", "service": "ddk-vpack-container" }`, keep `"VPACK_CONTAINER_ENABLED": "false"` for a canary deploy, verify zero regression, then flip `"VPACK_CONTAINER_ENABLED": "true"`.
7. Run paired live ABBA comparing Tier 2 (`x-row-search-accelerator: vpack-container`) vs Tier 1 R2 Worker on latency, recall, planted `> 200 ms` timeout failover (`0` user-visible `5xx`), and `enclave_private` `403` negative controls.
8. **Horizontal scaling knob:** Raise `VPACK_CONTAINER_POOL_SIZE` (and `max_instances` in `wrangler.jsonc` / `VPACK_MAX_POOL_SIZE` in `gateway.ts`) together when scaling across stateless read-only replicas via `getRandom()`.
9. **Instant rollback:** Set `"VPACK_CONTAINER_ENABLED": "false"` (no container delete required) — `ddk-row-search` stops calling `VPACK_CONTAINER` immediately.
