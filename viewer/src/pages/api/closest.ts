import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { json, withApi } from '../../server/http';
import { closeInMeaning } from '../../server/meaning';
import { loadAtlas } from '../../server/screens';
import { fail, LIMITS } from '../../server/shared';

/** The tables closest in meaning to a search that found none. Says so when this site can't look for them. */
export const GET: APIRoute = ({ url, locals }) =>
  withApi(async () => {
    const query = url.searchParams.get('q')?.trim() ?? '';
    if (!query || query.length > LIMITS.meaningQuery)
      fail('invalid_request', `Give q, of ${LIMITS.meaningQuery} characters at most.`);
    const { meaning } = await resolveRequestContainer(locals);
    if (!meaning) return json({ available: false, tables: [] });
    const atlas = await loadAtlas(locals);
    const tables = await closeInMeaning(meaning, [...atlas.entries.values()], query);
    return json({ available: true, tables });
  });
