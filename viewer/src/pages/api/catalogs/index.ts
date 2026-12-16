import { federationForList } from '../../../../deployments/spicygov';
import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../../server/container';
import { json, withApi } from '../../../server/http';

export const GET: APIRoute = ({ locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    const result = await catalogService.list();
    return json({ ...result, federation: federationForList(result.catalogs) });
  });
