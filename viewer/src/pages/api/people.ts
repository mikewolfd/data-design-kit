import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { json, withApi } from '../../server/http';
import { tablesWithPerson } from '../../server/people';
import { loadAtlas, snapshotWhenFree } from '../../server/screens';
import { boundedText } from '../../server/shared';

/** The tables that have the person a search names. None when it names nobody they have. */
export const GET: APIRoute = ({ url, locals }) =>
  withApi(async () => {
    const query = url.searchParams.get('q')?.trim();
    boundedText(query, 'q');
    const { catalogService } = await resolveRequestContainer(locals);
    const atlas = await loadAtlas(locals);
    const tables = await tablesWithPerson(query, [...atlas.entries.values()], {
      snapshot: (id) => snapshotWhenFree(catalogService, id),
      read: (request, options) => catalogService.read(request, options),
    });
    return json({ tables });
  });
