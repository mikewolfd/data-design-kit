import type { APIRoute } from 'astro';
import { counted } from '../lib/screens/compact';
import { datasetHref } from '../lib/screens/links';
import { withApi } from '../server/http';
import { loadAtlas } from '../server/screens';
import { siteOrigin } from '../server/site';

const pages = ['/', '/find', '/connections', '/how-it-works', '/add-data'];

/** Every page a search engine should know: the main ones, and one for each dataset. */
export const GET: APIRoute = ({ url, locals }) =>
  withApi(async () => {
    const origin = await siteOrigin(url, locals);
    const { entries } = await loadAtlas(locals);
    const paths = [
      ...pages,
      ...[...entries.values()].filter(counted).map(({ id }) => datasetHref(id)),
    ];
    const listed = paths.map(
      (path) => `<url><loc>${`${origin}${path}`.replaceAll('&', '&amp;')}</loc></url>`,
    );
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${listed.join('\n')}\n</urlset>\n`,
      {
        headers: {
          'content-type': 'application/xml; charset=utf-8',
          'cache-control': 'public, max-age=3600',
        },
      },
    );
  });
