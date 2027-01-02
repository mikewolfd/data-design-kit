import type { APIRoute } from 'astro';
import { isObject } from '../../domain/exact';
import {
  isNonPublicAudience,
  isNonPublicRequestScope,
  isValidDateIntervals,
  isValidMinCellCount,
  isValidNumericHistograms,
  isValidSearchFields,
  normalizeNumericHistogramFloats,
} from '../../lib/search-params';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import type { SereneDbSearchRequestInput } from '../../server/ports';
import { prepareSearchSnapshot } from '../../server/search-routing';
import { fail } from '../../server/shared';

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
      fail('invalid_search_request', 'Facets request body must be a JSON object.', 400);
    }
    if (isNonPublicAudience(rawPayload)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const payload = normalizeNumericHistogramFloats(rawPayload) as SereneDbSearchRequestInput;
    const catalogId =
      typeof payload.catalogId === 'string' && payload.catalogId.trim()
        ? payload.catalogId.trim()
        : undefined;
    if (!catalogId) {
      return json(
        {
          error: {
            code: 'invalid_search_request',
            message: 'Facets request requires a non-empty catalogId.',
          },
        },
        400,
      );
    }
    if (
      payload.search_fields !== undefined &&
      payload.search_fields !== null &&
      !isValidSearchFields(payload.search_fields)
    ) {
      fail('invalid_search_request', 'search_fields failed validation.', 400);
    }
    if (payload.minCellCount !== undefined && !isValidMinCellCount(payload.minCellCount)) {
      fail('invalid_search_request', 'minCellCount must be an integer from 1 to 10000.', 400);
    }
    if (payload.dateIntervals !== undefined && !isValidDateIntervals(payload.dateIntervals)) {
      fail(
        'invalid_search_request',
        'dateIntervals must map up to 4 field names to year, quarter, month, week, or day.',
        400,
      );
    }
    if (
      payload.numericHistograms !== undefined &&
      !isValidNumericHistograms(payload.numericHistograms)
    ) {
      fail(
        'invalid_search_request',
        'numericHistograms must map up to 4 field names to { bins?: 1..64, min?, max? }.',
        400,
      );
    }
    const container = await resolveRequestContainer(locals);
    const snapshot = await prepareSearchSnapshot(
      container.catalogService,
      catalogId,
      request.signal,
      {
        ...rawPayload,
        ...payload,
        ...(payload.dateIntervals || payload.numericHistograms
          ? {
              filters: {
                ...(isObject(payload.filters) ? payload.filters : {}),
                ...Object.fromEntries(
                  [
                    ...Object.keys(payload.dateIntervals ?? {}),
                    ...Object.keys(payload.numericHistograms ?? {}),
                  ].map((col) => [col, [] as string[]]),
                ),
              },
            }
          : {}),
      },
    );
    const engine =
      snapshot.rowSearchUrl && container.rowSearch ? container.rowSearch : container.searchEngine;
    return json(
      await engine.facets(payload, {
        snapshot,
        audience: snapshot?.audience,
        signal: request.signal,
      }),
    );
  });
