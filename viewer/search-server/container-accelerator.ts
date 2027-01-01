/**
 * Optional fail-closed `200 ms` Service Binding accelerator for `ddk-vpack-container`.
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 */
import { isNonPublicAudience } from '../src/lib/search-params';
import { redactTelemetryText } from '../src/server/worker-telemetry';
import type { AnyRowManifest } from './rows';

export const VPACK_CONTAINER_DEFAULT_TIMEOUT_MS = 200;
export const VPACK_CONTAINER_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const VPACK_CONTAINER_ORIGIN = 'https://vpack-container.internal';
export const VPACK_CONTAINER_ROUTE_PREFIX = '/v1/ddk';

const CATALOG_SHA256_HEADER = 'x-ddk-catalog-sha256';
const AUDIENCE_SCOPE_HEADER = 'x-audience-scope';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const CATALOG_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MANIFEST_AUDIENCE_MAX_DEPTH = 32;

const ACCELERATED_ROUTES = new Set<string>(['search_v2', 'graph_neighbors', 'graph_paths']);

export type VpackContainerRoute = 'search_v2' | 'graph_neighbors' | 'graph_paths';

export type VpackContainerBinding = {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
};

export type VpackAcceleratorEnv = {
  VPACK_CONTAINER?: VpackContainerBinding;
  VPACK_CONTAINER_ENABLED?: string;
  AUDIENCE_SCOPE?: string;
  ENABLE_AI_RERANK?: string;
};

export type VpackFallbackReason =
  | 'timeout'
  | 'http_409'
  | 'http_4xx'
  | 'http_5xx'
  | 'network_error'
  | 'invalid_json'
  | 'invalid_schema'
  | 'pin_mismatch'
  | 'catalog_mismatch'
  | 'degraded_response';

export type VpackAcceleratorResult =
  | { kind: 'skip' }
  | { kind: 'hit'; data: Record<string, unknown>; durationMs: number }
  | { kind: 'disclosure_refused'; durationMs: number }
  | {
      kind: 'fallback';
      reason: VpackFallbackReason;
      status?: number;
      durationMs: number;
      message?: string;
    };

export type VpackAcceleratorOptions = {
  timeoutMs?: number;
  maxResponseBytes?: number;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSha256Hex(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1).trim();
  }
  if (/^sha256:/i.test(value)) value = value.slice(7);
  const lower = value.toLowerCase();
  return SHA256_HEX_RE.test(lower) ? lower : undefined;
}

function isManifestNonPublic(manifest: AnyRowManifest): boolean {
  if (isNonPublicAudience(manifest, MANIFEST_AUDIENCE_MAX_DEPTH)) return true;
  if (manifest.schema_version !== 'ddk-search-graph-v2') return false;
  if (isNonPublicAudience(manifest.passages)) return true;
  return (manifest.planes.search ?? []).some((table) => isNonPublicAudience(table.passages));
}

function targetPathForRoute(catalogName: string, route: VpackContainerRoute): string {
  const tail =
    route === 'search_v2'
      ? 'search'
      : route === 'graph_neighbors'
        ? 'graph/neighbors'
        : 'graph/paths';
  return `${VPACK_CONTAINER_ROUTE_PREFIX}/${catalogName}/${tail}`;
}

function supportsSearchV2Body(
  env: VpackAcceleratorEnv,
  catalogName: string,
  body: Record<string, unknown>,
): boolean {
  if (env.ENABLE_AI_RERANK === 'true') return false;
  if (body.cursor != null) return false;
  if (isPlainRecord(body.filters) && Object.keys(body.filters).length > 0) return false;
  if (body.dateRange !== undefined && body.dateRange !== null) return false;
  if (body.search_fields !== undefined && body.search_fields !== null) return false;
  if (body.collapseGroups === true || body.groupCollapseStage !== undefined) return false;
  if (body.searchMode === 'identifier') return false;
  if (body.matching === 'any') return false;
  if (body.queryVector !== undefined && catalogName !== 'all-titles' && body.useSuperIndex !== true) {
    return false;
  }
  return true;
}

function cancelQuietly(response: Response | undefined): void {
  if (!response?.body || response.bodyUsed) return;
  response.body.cancel().catch(() => {});
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!response.body) return '';
  const contentLength = response.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    await response.body.cancel().catch(() => {});
    return undefined;
  }
  const reader = response.body.getReader();
  const onAbort = () => {
    reader.cancel(signal.reason).catch(() => {});
  };
  if (signal.aborted) {
    await reader.cancel(signal.reason).catch(() => {});
    reader.releaseLock();
    throw signal.reason ?? new Error('Aborted');
  }
  signal.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(joined);
}

function validateRoutePayload(route: VpackContainerRoute, data: Record<string, unknown>): boolean {
  if (route === 'search_v2') return Array.isArray(data.rows);
  if (route === 'graph_neighbors') return Array.isArray(data.neighbors);
  return Array.isArray(data.paths);
}

function resolveExpectedPins(
  manifest: AnyRowManifest,
  shaPin?: string,
): { requestPin: string; releaseDigest?: string } | undefined {
  if (manifest.schema_version !== 'ddk-search-graph-v2') return undefined;
  const manifestSha = normalizeSha256Hex(manifest.catalogSha256);
  const manifestRelease = normalizeSha256Hex(manifest.releaseDigest);
  const normalizedReqSha = normalizeSha256Hex(shaPin);
  const requestPin = normalizedReqSha ?? manifestSha ?? manifestRelease;
  if (!requestPin) return undefined;
  return {
    requestPin,
    ...(manifestRelease ? { releaseDigest: manifestRelease } : {}),
  };
}

function validateContainerResponsePayload(params: {
  route: VpackContainerRoute;
  catalogName: string;
  manifestCatalog: string;
  expectedPin: string;
  expectedReleaseDigest?: string;
  data: Record<string, unknown>;
  durationMs: number;
}): VpackAcceleratorResult {
  const {
    route,
    catalogName,
    manifestCatalog,
    expectedPin,
    expectedReleaseDigest,
    data,
    durationMs,
  } = params;
  // Fail closed immediately if a response contains any non-public audience marker.
  if (isNonPublicAudience(data, MANIFEST_AUDIENCE_MAX_DEPTH)) {
    return { kind: 'disclosure_refused', durationMs };
  }
  if (data.schema_version !== 'ddk-search-graph-v2') {
    return { kind: 'fallback', reason: 'invalid_schema', status: 200, durationMs };
  }
  if (
    typeof data.catalog !== 'string' ||
    !data.catalog ||
    (data.catalog !== manifestCatalog && data.catalog !== catalogName)
  ) {
    return { kind: 'fallback', reason: 'catalog_mismatch', status: 200, durationMs };
  }
  if (data.catalogSha256 !== undefined) {
    const gotSha = normalizeSha256Hex(data.catalogSha256);
    if (!gotSha || gotSha !== expectedPin) {
      return { kind: 'fallback', reason: 'pin_mismatch', status: 200, durationMs };
    }
  }
  if (data.releaseDigest !== undefined) {
    const gotDigest = normalizeSha256Hex(data.releaseDigest);
    const wantedDigest = expectedReleaseDigest ?? expectedPin;
    if (!gotDigest || gotDigest !== wantedDigest) {
      return { kind: 'fallback', reason: 'pin_mismatch', status: 200, durationMs };
    }
  }
  if (data.releasePin !== undefined) {
    const gotPin = normalizeSha256Hex(data.releasePin);
    const wantedPin = expectedReleaseDigest ?? expectedPin;
    if (!gotPin || gotPin !== wantedPin) {
      return { kind: 'fallback', reason: 'pin_mismatch', status: 200, durationMs };
    }
  }
  if (
    data.degraded === true ||
    data.unread === true ||
    (data.unreadTables !== undefined &&
      data.unreadTables !== null &&
      (!Array.isArray(data.unreadTables) || data.unreadTables.length > 0))
  ) {
    return { kind: 'fallback', reason: 'degraded_response', status: 200, durationMs };
  }
  if (!validateRoutePayload(route, data)) {
    return { kind: 'fallback', reason: 'invalid_schema', status: 200, durationMs };
  }
  return { kind: 'hit', data, durationMs };
}

/** Emits a single-line non-PII structured warning on container fallback without marking the fallback result degraded. */
export function emitAcceleratorFallback(params: {
  route: string;
  catalog: string;
  reason: VpackFallbackReason;
  status?: number;
  durationMs: number;
  message?: string;
}): void {
  const payload = {
    event: 'row_search.accelerator_fallback',
    worker: 'ddk-row-search',
    route: redactTelemetryText(params.route, 64) || 'unknown',
    catalog: redactTelemetryText(params.catalog, 64) || 'unknown',
    reason: params.reason,
    status:
      typeof params.status === 'number' && Number.isFinite(params.status) ? Math.round(params.status) : 0,
    durationMs: Number.isFinite(params.durationMs) && params.durationMs >= 0 ? Math.round(params.durationMs) : 0,
    ...(params.message ? { message: redactTelemetryText(params.message, 256) } : {}),
  };
  try {
    console.warn(JSON.stringify(payload));
  } catch {
    // Telemetry must never break failover.
  }
}

/**
 * Optionally executes a public query against `env.VPACK_CONTAINER` with a strict `200 ms` timeout
 * and zero retries. Never throws; callers fall back directly to the R2 Worker path on `fallback`.
 */
export async function tryVpackContainerAcceleration(params: {
  env: VpackAcceleratorEnv;
  route: string;
  catalogName: string;
  manifest: AnyRowManifest;
  body: Record<string, unknown>;
  shaPin?: string;
  options?: VpackAcceleratorOptions;
}): Promise<VpackAcceleratorResult> {
  const { env, route, catalogName, manifest, body, shaPin, options } = params;

  if (env.VPACK_CONTAINER_ENABLED !== 'true') return { kind: 'skip' };
  const binding = env.VPACK_CONTAINER;
  if (!binding || typeof binding.fetch !== 'function') return { kind: 'skip' };
  if (!ACCELERATED_ROUTES.has(route)) return { kind: 'skip' };

  // Defense-in-depth fail-closed audience checks before constructing any outbound request.
  if (
    (typeof env.AUDIENCE_SCOPE === 'string' &&
      env.AUDIENCE_SCOPE.trim() !== '' &&
      env.AUDIENCE_SCOPE.trim() !== 'public') ||
    isManifestNonPublic(manifest) ||
    isNonPublicAudience(body, MANIFEST_AUDIENCE_MAX_DEPTH)
  ) {
    return { kind: 'disclosure_refused', durationMs: 0 };
  }

  if (!CATALOG_NAME_RE.test(catalogName)) return { kind: 'skip' };
  if (manifest.schema_version !== 'ddk-search-graph-v2') return { kind: 'skip' };

  const typedRoute = route as VpackContainerRoute;
  if (typedRoute === 'search_v2' && !supportsSearchV2Body(env, catalogName, body)) {
    return { kind: 'skip' };
  }

  const pins = resolveExpectedPins(manifest, shaPin);
  if (!pins) return { kind: 'skip' };

  const rawTimeout = options?.timeoutMs ?? VPACK_CONTAINER_DEFAULT_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 1 ? Math.floor(rawTimeout) : VPACK_CONTAINER_DEFAULT_TIMEOUT_MS;
  const maxBytes = options?.maxResponseBytes ?? VPACK_CONTAINER_MAX_RESPONSE_BYTES;

  const startMs = performance.now();
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let response: Response | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error(`vpack-container timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const req = new Request(`${VPACK_CONTAINER_ORIGIN}${targetPathForRoute(catalogName, typedRoute)}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        [AUDIENCE_SCOPE_HEADER]: 'public',
        [CATALOG_SHA256_HEADER]: pins.requestPin,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const fetchPromise = binding.fetch(req, { signal: controller.signal });
    // Cancel any late response stream if the fetch promise resolves after the timeout fires.
    fetchPromise.then(
      (late) => {
        if (timedOut) cancelQuietly(late);
      },
      () => {},
    );

    response = await Promise.race([fetchPromise, timeoutPromise]);
    const elapsedMs = performance.now() - startMs;

    if (response.status === 403) {
      cancelQuietly(response);
      return { kind: 'disclosure_refused', durationMs: elapsedMs };
    }
    if (response.status === 409) {
      cancelQuietly(response);
      return { kind: 'fallback', reason: 'http_409', status: 409, durationMs: elapsedMs };
    }
    if (response.status >= 500) {
      cancelQuietly(response);
      return {
        kind: 'fallback',
        reason: 'http_5xx',
        status: response.status,
        durationMs: elapsedMs,
      };
    }
    if (response.status !== 200) {
      cancelQuietly(response);
      return {
        kind: 'fallback',
        reason: 'http_4xx',
        status: response.status,
        durationMs: elapsedMs,
      };
    }

    const respPinHeader = response.headers.get(CATALOG_SHA256_HEADER);
    if (respPinHeader !== null) {
      const normalizedHeaderPin = normalizeSha256Hex(respPinHeader);
      if (!normalizedHeaderPin || normalizedHeaderPin !== pins.requestPin) {
        cancelQuietly(response);
        return { kind: 'fallback', reason: 'pin_mismatch', status: 200, durationMs: elapsedMs };
      }
    }

    const text = await Promise.race([
      readBoundedResponseText(response, maxBytes, controller.signal),
      timeoutPromise,
    ]);
    const doneMs = performance.now() - startMs;
    if (text === undefined) {
      cancelQuietly(response);
      return { kind: 'fallback', reason: 'invalid_schema', status: 200, durationMs: doneMs };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: 'fallback', reason: 'invalid_json', status: 200, durationMs: doneMs };
    }
    if (!isPlainRecord(parsed)) {
      return { kind: 'fallback', reason: 'invalid_schema', status: 200, durationMs: doneMs };
    }

    return validateContainerResponsePayload({
      route: typedRoute,
      catalogName,
      manifestCatalog: manifest.catalog,
      expectedPin: pins.requestPin,
      expectedReleaseDigest: pins.releaseDigest,
      data: parsed,
      durationMs: doneMs,
    });
  } catch (error) {
    const elapsedMs = performance.now() - startMs;
    cancelQuietly(response);
    if (timedOut) {
      return { kind: 'fallback', reason: 'timeout', durationMs: elapsedMs };
    }
    return {
      kind: 'fallback',
      reason: 'network_error',
      durationMs: elapsedMs,
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
