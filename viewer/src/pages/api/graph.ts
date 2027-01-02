import {
  graphAnalytics,
  HODGE_CUT_REQUEST_BYTES,
  SHEAF_AUDIT_REQUEST_BYTES,
  normalizeAnalyticsFloatFields,
  validAnalytics,
} from '../../lib/graph-analytics';
import type { APIRoute } from 'astro';
import { isObject, parseRequest } from '../../domain/exact';
import type { GraphDirection, GraphNodeRefInput } from '../../domain/types';
import {
  graphRequestFields,
  validGraphClocks,
  validEdgeTypeLimit,
  isFsgxPolicy,
  isGraphEdgeIds,
} from '../../lib/graph-policy';
import { isNonPublicAudience, isNonPublicRequestScope } from '../../lib/search-params';
import { resolveRequestContainer, resolveSearchAnalyticsBinding } from '../../server/container';
import {
  getDefaultEdgeCache,
  isEdgeCacheRequestEligible,
  resolveEdgeCacheOrigin,
  respondWithEdgeCache,
  type EdgeCacheObservation,
} from '../../server/edge-cache';
import { withApi } from '../../server/http';
import type { GraphNeighborsRequestInput, GraphPathsRequestInput } from '../../server/ports';
import { fail, isHttpErrorLike, LIMITS, ViewerError } from '../../server/shared';
import {
  emitStructuredDegraded,
  emitStructuredError,
  isWasmError,
  recordWorkerMetric,
  type AnalyticsEngineDatasetLike,
} from '../../server/worker-telemetry';

function recordGraphObservation(
  analytics: AnalyticsEngineDatasetLike | undefined,
  catalog: string,
  mode: string,
  obs: EdgeCacheObservation,
): void {
  recordWorkerMetric(analytics, {
    worker: 'ddk-viewer',
    route: '/api/graph',
    catalog,
    status: 200,
    cacheStatus: obs.cacheStatus,
    mode,
    degraded: obs.degraded,
    zeroHits: obs.zeroHits,
    snapMs: obs.snapMs,
    upstreamMs: obs.upstreamMs,
    totalMs: obs.totalMs,
  });
  if (obs.degraded) {
    emitStructuredDegraded({
      event: 'graph.degraded',
      worker: 'ddk-viewer',
      route: '/api/graph',
      catalog,
      status: 200,
      errorCode: 'degraded',
      degraded: true,
      cacheStatus: obs.cacheStatus,
      durationMs: obs.totalMs,
      zeroHits: obs.zeroHits,
    });
  }
}

function recordGraphFailure(
  analytics: AnalyticsEngineDatasetLike | undefined,
  catalog: string,
  mode: string,
  totalStart: number,
  error: unknown,
): void {
  const status = isHttpErrorLike(error) ? error.status : error instanceof SyntaxError ? 400 : 409;
  const errorCode = isHttpErrorLike(error)
    ? error.code
    : error instanceof SyntaxError
      ? 'invalid_json'
      : 'read_failed';
  const wasmError = isWasmError(error);
  const durationMs = performance.now() - totalStart;
  recordWorkerMetric(analytics, {
    worker: 'ddk-viewer',
    route: '/api/graph',
    catalog,
    status,
    cacheStatus: 'bypass',
    mode,
    errorCode,
    wasmError,
    totalMs: durationMs,
  });
  if (status >= 500 || wasmError || (!isHttpErrorLike(error) && !(error instanceof SyntaxError))) {
    emitStructuredError({
      event: 'graph.error',
      worker: 'ddk-viewer',
      route: '/api/graph',
      catalog,
      status,
      errorCode,
      cacheStatus: 'bypass',
      durationMs,
      wasmError,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

const GRAPH_DIRECTIONS = new Set<GraphDirection>(['out', 'in', 'both']);

function parseNodeRef(value: unknown, label: string): GraphNodeRefInput {
  if (
    !isObject(value) ||
    Object.keys(value).some((key) => key !== 'dataset' && key !== 'key') ||
    typeof value.dataset !== 'string' ||
    !value.dataset.trim() ||
    !Array.isArray(value.key) ||
    value.key.length === 0 ||
    !value.key.every(
      (part) =>
        (typeof part === 'string' && part.length > 0) ||
        (typeof part === 'number' && Number.isSafeInteger(part)),
    )
  ) {
    fail(
      'invalid_search_request',
      `${label} must specify a non-empty dataset and key array of strings or integers.`,
      400,
    );
  }
  return {
    dataset: value.dataset.trim(),
    key: value.key as (string | number)[],
  };
}

function parseCommonGraphArgs(payload: Record<string, unknown>) {
  const direction = payload.direction;
  if (direction !== undefined && !GRAPH_DIRECTIONS.has(direction as GraphDirection)) {
    fail('invalid_search_request', 'direction must be "out", "in", or "both".', 400);
  }
  const edgeIds = payload.edgeIds;
  if (edgeIds !== undefined && !isGraphEdgeIds(edgeIds)) {
    fail('invalid_search_request', 'edgeIds must be an array of up to 64 non-empty strings.', 400);
  }
  const { fsgxPolicy } = payload;
  if (fsgxPolicy !== undefined && !isFsgxPolicy(fsgxPolicy)) {
    fail('invalid_search_request', 'Check the fields and values in fsgxPolicy.', 400);
  }
  if (!validGraphClocks(payload))
    fail(
      'invalid_search_request',
      'Check asOf, observed, asOfYear and currentOnly for conflicting or invalid values.',
      400,
    );
  if (
    payload.limit !== undefined &&
    (typeof payload.limit !== 'number' || !Number.isInteger(payload.limit))
  ) {
    fail('invalid_search_request', 'limit must be an integer.', 400);
  }
  return {
    ...(direction !== undefined ? { direction: direction as GraphDirection } : {}),
    ...(edgeIds !== undefined ? { edgeIds } : {}),
    ...(fsgxPolicy !== undefined ? { fsgxPolicy } : {}),
    ...(payload.asOf !== undefined ? { asOf: payload.asOf as [number, number] } : {}),
    ...(payload.observed !== undefined ? { observed: payload.observed as number } : {}),
    ...(payload.currentOnly !== undefined ? { currentOnly: payload.currentOnly as boolean } : {}),
    ...(payload.asOfYear !== undefined ? { asOfYear: payload.asOfYear as number | null } : {}),
    ...(payload.limit !== undefined ? { limit: payload.limit as number } : {}),
  };
}

async function readGraphRequestBody(
  request: Request,
): Promise<{ payload: unknown; byteLength: number }> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
    fail('content_type', 'Send application/json.');
  const maxGraphBodyBytes = Math.max(HODGE_CUT_REQUEST_BYTES, SHEAF_AUDIT_REQUEST_BYTES);
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > maxGraphBodyBytes))
    fail('request_budget', 'The request exceeds the supported byte budget.', 413);
  if (!request.body) fail('invalid_request', 'A JSON request body is required.');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void reader.cancel();
      reject(new ViewerError('deadline', 'The request body exceeded its deadline.', 408));
    }, LIMITS.deadlineMs);
  });
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      size += value.byteLength;
      if (size > maxGraphBodyBytes) {
        await reader.cancel();
        fail('request_budget', 'The request exceeds the supported byte budget.', 413);
      }
      chunks.push(value);
    }
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.length;
    }
    try {
      return {
        payload: parseRequest(new TextDecoder('utf-8', { fatal: true }).decode(joined)),
        byteLength: size,
      };
    } catch {
      fail(
        'invalid_json',
        'The JSON is malformed, ambiguous or exceeds the supported value budget.',
      );
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const totalStart = performance.now();
    const analytics = await resolveSearchAnalyticsBinding(locals);
    let telemetryCatalog = 'unknown';
    let telemetryMode = 'unknown';
    try {
    if (isNonPublicRequestScope(request)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const containerStart = performance.now();
    const container = await resolveRequestContainer(locals);
    const containerMs = performance.now() - containerStart;
    const { payload, byteLength } = await readGraphRequestBody(request);
    if (!isObject(payload)) {
      fail('invalid_search_request', 'Graph request body must be a JSON object.', 400);
    }
    if (isNonPublicAudience(payload)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const isLargeGraphAction =
      payload.action === 'hodge-cut' ||
      payload.action === 'graph_hodge_cut' ||
      payload.action === 'sheaf-audit' ||
      payload.action === 'graph_sheaf_audit';
    if (!isLargeGraphAction && byteLength > LIMITS.requestBytes) {
      fail('request_budget', 'The request exceeds the supported byte budget.', 413);
    }
    if (!container.graphQuery) {
      fail('search_not_supported', 'Graph query is not configured.', 501);
    }
    const catalogId = typeof payload.catalogId === 'string' ? payload.catalogId.trim() : '';
    telemetryCatalog = catalogId || 'unknown';
    if (!catalogId) {
      fail('invalid_search_request', 'Graph request requires catalogId.', 400);
    }
    const edgeCache = getDefaultEdgeCache();
    const eligible =
      Boolean(edgeCache) &&
      (await isEdgeCacheRequestEligible({
        request,
        locals,
        payload,
      }));
    const origin = eligible ? await resolveEdgeCacheOrigin(request, locals) : undefined;
    const action: unknown = payload.action;
    if (action !== 'neighbors' && action !== 'paths') {
      telemetryMode = 'analytics';
      const tool = graphAnalytics.find((t) => t.path === action || t.capability === action);
      const { catalogId: _catalog, action: _action, ...rawArgs } = payload;
      const args = tool ? normalizeAnalyticsFloatFields(tool, rawArgs) : rawArgs;
      if (!tool || !validAnalytics(tool, args))
        fail('invalid_search_request', 'Check the graph action and its arguments.', 400);
      if (!container.graphQuery.analytics)
        fail('search_not_supported', 'Graph analytics unavailable.', 501);
      const snapStart = performance.now();
      const snapshot = await container.catalogService.snapshot(catalogId, request.signal);
      const snapMs = containerMs + (performance.now() - snapStart);
      const expected = request.headers.get('x-ddk-catalog-sha256');
      if (expected !== null && expected !== snapshot.identity.catalogSha256)
        fail('catalog_mismatch', 'Reopen this catalog before querying the graph.', 409);
      return await respondWithEdgeCache({
        origin,
        endpoint: '/api/graph',
        params: { action: tool.capability, catalogId, args },
        snapshots: [snapshot],
        eligible,
        edgeCache,
        locals,
        snapMs,
        totalStart,
        run: () =>
          container.graphQuery!.analytics!(tool.capability, args, {
            snapshot,
            audience: snapshot.audience,
            signal: request.signal,
          }),
        onObserve: (obs) => recordGraphObservation(analytics, telemetryCatalog, telemetryMode, obs),
      });
    }
    telemetryMode = action;
    if (
      Object.keys(payload).some(
        (key) => key !== 'catalogId' && key !== 'action' && !graphRequestFields[action].has(key),
      )
    ) {
      fail(
        'invalid_search_request',
        'Unknown graph field. Put traversal filters inside fsgxPolicy.',
        400,
      );
    }
    const common = parseCommonGraphArgs(payload);

    if (action === 'neighbors') {
      if (!validEdgeTypeLimit(payload, LIMITS.graphMaxNeighbors))
        fail(
          'invalid_search_request',
          'Use a positive maxPerEdgeType within the neighbor limit and omit cursor.',
          400,
        );
      if (
        payload.cursor !== undefined &&
        payload.cursor !== null &&
        typeof payload.cursor !== 'string'
      ) {
        fail('invalid_search_request', 'cursor must be a string or null.', 400);
      }
      const req: GraphNeighborsRequestInput = {
        catalogId,
        node: parseNodeRef(payload.node, 'node'),
        ...common,
        ...(payload.maxPerEdgeType !== undefined
          ? { maxPerEdgeType: payload.maxPerEdgeType as number }
          : {}),
        ...(payload.cursor !== undefined ? { cursor: payload.cursor as string | null } : {}),
      };
      const snapStart = performance.now();
      const snapshot = await container.catalogService.snapshot(catalogId, request.signal);
      const snapMs = containerMs + (performance.now() - snapStart);
      // Pin neighbors to the same catalog snapshot as paths when the caller supplies a digest.
      const expected = request.headers.get('x-ddk-catalog-sha256');
      if (expected !== null && expected !== snapshot.identity.catalogSha256)
        fail('catalog_mismatch', 'Reopen this catalog before inspecting neighbors.', 409);
      return await respondWithEdgeCache({
        origin,
        endpoint: '/api/graph',
        params: { action: 'neighbors', req },
        snapshots: [snapshot],
        eligible,
        edgeCache,
        locals,
        snapMs,
        totalStart,
        run: () =>
          container.graphQuery!.neighbors(req, {
            snapshot,
            audience: snapshot.audience,
            signal: request.signal,
          }),
        onObserve: (obs) => recordGraphObservation(analytics, telemetryCatalog, telemetryMode, obs),
      });
    }

    if (
      payload.maxHops !== undefined &&
      (typeof payload.maxHops !== 'number' ||
        !Number.isInteger(payload.maxHops) ||
        payload.maxHops < 1 ||
        payload.maxHops > LIMITS.graphMaxHops)
    ) {
      fail(
        'invalid_search_request',
        `maxHops must be an integer from 1 to ${LIMITS.graphMaxHops}.`,
        400,
      );
    }
    if (payload.minHops !== undefined && typeof payload.minHops !== 'number') {
      fail('invalid_search_request', 'minHops must be an integer from 1 to maxHops.', 400);
    }
    if (
      payload.targetDataset !== undefined &&
      (typeof payload.targetDataset !== 'string' || !payload.targetDataset.trim())
    ) {
      fail('invalid_search_request', 'targetDataset must be a non-empty string.', 400);
    }
    const target =
      payload.target !== undefined && payload.target !== null
        ? parseNodeRef(payload.target, 'target')
        : undefined;
    const req: GraphPathsRequestInput = {
      catalogId,
      start: parseNodeRef(payload.start, 'start'),
      ...(target ? { target } : {}),
      ...(typeof payload.targetDataset === 'string'
        ? { targetDataset: payload.targetDataset.trim() }
        : {}),
      ...(payload.maxHops !== undefined ? { maxHops: payload.maxHops as number } : {}),
      ...(payload.minHops !== undefined ? { minHops: payload.minHops } : {}),
      ...common,
    };
    const snapStart = performance.now();
    const snapshot = await container.catalogService.snapshot(catalogId, request.signal);
    const snapMs = containerMs + (performance.now() - snapStart);
    // Each wave of a copied path must use the same catalog as the starting row.
    const expected = request.headers.get('x-ddk-catalog-sha256');
    if (expected !== null && expected !== snapshot.identity.catalogSha256)
      fail('catalog_mismatch', 'Reopen this catalog before following paths.', 409);
    return await respondWithEdgeCache({
      origin,
      endpoint: '/api/graph',
      params: { action: 'paths', req },
      snapshots: [snapshot],
      eligible,
      edgeCache,
      locals,
      snapMs,
      totalStart,
      run: () =>
        container.graphQuery!.paths(req, {
          snapshot,
          audience: snapshot.audience,
          signal: request.signal,
        }),
      onObserve: (obs) => recordGraphObservation(analytics, telemetryCatalog, telemetryMode, obs),
    });
    } catch (error) {
      recordGraphFailure(analytics, telemetryCatalog, telemetryMode, totalStart, error);
      throw error;
    }
  });
