import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { json, withApi } from '../../server/http';
import { recordGraph } from '../../server/record-graph';
import { resultBudget } from '../../server/shared';

export const GET: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    return json(resultBudget(await recordGraph(catalogService, request.signal)));
  });
