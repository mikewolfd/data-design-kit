import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { readFilings } from '../../server/fcc-filings';
import { json, withApi } from '../../server/http';
import { fail, resultBudget } from '../../server/shared';

export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    const { catalogService, objectStore } = await resolveRequestContainer(locals);
    if (!objectStore) fail('index_unavailable', 'The FCC index is unavailable here.', 404);
    const page = await readFilings(catalogService, objectStore, url.searchParams, request.signal);
    return json(resultBudget(page));
  });
