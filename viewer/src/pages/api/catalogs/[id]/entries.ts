import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../../../server/container';
import { json, withApi } from '../../../../server/http';
import { linkEndsOf } from '../../../../lib/screens/compact';
import { compactById } from '../../../../server/screens';

/** The short list search reads: titles, row meanings, descriptions and column names, without the full catalog. */
export const GET: APIRoute = ({ params, locals }) =>
  withApi(async () => {
    const view = await compactById(await resolveRequestContainer(locals), params.id ?? '');
    return json({
      publisher: view.title,
      searchable: view.searchable,
      entries: view.entries,
      /* Links can lead to other catalogs, so the page counts them once it has the others too. */
      ends: linkEndsOf(view),
    });
  });
