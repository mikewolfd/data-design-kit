import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import type { SereneDbSearchRequestInput } from '../../server/ports';

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const container = await resolveRequestContainer(locals);
    const payload = (await body(request)) as SereneDbSearchRequestInput;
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
    const snapshot = await container.catalogService.snapshot(catalogId);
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
