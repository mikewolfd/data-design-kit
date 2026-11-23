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
    const snapshot = catalogId ? await container.catalogService.snapshot(catalogId) : undefined;
    return json(
      await container.searchEngine.facets(payload, {
        snapshot,
        audience: snapshot?.audience,
        signal: request.signal,
      }),
    );
  });
