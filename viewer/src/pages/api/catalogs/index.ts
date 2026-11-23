import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../../server/container';
import { json, withApi } from '../../../server/http';

export const GET: APIRoute = ({ locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    return json(await catalogService.list());
  });
