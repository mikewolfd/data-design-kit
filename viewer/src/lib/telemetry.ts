/**
 * Privacy-preserving, zero-dependency browser telemetry for public viewer deployments.
 *
 * Strictly gated by deployment attributes rendered on `<html>` only in public audience mode
 * (`data-ddk-telemetry-endpoint`, `data-ddk-telemetry-host`, optional `data-ddk-telemetry-cross-hosts`)
 * and verified against `window.location.hostname`. Disabled on loopback hosts, preview hosts,
 * SSR, and local audience mode. Zero cookies, zero storage, zero console noise, plain-string
 * `navigator.sendBeacon`.
 */

export type CivicClientEventName =
  'view_open' | 'search' | 'result_click' | 'action' | 'data_perf' | 'client_error';

export interface CivicClientEvent {
  event: CivicClientEventName;
  surface?: string;
  route_template?: string;
  item_id?: string;
  query_norm?: string;
  engine_path?: string;
  result_kind?: string;
  action_name?: string;
  status?: string;
  search_id?: string;
  filters?: string;
  referrer_kind?: string;
  latency_ms?: number;
  result_count?: number;
  rank?: number;
  bytes?: number;
  http_status?: number;
}

export interface RuntimeTelemetryConfig {
  endpoint: string;
  prodHost: string;
  crossSiteHosts: ReadonlySet<string>;
}

const KNOWN_ROUTES = new Set([
  '/',
  '/find',
  '/dataset',
  '/table',
  '/ask',
  '/follow',
  '/connections',
  '/changes',
  '/sources',
  '/how-it-works',
  '/add-data',
]);

const ROUTE_SURFACES: Readonly<Record<string, string>> = Object.freeze({
  '/': 'home',
  '/find': 'find',
  '/dataset': 'dataset',
  '/table': 'table',
  '/ask': 'ask',
  '/follow': 'follow',
  '/connections': 'connections',
  '/changes': 'changes',
  '/sources': 'sources',
  '/how-it-works': 'how_it_works',
  '/add-data': 'add_data',
});

const CHAR_DOT = 46;
const CHAR_SLASH = 47;
const MAX_HOSTNAME_LEN = 253;
const MAX_SCRUB_INPUT_CHARS = 2048;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;
const URL_IN_TEXT_RE = /https?:\/\/\S+/i;
const STANDALONE_ZIP_RE = /^(\d{3})\d{2}(?:[-\s]\d{4})?$/;
const KEYED_ZIP_RE = /\b(zip(?:code)?[=:\s]+)(\d{3})\d{2}(?:[-\s]?\d{4})?\b/g;
const EMBEDDED_ZIP4_RE = /\b(\d{3})\d{2}-\d{4}\b/g;
const EMAIL_RE = /(?<![a-z0-9._%+-])[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/g;
const SSN_DASH_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const SSN_PLAIN_RE = /\b\d{9}\b/g;
const SSN_DASH_EXACT_RE = /^\d{3}-\d{2}-\d{4}$/;
const SSN_PLAIN_EXACT_RE = /^\d{9}$/;
const PHONE_RE =
  /(?<!\d)(?:\+?1[-.\s]?)?(?:\([2-9]\d{2}\)[-.\s]?|[2-9]\d{2}[-.\s]?)[2-9]\d{2}[-.\s]?\d{4}(?!\d)/g;
const STREET_ADDR_RE =
  /\b(\d{1,5})((?:\s+[a-z0-9.'-]+){1,4})\s+(st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|way|pl|place|pkwy|parkway|cir|circle|ter|terrace|trl|trail)\b\.?/g;
const IPV4_HOST_RE = /^\d+(?:\.\d+){3}$/;
const SAFE_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SAFE_ID_SEGMENT_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?::[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)*$/;
const SAFE_FILTER_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const LOOPBACK_IPV4_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

const AMBIGUOUS_STREET_SUFFIXES = new Set(['place', 'court', 'drive', 'way', 'trail']);
const CIVIC_NON_STREET_WORDS = new Set([
  'polling',
  'voting',
  'election',
  'elections',
  'supreme',
  'district',
  'federal',
  'appeals',
  'circuit',
  'tax',
  'bankruptcy',
  'claims',
  'military',
  'municipal',
  'superior',
  'appellate',
  'registration',
  'voter',
  'voters',
  'ballot',
  'paper',
  'audit',
  'budget',
  'rights',
  'reform',
  'bill',
  'act',
  'hearing',
  'hearings',
  'congress',
  'senate',
  'house',
]);

const initializedDocuments = new WeakSet<object>();

function trimTrailingChar(value: string, charCode: number): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === charCode) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function cleanText(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(CONTROL_CHARS_RE, ' ').trim().replace(/\s+/g, ' ').slice(0, maxLen).trimEnd();
}

function sanitizeIdentifierSegment(raw: string | null | undefined, maxLen = 96): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || trimmed.includes('..')) return '';
  if (SSN_DASH_EXACT_RE.test(trimmed) || SSN_PLAIN_EXACT_RE.test(trimmed)) return '';
  return SAFE_ID_SEGMENT_RE.test(trimmed) ? trimmed : '';
}

/** Validates a public `item_id` (`segment` or `catalog/dataset`), returning `''` on unsafe input. */
export function sanitizeItemId(raw: string | null | undefined, maxLen = 96): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return '';
  const parts = trimmed.split('/');
  if (parts.length < 1 || parts.length > 2) return '';
  const clean: string[] = [];
  for (const part of parts) {
    const safe = sanitizeIdentifierSegment(part, maxLen);
    if (!safe) return '';
    clean.push(safe);
  }
  const joined = clean.join('/');
  return joined.length <= maxLen ? joined : '';
}

/** Validates `&`-separated `key=value` filter pairs, dropping unsafe URLs, emails, or invalid tokens. */
export function sanitizeClientFilters(raw: string | null | undefined, maxLen = 120): string {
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
    const safeVal = sanitizeIdentifierSegment(val, 96);
    if (!safeVal) continue;
    const pair = `${key}=${safeVal}`;
    const nextLen = usedLen + (kept.length > 0 ? 1 : 0) + pair.length;
    if (nextLen > maxLen) break;
    kept.push(pair);
    usedLen = nextLen;
  }
  return kept.join('&');
}

function normalizeHost(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return trimTrailingChar(host, CHAR_DOT);
}

function isLocalHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    LOOPBACK_IPV4_RE.test(host) ||
    host.endsWith('.internal')
  );
}

function parseSafeHostname(raw: string | undefined): string | undefined {
  const host = normalizeHost(raw);
  if (
    !host ||
    host.length > MAX_HOSTNAME_LEN ||
    isLocalHost(host) ||
    host.includes(':') ||
    IPV4_HOST_RE.test(host)
  ) {
    return undefined;
  }
  return SAFE_HOSTNAME_RE.test(host) ? host : undefined;
}

function parseSafeEndpoint(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return undefined;
    if (!parseSafeHostname(parsed.hostname)) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function parseHostSet(raw: string | undefined): ReadonlySet<string> {
  if (typeof raw !== 'string' || !raw.trim()) return new Set();
  const hosts = new Set<string>();
  for (const part of raw.split(',')) {
    const safe = parseSafeHostname(part);
    if (safe) hosts.add(safe);
  }
  return hosts;
}

/** Reads telemetry configuration emitted on `<html>` by `Screen.astro` (absent in local mode). */
export function readRuntimeTelemetryConfig(): RuntimeTelemetryConfig | undefined {
  if (typeof document === 'undefined') return undefined;
  const root = document.documentElement;
  if (!root || !root.dataset) return undefined;
  const endpoint = parseSafeEndpoint(root.dataset.ddkTelemetryEndpoint);
  const prodHost = parseSafeHostname(root.dataset.ddkTelemetryHost);
  if (!endpoint || !prodHost) return undefined;
  return {
    endpoint,
    prodHost,
    crossSiteHosts: parseHostSet(root.dataset.ddkTelemetryCrossHosts),
  };
}

function activeTelemetryConfig(): RuntimeTelemetryConfig | undefined {
  if (
    typeof window === 'undefined' ||
    typeof navigator === 'undefined' ||
    typeof navigator.sendBeacon !== 'function'
  ) {
    return undefined;
  }
  const config = readRuntimeTelemetryConfig();
  if (!config) return undefined;
  const currentHost = normalizeHost(window.location?.hostname);
  if (!currentHost || currentHost !== config.prodHost) return undefined;
  return config;
}

function extractSafeUrlHost(urlText: string): string {
  let host = '';
  try {
    host = new URL(urlText).hostname.toLowerCase();
  } catch {
    let rest = urlText.replace(/^https?:\/\//i, '');
    const cut = rest.search(/[/?#]/);
    if (cut !== -1) rest = rest.slice(0, cut);
    const at = rest.lastIndexOf('@');
    if (at !== -1) rest = rest.slice(at + 1);
    const colon = rest.lastIndexOf(':');
    if (colon !== -1 && /^\d+$/.test(rest.slice(colon + 1))) {
      rest = rest.slice(0, colon);
    }
    host = rest.toLowerCase();
  }
  host = trimTrailingChar(host, CHAR_DOT);
  if (!host || host.length > MAX_HOSTNAME_LEN || host.includes(':') || IPV4_HOST_RE.test(host)) {
    return '[redacted]';
  }
  const safeHost = trimTrailingChar(host.replace(/[^a-z0-9.-]/g, ''), CHAR_DOT);
  return safeHost &&
    safeHost.length <= MAX_HOSTNAME_LEN &&
    !IPV4_HOST_RE.test(safeHost) &&
    SAFE_HOSTNAME_RE.test(safeHost)
    ? `url:${safeHost}`.slice(0, 120)
    : '[redacted]';
}

function redactStreetAddress(
  match: string,
  _houseNum: string,
  middleTokens: string,
  suffix: string,
): string {
  if (AMBIGUOUS_STREET_SUFFIXES.has(suffix)) {
    const words = middleTokens.trim().split(/\s+/);
    if (words.some((word) => CIVIC_NON_STREET_WORDS.has(word))) {
      return match;
    }
  }
  return '[redacted]';
}

/**
 * Defense-in-depth client query scrubber matching `civic_product_events` server rules.
 * Collapses URLs to `url:<host>`, standalone/delimited ZIPs to `zip:<3>xx`, and redacts
 * emails, SSNs, phone numbers, and street addresses while preserving civic citations & terms.
 */
export function scrubDdkQuery(raw: string): string {
  if (typeof raw !== 'string') return '';
  const bounded = raw.length > MAX_SCRUB_INPUT_CHARS ? raw.slice(0, MAX_SCRUB_INPUT_CHARS) : raw;
  let text = bounded.replace(CONTROL_CHARS_RE, ' ').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!text) return '';

  const urlMatch = URL_IN_TEXT_RE.exec(text);
  if (urlMatch) {
    return extractSafeUrlHost(urlMatch[0]);
  }

  const zipMatch = STANDALONE_ZIP_RE.exec(text);
  if (zipMatch) {
    return `zip:${zipMatch[1]}xx`;
  }

  text = text.replace(KEYED_ZIP_RE, '$1$2xx').replace(EMBEDDED_ZIP4_RE, 'zip:$1xx');
  if (text.includes('@')) {
    text = text.replace(EMAIL_RE, '[redacted]');
  }
  text = text
    .replace(SSN_DASH_RE, '[redacted]')
    .replace(SSN_PLAIN_RE, '[redacted]')
    .replace(PHONE_RE, '[redacted]')
    .replace(STREET_ADDR_RE, redactStreetAddress)
    .replace(/\s+/g, ' ')
    .trim();

  return text.slice(0, 120).trimEnd();
}

/** Strict production gate: enabled ONLY when runtime config is present and hostname matches `prodHost`. */
export function isTelemetryEnabled(): boolean {
  return activeTelemetryConfig() !== undefined;
}

/** Maps a pathname to a bounded, parameterized route template in O(N) time. */
export function routeTemplateOf(pathname: string): string {
  if (typeof pathname !== 'string' || !pathname) return '/';
  const normalized = trimTrailingChar(pathname, CHAR_SLASH) || '/';
  return KNOWN_ROUTES.has(normalized) ? normalized : '/other';
}

/** Maps a route template to a coarse surface slug. */
export function surfaceOf(routeTemplate: string): string {
  return ROUTE_SURFACES[routeTemplate] ?? 'page';
}

/** Extracts ONLY strict safe catalog/dataset identifiers from URL parameters (rejecting URLs/PII). */
export function itemIdOf(params: URLSearchParams): string {
  const catalog = sanitizeIdentifierSegment(params.get('catalog'), 48);
  const dataset = sanitizeIdentifierSegment(params.get('dataset'), 48);
  if (catalog && dataset) return `${catalog}/${dataset}`.slice(0, 96);
  return (catalog || dataset).slice(0, 96);
}

/** Classifies an outbound or referrer hostname into a coarse site/external label. */
export function classifyHostKind(
  hostname: string,
  config?: Pick<RuntimeTelemetryConfig, 'prodHost' | 'crossSiteHosts'>,
): string {
  const host = normalizeHost(hostname);
  if (!host) return 'direct';
  const active = config ?? readRuntimeTelemetryConfig();
  if (active?.prodHost && host === active.prodHost) return 'internal';
  if (active?.crossSiteHosts?.has(host)) return `cross_site:${host}`.slice(0, 64);
  if (host.startsWith('www.')) {
    const bare = host.slice(4);
    if (active?.crossSiteHosts?.has(bare)) return `cross_site:${bare}`.slice(0, 64);
  }
  if (host.length > MAX_HOSTNAME_LEN || host.includes(':') || IPV4_HOST_RE.test(host)) {
    return 'external:other';
  }
  const safeHost = trimTrailingChar(host.replace(/[^a-z0-9.-]/g, ''), CHAR_DOT);
  if (
    !safeHost ||
    safeHost.length > MAX_HOSTNAME_LEN ||
    IPV4_HOST_RE.test(safeHost) ||
    !SAFE_HOSTNAME_RE.test(safeHost)
  ) {
    return 'external:other';
  }
  return `external:${safeHost}`.slice(0, 64);
}

/** Derives coarse `referrer_kind` from `document.referrer` without leaking paths or queries. */
export function deriveClientReferrerKind(
  referrer: string | undefined,
  config?: Pick<RuntimeTelemetryConfig, 'prodHost' | 'crossSiteHosts'>,
): string {
  if (typeof referrer !== 'string' || !referrer.trim()) return 'direct';
  try {
    const parsed = new URL(referrer);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'direct';
    return classifyHostKind(parsed.hostname, config);
  } catch {
    return 'direct';
  }
}

/** Generates an ephemeral in-memory correlation ID (`<= 16` alphanumeric chars) for search -> click. */
export function newSearchId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      let hex = '';
      for (const byte of bytes) {
        hex += byte.toString(16).padStart(2, '0');
      }
      return `s${hex}`;
    }
  } catch {
    // Fall back to Math.random below.
  }
  return `s${Math.random().toString(36).slice(2, 14).padEnd(11, '0')}`.slice(0, 12);
}

/** Reads the current browser route template, surface, and public catalog/dataset item ID. */
export function currentPageContext(): {
  routeTemplate: string;
  surface: string;
  itemId: string;
} {
  if (typeof window === 'undefined' || !window.location) {
    return { routeTemplate: '/', surface: 'page', itemId: '' };
  }
  const routeTemplate = routeTemplateOf(window.location.pathname || '/');
  return {
    routeTemplate,
    surface: surfaceOf(routeTemplate),
    itemId: itemIdOf(new URLSearchParams(window.location.search || '')),
  };
}

/** Sends one cookieless JSON beacon to the configured HTTPS collector when enabled on `prodHost`. */
export function sendCivicEvent(payload: CivicClientEvent): boolean {
  const config = activeTelemetryConfig();
  if (!config) return false;
  const sanitized: CivicClientEvent = { ...payload };
  if (sanitized.item_id !== undefined) {
    const safeItem = sanitizeItemId(sanitized.item_id, 96);
    if (safeItem) sanitized.item_id = safeItem;
    else delete sanitized.item_id;
  }
  if (sanitized.filters !== undefined) {
    const safeFilters = sanitizeClientFilters(sanitized.filters, 120);
    if (safeFilters) sanitized.filters = safeFilters;
    else delete sanitized.filters;
  }
  try {
    return navigator.sendBeacon(config.endpoint, JSON.stringify(sanitized));
  } catch {
    return false;
  }
}

/** Emits one settled client `search` event with ephemeral `search_id` and scrubbed `query_norm`. */
export function trackSearch(options: {
  query: string;
  searchId: string;
  latencyMs: number;
  resultCount: number;
  status: 'ok' | 'zero' | 'degraded';
  filters?: string;
}): boolean {
  const queryNorm = scrubDdkQuery(options.query);
  if (!queryNorm) return false;
  const payload: CivicClientEvent = {
    event: 'search',
    surface: 'find',
    route_template: '/find',
    query_norm: queryNorm,
    engine_path: 'ddk-search',
    status: options.status,
    search_id: cleanText(options.searchId, 16),
    latency_ms: Math.max(0, Math.round(options.latencyMs)),
    result_count: Math.max(0, Math.trunc(options.resultCount)),
  };
  const filters = sanitizeClientFilters(options.filters, 120);
  if (filters) payload.filters = filters;
  return sendCivicEvent(payload);
}

/** Emits one `result_click` linked by `search_id` with 1-based `rank`. */
export function trackResultClick(options: {
  searchId: string;
  itemId: string;
  resultKind: 'dataset' | 'row';
  rank: number;
}): boolean {
  const searchId = cleanText(options.searchId, 16);
  if (!searchId) return false;
  const safeItem = sanitizeItemId(options.itemId, 96);
  return sendCivicEvent({
    event: 'result_click',
    surface: 'find',
    route_template: '/find',
    ...(safeItem ? { item_id: safeItem } : {}),
    result_kind: options.resultKind,
    search_id: searchId,
    rank: Math.max(1, Math.trunc(options.rank)),
    status: 'ok',
  });
}

/** Emits one user `action` event (export, copy SQL/citation, Explore with AI, outbound link). */
export function trackAction(options: {
  surface?: string;
  routeTemplate?: string;
  itemId?: string;
  actionName: string;
  status?: string;
  resultCount?: number;
  bytes?: number;
  referrerKind?: string;
}): boolean {
  const ctx = currentPageContext();
  const payload: CivicClientEvent = {
    event: 'action',
    surface: cleanText(options.surface ?? ctx.surface, 48),
    route_template: cleanText(options.routeTemplate ?? ctx.routeTemplate, 96),
    action_name: cleanText(options.actionName, 40),
    status: cleanText(options.status ?? 'ok', 32),
  };
  const itemId = sanitizeItemId(options.itemId ?? ctx.itemId, 96);
  if (itemId) payload.item_id = itemId;
  if (typeof options.resultCount === 'number' && Number.isFinite(options.resultCount)) {
    payload.result_count = Math.max(0, Math.trunc(options.resultCount));
  }
  if (typeof options.bytes === 'number' && Number.isFinite(options.bytes)) {
    payload.bytes = Math.max(0, Math.round(options.bytes));
  }
  const referrerKind = cleanText(options.referrerKind, 64);
  if (referrerKind) payload.referrer_kind = referrerKind;
  return sendCivicEvent(payload);
}

/** Emits one client `data_perf` timing event (DuckDB-WASM export/SQL or server SQL/query run). */
export function trackDataPerf(options: {
  surface?: string;
  routeTemplate?: string;
  itemId?: string;
  enginePath: 'duckdb-wasm' | 'ddk-sql' | 'ddk-query';
  status: 'ok' | 'zero' | 'degraded' | 'error';
  latencyMs: number;
  resultCount?: number;
  bytes?: number;
  httpStatus?: number;
}): boolean {
  const ctx = currentPageContext();
  const payload: CivicClientEvent = {
    event: 'data_perf',
    surface: cleanText(options.surface ?? ctx.surface, 48),
    route_template: cleanText(options.routeTemplate ?? ctx.routeTemplate, 96),
    engine_path: options.enginePath,
    status: options.status,
    latency_ms: Math.max(0, Math.round(options.latencyMs)),
  };
  const itemId = sanitizeItemId(options.itemId ?? ctx.itemId, 96);
  if (itemId) payload.item_id = itemId;
  if (typeof options.resultCount === 'number' && Number.isFinite(options.resultCount)) {
    payload.result_count = Math.max(0, Math.trunc(options.resultCount));
  }
  if (typeof options.bytes === 'number' && Number.isFinite(options.bytes)) {
    payload.bytes = Math.max(0, Math.round(options.bytes));
  }
  if (typeof options.httpStatus === 'number' && Number.isFinite(options.httpStatus)) {
    payload.http_status = Math.min(999, Math.max(0, Math.trunc(options.httpStatus)));
  }
  return sendCivicEvent(payload);
}

/**
 * Bootstraps page-level telemetry once per document when active on the configured production host:
 * - Emits ONE `view_open` beacon with parameterized route template, public `item_id`, and `referrer_kind`.
 * - Installs ONE delegated click listener for outbound / cross-site links and `[data-explore-ai]` buttons.
 */
export function initPageTelemetry(): void {
  const config = activeTelemetryConfig();
  if (!config || typeof document === 'undefined') return;
  if (initializedDocuments.has(document)) return;
  initializedDocuments.add(document);

  const ctx = currentPageContext();
  sendCivicEvent({
    event: 'view_open',
    surface: ctx.surface,
    route_template: ctx.routeTemplate,
    ...(ctx.itemId ? { item_id: ctx.itemId } : {}),
    referrer_kind: deriveClientReferrerKind(document.referrer, config),
    status: 'ok',
  });

  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!target || typeof (target as Element).closest !== 'function') return;
    const element = target as Element;

    const aiTrigger = element.closest('[data-explore-ai]');
    if (aiTrigger) {
      trackAction({ actionName: 'ask_ai_open', status: 'ok' });
      return;
    }

    const link = element.closest('a[href]');
    const href = link?.getAttribute('href');
    if (!href) return;
    let dest: URL;
    try {
      dest = new URL(href, window.location.href);
    } catch {
      return;
    }
    if (dest.protocol !== 'http:' && dest.protocol !== 'https:') return;
    const destHost = normalizeHost(dest.hostname);
    if (!destHost || destHost === normalizeHost(window.location.hostname)) return;

    const targetKind = classifyHostKind(destHost, config);
    const actionName = targetKind.startsWith('cross_site:') ? 'cross_site' : 'outbound_source';
    const pageCtx = currentPageContext();
    const safeHostItem = targetKind.replace(/^(?:cross_site|external):/, '');
    trackAction({
      surface: pageCtx.surface,
      routeTemplate: pageCtx.routeTemplate,
      itemId: pageCtx.itemId || safeHostItem,
      actionName,
      status: 'ok',
      referrerKind: targetKind,
    });
  });
}
