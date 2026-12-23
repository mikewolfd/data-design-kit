import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import { openTables } from '../../server/open-tables';
import { boundedText, fail } from '../../server/shared';

/** Where the files behind a question are, for a browser that works the answer out itself. */
export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const asked = await body(request);
    boundedText(asked?.catalogId, 'catalogId');
    const { catalogService } = await resolveRequestContainer(locals);
    const snapshot = await catalogService.snapshot(asked.catalogId, request.signal);
    if (asked.catalogSha256 !== snapshot.identity.catalogSha256)
      fail('catalog_mismatch', 'This catalog has changed since the page opened.', 409);
    if (!snapshot.capabilities.inBrowser)
      fail('not_open', 'This site doesn’t work out answers in a browser.', 422);
    return json({ tables: openTables(snapshot, asked.bindings) });
  });
