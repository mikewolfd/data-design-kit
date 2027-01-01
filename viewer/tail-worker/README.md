# DDK Error-Only Tail Worker (`ddk-error-tail`)

Receives Cloudflare Tail events from DDK producer Workers, discards healthy traffic with zero outbound requests, redacts headers/tokens/URLs/emails/IPs/personal paths, deduplicates repeated failures within a batch into `count`, and posts a compact JSON alert to `ALERT_WEBHOOK_URL` (HTTPS public hosts only, 3s timeout).

## Deploy Order

1. Deploy `ddk-error-tail` **first** (producer deploys fail if a referenced `tail_consumers` service does not exist yet):

   ```bash
   npx wrangler deploy --config viewer/tail-worker/wrangler.jsonc
   ```

2. Configure the alert webhook as a Worker secret (never commit webhook URLs or tokens):

   ```bash
   npx wrangler secret put ALERT_WEBHOOK_URL --config viewer/tail-worker/wrangler.jsonc
   ```

   If `ALERT_WEBHOOK_URL` is unset or fails URL validation (non-HTTPS, credentials in URL, `.internal`, loopback, or private IP), the Tail Worker safely no-ops.

3. Uncomment `"tail_consumers": [{ "service": "ddk-error-tail" }]` in each producer `wrangler*.jsonc` (`viewer/wrangler.jsonc`, `viewer/search-server/wrangler.jsonc`, `viewer/search-server/wrangler.shard.jsonc`, `viewer/query-encoder/wrangler.jsonc`, `viewer/query-server/wrangler.jsonc`) and redeploy the producers.

## Trigger Rules

Forwards an event only when at least one holds:

- `outcome !== "ok"` and `outcome !== "canceled"` (`exception`, `exceededCpu`, `exceededMemory`, etc.; `canceled` client disconnects are ignored unless an exception or error log is also present)
- `exceptions` is non-empty
- A `console` log has `level === "error"`, structured `event` ending in `.error`, or structured `status >= 500`

Healthy invocations (`outcome === "ok"`, no exceptions, no error logs) issue zero webhook requests.

## Analytics Engine SQL Examples (`ddk_search_metrics`)

Both `ddk-viewer` and `ddk-row-search` write to the `ddk_search_metrics` dataset via the `SEARCH_ANALYTICS` binding:

- `index1`: `<worker>:<catalog>`
- `blob1..blob7`: `worker`, `route`, `catalog`, `cacheStatus`, `mode`, `errorCode`, `statusClass`
- `double1..double8`: `status`, `totalMs`, `snapMs`, `upstreamMs`, `subrequests`, `degraded`, `zeroHits`, `wasmError`

```sql
-- Error rate, degraded rate, and p95 latency by Worker and route (last 24h)
SELECT
  blob1 AS worker,
  blob2 AS route,
  SUM(_sample_interval) AS requests,
  SUM(IF(double1 >= 500, _sample_interval, 0)) AS errors_5xx,
  SUM(IF(double6 = 1, _sample_interval, 0)) AS degraded,
  SUM(IF(double8 = 1, _sample_interval, 0)) AS wasm_errors,
  quantileExactWeighted(0.95)(double2, _sample_interval) AS p95_ms
FROM ddk_search_metrics
WHERE timestamp > NOW() - INTERVAL '24' HOUR
GROUP BY worker, route
ORDER BY requests DESC;
```
