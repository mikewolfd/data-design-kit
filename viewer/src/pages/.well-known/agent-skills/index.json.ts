import type { APIRoute } from 'astro';
import { withApi } from '../../../server/http';
import { skillIndex, skillOf } from '../../../server/skill';

export const GET: APIRoute = ({ url, locals }) =>
  withApi(async () => skillIndex(await skillOf(locals, url.origin)));
