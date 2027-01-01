/**
 * Error-only Cloudflare Tail Worker forwarding deduplicated, redacted failure batches to a secret HTTPS webhook.
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 */
import { isWasmError, redactTelemetryText, truncateUtf8 } from '../src/server/worker-telemetry';

export interface TailLogItem {
  timestamp?: number;
  level?: string;
  message?: unknown[];
}

export interface TailExceptionItem {
  timestamp?: number;
  name?: string;
  message?: string;
  stack?: string;
}

export interface TailEventRequest {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
}

export interface TailTraceItem {
  scriptName?: string | null;
  eventTimestamp?: number | null;
  outcome: string;
  event?: {
    request?: TailEventRequest;
    response?: { status?: number };
    [key: string]: unknown;
  } | null;
  logs?: TailLogItem[];
  exceptions?: TailExceptionItem[];
}

export interface TailEnv {
  ALERT_WEBHOOK_URL?: string;
}

export interface TailExecutionContext {
  waitUntil?(promise: Promise<unknown>): void;
}

export interface TailAlertEntry {
  scriptName: string;
  outcome: string;
  errorName: string;
  message: string;
  errorCode?: string;
  status?: number;
  method?: string;
  path?: string;
  wasmError: boolean;
  count: number;
  firstSeenMs: number;
  lastSeenMs: number;
}

const MAX_ALERTS_PER_BATCH = 25;
const MAX_ERROR_NAME_BYTES = 80;
const MAX_MESSAGE_PREFIX_BYTES = 240;
const DEDUP_PREFIX_CHARS = 120;
const WEBHOOK_TIMEOUT_MS = 3000;

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }
  // Reject all IPv6 literal hosts (covers ::ffff:*, ::/96, 64:ff9b::*, 2002::*, ULA, link-local, loopback, etc.).
  if (host.includes(':')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true; // Multicast (224/4) and reserved/broadcast (240/4).
  }
  return false;
}

/** Accepts only public HTTPS webhook URLs without embedded credentials or `.internal`/loopback/private hosts. */
export function validateWebhookUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (isPrivateOrLocalHostname(parsed.hostname)) return undefined;
  return parsed.toString();
}

function sanitizeRequestPath(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined;
  try {
    const parsed = new URL(rawUrl);
    return truncateUtf8(redactTelemetryText(parsed.pathname, 160), 160) || '/';
  } catch {
    const withoutQuery = rawUrl.split(/[?#]/, 1)[0] ?? '';
    return truncateUtf8(redactTelemetryText(withoutQuery, 160), 160) || undefined;
  }
}

function parseStructuredLog(message: unknown[] | undefined): Record<string, unknown> | undefined {
  if (!Array.isArray(message) || message.length === 0) return undefined;
  const first = message[0];
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    return first as Record<string, unknown>;
  }
  if (typeof first === 'string' && first.trimStart().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(first);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function logTextOf(log: TailLogItem): string {
  if (!Array.isArray(log.message) || log.message.length === 0) return '';
  return log.message
    .map((part) => {
      if (typeof part === 'string') return part;
      try {
        return JSON.stringify(part);
      } catch {
        return String(part);
      }
    })
    .join(' ');
}

interface RawFailure {
  scriptName: string;
  outcome: string;
  errorName: string;
  message: string;
  errorCode?: string;
  status?: number;
  method?: string;
  path?: string;
  wasmError: boolean;
  timestampMs: number;
}

function extractFailures(item: TailTraceItem): RawFailure[] {
  const scriptName = truncateUtf8(redactTelemetryText(item.scriptName ?? 'unknown', 80), 80) || 'unknown';
  const outcome = truncateUtf8(redactTelemetryText(item.outcome ?? 'unknown', 40), 40) || 'unknown';
  const method =
    typeof item.event?.request?.method === 'string'
      ? truncateUtf8(redactTelemetryText(item.event.request.method, 16), 16)
      : undefined;
  const path = sanitizeRequestPath(item.event?.request?.url);
  const responseStatus =
    typeof item.event?.response?.status === 'number' && Number.isFinite(item.event.response.status)
      ? Math.round(item.event.response.status)
      : undefined;
  const baseTs =
    typeof item.eventTimestamp === 'number' && Number.isFinite(item.eventTimestamp)
      ? Math.round(item.eventTimestamp)
      : Date.now();
  const failures: RawFailure[] = [];

  if (Array.isArray(item.exceptions)) {
    for (const ex of item.exceptions) {
      const errorName =
        truncateUtf8(redactTelemetryText(ex?.name ?? 'Exception', MAX_ERROR_NAME_BYTES), MAX_ERROR_NAME_BYTES) ||
        'Exception';
      const rawMsg = ex?.message ?? '';
      const message = redactTelemetryText(rawMsg, MAX_MESSAGE_PREFIX_BYTES);
      failures.push({
        scriptName,
        outcome,
        errorName,
        message,
        ...(responseStatus !== undefined ? { status: responseStatus } : {}),
        ...(method ? { method } : {}),
        ...(path ? { path } : {}),
        wasmError: isWasmError(ex) || outcome === 'exceededMemory',
        timestampMs:
          typeof ex?.timestamp === 'number' && Number.isFinite(ex.timestamp)
            ? Math.round(ex.timestamp)
            : baseTs,
      });
    }
  }

  if (Array.isArray(item.logs)) {
    for (const log of item.logs) {
      const structured = parseStructuredLog(log.message);
      const eventName = typeof structured?.event === 'string' ? structured.event : undefined;
      const logStatus =
        typeof structured?.status === 'number' && Number.isFinite(structured.status)
          ? Math.round(structured.status)
          : undefined;
      const isActionable =
        log.level === 'error' ||
        Boolean(eventName && eventName.endsWith('.error')) ||
        Boolean(logStatus !== undefined && logStatus >= 500);
      if (!isActionable) continue;
      const errorCode =
        typeof structured?.errorCode === 'string'
          ? truncateUtf8(redactTelemetryText(structured.errorCode, 64), 64)
          : undefined;
      const rawMessage =
        typeof structured?.message === 'string' ? structured.message : logTextOf(log);
      const errorName =
        truncateUtf8(
          redactTelemetryText(eventName ?? errorCode ?? 'ErrorLog', MAX_ERROR_NAME_BYTES),
          MAX_ERROR_NAME_BYTES,
        ) || 'ErrorLog';
      failures.push({
        scriptName,
        outcome,
        errorName,
        message: redactTelemetryText(rawMessage, MAX_MESSAGE_PREFIX_BYTES),
        ...(errorCode ? { errorCode } : {}),
        ...(logStatus !== undefined
          ? { status: logStatus }
          : responseStatus !== undefined
            ? { status: responseStatus }
            : {}),
        ...(method ? { method } : {}),
        ...(path ? { path } : {}),
        wasmError: Boolean(
          structured?.wasmError === true ||
            isWasmError(rawMessage) ||
            isWasmError(errorCode) ||
            outcome === 'exceededMemory',
        ),
        timestampMs:
          typeof log.timestamp === 'number' && Number.isFinite(log.timestamp)
            ? Math.round(log.timestamp)
            : baseTs,
      });
    }
  }

  if (failures.length === 0 && outcome !== 'ok' && outcome !== 'canceled') {
    failures.push({
      scriptName,
      outcome,
      errorName: outcome,
      message: `Worker terminated with outcome ${outcome}`,
      ...(responseStatus !== undefined ? { status: responseStatus } : {}),
      ...(method ? { method } : {}),
      ...(path ? { path } : {}),
      wasmError: outcome === 'exceededMemory',
      timestampMs: baseTs,
    });
  }

  return failures;
}

/** Filters, redacts, and deduplicates actionable failures from a Tail event batch. */
export function collectTailAlerts(events: readonly TailTraceItem[]): {
  alerts: TailAlertEntry[];
  totalFailures: number;
  truncatedCount: number;
} {
  const deduped = new Map<string, TailAlertEntry>();
  let totalFailures = 0;
  let truncatedCount = 0;

  for (const item of events) {
    if (!item || typeof item !== 'object') continue;
    for (const failure of extractFailures(item)) {
      totalFailures += 1;
      const key = JSON.stringify([
        failure.scriptName,
        failure.outcome,
        failure.errorName,
        failure.message.slice(0, DEDUP_PREFIX_CHARS),
      ]);
      const existing = deduped.get(key);
      if (existing) {
        existing.count += 1;
        existing.firstSeenMs = Math.min(existing.firstSeenMs, failure.timestampMs);
        existing.lastSeenMs = Math.max(existing.lastSeenMs, failure.timestampMs);
        existing.wasmError = existing.wasmError || failure.wasmError;
        continue;
      }
      if (deduped.size >= MAX_ALERTS_PER_BATCH) {
        truncatedCount += 1;
        continue;
      }
      deduped.set(key, {
        scriptName: failure.scriptName,
        outcome: failure.outcome,
        errorName: failure.errorName,
        message: failure.message,
        ...(failure.errorCode ? { errorCode: failure.errorCode } : {}),
        ...(failure.status !== undefined ? { status: failure.status } : {}),
        ...(failure.method ? { method: failure.method } : {}),
        ...(failure.path ? { path: failure.path } : {}),
        wasmError: failure.wasmError,
        count: 1,
        firstSeenMs: failure.timestampMs,
        lastSeenMs: failure.timestampMs,
      });
    }
  }

  return {
    alerts: [...deduped.values()],
    totalFailures,
    truncatedCount,
  };
}

/** Creates the Tail Worker `tail()` handler with optional injected `fetch` for pure-CPU tests. */
export function createTailHandler(fetchImpl: typeof fetch = (...args) => fetch(...args)) {
  return async (
    events: readonly TailTraceItem[],
    env: TailEnv,
    _ctx?: TailExecutionContext,
  ): Promise<void> => {
    const { alerts, totalFailures, truncatedCount } = collectTailAlerts(events);
    if (alerts.length === 0) return;
    const webhookUrl = validateWebhookUrl(env?.ALERT_WEBHOOK_URL);
    if (!webhookUrl) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    let response: Response | undefined;
    try {
      response = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'ddk-error-tail',
          timestamp: new Date().toISOString(),
          totalFailures,
          ...(truncatedCount > 0 ? { truncatedCount } : {}),
          alerts,
        }),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch {
      // Never throw out of a Tail consumer on transient webhook delivery failure.
    } finally {
      clearTimeout(timer);
      await response?.body?.cancel?.().catch(() => {});
    }
  };
}

export default {
  tail: createTailHandler(),
};
