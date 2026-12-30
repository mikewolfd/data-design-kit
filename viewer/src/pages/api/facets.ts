import type { APIRoute } from 'astro';
import { isObject } from '../../domain/exact';
import {
  isNonPublicAudience,
  isNonPublicRequestScope,
  isValidSearchFields,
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
    const container = await resolveRequestContainer(locals);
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
    const payload = rawPayload as SereneDbSearchRequestInput;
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
    const prepared = await prepareSearchSnapshot(
      container.catalogService,
      catalogId,
      request.signal,
      rawPayload,
    );
    if (
      rawPayload.search_fields !== undefined &&
      rawPayload.search_fields !== null &&
      !isValidSearchFields(rawPayload.search_fields)
    ) {
      fail('invalid_search_request', 'search_fields failed validation.', 400);
    }
    const snapshot =
      prepared ?? (await container.catalogService.snapshot(catalogId, request.signal));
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
