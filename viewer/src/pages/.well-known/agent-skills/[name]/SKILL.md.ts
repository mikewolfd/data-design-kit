import type { APIRoute } from 'astro';
import { withApi } from '../../../../server/http';
import { fail } from '../../../../server/shared';
import { skillFile, skillOf } from '../../../../server/skill';

export const GET: APIRoute = ({ url, locals, params }) =>
  withApi(async () => {
    const skill = await skillOf(locals, url.origin);
    if (params.name !== skill.name)
      fail('skill_not_found', 'This site has no skill by that name.', 404);
    return skillFile(skill);
  });
