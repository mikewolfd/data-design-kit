/**
 * Edge-cacheable prefix-suggest and typo-suggestion API endpoint (`GET` and `POST /api/suggest`).
 *
 * Dependency tier: Astro API route (Worker / Web-standard runtime only).
 */
import type { APIRoute } from 'astro';
import { isObject } from '../../domain/exact';
import {
  hasRefusedVisibilityRankFilter,
  hasRefusedVisibilityRankQueryParam,
  isNonPublicAudience,
  isNonPublicRequestScope,
  isValidSuggestBody,
  isWithinJsonByteCap,
  SEARCH_QUERY_BYTES_CAP,
  type SuggestRequestInput,
} from '../../lib/search-params';
import { buildCatalogSuggestFallback } from '../../server/suggest-fallback';
import { resolveRequestContainer } from '../../server/container';
import { loadCrossCatalogSnapshots } from '../../server/cross-catalog';
import {
  getDefaultEdgeCache,
  isEdgeCacheRequestEligible,
  resolveEdgeCacheOrigin,
  respondWithEdgeCache,
} from '../../server/edge-cache';
import { body, withApi } from '../../server/http';
import { prepareSearchSnapshot } from '../../server/search-routing';
import { fail, isHttpErrorLike } from '../../server/shared';

const isSuggestUnsupported = (error: unknown): boolean =>
  isHttpErrorLike(error) && error.status === 501;

const SUGGEST_GET_PARAMS = new Set([
  'catalogId',
  'catalogIds',
  'dataset',
  'q',
  'limit',
  'collections',
  'audienceScope',
  'audience_scope',
  'visibility_rank',
]);

function parseSuggestQuery(url: URL): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of url.searchParams.keys()) {
    if (!SUGGEST_GET_PARAMS.has(key)) {
      fail('invalid_search_request', `Unknown suggest query parameter '${key}'.`, 400);
    }
    if (url.searchParams.getAll(key).length > 1) {
      fail('invalid_search_request', `Specify '${key}' only once.`, 400);
    }
  }
  const q = url.searchParams.get('q');
  if (q === null) {
    fail('invalid_search_request', 'Suggest request requires q.', 400);
  }
  out.q = q;
  const catalogId = url.searchParams.get('catalogId')?.trim();
  if (catalogId) out.catalogId = catalogId;
  const rawCatalogIds = url.searchParams.get('catalogIds')?.trim();
  if (rawCatalogIds !== undefined) {
    if (!rawCatalogIds) {
      fail('invalid_search_request', 'catalogIds must be "all" or a CSV list of IDs.', 400);
    }
    out.catalogIds =
      rawCatalogIds === 'all'
        ? 'all'
        : rawCatalogIds
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
  }
  const dataset = url.searchParams.get('dataset')?.trim();
  if (dataset) out.dataset = dataset;
  const rawLimit = url.searchParams.get('limit');
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      fail('invalid_search_request', 'limit must be an integer from 1 to 32.', 400);
    }
    out.limit = Number(rawLimit);
  }
  const rawCollections = url.searchParams.get('collections');
  if (rawCollections !== null) {
    const trimmed = rawCollections.trim();
    out.collections =
      trimmed === 'all'
        ? 'all'
        : trimmed
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
  }
  return out;
}

async function handleSuggest(
  request: Request,
  locals: unknown,
  rawPayload: Record<string, unknown>,
  method: 'GET' | 'POST',
): Promise<Response> {
  const totalStart = performance.now();
  if (!isWithinJsonByteCap(rawPayload, SEARCH_QUERY_BYTES_CAP)) {
    fail(
      'invalid_search_request',
      `Suggest request exceeds the ${SEARCH_QUERY_BYTES_CAP}-byte limit.`,
      413,
    );
  }
  const catalogId = typeof rawPayload.catalogId === 'string' ? rawPayload.catalogId.trim() : '';
  const hasCatalogIds = rawPayload.catalogIds !== undefined;
  if (catalogId && hasCatalogIds) {
    fail('invalid_search_request', 'Specify either catalogId or catalogIds, not both.', 400);
  }
  if (!catalogId && !hasCatalogIds) {
    fail('invalid_search_request', 'Suggest request requires catalogId or catalogIds.', 400);
  }
  if (!isValidSuggestBody(rawPayload, { allowCatalogScope: true })) {
    fail('invalid_search_request', 'Suggest request failed validation.', 400);
  }

  const snapStart = performance.now();
  const container = await resolveRequestContainer(locals);
  const edgeCache = getDefaultEdgeCache();
  const eligible =
    Boolean(edgeCache) &&
    (await isEdgeCacheRequestEligible({
      request,
      locals,
      payload: rawPayload,
    }));
  const origin = eligible ? await resolveEdgeCacheOrigin(request, locals) : undefined;

  if (hasCatalogIds) {
    const catalogIds = rawPayload.catalogIds as string[] | 'all';
    const { snapshots, preSkipped } = await loadCrossCatalogSnapshots(
      container.catalogService,
      catalogIds,
      request.signal,
      rawPayload,
    );
    const snapMs = performance.now() - snapStart;
    const engine =
      snapshots.some((snap) => snap.rowSearchUrl) && container.rowSearch
        ? container.rowSearch
        : container.searchEngine;
    const suggestReq: SuggestRequestInput = {
      catalogIds,
      q: rawPayload.q as string,
      ...(rawPayload.dataset !== undefined ? { dataset: rawPayload.dataset as string } : {}),
      ...(rawPayload.limit !== undefined ? { limit: rawPayload.limit as number } : {}),
      ...(rawPayload.collections !== undefined
        ? { collections: rawPayload.collections as string[] | 'all' }
        : {}),
    };
    const fallback = () =>
      buildCatalogSuggestFallback({
        q: suggestReq.q,
        ...(suggestReq.limit !== undefined ? { limit: suggestReq.limit } : {}),
        ...(suggestReq.dataset !== undefined ? { dataset: suggestReq.dataset } : {}),
        snapshots,
        scope: 'cross',
      });
    return await respondWithEdgeCache({
      origin,
      endpoint: '/api/suggest',
      params: { method, scope: 'cross', suggestReq },
      snapshots,
      preSkippedCount: preSkipped.length,
      eligible,
      edgeCache,
      locals,
      snapMs,
      totalStart,
      run: async () => {
        if (typeof engine.suggest !== 'function') return fallback();
        try {
          return await engine.suggest(suggestReq, {
            snapshots,
            audience: 'public',
            signal: request.signal,
          });
        } catch (error) {
          if (isSuggestUnsupported(error)) return fallback();
          throw error;
        }
      },
    });
  }

  const snapshot = await prepareSearchSnapshot(
    container.catalogService,
    catalogId,
    request.signal,
    rawPayload,
  );
  const snapMs = performance.now() - snapStart;
  const engine =
    snapshot.rowSearchUrl && container.rowSearch ? container.rowSearch : container.searchEngine;
  const suggestReq: SuggestRequestInput = {
    catalogId,
    q: rawPayload.q as string,
    ...(rawPayload.dataset !== undefined ? { dataset: rawPayload.dataset as string } : {}),
    ...(rawPayload.limit !== undefined ? { limit: rawPayload.limit as number } : {}),
    ...(rawPayload.collections !== undefined
      ? { collections: rawPayload.collections as string[] | 'all' }
      : {}),
  };
  const fallback = () =>
    buildCatalogSuggestFallback({
      q: suggestReq.q,
      ...(suggestReq.limit !== undefined ? { limit: suggestReq.limit } : {}),
      ...(suggestReq.dataset !== undefined ? { dataset: suggestReq.dataset } : {}),
      snapshots: [snapshot],
      scope: 'single',
    });
  return await respondWithEdgeCache({
    origin,
    endpoint: '/api/suggest',
    params: { method, scope: 'single', suggestReq },
    snapshots: [snapshot],
    eligible,
    edgeCache,
    locals,
    snapMs,
    totalStart,
    run: async () => {
      if (typeof engine.suggest !== 'function') return fallback();
      try {
        return await engine.suggest(suggestReq, {
          snapshot,
          audience: snapshot.audience,
          signal: request.signal,
        });
      } catch (error) {
        if (isSuggestUnsupported(error)) return fallback();
        throw error;
      }
    },
  });
}

export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    // Fail closed with 403 disclosure_refused strictly before query parsing or snapshot lookup.
    if (isNonPublicRequestScope(request, url) || hasRefusedVisibilityRankQueryParam(url)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const parsed = parseSuggestQuery(url);
    return handleSuggest(request, locals, parsed, 'GET');
  });

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    let parsedUrl: URL | undefined;
    try {
      parsedUrl = new URL(request.url);
    } catch {
      parsedUrl = undefined;
    }
    if (
      isNonPublicRequestScope(request, parsedUrl) ||
      (parsedUrl && hasRefusedVisibilityRankQueryParam(parsedUrl))
    ) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const rawPayload: unknown = await body(request);
    if (!isObject(rawPayload)) {
      fail('invalid_search_request', 'Suggest request body must be a JSON object.', 400);
    }
    // Fail closed 403 disclosure_refused strictly before 413 byte cap, 400 validation, or snapshot reads.
    if (isNonPublicAudience(rawPayload) || hasRefusedVisibilityRankFilter(rawPayload)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    return handleSuggest(request, locals, rawPayload, 'POST');
  });
