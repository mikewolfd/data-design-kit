import type { APIRoute } from 'astro';
import { readCombinedView } from '../../server/combined-view';
import { resolveRequestContainer } from '../../server/container';
import { json, withApi } from '../../server/http';
import { fail, resultBudget } from '../../server/shared';

export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    const { catalogService, objectStore } = await resolveRequestContainer(locals);
    if (!objectStore) fail('index_unavailable', 'No combined view is available here.', 404);
    const { searchParams } = url;
    return json(
      resultBudget(
        await readCombinedView(catalogService, objectStore, searchParams, request.signal),
      ),
    );
  });
