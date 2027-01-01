/**
 * Server-side Analytics Engine writer for `civic_product_events` (`api_call` only).
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 *
 * Anti-double-counting rule: server hooks ALWAYS write `blob1 = 'api_call'` and
 * `index1 = 'ddk:api_call'`, NEVER `event = 'search'` and NEVER raw query text in `blob6`.
 * Deployment domains are read solely from environment configuration (never hardcoded).
 */
import type { AnalyticsEngineDataPoint, AnalyticsEngineDatasetLike } from './worker-telemetry';

export const CIVIC_API_CALL_INDEX = 'ddk:api_call';
const CIVIC_SITE_SLUG = 'ddk';
const CIVIC_EVENT_NAME = 'api_call';

export type CivicApiSurface = 'api_search' | 'api_query' | 'api_sql' | 'api_read';
export type CivicApiRouteTemplate = '/api/search' | '/api/query' | '/api/sql' | '/api/read';
export type CivicApiEnginePath = 'ddk-row-search' | 'ddk-query' | 'ddk-sql' | 'r2-shard';
export type CivicApiStatus = 'ok' | 'zero' | 'degraded' | 'error';

export interface CivicTelemetryHostConfig {
  selfHost?: string;
  crossSiteHosts?: ReadonlySet<string>;
}

export interface CivicClientTelemetryConfig {
  endpoint: string;
  prodHost: string;
  crossSiteHosts: readonly string[];
}

export interface CivicApiCallInput {
  surface: CivicApiSurface;
  routeTemplate: CivicApiRouteTemplate;
  itemId?: string;
  enginePath: CivicApiEnginePath;
  status: CivicApiStatus;
  filters?: string;
  request?: Request;
  origin?: string | null;
  referer?: string | null;
  referrerKind?: string;
  colo?: string;
  latencyMs?: number;
  resultCount?: number;
  bytes?: number;
  httpStatus: number;
  selfHost?: string;
  crossSiteHosts?: ReadonlySet<string>;
}

const CHAR_DOT = 46;
const MAX_HOSTNAME_LEN = 253;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;
const IPV4_HOST_RE = /^\d+(?:\.\d+){3}$/;
const SAFE_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SAFE_ID_SEGMENT_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?::[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)*$/;
const SAFE_FILTER_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const SSN_DASH_RE = /^\d{3}-\d{2}-\d{4}$/;
const SSN_PLAIN_RE = /^\d{9}$/;
const LOOPBACK_IPV4_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const LOOPBACK_IPV6_MAPPED_RE = /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.)/i;
const utf8Encoder = new TextEncoder();

function trimTrailingChar(value: string, charCode: number): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === charCode) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function sanitizeCivicText(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(CONTROL_CHARS_RE, ' ').trim().replace(/\s+/g, ' ').slice(0, maxLen).trimEnd();
}

function sanitizeColo(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8);
}

/** Validates one public catalog/dataset/recipe identifier segment, rejecting URLs, emails, SSNs, and whitespace. */
export function sanitizeCivicIdentifier(raw: string | null | undefined, maxLen = 96): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || trimmed.includes('..')) return '';
  if (SSN_DASH_RE.test(trimmed) || SSN_PLAIN_RE.test(trimmed)) return '';
  return SAFE_ID_SEGMENT_RE.test(trimmed) ? trimmed : '';
}

/** Validates a public `item_id` (`segment` or `catalog/dataset`), returning `''` on unsafe input. */
export function sanitizeCivicItemId(raw: string | null | undefined, maxLen = 96): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return '';
  const parts = trimmed.split('/');
  if (parts.length < 1 || parts.length > 2) return '';
  const clean: string[] = [];
  for (const part of parts) {
    const safe = sanitizeCivicIdentifier(part, maxLen);
    if (!safe) return '';
    clean.push(safe);
  }
  const joined = clean.join('/');
  return joined.length <= maxLen ? joined : '';
}

/** Validates `&`-separated `key=value` filter pairs, dropping any segment containing URLs, emails, or unsafe chars. */
export function sanitizeCivicFilters(raw: string | null | undefined, maxLen = 120): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const kept: string[] = [];
  let usedLen = 0;
  for (const segment of raw.split('&')) {
    const trimmed = segment.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0 || eq >= trimmed.length - 1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!SAFE_FILTER_KEY_RE.test(key)) continue;
    const safeVal = sanitizeCivicIdentifier(val, 96);
    if (!safeVal) continue;
    const pair = `${key}=${safeVal}`;
    const nextLen = usedLen + (kept.length > 0 ? 1 : 0) + pair.length;
    if (nextLen > maxLen) break;
    kept.push(pair);
    usedLen = nextLen;
  }
  return kept.join('&');
}

function clampNonNegativeInt(value: number | undefined, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.round(value), max);
}

function normalizeHostname(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  host = trimTrailingChar(host, CHAR_DOT);
  return host || undefined;
}

function hostnameOf(rawUrl: string | null | undefined): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return normalizeHostname(parsed.hostname);
  } catch {
    return undefined;
  }
}

/** Returns true when a hostname resolves to a loopback or unspecified local address. */
export function isLoopbackHostname(rawHostname: string | undefined): boolean {
  const host = normalizeHostname(rawHostname);
  if (!host) return false;
  return (
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    LOOPBACK_IPV4_RE.test(host) ||
    LOOPBACK_IPV6_MAPPED_RE.test(host)
  );
}

/** Returns true when a URL targets a loopback or local address (`localhost`, `127.0.0.0/8`, `0.0.0.0`, `::1`). */
export function isLoopbackUrl(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    return isLoopbackHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

/** Extracts a normalized non-loopback public hostname from a configured site URL (`DDK_SITE_URL`). */
export function parseConfiguredSiteHost(rawSiteUrl: unknown): string | undefined {
  if (typeof rawSiteUrl !== 'string' || !rawSiteUrl.trim()) return undefined;
  const host = hostnameOf(rawSiteUrl);
  if (
    !host ||
    host.length > MAX_HOSTNAME_LEN ||
    isLoopbackHostname(host) ||
    host.endsWith('.internal')
  ) {
    return undefined;
  }
  if (host.includes(':') || IPV4_HOST_RE.test(host) || !SAFE_HOSTNAME_RE.test(host)) {
    return undefined;
  }
  return host;
}

/** Validates an HTTPS non-loopback collector endpoint URL (`DDK_TELEMETRY_ENDPOINT`). */
export function parseConfiguredTelemetryEndpoint(rawEndpoint: unknown): string | undefined {
  if (typeof rawEndpoint !== 'string' || !rawEndpoint.trim()) return undefined;
  try {
    const parsed = new URL(rawEndpoint.trim());
    if (parsed.protocol !== 'https:') return undefined;
    const host = normalizeHostname(parsed.hostname);
    if (
      !host ||
      host.length > MAX_HOSTNAME_LEN ||
      isLoopbackHostname(host) ||
      host.endsWith('.internal')
    ) {
      return undefined;
    }
    if (host.includes(':') || IPV4_HOST_RE.test(host) || !SAFE_HOSTNAME_RE.test(host)) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

/** Parses a comma-separated list of sibling hostnames (`DDK_TELEMETRY_CROSS_SITE_HOSTS`). */
export function parseCrossSiteHosts(raw: unknown): ReadonlySet<string> {
  if (typeof raw !== 'string' || !raw.trim()) return new Set();
  const hosts = new Set<string>();
  for (const part of raw.split(',')) {
    const host = normalizeHostname(part);
    if (
      host &&
      host.length <= MAX_HOSTNAME_LEN &&
      !isLoopbackHostname(host) &&
      !host.includes(':') &&
      !IPV4_HOST_RE.test(host) &&
      SAFE_HOSTNAME_RE.test(host)
    ) {
      hosts.add(host);
    }
  }
  return hosts;
}

/**
 * Classifies an API caller's `Origin` (or `Referer` fallback) into a coarse privacy-safe
 * `referrer_kind` label without leaking paths, query strings, or raw IP addresses.
 */
export function deriveOriginReferrerKind(
  origin: string | null | undefined,
  referer?: string | null,
  options: {
    selfHost?: string;
    requestHost?: string;
    crossSiteHosts?: ReadonlySet<string>;
  } = {},
): string {
  const host = hostnameOf(origin) ?? hostnameOf(referer);
  if (!host) return 'direct';
  const selfHost = normalizeHostname(options.selfHost);
  const requestHost = normalizeHostname(options.requestHost);
  if ((selfHost && host === selfHost) || (requestHost && host === requestHost)) {
    return 'internal';
  }
  const crossSiteHosts = options.crossSiteHosts;
  if (crossSiteHosts?.has(host)) {
    return `cross_site:${host}`.slice(0, 64);
  }
  if (host.startsWith('www.')) {
    const bare = host.slice(4);
    if (crossSiteHosts?.has(bare)) {
      return `cross_site:${bare}`.slice(0, 64);
    }
  }
  if (host.length > MAX_HOSTNAME_LEN || host.includes(':') || IPV4_HOST_RE.test(host)) {
    return 'external:other';
  }
  const cleanHost = trimTrailingChar(host.replace(/[^a-z0-9.-]/g, ''), CHAR_DOT);
  if (
    !cleanHost ||
    cleanHost.length > MAX_HOSTNAME_LEN ||
    IPV4_HOST_RE.test(cleanHost) ||
    !SAFE_HOSTNAME_RE.test(cleanHost)
  ) {
    return 'external:other';
  }
  return `external:${cleanHost}`.slice(0, 64);
}

/** Extracts Cloudflare `request.cf.colo` when present without assuming Workers types. */
export function extractRequestColo(request?: Request): string {
  if (!request || typeof request !== 'object' || !('cf' in request)) return '';
  const cf = (request as { cf?: unknown }).cf;
  if (!cf || typeof cf !== 'object') return '';
  const colo = (cf as { colo?: unknown }).colo;
  return typeof colo === 'string' ? sanitizeColo(colo) : '';
}

/** UTF-8 byte length of a serialized JSON payload. */
export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/** Summarizes row count and coarse status from a `/api/query`, `/api/sql`, or `/api/read` payload. */
export function summarizeDataResponse(result: unknown): {
  resultCount: number;
  status: CivicApiStatus;
} {
  if (!result || typeof result !== 'object') {
    return { resultCount: 0, status: 'ok' };
  }
  const rec = result as {
    status?: unknown;
    degraded?: unknown;
    outcome?: unknown;
    rows?: unknown;
    returned?: unknown;
  };
  const resultCount = Array.isArray(rec.rows)
    ? rec.rows.length
    : typeof rec.returned === 'number' && Number.isFinite(rec.returned) && rec.returned >= 0
      ? Math.round(rec.returned)
      : 0;
  if (rec.status === 'refused') return { resultCount, status: 'error' };
  if (
    rec.status === 'unknown' ||
    rec.degraded === true ||
    rec.outcome === 'incomplete' ||
    rec.outcome === 'interrupted'
  ) {
    return { resultCount, status: 'degraded' };
  }
  return { resultCount, status: resultCount === 0 ? 'zero' : 'ok' };
}

/**
 * Builds the exact 14-blob / 6-double `civic_product_events` data point for server-side `api_call`.
 */
export function buildCivicApiCallDataPoint(
  event: CivicApiCallInput,
  config?: CivicTelemetryHostConfig,
): AnalyticsEngineDataPoint {
  const requestHost = hostnameOf(event.request?.url);
  const origin = event.origin !== undefined ? event.origin : event.request?.headers.get('origin');
  const referer =
    event.referer !== undefined ? event.referer : event.request?.headers.get('referer');
  const selfHost = event.selfHost ?? config?.selfHost;
  const crossSiteHosts = event.crossSiteHosts ?? config?.crossSiteHosts;
  const referrerKind = sanitizeCivicText(
    event.referrerKind ??
      deriveOriginReferrerKind(origin, referer, {
        ...(selfHost ? { selfHost } : {}),
        ...(requestHost ? { requestHost } : {}),
        ...(crossSiteHosts ? { crossSiteHosts } : {}),
      }),
    64,
  );
  const colo = sanitizeColo(event.colo ?? extractRequestColo(event.request));

  return {
    indexes: [CIVIC_API_CALL_INDEX],
    blobs: [
      CIVIC_EVENT_NAME,
      CIVIC_SITE_SLUG,
      sanitizeCivicText(event.surface, 48),
      sanitizeCivicText(event.routeTemplate, 96),
      sanitizeCivicItemId(event.itemId, 96),
      '',
      sanitizeCivicText(event.enginePath, 40),
      '',
      '',
      sanitizeCivicText(event.status, 32),
      '',
      sanitizeCivicFilters(event.filters, 120),
      referrerKind,
      colo,
    ],
    doubles: [
      clampNonNegativeInt(event.latencyMs),
      clampNonNegativeInt(event.resultCount),
      0,
      clampNonNegativeInt(event.bytes),
      clampNonNegativeInt(event.httpStatus, 999),
      1,
    ],
  };
}

/** Fire-and-forget `civic_product_events` writer: no-op when absent or loopback, never throws. */
export function writeCivicApiCall(
  binding: AnalyticsEngineDatasetLike | undefined,
  event: CivicApiCallInput,
  config?: CivicTelemetryHostConfig,
): void {
  if (!binding || typeof binding.writeDataPoint !== 'function') return;
  if (event.request && isLoopbackUrl(event.request.url)) return;
  try {
    binding.writeDataPoint(buildCivicApiCallDataPoint(event, config));
  } catch {
    // Telemetry must never break an API response.
  }
}
