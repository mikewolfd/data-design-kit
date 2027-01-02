#!/usr/bin/env node
/**
 * Zero-dependency CLI to warm top-N Zipf queries or micro-blocks against US PoP
 * endpoints after a release cutover. Supports `--dry-run`, bounded concurrency
 * (`<= 6`), explicit `User-Agent`, and zero hardcoded private hostnames or secrets.
 *
 * Usage:
 *   node viewer/search-server/scripts/warm-us-pops.mjs \
 *     --endpoint https://search.example.org/v1/search \
 *     --queries top-queries.json \
 *     --top 50 --concurrency 4 --dry-run
 */

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const MAX_CONCURRENCY = 6;
export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_TOP_N = 50;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_USER_AGENT = 'ddk-warm-us-pops/1.0 (+https://developers.cloudflare.com/workers/)';

const DEFAULT_SAMPLE_QUERIES = Object.freeze([
  'budget reconciliation',
  'infrastructure grant',
  'clean energy tax credit',
  'veterans health care',
  'small business loan',
  'appropriations bill',
  'cybersecurity reporting',
  'water quality standards',
]);

export function parseArgs(argv) {
  const opts = {
    endpoint: null,
    queriesFile: null,
    top: DEFAULT_TOP_N,
    concurrency: DEFAULT_CONCURRENCY,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    method: 'POST',
    userAgent: DEFAULT_USER_AGENT,
    dryRun: false,
    help: false,
    headers: {},
    pops: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--endpoint') {
      opts.endpoint = requireValue(argv, ++i, arg);
    } else if (arg === '--queries') {
      opts.queriesFile = requireValue(argv, ++i, arg);
    } else if (arg === '--top') {
      opts.top = parsePositiveInt(requireValue(argv, ++i, arg), '--top');
    } else if (arg === '--concurrency') {
      const c = parsePositiveInt(requireValue(argv, ++i, arg), '--concurrency');
      if (c > MAX_CONCURRENCY) {
        throw new Error(`--concurrency must be in [1, ${MAX_CONCURRENCY}], got ${c}`);
      }
      opts.concurrency = c;
    } else if (arg === '--timeout-ms') {
      opts.timeoutMs = parsePositiveInt(requireValue(argv, ++i, arg), '--timeout-ms');
    } else if (arg === '--method') {
      const m = requireValue(argv, ++i, arg).toUpperCase();
      if (m !== 'GET' && m !== 'POST') {
        throw new Error(`--method must be GET or POST, got ${m}`);
      }
      opts.method = m;
    } else if (arg === '--user-agent') {
      const ua = requireValue(argv, ++i, arg).trim();
      if (!ua) throw new Error('--user-agent must be non-empty');
      opts.userAgent = ua;
    } else if (arg === '--pop') {
      opts.pops.push(requireValue(argv, ++i, arg));
    } else if (arg === '--header') {
      const raw = requireValue(argv, ++i, arg);
      const colon = raw.indexOf(':');
      if (colon <= 0) throw new Error(`Invalid --header (expected "Name: Value"): ${raw}`);
      const name = raw.slice(0, colon).trim();
      const value = raw.slice(colon + 1).trim();
      if (!name) throw new Error(`Empty header name in: ${raw}`);
      if (name.toLowerCase() === 'user-agent' && !value) {
        throw new Error('User-Agent header value must be non-empty');
      }
      opts.headers[name] = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function requireValue(argv, index, flag) {
  if (index >= argv.length || argv[index] === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return argv[index];
}

function parsePositiveInt(raw, flag) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag} must be a positive integer, got ${raw}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive safe integer, got ${raw}`);
  }
  return n;
}

function validateEndpoint(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid --endpoint URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`--endpoint must use http: or https:, got ${parsed.protocol}`);
  }
  return parsed;
}

async function loadTargets(queriesFile, top) {
  if (!queriesFile) {
    return DEFAULT_SAMPLE_QUERIES.slice(0, top).map((q, rank) => ({
      rank: rank + 1,
      q,
    }));
  }
  const text = await readFile(queriesFile, 'utf8');
  const trimmed = text.trim();
  if (!trimmed) throw new Error(`Queries file is empty: ${queriesFile}`);

  let entries;
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error('JSON queries file must contain an array');
    entries = parsed;
  } else {
    entries = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => (line.startsWith('{') ? JSON.parse(line) : line));
  }

  return entries.slice(0, top).map((item, idx) => {
    if (typeof item === 'string') {
      return { rank: idx + 1, q: item };
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      if (typeof item.path === 'string' && item.path.startsWith('/')) {
        return { rank: idx + 1, path: item.path, body: item.body };
      }
      const q = typeof item.q === 'string' ? item.q : typeof item.query === 'string' ? item.query : null;
      if (q) {
        return { rank: idx + 1, q, body: item.body };
      }
    }
    throw new Error(`Unsupported query entry at index ${idx}`);
  });
}

function buildRequestSpec(baseUrl, target, opts, popLabel) {
  const url = new URL(baseUrl.toString());
  if (target.path) {
    const joined = new URL(target.path, url.origin);
    url.pathname = joined.pathname;
    url.search = joined.search;
  } else if (opts.method === 'GET') {
    url.searchParams.set('q', target.q);
  }
  if (popLabel) {
    url.searchParams.set('_warm_pop', popLabel);
  }
  const headers = {
    Accept: 'application/json',
  };
  let effectiveUserAgent = opts.userAgent;
  for (const [name, value] of Object.entries(opts.headers)) {
    if (name.toLowerCase() === 'user-agent') {
      const trimmed = String(value).trim();
      if (!trimmed) throw new Error('User-Agent header value must be non-empty');
      effectiveUserAgent = trimmed;
      continue;
    }
    headers[name] = value;
  }
  headers['User-Agent'] = effectiveUserAgent;
  const init = { method: opts.method, headers };
  if (opts.method === 'POST') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(target.body ?? { q: target.q, limit: 10 });
  }
  return { url: url.toString(), init, label: target.path ?? target.q, rank: target.rank, pop: popLabel };
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const slots = Math.min(concurrency, Math.max(1, items.length));
  await Promise.all(Array.from({ length: slots }, () => next()));
  return results;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node viewer/search-server/scripts/warm-us-pops.mjs [options]',
      '',
      'Options:',
      '  --endpoint <url>       Target public HTTPS/HTTP endpoint (required unless --dry-run)',
      '  --queries <file>       JSON array, JSONL, or newline text file of Zipf queries/paths',
      `  --top <n>              Max queries to warm (default: ${DEFAULT_TOP_N})`,
      `  --concurrency <1..${MAX_CONCURRENCY}>   Max concurrent requests (default: ${DEFAULT_CONCURRENCY})`,
      `  --timeout-ms <ms>      Per-request timeout in ms (default: ${DEFAULT_TIMEOUT_MS})`,
      '  --method <GET|POST>    HTTP method (default: POST)',
      '  --pop <label>          Optional PoP tag label (repeatable; adds ?_warm_pop=<label>)',
      '  --header "K: V"        Extra request header (repeatable)',
      '  --user-agent <ua>      Explicit User-Agent string',
      '  --dry-run              Plan requests without issuing network traffic',
      '  -h, --help             Show this help text',
      '',
    ].join('\n'),
  );
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }

  const endpointRaw = opts.endpoint ?? (opts.dryRun ? 'https://example.invalid/v1/search' : null);
  if (!endpointRaw) {
    throw new Error('--endpoint is required unless --dry-run is set');
  }
  const baseUrl = validateEndpoint(endpointRaw);
  const targets = await loadTargets(opts.queriesFile, opts.top);
  const pops = opts.pops.length > 0 ? opts.pops : [null];

  const plan = [];
  for (const pop of pops) {
    for (const target of targets) {
      plan.push(buildRequestSpec(baseUrl, target, opts, pop));
    }
  }

  if (opts.dryRun) {
    process.stdout.write(
      JSON.stringify(
        {
          dryRun: true,
          endpoint: baseUrl.toString(),
          method: opts.method,
          concurrency: opts.concurrency,
          userAgent: opts.userAgent,
          requestCount: plan.length,
          sample: plan.slice(0, 5).map((r) => ({
            rank: r.rank,
            pop: r.pop,
            url: r.url,
            label: r.label,
          })),
        },
        null,
        2,
      ) + '\n',
    );
    return 0;
  }

  const results = await runWithConcurrency(plan, opts.concurrency, async (spec) => {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('timeout'), opts.timeoutMs);
    try {
      const res = await fetch(spec.url, { ...spec.init, signal: controller.signal });
      const latencyMs = Date.now() - start;
      // Cancel/drain stream without buffering arbitrary response bodies into memory.
      if (res.body && typeof res.body.cancel === 'function') {
        await res.body.cancel();
      }
      return {
        ok: res.ok,
        status: res.status,
        latencyMs,
        cfCacheStatus: res.headers.get('cf-cache-status'),
        cfRay: res.headers.get('cf-ray'),
        rank: spec.rank,
        pop: spec.pop,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
        rank: spec.rank,
        pop: spec.pop,
      };
    } finally {
      clearTimeout(timer);
    }
  });

  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const okCount = results.filter((r) => r.ok).length;
  const failCount = results.length - okCount;
  const cacheHits = results.filter((r) => r.cfCacheStatus === 'HIT').length;

  process.stdout.write(
    JSON.stringify(
      {
        dryRun: false,
        endpoint: baseUrl.toString(),
        concurrency: opts.concurrency,
        requestCount: results.length,
        okCount,
        failCount,
        cacheHits,
        latencyMs: {
          p50: percentile(latencies, 50),
          p95: percentile(latencies, 95),
          max: latencies[latencies.length - 1] ?? 0,
        },
        errors: results.filter((r) => !r.ok).slice(0, 10),
      },
      null,
      2,
    ) + '\n',
  );

  return failCount === 0 ? 0 : 1;
}

const isCli =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`warm-us-pops error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
