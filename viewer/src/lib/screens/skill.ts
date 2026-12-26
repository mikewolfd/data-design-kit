/** The site's instructions as an agent skill (agentskills.io): one file an assistant can open, keep or install. */
import {
  firstTool,
  honest,
  linkToTables,
  list,
  markWords,
  siteText,
  skillHref,
  staying,
  waysIn,
  type Shelf,
} from './assistant';

export type Skill = { name: string; description: string; text: string };

const mostName = 64;
const mostDescription = 1024;

/** Skill names are small letters and digits with single hyphens between them. */
const slug = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, mostName)
    .replace(/^-+|-+$/g, '') || 'public-data';

/** The prompt speaks as the person who pastes it. A skill speaks about them. */
const aboutThem = (text: string) => text.replace(/\b(give|tell) me\b/g, '$1 the person');

/** An assistant sees only the description until it loads the skill, so it says which subjects are here. */
function describe(origin: string, name: string, shelves: Shelf[], one?: Shelf): string {
  const titles = shelves.map(({ title }) => title).join(', ');
  const start = `Answer questions from ${one ? `the ${one.title} catalog` : 'the public data'} in ${name} (${origin}), and name the tables behind each answer. Use it when someone names ${one ? one.title : `${name}${titles ? ` or one of its catalogs (${titles})` : ''}`}, or asks for facts or figures these tables may hold.`;
  const about = shelves.flatMap(({ title, website }) =>
    website?.description ? [`${title}: ${website.description.replace(/\s+/g, ' ')}`] : [],
  );
  let text = start.slice(0, mostDescription);
  for (const line of about) {
    const longer = `${text} ${line}`;
    if (longer.length <= mostDescription) text = longer;
  }
  /* Some apps refuse a description with anything that looks like a tag. */
  return text.replace(/[<>]/g, '');
}

/** The skill for the whole site, or for one of its catalogs. */
export function siteSkill(origin: string, brand: string, catalogs: Shelf[], only?: string): Skill {
  const one = catalogs.find(({ id }) => id === only);
  const shelves = one ? [one] : catalogs;
  const name = slug(one ? `${brand} ${one.id}` : brand);
  const description = describe(origin, brand, shelves, one);
  const address = skillHref(origin, one?.id);
  return {
    name,
    description,
    text: [
      /* A JSON string is also a YAML one, so no title can break out of it. */
      `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---`,
      `# Answer from ${one ? `${one.title}, a catalog in ${brand}` : `the public data in ${brand}`}`,
      `## When to load this again\n\n${list([
        `Open ${address} again before each new question in a long chat, when the person says to reload, and whenever you are about to answer from anywhere but these catalogs.`,
        'An installed copy can be older than the site. If an address or a name here doesn’t work, open that address and use what it says about catalogs and addresses.',
      ])}`,
      `## The catalogs\n\nThe name after each title is the one it goes by in addresses and SQL.\n\n${shelves
        .map(
          ({ id, title, website }) =>
            `- ${title}: \`${id}\`${website ? `. ${siteText(website).replace(/\s+/g, ' ')}` : ''}`,
        )
        .join('\n')}`,
      `## How to read them\n\nIf you have tools from ${origin}/api/mcp, use those. They need no code. Start with ${firstTool(one)}.\n\nOtherwise, use the first of these that works for you:\n\n${aboutThem(waysIn(origin, shelves, one))}`,
      `## How to answer\n\n${list([...staying, ...honest, markWords, linkToTables(origin, one)])}`,
      'If the person has not asked anything yet, tell them in plain words what data is here and suggest three questions it could answer.',
    ].join('\n\n'),
  };
}
