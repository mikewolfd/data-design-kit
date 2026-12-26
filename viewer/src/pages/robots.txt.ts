import type { APIRoute } from 'astro';
import { siteOrigin } from '../server/site';

/** Everything here may be read. The sitemap lists the pages. */
export const GET: APIRoute = async ({ url, locals }) =>
  new Response(
    `User-agent: *\nAllow: /\n\nSitemap: ${await siteOrigin(url, locals)}/sitemap.xml\n`,
    { headers: { 'content-type': 'text/plain; charset=utf-8' } },
  );
