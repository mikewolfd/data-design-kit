/**
 * Optional fail-closed Service Binding accelerator for `ddk-vpack-container` (default `200 ms`, configurable via `VPACK_CONTAINER_TIMEOUT_MS`).
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 */
import { isNonPublicAudience } from '../src/lib/search-params';
import { redactTelemetryText } from '../src/server/worker-telemetry';
import { sanitizeSearchAnswerCards, type AnyRowManifest } from './rows';

export const VPACK_CONTAINER_DEFAULT_TIMEOUT_MS = 200;
export const VPACK_CONTAINER_MIN_TIMEOUT_MS = 50;
export const VPACK_CONTAINER_MAX_TIMEOUT_MS = 5000;
export const VPACK_CONTAINER_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const VPACK_CONTAINER_ORIGIN = 'https://vpack-container.internal';
export const VPACK_CONTAINER_ROUTE_PREFIX = '/v1/ddk';

const CATALOG_SHA256_HEADER = 'x-ddk-catalog-sha256';
const AUDIENCE_SCOPE_HEADER = 'x-audience-scope';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
/** Matches `vpack-server` `is_valid_collection_name` (`request.rs`): `[a-z][a-z0-9_-]{0,43}` excluding reserved prefixes/names. */
const CATALOG_NAME_RE = /^[a-z][a-z0-9_-]{0,43}$/;
const RESERVED_CATALOG_NAMES = new Set([
  'v1',
  'mcp',
  'page',
  'passage',
  'health',
  'healthz',
  'search',
  'docs',
  'all',
  'default',
]);
const MANIFEST_AUDIENCE_MAX_DEPTH = 32;

const SUPER_INDEX_SEARCH_MODES = new Set([
  'unified',
  'interpreted',
  'default',
  'natural',
  'literal',
  'identifier',
  'exact',
]);
const GROUP_COLLAPSE_STAGES = new Set(['edition_collapse', 'window_rollup']);
const MAX_SUPER_INDEX_TOP_K = 100;
const MAX_SUPER_INDEX_NPROBE = 64;

// Only search_v2 (and all-titles) are wire-compatible today; graph_neighbors/graph_paths stay on R2 until ddk_adapter.rs translates v2 graph payloads.
const ACCELERATED_ROUTES = new Set<string>(['search_v2']);

export type VpackContainerRoute = 'search_v2';

export type VpackContainerBinding = {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
};

export type VpackAcceleratorEnv = {
  VPACK_CONTAINER?: VpackContainerBinding;
  VPACK_CONTAINER_ENABLED?: string;
  VPACK_CONTAINER_TIMEOUT_MS?: string;
  AUDIENCE_SCOPE?: string;
  ENABLE_AI_RERANK?: string;
};

/** Resolves the container timeout: explicit DI `options.timeoutMs` wins (upper-capped at `5000`), else clamped env integer in `[50, 5000]`, else `200`. */
export function resolveVpackContainerTimeoutMs(
  envTimeoutRaw: string | undefined,
  explicitTimeoutMs: number | undefined,
): number {
  if (
    typeof explicitTimeoutMs === 'number' &&
    Number.isFinite(explicitTimeoutMs) &&
    explicitTimeoutMs >= 1
  ) {
    return Math.min(VPACK_CONTAINER_MAX_TIMEOUT_MS, Math.floor(explicitTimeoutMs));
  }
  if (typeof envTimeoutRaw === 'string' && /^\d+$/.test(envTimeoutRaw)) {
    const parsed = Number(envTimeoutRaw);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return Math.min(
        VPACK_CONTAINER_MAX_TIMEOUT_MS,
        Math.max(VPACK_CONTAINER_MIN_TIMEOUT_MS, parsed),
      );
    }
  }
  return VPACK_CONTAINER_DEFAULT_TIMEOUT_MS;
}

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

function targetPathForRoute(catalogName: string, _route: VpackContainerRoute): string {
  return `${VPACK_CONTAINER_ROUTE_PREFIX}/${catalogName}/search`;
}

function isSuperIndexRequest(manifest: AnyRowManifest, body: Record<string, unknown>): boolean {
  const hasSuperPlane =
    manifest.schema_version === 'ddk-search-graph-v2' && isPlainRecord(manifest.planes.superIndex);
  if (!hasSuperPlane) return false;
  if (body.useSuperIndex === true) return true;
  if (body.useSuperIndex === false) return false;
  return !(typeof body.dataset === 'string' && body.dataset.length > 0);
}

function isValidCatalogSlug(catalogName: string): boolean {
  return CATALOG_NAME_RE.test(catalogName) && !RESERVED_CATALOG_NAMES.has(catalogName);
}

function supportsSearchV2Body(
  env: VpackAcceleratorEnv,
  manifest: AnyRowManifest,
  body: Record<string, unknown>,
): boolean {
  if (env.ENABLE_AI_RERANK === 'true') return false;
  if (body.cursor != null) return false;
  if (body.dateRange !== undefined && body.dateRange !== null) return false;
  if (body.search_fields !== undefined && body.search_fields !== null) return false;
  if (body.externalIds !== undefined && body.externalIds !== null) return false;
  if (body.source_id !== undefined && body.source_id !== null) return false;
  // Rust ddk_adapter.rs does not verify queryVectorSpace / PCA basis pins yet; keep vector queries on Worker JS.
  if (body.queryVector !== undefined || body.queryVectorSpace !== undefined) return false;
  if (body.useSuperIndex !== undefined && typeof body.useSuperIndex !== 'boolean') return false;
  if (body.collapseGroups !== undefined && typeof body.collapseGroups !== 'boolean') return false;
  if (
    body.groupCollapseStage !== undefined &&
    (typeof body.groupCollapseStage !== 'string' ||
      !GROUP_COLLAPSE_STAGES.has(body.groupCollapseStage))
  )
    return false;
  if (
    body.searchMode !== undefined &&
    (typeof body.searchMode !== 'string' || !SUPER_INDEX_SEARCH_MODES.has(body.searchMode))
  )
    return false;
  if (body.matching !== undefined && body.matching !== 'all' && body.matching !== 'any')
    return false;
  const superIndex = isSuperIndexRequest(manifest, body);
  if (superIndex) {
    // ddk_adapter.rs rejects any non-null `filters` (even `{}`) on super-index requests with HTTP 400.
    if (body.filters !== undefined && body.filters !== null) return false;
    if (body.mode !== undefined && body.mode !== 'sparse' && body.mode !== 'hybrid') return false;
    const page = body.page === undefined ? 1 : body.page;
    const limit = body.limit === undefined ? 20 : body.limit;
    if (
      typeof page !== 'number' ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      page * limit > MAX_SUPER_INDEX_TOP_K
    )
      return false;
    if (
      body.catalogFilter !== undefined &&
      (typeof body.catalogFilter !== 'string' || body.catalogFilter.trim().length === 0)
    )
      return false;
    if (
      body.dataset !== undefined &&
      (typeof body.dataset !== 'string' || body.dataset.trim().length === 0)
    )
      return false;
    if (
      body.nprobe !== undefined &&
      (typeof body.nprobe !== 'number' ||
        !Number.isSafeInteger(body.nprobe) ||
        body.nprobe < 1 ||
        body.nprobe > MAX_SUPER_INDEX_NPROBE)
    )
      return false;
    if (
      body.recencyWeight !== undefined &&
      (typeof body.recencyWeight !== 'number' ||
        !Number.isFinite(body.recencyWeight) ||
        body.recencyWeight < 0)
    )
      return false;
    if (
      body.recencyPolicy !== undefined &&
      body.recencyPolicy !== 'none' &&
      body.recencyPolicy !== 'hyperbolic'
    )
      return false;
    const manifestRecencyPolicy =
      manifest.schema_version === 'ddk-search-graph-v2'
        ? ((manifest as Record<string, unknown>).recencyPolicy ??
          (isPlainRecord(manifest.planes.superIndex)
            ? manifest.planes.superIndex.recencyPolicy
            : undefined))
        : undefined;
    if (manifestRecencyPolicy === 'none' && body.recencyPolicy === 'hyperbolic') return false;
    if (body.nowDate !== undefined && typeof body.nowDate !== 'string') return false;
  } else {
    const searchCount =
      manifest.schema_version === 'ddk-search-graph-v2'
        ? (manifest.planes.search?.length ?? 0)
        : 0;
    if (body.useSuperIndex === true || searchCount === 0) return false;
    if (isPlainRecord(body.filters) && Object.keys(body.filters).length > 0) return false;
    if (body.collapseGroups === true || body.groupCollapseStage !== undefined) return false;
    if (
      body.searchMode === 'identifier' ||
      body.searchMode === 'literal' ||
      body.searchMode === 'exact'
    )
      return false;
    if (body.matching === 'any') return false;
    if (body.mode === 'hybrid') return false;
    const hasDataset = typeof body.dataset === 'string' && body.dataset.length > 0;
    if (!hasDataset && searchCount > 1) return false;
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

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

const isKeyPart = (value: unknown): boolean =>
  typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));

function isTableMetaObject(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const isSearchTable =
    isStringArray([value.dataset, value.datasetId, value.versionId, value.title]) &&
    (value.dataset as string).length > 0 &&
    isStringArray(value.key) &&
    isStringArray(value.text) &&
    (value.identifiers === undefined || isStringArray(value.identifiers)) &&
    (value.recencyPolicy === undefined ||
      value.recencyPolicy === 'none' ||
      value.recencyPolicy === 'hyperbolic') &&
    isOptionalString(value.date) &&
    isOptionalString(value.link) &&
    isOptionalString(value.group_by) &&
    (value.facets === undefined || isStringArray(value.facets)) &&
    (value.metadataFields === undefined || isStringArray(value.metadataFields));
  if (isSearchTable) return true;
  return (
    isStringArray([value.dataset, value.datasetId, value.versionId]) &&
    (value.dataset as string).length > 0 &&
    isStringArray(value.key) &&
    value.title === undefined &&
    value.text === undefined &&
    Array.isArray(value.lookupIndexes) &&
    value.lookupIndexes.every((idx) => isPlainRecord(idx) && isStringArray(idx.fields)) &&
    (value.payloadFields === undefined || isStringArray(value.payloadFields)) &&
    (value.statusField === undefined ||
      value.statusField === null ||
      typeof value.statusField === 'string') &&
    (value.successorField === undefined ||
      value.successorField === null ||
      typeof value.successorField === 'string')
  );
}

function isValidSearchRow(row: unknown, superIndex: boolean): boolean {
  if (!isPlainRecord(row)) return false;
  if (typeof row.dataset !== 'string' || !row.dataset) return false;
  if (typeof row.title !== 'string') return false;
  const hasKey = Array.isArray(row.key) && row.key.every(isKeyPart);
  if (superIndex) return hasKey || isPlainRecord(row.pk);
  return hasKey;
}

function validateRoutePayload(
  _route: VpackContainerRoute,
  data: Record<string, unknown>,
  superIndex: boolean,
): boolean {
  if (data.tables === undefined) {
    if (!superIndex) return false;
  } else if (!Array.isArray(data.tables) || !data.tables.every(isTableMetaObject)) {
    return false;
  }
  return Array.isArray(data.rows) && data.rows.every((row) => isValidSearchRow(row, superIndex));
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
  superIndex: boolean;
  manifestCatalog: string;
  expectedPin: string;
  expectedReleaseDigest?: string;
  data: Record<string, unknown>;
  durationMs: number;
}): VpackAcceleratorResult {
  const {
    route,
    superIndex,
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
  if (typeof data.catalog !== 'string' || !data.catalog || data.catalog !== manifestCatalog) {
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
  if (!validateRoutePayload(route, data, superIndex)) {
    return { kind: 'fallback', reason: 'invalid_schema', status: 200, durationMs };
  }
  return { kind: 'hit', data: sanitizeSearchAnswerCards(data), durationMs };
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
 * Optionally executes a public query against `env.VPACK_CONTAINER` with a strict bounded timeout
 * (`VPACK_CONTAINER_TIMEOUT_MS` clamped to `[50, 5000]`, default `200 ms`) and zero retries.
 * Never throws; callers fall back directly to the R2 Worker path on `fallback`.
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

  if (!isValidCatalogSlug(catalogName)) return { kind: 'skip' };
  if (manifest.schema_version !== 'ddk-search-graph-v2') return { kind: 'skip' };

  const typedRoute = route as VpackContainerRoute;
  const superIndex = isSuperIndexRequest(manifest, body);
  if (!supportsSearchV2Body(env, manifest, body)) {
    return { kind: 'skip' };
  }

  const pins = resolveExpectedPins(manifest, shaPin);
  if (!pins) return { kind: 'skip' };

  const timeoutMs = resolveVpackContainerTimeoutMs(
    env.VPACK_CONTAINER_TIMEOUT_MS,
    options?.timeoutMs,
  );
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
      superIndex,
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
