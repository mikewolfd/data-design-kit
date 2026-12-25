import type { APIRoute } from 'astro';
import { withApi } from '../server/http';
import { skillFile, skillOf } from '../server/skill';

/** The site's skill, or with `?catalog=` the skill for one catalog. */
export const GET: APIRoute = ({ url, locals }) =>
  withApi(async () =>
    skillFile(
      await skillOf(locals, url.origin, url.searchParams.get('catalog')?.trim() || undefined),
    ),
  );
