/**
 * Zero-dependency Web-Standard telemetry helpers for structured Worker logs and Analytics Engine.
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 */

export const ANALYTICS_ENGINE_MAX_BLOBS = 20;
export const ANALYTICS_ENGINE_MAX_DOUBLES = 20;
export const ANALYTICS_ENGINE_MAX_INDEXES = 1;
export const ANALYTICS_ENGINE_MAX_INDEX_BYTES = 96;
export const ANALYTICS_ENGINE_MAX_TOTAL_BLOB_BYTES = 16_384;
export const TELEMETRY_MAX_BLOB_BYTES = 256;
export const TELEMETRY_MAX_MESSAGE_BYTES = 512;

export interface AnalyticsEngineDataPoint {
  blobs?: string[];
  doubles?: number[];
  indexes?: string[];
}

export interface AnalyticsEngineDatasetLike {
  writeDataPoint(event?: AnalyticsEngineDataPoint): void;
}

export type TelemetryCacheStatus = 'hit' | 'miss' | 'bypass' | 'none';

/**
 * Structured metric written to `SEARCH_ANALYTICS` (`ddk_search_metrics`):
 *   index1:  `${worker}:${catalog}` (UTF-8 <= 96 bytes)
 *   blob1:   worker
 *   blob2:   route
 *   blob3:   catalog
 *   blob4:   cacheStatus (`hit` | `miss` | `bypass` | `none`)
 *   blob5:   mode (`sparse` | `hybrid` | `neighbors` | `paths` | `analytics` | `meta` | `record` | `capabilities` | `none`)
 *   blob6:   errorCode (`none` on success)
 *   blob7:   statusClass (`2xx` | `4xx` | `5xx` | `other`)
 *   double1: status (HTTP status code)
 *   double2: totalMs
 *   double3: snapMs
 *   double4: upstreamMs
 *   double5: subrequests
 *   double6: degraded (0 | 1)
 *   double7: zeroHits (0 | 1)
 *   double8: wasmError (0 | 1)
 */
export interface WorkerMetricEvent {
  worker: string;
  route: string;
  catalog?: string;
  status: number;
  cacheStatus?: TelemetryCacheStatus;
  mode?: string;
  errorCode?: string;
  degraded?: boolean;
  zeroHits?: boolean;
  wasmError?: boolean;
  snapMs?: number;
  upstreamMs?: number;
  totalMs?: number;
  subrequests?: number;
}

export interface StructuredLogEvent {
  event: string;
  worker: string;
  route: string;
  catalog?: string;
  status: number;
  errorCode?: string;
  degraded?: boolean;
  cacheStatus?: TelemetryCacheStatus;
  subrequests?: number;
  durationMs?: number;
  zeroHits?: boolean;
  wasmError?: boolean;
  message?: string;
}

export interface StructuredLogPayload {
  event: string;
  worker: string;
  route: string;
  catalog: string;
  status: number;
  errorCode: string;
  degraded: boolean;
  cacheStatus: TelemetryCacheStatus;
  subrequests: number;
  durationMs: number;
  zeroHits: boolean;
  wasmError: boolean;
  message?: string;
}

const textEncoder = new TextEncoder();

const MAX_REDACT_INPUT_CHARS = 2048;

const WASM_ERROR_RE =
  /(?:RuntimeError:\s*unreachable|WebAssembly\.(?:RuntimeError|LinkError|CompileError)|memory access out of bounds|table index is out of bounds|null function or function signature mismatch|indirect call|wasm[\s_-]*trap|out of memory|exceededMemory|integer divide by zero|integer overflow|call stack size exceeded|stack overflow)/i;

const CRLF_RE = /\r\n?/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;
const JSON_KV_SECRET_RE =
  /"([a-z0-9_-]*(?:authorization|cookie|set-cookie|token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|cf-access-client-(?:secret|id)|webhook(?:_url)?|auth)[a-z0-9_-]*)"\s*:\s*(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,}]+)/gi;
const HEADER_SECRET_RE = /\b(authorization|cookie|set-cookie)\s*:\s*[^\n]+/gi;
const BEARER_OR_BASIC_RE = /\b(bearer|basic)\s+[a-z0-9._~+/=-]+/gi;
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@?#]+@/gi;
const ABSOLUTE_URL_QUERY_RE = /(https?:\/\/[^\s?#]+)\?[^\s#]*/gi;
const RELATIVE_URL_QUERY_RE = /(^|[\s"'(\[])(\/[a-zA-Z0-9._~:@!$&'()*+,;=%/-]*)\?[^\s#"'<>]*/g;
const KV_SECRET_RE =
  /\b([a-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|cookie|cf[_-]access[_-]client[_-](?:secret|id)|webhook(?:_url)?|auth)[a-z0-9_-]*)\s*([=:])\s*(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;&}]+)/gi;
const EMAIL_RE = /\b[a-z0-9._%+-]{1,64}@(?:[a-z0-9-]{1,63}\.)+[a-z]{2,24}\b/gi;
const PERSONAL_PATH_RE =
  /(?:\/(?:Users|home)\/[^\s/:"',;]+(?:\/[^\s/:"',;]+)*\/?|[A-Za-z]:\\Users\\[^\s\\:"',;]+(?:\\[^\s\\:"',;]+)*\\?)/g;
const IPV6_RE =
  /(?:\[(?:[0-9a-f]{0,4}:){2,7}(?:[0-9a-f]{0,4}|\d{1,3}(?:\.\d{1,3}){3})\]|(?<![a-z0-9_:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![a-z0-9_:])|(?<![a-z0-9_:])(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,4}(?![a-z0-9_:])|(?<![a-z0-9_:])(?:[0-9a-f]{1,4}:){1,7}:(?=\s|$|[,;)\]}"'])|(?<![a-z0-9_:])::(?:ffff(?::0{1,4})?:)?\d{1,3}(?:\.\d{1,3}){3}(?![a-z0-9_:])|(?<![a-z0-9_:])::[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}(?![a-z0-9_:]))/gi;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;

function finiteNonNegative(value: number | undefined, round = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return round ? Math.round(value) : value;
}

function statusClass(status: number): string {
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status >= 400 && status < 500) return '4xx';
  if (status >= 500 && status < 600) return '5xx';
  return 'other';
}

function errorMessageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (error && typeof error === 'object') {
    const rec = error as { name?: unknown; message?: unknown; code?: unknown; problem?: unknown };
    const parts = [rec.name, rec.message, rec.code, rec.problem].filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    );
    return parts.join(' ');
  }
  return '';
}

/** Detects WebAssembly traps, memory bounds faults, and Worker OOM failures. */
export function isWasmError(error: unknown): boolean {
  const message = errorMessageOf(error);
  return message.length > 0 && WASM_ERROR_RE.test(message);
}

/** Truncates a string to at most `maxBytes` UTF-8 bytes without splitting code points or surrogates. */
export function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || input.length === 0) return '';
  if (textEncoder.encode(input).byteLength <= maxBytes) return input;
  let used = 0;
  let out = '';
  for (const ch of input) {
    const bytes = textEncoder.encode(ch).byteLength;
    if (used + bytes > maxBytes) break;
    used += bytes;
    out += ch;
  }
  return out;
}

/** Redacts credentials, headers, cookies, URL userinfo/queries, emails, IPs, and personal paths. */
export function redactTelemetryText(input: unknown, maxBytes = TELEMETRY_MAX_MESSAGE_BYTES): string {
  if (input === undefined || input === null) return '';
  const raw = typeof input === 'string' ? input : errorMessageOf(input);
  if (!raw) return '';
  const bounded = raw.length > MAX_REDACT_INPUT_CHARS ? raw.slice(0, MAX_REDACT_INPUT_CHARS) : raw;
  const cleaned = bounded
    .replace(CRLF_RE, '\n')
    .replace(JSON_KV_SECRET_RE, '"$1":"[redacted]"')
    .replace(HEADER_SECRET_RE, '$1: [redacted]')
    .replace(URL_USERINFO_RE, '$1[redacted]@')
    .replace(ABSOLUTE_URL_QUERY_RE, '$1?[redacted]')
    .replace(RELATIVE_URL_QUERY_RE, '$1$2?[redacted]')
    .replace(BEARER_OR_BASIC_RE, '$1 [redacted]')
    .replace(KV_SECRET_RE, '$1$2[redacted]')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(EMAIL_RE, '[email]')
    .replace(PERSONAL_PATH_RE, '[path]')
    .replace(IPV6_RE, '[ip]')
    .replace(IPV4_RE, '[ip]')
    .trim();
  return truncateUtf8(cleaned, maxBytes);
}

function cleanLabel(value: string | undefined, fallback: string): string {
  const redacted = redactTelemetryText(value, TELEMETRY_MAX_BLOB_BYTES);
  return redacted || fallback;
}

/** Enforces Cloudflare Workers Analytics Engine caps (20 blobs, 20 doubles, 1 index <= 96B, <= 16KB blobs) and redaction. */
export function sanitizeDataPoint(point: AnalyticsEngineDataPoint): AnalyticsEngineDataPoint {
  const blobs: string[] = [];
  let totalBlobBytes = 0;
  if (Array.isArray(point.blobs)) {
    for (const raw of point.blobs.slice(0, ANALYTICS_ENGINE_MAX_BLOBS)) {
      const remaining = ANALYTICS_ENGINE_MAX_TOTAL_BLOB_BYTES - totalBlobBytes;
      if (remaining <= 0) break;
      const limit = Math.min(TELEMETRY_MAX_BLOB_BYTES, remaining);
      const value = redactTelemetryText(raw, limit);
      const byteLength = textEncoder.encode(value).byteLength;
      if (totalBlobBytes + byteLength > ANALYTICS_ENGINE_MAX_TOTAL_BLOB_BYTES) break;
      blobs.push(value);
      totalBlobBytes += byteLength;
    }
  }

  const doubles: number[] = [];
  if (Array.isArray(point.doubles)) {
    for (const raw of point.doubles.slice(0, ANALYTICS_ENGINE_MAX_DOUBLES)) {
      doubles.push(typeof raw === 'number' && Number.isFinite(raw) ? raw : 0);
    }
  }

  const indexes: string[] = [];
  if (Array.isArray(point.indexes) && point.indexes.length > 0) {
    const first = redactTelemetryText(point.indexes[0], ANALYTICS_ENGINE_MAX_INDEX_BYTES);
    if (first) indexes.push(first);
  }

  return {
    blobs,
    doubles,
    ...(indexes.length > 0 ? { indexes: indexes.slice(0, ANALYTICS_ENGINE_MAX_INDEXES) } : {}),
  };
}

/** Builds a bounded, redacted Analytics Engine data point from a structured Worker metric event. */
export function buildMetricDataPoint(event: WorkerMetricEvent): AnalyticsEngineDataPoint {
  const worker = cleanLabel(event.worker, 'unknown');
  const route = cleanLabel(event.route, 'unknown');
  const catalog = cleanLabel(event.catalog, 'none');
  const cacheStatus: TelemetryCacheStatus = event.cacheStatus ?? 'none';
  const mode = cleanLabel(event.mode, 'none');
  const status = finiteNonNegative(event.status, true);
  const wasmError = Boolean(event.wasmError || isWasmError(event.errorCode));
  const errorCode = cleanLabel(event.errorCode, wasmError ? 'wasm_trap' : 'none');

  return sanitizeDataPoint({
    indexes: [`${worker}:${catalog}`],
    blobs: [worker, route, catalog, cacheStatus, mode, errorCode, statusClass(status)],
    doubles: [
      status,
      finiteNonNegative(event.totalMs, true),
      finiteNonNegative(event.snapMs, true),
      finiteNonNegative(event.upstreamMs, true),
      finiteNonNegative(event.subrequests, true),
      event.degraded ? 1 : 0,
      event.zeroHits ? 1 : 0,
      wasmError ? 1 : 0,
    ],
  });
}

/** Fire-and-forget Analytics Engine writer: no-op when absent, never throws. */
export function recordWorkerMetric(
  binding: AnalyticsEngineDatasetLike | undefined,
  event: WorkerMetricEvent,
): void {
  if (!binding || typeof binding.writeDataPoint !== 'function') return;
  try {
    binding.writeDataPoint(buildMetricDataPoint(event));
  } catch {
    // Telemetry must never break a request.
  }
}

function buildStructuredPayload(
  event: StructuredLogEvent,
  defaultDegraded: boolean,
): StructuredLogPayload {
  const wasmError = Boolean(
    event.wasmError || isWasmError(event.message) || isWasmError(event.errorCode),
  );
  const message = event.message ? redactTelemetryText(event.message, TELEMETRY_MAX_MESSAGE_BYTES) : '';
  return {
    event: cleanLabel(event.event, 'worker.event'),
    worker: cleanLabel(event.worker, 'unknown'),
    route: cleanLabel(event.route, 'unknown'),
    catalog: cleanLabel(event.catalog, 'none'),
    status: finiteNonNegative(event.status, true),
    errorCode: cleanLabel(event.errorCode, wasmError ? 'wasm_trap' : 'unknown'),
    degraded: event.degraded ?? defaultDegraded,
    cacheStatus: event.cacheStatus ?? 'none',
    subrequests: finiteNonNegative(event.subrequests, true),
    durationMs: finiteNonNegative(event.durationMs, true),
    zeroHits: Boolean(event.zeroHits),
    wasmError,
    ...(message ? { message } : {}),
  };
}

/** Emits a single-line structured JSON error log via `console.error`. Never throws. */
export function emitStructuredError(event: StructuredLogEvent): StructuredLogPayload {
  const payload = buildStructuredPayload(event, false);
  try {
    console.error(JSON.stringify(payload));
  } catch {
    // Telemetry must never break a request.
  }
  return payload;
}

/** Emits a single-line structured JSON degraded-response warning via `console.warn`. Never throws. */
export function emitStructuredDegraded(event: StructuredLogEvent): StructuredLogPayload {
  const payload = buildStructuredPayload(event, true);
  try {
    console.warn(JSON.stringify(payload));
  } catch {
    // Telemetry must never break a request.
  }
  return payload;
}
