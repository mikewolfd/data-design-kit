import { withSearchReadFallback } from '../../server/catalog-routes';
import { loadCrossCatalogSnapshots } from '../../server/cross-catalog';
import type { APIRoute } from 'astro';
import { isObject } from '../../domain/exact';
import {
  isNonPublicAudience,
  isNonPublicRequestScope,
  isValidSearchFields,
  isValidSearchMode,
  validSearchOptions,
  isWithinJsonByteCap,
  normalizeFloatFields,
  SEARCH_QUERY_BYTES_CAP,
  validateQueryVectorPair,
} from '../../lib/search-params';
import {
  resolveCivicEventsContext,
  resolveRequestContainer,
  resolveSearchAnalyticsBinding,
  sanitizeCivicIdentifier,
  utf8ByteLength,
  writeCivicApiCall,
  type CivicEventsContext,
} from '../../server/container';
import {
  getDefaultEdgeCache,
  isEdgeCacheRequestEligible,
  resolveEdgeCacheOrigin,
  respondWithEdgeCache,
  timingHeaders,
  type EdgeCacheObservation,
} from '../../server/edge-cache';
import { body, jsonText, withApi } from '../../server/http';
import type { SereneDbSearchRequestInput } from '../../server/ports';
import { RowSearch } from '../../server/row-search';
import { prepareSearchSnapshot, readFallbackSource } from '../../server/search-routing';
import { fail, isHttpErrorLike } from '../../server/shared';
import {
  emitStructuredDegraded,
  emitStructuredError,
  isWasmError,
  recordWorkerMetric,
  type AnalyticsEngineDatasetLike,
} from '../../server/worker-telemetry';

function civicSearchItemId(catalog: string, dataset?: string | null): string {
  const cleanCatalog = catalog && catalog !== 'unknown' ? sanitizeCivicIdentifier(catalog) : '';
  const cleanDataset = sanitizeCivicIdentifier(dataset);
  if (cleanDataset && cleanCatalog && cleanCatalog !== 'all' && cleanCatalog !== 'cross') {
    return `${cleanCatalog}/${cleanDataset}`;
  }
  return cleanCatalog || cleanDataset;
}

function civicSearchFilters(catalog: string): string {
  const cleanCatalog = catalog && catalog !== 'unknown' ? sanitizeCivicIdentifier(catalog) : '';
  return cleanCatalog ? `catalog=${cleanCatalog}` : '';
}

function recordCivicSearchObservation(
  civicCtx: CivicEventsContext | undefined,
  request: Request,
  catalog: string,
  dataset: string | null | undefined,
  obs: EdgeCacheObservation,
): void {
  if (!civicCtx) return;
  const status = obs.degraded
    ? 'degraded'
    : obs.zeroHits || obs.resultCount === 0
      ? 'zero'
      : 'ok';
  writeCivicApiCall(
    civicCtx.binding,
    {
      surface: 'api_search',
      routeTemplate: '/api/search',
      itemId: civicSearchItemId(catalog, dataset),
      enginePath: 'ddk-row-search',
      status,
      filters: civicSearchFilters(catalog),
      request,
      latencyMs: obs.totalMs,
      resultCount: obs.resultCount ?? 0,
      bytes: obs.bytes ?? 0,
      httpStatus: 200,
    },
    civicCtx,
  );
}

function recordCivicSearchFailure(
  civicCtx: CivicEventsContext | undefined,
  request: Request,
  catalog: string,
  dataset: string | null | undefined,
  totalStart: number,
  error: unknown,
): void {
  if (!civicCtx) return;
  const httpStatus = isHttpErrorLike(error)
    ? error.status
    : error instanceof SyntaxError
      ? 400
      : 409;
  writeCivicApiCall(
    civicCtx.binding,
    {
      surface: 'api_search',
      routeTemplate: '/api/search',
      itemId: civicSearchItemId(catalog, dataset),
      enginePath: 'ddk-row-search',
      status: 'error',
      filters: civicSearchFilters(catalog),
      request,
      latencyMs: performance.now() - totalStart,
      resultCount: 0,
      bytes: 0,
      httpStatus,
    },
    civicCtx,
  );
}

function recordSearchObservation(
  analytics: AnalyticsEngineDatasetLike | undefined,
  catalog: string,
  mode: string,
  obs: EdgeCacheObservation,
): void {
  recordWorkerMetric(analytics, {
    worker: 'ddk-viewer',
    route: '/api/search',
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
      event: 'search.degraded',
      worker: 'ddk-viewer',
      route: '/api/search',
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

function recordSearchFailure(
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
    route: '/api/search',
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
      event: 'search.error',
      worker: 'ddk-viewer',
      route: '/api/search',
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

function readSearchMode(params: URLSearchParams): Pick<SereneDbSearchRequestInput, 'searchMode'> {
  const values = params.getAll('searchMode');
  if (values.length === 0) return {};
  if (values.length > 1 || !isValidSearchMode(values[0])) {
    fail(
      'invalid_search_request',
      'searchMode must be "interpreted", "literal", or "identifier".',
      400,
    );
  }
  return { searchMode: values[0] };
}

function readIndexOptions(params: URLSearchParams): Partial<SereneDbSearchRequestInput> {
  const options: Record<string, unknown> = {};
  for (const key of ['mode', 'collapseGroups', 'groupCollapseStage', 'useSuperIndex', 'queryVector', 'queryVectorSpace']) {
    const values = params.getAll(key);
    if (!values.length) continue;
    if (values.length > 1) fail('invalid_search_request', 'Specify each search option once.', 400);
    const value = values[0]!;
    if (value.length > SEARCH_QUERY_BYTES_CAP) fail('invalid_search_request', 'Search option too large.', 413);
    if (key === 'mode' || key === 'groupCollapseStage' || (key === 'queryVectorSpace' && !value.startsWith('{'))) {
      options[key] = value;
    } else {
      try { options[key] = JSON.parse(value); }
      catch { fail('invalid_search_request', 'Invalid search option.', 400); }
    }
  }
  if (isNonPublicAudience(options)) fail('disclosure_refused', 'This index is private.', 403);
  if (!validSearchOptions(options) || !validateQueryVectorPair(options).ok) {
    fail('invalid_search_request', 'Check grouping, index and vector options.', 400);
  }
  return options;
}

function readSearchScope(params: URLSearchParams): Partial<SereneDbSearchRequestInput> {
  const collection = params.get('collection');
  const collections = params.get('collections');
  return {
    ...(collection !== null ? { collection } : {}),
    ...(collections !== null ? { collections: collections === 'all' ? 'all' : collections.split(',').map(id => id.trim()) } : {}),
    ...(params.has('resultMode') ? { resultMode: params.get('resultMode') as SereneDbSearchRequestInput['resultMode'] } : {}),
  };
}

function mergePreSkipped(
  result: Record<string, unknown>,
  preSkipped: Array<{ catalogId: string; reason: string }>,
): Record<string, unknown> {
  if (preSkipped.length === 0) return result;
  const existing = Array.isArray(result.skippedCatalogs) ? result.skippedCatalogs : [];
  return {
    ...result,
    skippedCatalogs: [...preSkipped, ...existing],
  };
}

export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    const totalStart = performance.now();
    const [analytics, civicEvents] = await Promise.all([
      resolveSearchAnalyticsBinding(locals),
      resolveCivicEventsContext(locals),
    ]);
    let telemetryCatalog = 'unknown';
    let telemetryMode = 'sparse';
    let telemetryDataset: string | null | undefined;
    try {
    if (isNonPublicRequestScope(request, url)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const searchModeScope = { ...readSearchMode(url.searchParams), ...readIndexOptions(url.searchParams) };
    telemetryMode = searchModeScope.mode === 'hybrid' ? 'hybrid' : 'sparse';
    const catalogId = url.searchParams.get('catalogId')?.trim() || undefined;
    const rawCatalogIds = url.searchParams.get('catalogIds')?.trim() || undefined;
    telemetryCatalog =
      catalogId ??
      (rawCatalogIds === 'all'
        ? 'all'
        : rawCatalogIds
          ? 'cross'
          : searchModeScope.useSuperIndex === true
            ? 'all'
            : 'unknown');
    if (catalogId && rawCatalogIds) {
      fail('invalid_search_request', 'Specify either catalogId or catalogIds, not both.', 400);
    }
    const target = {
      ...searchModeScope,
      dataset: url.searchParams.get('dataset'),
      identifier: url.searchParams.get('identifier')?.trim() || null,
      date_field: url.searchParams.get('date_field'),
      date_from: url.searchParams.get('date_from') || null,
      date_to: url.searchParams.get('date_to') || null,
    };
    telemetryDataset = target.dataset;
    const isCatalogsMeta = url.searchParams.get('catalogs') === '1';
    const recordId = url.searchParams.get('record')?.trim() || undefined;
    const edgeCache = getDefaultEdgeCache();
    const eligible =
      Boolean(edgeCache) &&
      (await isEdgeCacheRequestEligible({
        request,
        url,
        locals,
        queryVectorPresent: searchModeScope.queryVector !== undefined,
        isCatalogsMeta,
        isRecordLookup: Boolean(recordId),
      }));
    if (rawCatalogIds || searchModeScope.useSuperIndex === true) {
      if (isCatalogsMeta) {
        fail('invalid_search_request', 'Scoped catalog metadata requires a single catalogId.', 400);
      }
      if (recordId) {
        fail('invalid_search_request', 'Record inspection requires a single catalogId.', 400);
      }
      const catalogIdsInput =
        !rawCatalogIds || rawCatalogIds === 'all'
          ? 'all'
          : rawCatalogIds.split(',').map((item) => item.trim()).filter(Boolean);
      const snapStart = performance.now();
      const container = await resolveRequestContainer(locals);
      const superIndexEnabled =
        container.rowSearch instanceof RowSearch && container.rowSearch.hasSuperIndex();
      const { snapshots, explicitCatalogIds, preSkipped } = await loadCrossCatalogSnapshots(
        container.catalogService,
        catalogIdsInput,
        request.signal,
        target,
        { superIndexEnabled },
      );
      const snapMs = performance.now() - snapStart;
      const engine =
        (searchModeScope.useSuperIndex || snapshots.some((snap) => snap.rowSearchUrl)) && container.rowSearch
          ? container.rowSearch
          : container.searchEngine;
      if (!engine.searchAll) {
        fail('search_error', 'Cross-catalog search is unavailable.', 501);
      }
      const rawCitationRoles = url.searchParams.get('citation_roles')?.trim();
      const req: SereneDbSearchRequestInput = {
        catalogIds: catalogIdsInput,
        ...(target.dataset && { dataset: target.dataset }),
        query: url.searchParams.get('q') ?? url.searchParams.get('query') ?? '',
        identifier: url.searchParams.get('identifier')?.trim() || null,
        ...readSearchScope(url.searchParams),
        ...searchModeScope,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
        page: url.searchParams.get('page') ? Number(url.searchParams.get('page')) : 1,
        sort: url.searchParams.get('sort'),
        matching: url.searchParams.get('matching') || undefined,
        date_field: url.searchParams.get('date_field') ?? undefined,
        date_from: url.searchParams.get('date_from') || null,
        date_to: url.searchParams.get('date_to') || null,
        ...(rawCitationRoles
          ? { citation_roles: rawCitationRoles.split(',').map((s) => s.trim()).filter(Boolean) }
          : {}),
      };
      const origin = await resolveEdgeCacheOrigin(request, locals);
      return await respondWithEdgeCache({
        origin,
        endpoint: '/api/search',
        params: { method: 'GET', scope: 'cross', req },
        snapshots,
        preSkippedCount: preSkipped.length,
        eligible,
        edgeCache,
        locals,
        snapMs,
        totalStart,
        run: () =>
          engine.searchAll!(req, {
            snapshots,
            explicitCatalogIds,
            signal: request.signal,
          }),
        transform: (res) => mergePreSkipped(res, preSkipped),
        onObserve: (obs) => {
          recordSearchObservation(analytics, telemetryCatalog, telemetryMode, obs);
          recordCivicSearchObservation(civicEvents, request, telemetryCatalog, telemetryDataset, obs);
        },
      });
    }

    if (!catalogId) fail('invalid_search_request', 'catalogId is required for search.', 400);
    const snapStart = performance.now();
    const container = await resolveRequestContainer(locals);
    const snapshot = await prepareSearchSnapshot(container.catalogService, catalogId, request.signal, target);
    const snapMs = performance.now() - snapStart;
    const engine =
      snapshot.rowSearchUrl && container.rowSearch ? container.rowSearch : container.searchEngine;
    if (isCatalogsMeta) {
      telemetryMode = 'meta';
      if (engine.scopedCatalogMeta) {
        const upstreamStart = performance.now();
        const result = await engine.scopedCatalogMeta(snapshot, {
          audience: snapshot.audience,
          dataset: url.searchParams.get('dataset')?.trim() || undefined,
          sourceId: url.searchParams.get('sourceId')?.trim() || undefined,
          signal: request.signal,
        });
        const upstreamMs = performance.now() - upstreamStart;
        const totalMs = performance.now() - totalStart;
        const rawJson = JSON.stringify(result);
        const obs: EdgeCacheObservation = {
          cacheStatus: 'bypass',
          snapMs,
          upstreamMs,
          totalMs,
          degraded: false,
          resultCount: 1,
          bytes: utf8ByteLength(rawJson),
        };
        recordSearchObservation(analytics, telemetryCatalog, telemetryMode, obs);
        recordCivicSearchObservation(civicEvents, request, telemetryCatalog, telemetryDataset, obs);
        return jsonText(
          rawJson,
          200,
          timingHeaders({
            cache: 'bypass',
            snapMs,
            upstreamMs,
            totalMs,
          }),
        );
      }
      fail('search_error', 'Scoped search catalog metadata is unavailable.', 501);
    }
    if (recordId) {
      telemetryMode = 'record';
      const upstreamStart = performance.now();
      const result = await engine.record(recordId, {
        snapshot,
        audience: snapshot.audience,
        signal: request.signal,
      });
      const upstreamMs = performance.now() - upstreamStart;
      const totalMs = performance.now() - totalStart;
      const rawJson = JSON.stringify(result);
      const obs: EdgeCacheObservation = {
        cacheStatus: 'bypass',
        snapMs,
        upstreamMs,
        totalMs,
        degraded: false,
        resultCount: 1,
        bytes: utf8ByteLength(rawJson),
      };
      recordSearchObservation(analytics, telemetryCatalog, telemetryMode, obs);
      recordCivicSearchObservation(civicEvents, request, telemetryCatalog, telemetryDataset, obs);
      return jsonText(
        rawJson,
        200,
        timingHeaders({
          cache: 'bypass',
          snapMs,
          upstreamMs,
          totalMs,
        }),
      );
    }
    const rawSingleCitationRoles = url.searchParams.get('citation_roles')?.trim();
    const req: SereneDbSearchRequestInput = {
      catalogId,
      dataset: url.searchParams.get('dataset')?.trim() || undefined,
      query: url.searchParams.get('q') ?? url.searchParams.get('query') ?? '',
      identifier: url.searchParams.get('identifier')?.trim() || null,
      ...readSearchScope(url.searchParams),
      ...searchModeScope,
      limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
      page: url.searchParams.get('page') ? Number(url.searchParams.get('page')) : 1,
      sort: url.searchParams.get('sort'),
      matching: url.searchParams.get('matching') || undefined,
      date_field: url.searchParams.get('date_field') ?? undefined,
      date_from: url.searchParams.get('date_from') || null,
      date_to: url.searchParams.get('date_to') || null,
      ...(rawSingleCitationRoles
        ? { citation_roles: rawSingleCitationRoles.split(',').map((s) => s.trim()).filter(Boolean) }
        : {}),
    };
    const origin = await resolveEdgeCacheOrigin(request, locals);
    return await respondWithEdgeCache({
      origin,
      endpoint: '/api/search',
      params: { method: 'GET', scope: 'single', req },
      snapshots: [snapshot],
      eligible,
      edgeCache,
      locals,
      snapMs,
      totalStart,
      run: () =>
        withSearchReadFallback(
          readFallbackSource(container.catalogService, snapshot, request.signal),
          req.dataset,
          () => engine.search(req, { snapshot, audience: snapshot.audience, signal: request.signal }),
        ),
      onObserve: (obs) => {
        recordSearchObservation(analytics, telemetryCatalog, telemetryMode, obs);
        recordCivicSearchObservation(civicEvents, request, telemetryCatalog, telemetryDataset, obs);
      },
    });
    } catch (error) {
      recordSearchFailure(analytics, telemetryCatalog, telemetryMode, totalStart, error);
      recordCivicSearchFailure(civicEvents, request, telemetryCatalog, telemetryDataset, totalStart, error);
      throw error;
    }
  });

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const totalStart = performance.now();
    const [analytics, civicEvents] = await Promise.all([
      resolveSearchAnalyticsBinding(locals),
      resolveCivicEventsContext(locals),
    ]);
    let telemetryCatalog = 'unknown';
    let telemetryMode = 'sparse';
    let telemetryDataset: string | null | undefined;
    try {
    if (isNonPublicRequestScope(request)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const rawPayload: unknown = await body(request);
    if (!isObject(rawPayload)) {
      fail('invalid_search_request', 'Search request body must be a JSON object.', 400);
    }
    if (isNonPublicAudience(rawPayload)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const payload = normalizeFloatFields(rawPayload) as SereneDbSearchRequestInput & {
      recordId?: string;
    };
    if (!isWithinJsonByteCap(payload, SEARCH_QUERY_BYTES_CAP)) {
      fail(
        'invalid_search_request',
        `Search request exceeds the ${SEARCH_QUERY_BYTES_CAP}-byte limit.`,
        413,
      );
    }
    if (!validSearchOptions(payload)) {
      fail('invalid_search_request', 'Check collapseGroups, groupCollapseStage and useSuperIndex.', 400);
    }
    const hasCatalogId = payload.catalogId !== undefined;
    const hasCatalogIds = payload.catalogIds !== undefined;
    telemetryMode = payload.mode === 'hybrid' ? 'hybrid' : 'sparse';
    telemetryDataset = typeof payload.dataset === 'string' ? payload.dataset : undefined;
    telemetryCatalog =
      typeof payload.catalogId === 'string' && payload.catalogId.trim()
        ? payload.catalogId.trim()
        : payload.catalogIds === 'all' || payload.useSuperIndex === true
          ? 'all'
          : hasCatalogIds
            ? 'cross'
            : 'unknown';
    if (hasCatalogId && hasCatalogIds) {
      fail('invalid_search_request', 'Specify either catalogId or catalogIds, not both.', 400);
    }
    const qvCheck = validateQueryVectorPair(payload as unknown as Record<string, unknown>);
    if (!qvCheck.ok) {
      fail('invalid_search_request', qvCheck.message, 400);
    }
    if (
      payload.search_fields !== undefined &&
      payload.search_fields !== null &&
      !isValidSearchFields(payload.search_fields)
    ) {
      fail('invalid_search_request', 'search_fields failed validation.', 400);
    }
    if (payload.searchMode !== undefined && !isValidSearchMode(payload.searchMode)) {
      fail(
        'invalid_search_request',
        'searchMode must be "interpreted", "literal", or "identifier".',
        400,
      );
    }
    const isRecordLookup = typeof payload.recordId === 'string' && Boolean(payload.recordId.trim());
    const edgeCache = getDefaultEdgeCache();
    const eligible =
      Boolean(edgeCache) &&
      (await isEdgeCacheRequestEligible({
        request,
        locals,
        payload,
        queryVectorPresent: qvCheck.hasQueryVector,
        isRecordLookup,
      }));
    if (hasCatalogIds || payload.useSuperIndex === true) {
      if (!hasCatalogIds) {
        delete payload.catalogId;
        payload.catalogIds = 'all';
      }
      if (isRecordLookup) {
        fail('invalid_search_request', 'Record inspection requires a single catalogId.', 400);
      }
      const snapStart = performance.now();
      const container = await resolveRequestContainer(locals);
      const superIndexEnabled =
        container.rowSearch instanceof RowSearch && container.rowSearch.hasSuperIndex();
      const { snapshots, explicitCatalogIds, preSkipped } = await loadCrossCatalogSnapshots(
        container.catalogService,
        payload.catalogIds,
        request.signal,
        rawPayload,
        { superIndexEnabled },
      );
      const snapMs = performance.now() - snapStart;
      const engine =
        (payload.useSuperIndex || snapshots.some((snap) => snap.rowSearchUrl)) && container.rowSearch
          ? container.rowSearch
          : container.searchEngine;
      if (!engine.searchAll) {
        fail('search_error', 'Cross-catalog search is unavailable.', 501);
      }
      const origin = await resolveEdgeCacheOrigin(request, locals);
      return await respondWithEdgeCache({
        origin,
        endpoint: '/api/search',
        params: { method: 'POST', scope: 'cross', payload },
        snapshots,
        preSkippedCount: preSkipped.length,
        eligible,
        edgeCache,
        locals,
        snapMs,
        totalStart,
        run: () =>
          engine.searchAll!(payload, {
            snapshots,
            explicitCatalogIds,
            signal: request.signal,
          }),
        transform: (res) => mergePreSkipped(res, preSkipped),
        onObserve: (obs) => {
          recordSearchObservation(analytics, telemetryCatalog, telemetryMode, obs);
          recordCivicSearchObservation(civicEvents, request, telemetryCatalog, telemetryDataset, obs);
        },
      });
    }

    const catalogId = typeof payload.catalogId === 'string' ? payload.catalogId.trim() : '';
    if (!catalogId) fail('invalid_search_request', 'catalogId is required for search.', 400);
    const snapStart = performance.now();
    const container = await resolveRequestContainer(locals);
    const snapshot = await prepareSearchSnapshot(container.catalogService, catalogId, request.signal, rawPayload);
    const snapMs = performance.now() - snapStart;
    const engine =
      snapshot.rowSearchUrl && container.rowSearch ? container.rowSearch : container.searchEngine;
    if (isRecordLookup) {
      telemetryMode = 'record';
      const upstreamStart = performance.now();
      const result = await engine.record(payload.recordId!.trim(), {
        snapshot,
        audience: snapshot.audience,
        signal: request.signal,
      });
      const upstreamMs = performance.now() - upstreamStart;
      const totalMs = performance.now() - totalStart;
      const rawJson = JSON.stringify(result);
      const obs: EdgeCacheObservation = {
        cacheStatus: 'bypass',
        snapMs,
        upstreamMs,
        totalMs,
        degraded: false,
        resultCount: 1,
        bytes: utf8ByteLength(rawJson),
      };
      recordSearchObservation(analytics, telemetryCatalog, telemetryMode, obs);
      recordCivicSearchObservation(civicEvents, request, telemetryCatalog, telemetryDataset, obs);
      return jsonText(
        rawJson,
        200,
        timingHeaders({
          cache: 'bypass',
          snapMs,
          upstreamMs,
          totalMs,
        }),
      );
    }
    const origin = await resolveEdgeCacheOrigin(request, locals);
    return await respondWithEdgeCache({
      origin,
      endpoint: '/api/search',
      params: { method: 'POST', scope: 'single', payload },
      snapshots: [snapshot],
      eligible,
      edgeCache,
      locals,
      snapMs,
      totalStart,
      run: () =>
        withSearchReadFallback(
          readFallbackSource(container.catalogService, snapshot, request.signal),
          payload.dataset,
          () => engine.search(payload, { snapshot, audience: snapshot.audience, signal: request.signal }),
        ),
      onObserve: (obs) => {
        recordSearchObservation(analytics, telemetryCatalog, telemetryMode, obs);
        recordCivicSearchObservation(civicEvents, request, telemetryCatalog, telemetryDataset, obs);
      },
    });
    } catch (error) {
      recordSearchFailure(analytics, telemetryCatalog, telemetryMode, totalStart, error);
      recordCivicSearchFailure(civicEvents, request, telemetryCatalog, telemetryDataset, totalStart, error);
      throw error;
    }
  });
