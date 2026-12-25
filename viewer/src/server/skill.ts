import { siteSkill, type Skill } from '../lib/screens/skill';
import { resolveRequestContainer } from './container';
import { listing } from './screens';
import { fail, sha256HexWeb } from './shared';
import { configuredViewerTheme } from './theme';

/** Any site may read the skill, since installers can run in a page. */
const open = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
const bytesOf = (skill: Skill) => new TextEncoder().encode(`${skill.text}\n`);

/** The skill of this site. A list that didn't open fails the request, so nobody installs a skill with no catalogs. */
export async function skillOf(locals: unknown, origin: string, only?: string): Promise<Skill> {
  const { catalogs } = await listing(await resolveRequestContainer(locals));
  if (!catalogs.length) fail('catalog_unavailable', 'The list of catalogs did not open.', 503);
  if (only && !catalogs.some(({ id }) => id === only))
    fail('catalog_not_found', 'This site has no catalog by that name.', 404);
  const { brand } = await configuredViewerTheme(locals);
  return siteSkill(origin, brand.name, catalogs, only);
}

export const skillFile = (skill: Skill) =>
  new Response(bytesOf(skill), {
    headers: { ...open, 'content-type': 'text/markdown; charset=utf-8' },
  });

/** The list that installers look for, such as `npx skills add` with the site's address. */
export async function skillIndex(skill: Skill): Promise<Response> {
  const { name, description } = skill;
  const index = {
    $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
    skills: [
      {
        name,
        type: 'skill-md',
        description,
        url: `/.well-known/agent-skills/${name}/SKILL.md`,
        digest: `sha256:${await sha256HexWeb(bytesOf(skill))}`,
      },
    ],
  };
  return Response.json(index, { headers: open });
}
