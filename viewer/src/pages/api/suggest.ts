/**
 * Edge-cacheable prefix-suggest and typo-suggestion API endpoint (`GET` and `POST /api/suggest`).
 *
 * Dependency tier: Astro API route (Worker / Web-standard runtime only).
 */
import type { APIRoute } from 'astro';
import { isObject } from '../../domain/exact';
import {
  isNonPublicAudience,
  isNonPublicRequestScope,
  isValidSuggestBody,
  isWithinJsonByteCap,
  SEARCH_QUERY_BYTES_CAP,
  type SuggestRequestInput,
} from '../../lib/search-params';
import { resolveRequestContainer } from '../../server/container';
import {
  getDefaultEdgeCache,
  isEdgeCacheRequestEligible,
  resolveEdgeCacheOrigin,
  respondWithEdgeCache,
} from '../../server/edge-cache';
import { body, withApi } from '../../server/http';
import { prepareSearchSnapshot } from '../../server/search-routing';
import { fail } from '../../server/shared';

const SUGGEST_GET_PARAMS = new Set([
  'catalogId',
  'dataset',
  'q',
  'limit',
  'collections',
  'audienceScope',
  'audience_scope',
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
  if (!catalogId) {
    fail('invalid_search_request', 'Suggest request requires a non-empty catalogId.', 400);
  }
  if (rawPayload.catalogIds !== undefined) {
    fail(
      'invalid_search_request',
      'Suggest currently supports a single catalogId at /api/suggest.',
      400,
    );
  }
  if (!isValidSuggestBody(rawPayload, { allowCatalogScope: true })) {
    fail('invalid_search_request', 'Suggest request failed validation.', 400);
  }
  const snapStart = performance.now();
  const container = await resolveRequestContainer(locals);
  const snapshot = await prepareSearchSnapshot(
    container.catalogService,
    catalogId,
    request.signal,
    rawPayload,
  );
  const snapMs = performance.now() - snapStart;
  const engine =
    snapshot.rowSearchUrl && container.rowSearch ? container.rowSearch : container.searchEngine;
  if (typeof engine.suggest !== 'function') {
    fail(
      'search_not_supported',
      "This catalog's search engine does not support prefix suggestions.",
      501,
    );
  }
  const edgeCache = getDefaultEdgeCache();
  const eligible =
    Boolean(edgeCache) &&
    (await isEdgeCacheRequestEligible({
      request,
      locals,
      payload: rawPayload,
    }));
  const origin = eligible ? await resolveEdgeCacheOrigin(request, locals) : undefined;
  const suggestReq: SuggestRequestInput = {
    catalogId,
    q: rawPayload.q as string,
    ...(rawPayload.dataset !== undefined ? { dataset: rawPayload.dataset as string } : {}),
    ...(rawPayload.limit !== undefined ? { limit: rawPayload.limit as number } : {}),
    ...(rawPayload.collections !== undefined
      ? { collections: rawPayload.collections as string[] | 'all' }
      : {}),
  };
  return await respondWithEdgeCache({
    origin,
    endpoint: '/api/suggest',
    params: { method, suggestReq },
    snapshots: [snapshot],
    eligible,
    edgeCache,
    locals,
    snapMs,
    totalStart,
    run: () =>
      engine.suggest!(suggestReq, {
        snapshot,
        audience: snapshot.audience,
        signal: request.signal,
      }),
  });
}

export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    // Fail closed with 403 disclosure_refused strictly before query parsing or snapshot lookup.
    if (isNonPublicRequestScope(request, url)) {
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
    if (isNonPublicRequestScope(request)) {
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
    if (isNonPublicAudience(rawPayload)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    return handleSuggest(request, locals, rawPayload, 'POST');
  });
