import type { APIRoute } from 'astro';
import { isObject } from '../../domain/exact';
import {
  hasRefusedVisibilityRankFilter,
  hasRefusedVisibilityRankQueryParam,
  isNonPublicAudience,
  isNonPublicRequestScope,
  isValidPassagesBody,
  isWithinJsonByteCap,
  normalizeFloatFields,
  SEARCH_QUERY_BYTES_CAP,
} from '../../lib/search-params';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import type { PassagesSearchRequestInput } from '../../server/ports';
import { prepareSearchSnapshot } from '../../server/search-routing';
import { fail } from '../../server/shared';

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
      fail('invalid_search_request', 'Passages request body must be a JSON object.', 400);
    }
    // Fail closed with 403 disclosure_refused strictly before 413, 400, 501, or snapshot lookup.
    if (isNonPublicAudience(rawPayload) || hasRefusedVisibilityRankFilter(rawPayload)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const { catalogId: rawCatalogId, ...rawPassageFields } = rawPayload;
    const passageFields = normalizeFloatFields(rawPassageFields);
    if (!isWithinJsonByteCap(passageFields, SEARCH_QUERY_BYTES_CAP)) {
      fail(
        'invalid_search_request',
        `Passages request exceeds the ${SEARCH_QUERY_BYTES_CAP}-byte limit.`,
        413,
      );
    }
    const catalogId = typeof rawCatalogId === 'string' ? rawCatalogId.trim() : '';
    if (!catalogId) {
      fail('invalid_search_request', 'Passages request requires a non-empty catalogId.', 400);
    }
    if (!isValidPassagesBody(passageFields)) {
      fail('invalid_search_request', 'Passages request failed validation.', 400);
    }
    const container = await resolveRequestContainer(locals);
    const snapshot = await prepareSearchSnapshot(
      container.catalogService,
      catalogId,
      request.signal,
      rawPayload,
    );
    const engine =
      snapshot.rowSearchUrl && container.rowSearch ? container.rowSearch : container.searchEngine;
    if (typeof engine.passages !== 'function') {
      fail(
        'search_not_supported',
        "This catalog's search engine does not support passage search.",
        501,
      );
    }
    return json(
      await engine.passages(passageFields as unknown as PassagesSearchRequestInput, {
        snapshot,
        audience: snapshot.audience,
        signal: request.signal,
      }),
    );
  });
