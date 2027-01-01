/**
 * Fail-closed Cloudflare `caches.default` helper and `Server-Timing` formatting for public JSON API routes.
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 */
import { isObject } from '../domain/exact';
import { isNonPublicAudience, isNonPublicRequestScope } from '../lib/search-params';
import { readLegacyLocalsEnv } from './container';
import { isPublicAudience, jsonText } from './http';
import type { SearchSnapshot } from './ports';
import type { WaitUntil } from './revalidation';
import { getCloudflareWorkerEnv } from './runtime-target';
import { sha256HexWeb } from './shared';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const DEFAULT_TTL_SEC = 300;
const DEFAULT_SITE_ORIGIN = 'https://ddk.example';
const CACHE_PATH_PREFIX = '/_ddk-api-cache/v1';
const edgeTextEncoder = new TextEncoder();

function parseHttpsPublicOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase().endsWith('.internal')) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/** Resolves the active HTTPS custom-domain zone origin for `caches.default` keys (never `.internal`). */
export async function resolveEdgeCacheOrigin(request?: Request, locals?: unknown): Promise<string> {
  const fromRequest = request ? parseHttpsPublicOrigin(request.url) : undefined;
  if (fromRequest) return fromRequest;
  let workerEnv: unknown = readLegacyLocalsEnv(locals);
  if (workerEnv === undefined) {
    try {
      workerEnv = await getCloudflareWorkerEnv();
    } catch {
      workerEnv = undefined;
    }
  }
  const fromWorker =
    workerEnv && typeof workerEnv === 'object'
      ? parseHttpsPublicOrigin((workerEnv as { DDK_SITE_URL?: unknown }).DDK_SITE_URL)
      : undefined;
  if (fromWorker) return fromWorker;
  return parseHttpsPublicOrigin(globalThis.process?.env?.DDK_SITE_URL) ?? DEFAULT_SITE_ORIGIN;
}

export type CacheStatus = 'hit' | 'miss' | 'bypass';

export interface EdgeCacheLike {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
}

export interface EdgeCachePin {
  id: string;
  catalogSha256: string;
  lockSha256?: string;
}

export interface EdgeCacheTiming {
  cache: CacheStatus;
  snapMs: number;
  upstreamMs: number;
  totalMs: number;
}

export interface EdgeCacheObservation {
  cacheStatus: CacheStatus;
  snapMs: number;
  upstreamMs: number;
  totalMs: number;
  degraded: boolean;
  zeroHits?: boolean;
  resultCount?: number;
  bytes?: number;
}

function countResultItems(value: Record<string, unknown>): number | undefined {
  if (Array.isArray(value.results)) return value.results.length;
  if (Array.isArray(value.rows)) return value.rows.length;
  if (Array.isArray(value.neighbors)) return value.neighbors.length;
  if (Array.isArray(value.paths)) return value.paths.length;
  return undefined;
}

function observeResultFlags(value: Record<string, unknown>): {
  degraded: boolean;
  zeroHits: boolean;
  resultCount?: number;
} {
  const degraded =
    value.degraded === true ||
    value.unread === true ||
    (Array.isArray(value.unreadTables) && value.unreadTables.length > 0);
  const resultCount = countResultItems(value);
  const zeroHits = Array.isArray(value.results)
    ? value.results.length === 0
    : Array.isArray(value.rows)
      ? value.rows.length === 0
      : false;
  return { degraded, zeroHits, ...(resultCount !== undefined ? { resultCount } : {}) };
}

/** Formats safe `Server-Timing` and `X-DDK-Cache` headers (never emitting keys, URLs, object names, or headers). */
export function timingHeaders(timing: EdgeCacheTiming): Record<string, string> {
  const snap = Math.max(0, Math.round(timing.snapMs));
  const upstream = Math.max(0, Math.round(timing.upstreamMs));
  const total = Math.max(0, Math.round(timing.totalMs));
  return {
    'Server-Timing': `cache;desc=${timing.cache}, snap;dur=${snap}, upstream;dur=${upstream}, total;dur=${total}`,
    'X-DDK-Cache': timing.cache.toUpperCase(),
  };
}

/** Deterministic JSON serialization with sorted object keys and omitted `undefined` properties. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(rec).sort()) {
    const entry = rec[key];
    if (entry === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(entry)}`);
  }
  return `{${parts.join(',')}}`;
}

/** Reads `waitUntil` from Astro/Cloudflare request locals without triggering throwing legacy getters. */
export function extractWaitUntil(locals?: unknown): WaitUntil | undefined {
  try {
    type Context = { waitUntil?: WaitUntil };
    const local = locals as
      { cfContext?: Context; executionCtx?: Context; runtime?: { ctx?: Context } } | undefined;
    const ctx = local?.cfContext ?? local?.executionCtx ?? local?.runtime?.ctx;
    return ctx?.waitUntil?.bind(ctx);
  } catch {
    return undefined;
  }
}

export function getDefaultEdgeCache(): EdgeCacheLike | undefined {
  try {
    return (globalThis as { caches?: { default?: EdgeCacheLike } }).caches?.default;
  } catch {
    return undefined;
  }
}

/** Fail-closed request eligibility gate run before both `caches.default.match` and `put`. */
export async function isEdgeCacheRequestEligible(options: {
  request: Request;
  url?: URL;
  locals?: unknown;
  payload?: unknown;
  queryVectorPresent?: boolean;
  isCatalogsMeta?: boolean;
  isRecordLookup?: boolean;
}): Promise<boolean> {
  if (options.isCatalogsMeta || options.isRecordLookup || options.queryVectorPresent) return false;
  if (options.request.headers.has('authorization') || options.request.headers.has('cookie')) {
    return false;
  }
  if (isNonPublicRequestScope(options.request, options.url)) return false;
  if (options.payload !== undefined && isNonPublicAudience(options.payload)) return false;
  return (await isPublicAudience(options.locals)) === true;
}

/**
 * Extracts deterministically sorted catalog pins when every snapshot is `public`
 * with a valid 64-hex `catalogSha256` and no catalogs were pre-skipped.
 */
export function pinsFromSnapshots(
  snapshots: readonly SearchSnapshot[],
  preSkippedCount = 0,
): EdgeCachePin[] | undefined {
  if (preSkippedCount > 0 || snapshots.length === 0) return undefined;
  const pins: EdgeCachePin[] = [];
  for (const snapshot of snapshots) {
    if (snapshot.audience !== 'public') return undefined;
    const catalogSha256 = snapshot.identity?.catalogSha256;
    if (typeof catalogSha256 !== 'string' || !SHA256_HEX_RE.test(catalogSha256)) return undefined;
    const lockSha256 =
      typeof snapshot.identity?.lockSha256 === 'string' ? snapshot.identity.lockSha256 : undefined;
    pins.push({ id: snapshot.id, catalogSha256, ...(lockSha256 ? { lockSha256 } : {}) });
  }
  return pins.sort(
    (a, b) =>
      a.id.localeCompare(b.id) ||
      a.catalogSha256.localeCompare(b.catalogSha256) ||
      (a.lockSha256 ?? '').localeCompare(b.lockSha256 ?? ''),
  );
}

/** Builds a synthetic GET cache URL on the active zone origin under `/_ddk-api-cache/v1/`. */
export async function buildEdgeCacheKey(options: {
  origin?: string;
  endpoint: string;
  pins: readonly EdgeCachePin[];
  params: Record<string, unknown>;
}): Promise<string> {
  const origin = parseHttpsPublicOrigin(options.origin) ?? DEFAULT_SITE_ORIGIN;
  const sortedPins = [...options.pins]
    .sort(
      (a, b) =>
        a.id.localeCompare(b.id) ||
        a.catalogSha256.localeCompare(b.catalogSha256) ||
        (a.lockSha256 ?? '').localeCompare(b.lockSha256 ?? ''),
    )
    .map((pin) => [pin.id, pin.catalogSha256, pin.lockSha256 ?? '']);
  const material = canonicalJson({
    v: 1,
    audience: 'public',
    endpoint: options.endpoint,
    pins: sortedPins,
    params: options.params,
  });
  const digest = await sha256HexWeb(new TextEncoder().encode(material));
  const route = options.endpoint.replace(/^\/+/, '').replace(/[^a-z0-9/_-]/gi, '-');
  return `${origin}${CACHE_PATH_PREFIX}/${route}/${digest}`;
}

const DETERMINISTIC_LONG_ROWS_RE = /^[^\s:\x00-\x1f\x7f]+:long_rows$/;

/**
 * Allows static `*:long_rows` notices emitted deterministically from the pinned index manifest
 * (`src/ddk/row_search.py` `long` row counter); every other skip reason fails closed.
 */
function isDeterministicLongRowsNotice(entry: unknown): boolean {
  return (
    isObject(entry) &&
    typeof entry.catalogId === 'string' &&
    entry.catalogId.trim().length > 0 &&
    typeof entry.reason === 'string' &&
    DETERMINISTIC_LONG_ROWS_RE.test(entry.reason)
  );
}

/** Fail-closed write guard preventing degraded, partial, unread, truncated, or non-public answers from caching. */
export function isCacheablePayload(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (isNonPublicAudience(value)) return false;
  if (value.degraded === true) return false;
  if (
    value.skippedCatalogs !== undefined &&
    (!Array.isArray(value.skippedCatalogs) ||
      value.skippedCatalogs.some((entry) => !isDeterministicLongRowsNotice(entry)))
  ) {
    return false;
  }
  if (value.unread === true) return false;
  if (
    value.unreadTables !== undefined &&
    (!Array.isArray(value.unreadTables) || value.unreadTables.length > 0)
  ) {
    return false;
  }
  if (value.truncated === true) return false;
  return true;
}

export async function matchEdgeCache(
  cacheKey: string,
  cache: EdgeCacheLike | undefined = getDefaultEdgeCache(),
): Promise<string | undefined> {
  if (!cache) return undefined;
  try {
    const hit = await cache.match(new Request(cacheKey, { method: 'GET' }));
    if (!hit) return undefined;
    const contentType = hit.headers.get('content-type') ?? '';
    if (
      hit.status !== 200 ||
      hit.headers.has('content-range') ||
      !contentType.toLowerCase().startsWith('application/json')
    ) {
      await hit.body?.cancel().catch(() => {});
      return undefined;
    }
    return await hit.text();
  } catch {
    return undefined;
  }
}

export async function storeEdgeCache(
  cacheKey: string,
  bodyJson: string,
  options: {
    cache?: EdgeCacheLike;
    waitUntil?: WaitUntil;
    ttlSec?: number;
  } = {},
): Promise<void> {
  const cache = options.cache ?? getDefaultEdgeCache();
  if (!cache) return;
  const ttlSec = options.ttlSec ?? DEFAULT_TTL_SEC;
  const response = new Response(bodyJson, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': `public, max-age=${ttlSec}`,
    },
  });
  const write = Promise.resolve()
    .then(() => cache.put(new Request(cacheKey, { method: 'GET' }), response))
    .catch(() => {});
  if (options.waitUntil) {
    options.waitUntil(write);
    return;
  }
  await write;
}

/** Runs an eligible public JSON route through `caches.default`, attaching `Server-Timing` and `X-DDK-Cache`. */
export async function respondWithEdgeCache(options: {
  origin?: string;
  endpoint: string;
  params: Record<string, unknown>;
  snapshots: readonly SearchSnapshot[];
  preSkippedCount?: number;
  eligible: boolean;
  edgeCache?: EdgeCacheLike;
  locals?: unknown;
  snapMs: number;
  totalStart: number;
  run: () => Promise<Record<string, unknown>>;
  transform?: (result: Record<string, unknown>) => Record<string, unknown>;
  onObserve?: (observation: EdgeCacheObservation) => void;
}): Promise<Response> {
  const safeObserve = (observation: EdgeCacheObservation) => {
    if (!options.onObserve) return;
    try {
      options.onObserve(observation);
    } catch {
      // Telemetry must never break a response.
    }
  };
  const pins = options.eligible
    ? pinsFromSnapshots(options.snapshots, options.preSkippedCount ?? 0)
    : undefined;
  const cacheKey =
    pins &&
    (await buildEdgeCacheKey({
      origin: options.origin,
      endpoint: options.endpoint,
      pins,
      params: options.params,
    }));
  if (cacheKey) {
    const hit = await matchEdgeCache(cacheKey, options.edgeCache);
    if (hit !== undefined) {
      const totalMs = performance.now() - options.totalStart;
      let hitCount: number | undefined;
      let hitZero: boolean | undefined;
      try {
        const parsed: unknown = JSON.parse(hit);
        if (isObject(parsed)) {
          hitCount = countResultItems(parsed);
          hitZero =
            Array.isArray(parsed.results) || Array.isArray(parsed.rows)
              ? hitCount === 0
              : undefined;
        }
      } catch {
        // Ignore unparseable cached JSON when sampling telemetry counts.
      }
      safeObserve({
        cacheStatus: 'hit',
        snapMs: options.snapMs,
        upstreamMs: 0,
        totalMs,
        degraded: false,
        ...(hitZero !== undefined ? { zeroHits: hitZero } : {}),
        ...(hitCount !== undefined ? { resultCount: hitCount } : {}),
        bytes: edgeTextEncoder.encode(hit).byteLength,
      });
      return jsonText(
        hit,
        200,
        timingHeaders({
          cache: 'hit',
          snapMs: options.snapMs,
          upstreamMs: 0,
          totalMs,
        }),
      );
    }
  }
  const upstreamStart = performance.now();
  const rawResult = await options.run();
  const upstreamMs = performance.now() - upstreamStart;
  const finalResult = options.transform ? options.transform(rawResult) : rawResult;
  const flags = observeResultFlags(finalResult);
  const bodyText = JSON.stringify(finalResult);
  const bytes = edgeTextEncoder.encode(bodyText).byteLength;
  if (cacheKey && isCacheablePayload(finalResult)) {
    await storeEdgeCache(cacheKey, bodyText, {
      cache: options.edgeCache,
      waitUntil: extractWaitUntil(options.locals),
    });
    const totalMs = performance.now() - options.totalStart;
    safeObserve({
      cacheStatus: 'miss',
      snapMs: options.snapMs,
      upstreamMs,
      totalMs,
      ...flags,
      bytes,
    });
    return jsonText(
      bodyText,
      200,
      timingHeaders({
        cache: 'miss',
        snapMs: options.snapMs,
        upstreamMs,
        totalMs,
      }),
    );
  }
  const totalMs = performance.now() - options.totalStart;
  safeObserve({
    cacheStatus: 'bypass',
    snapMs: options.snapMs,
    upstreamMs,
    totalMs,
    ...flags,
    bytes,
  });
  return jsonText(
    bodyText,
    200,
    timingHeaders({
      cache: 'bypass',
      snapMs: options.snapMs,
      upstreamMs,
      totalMs,
    }),
  );
}
