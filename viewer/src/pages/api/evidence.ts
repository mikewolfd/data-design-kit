import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    return json(await catalogService.evidence(await body(request)));
  });
