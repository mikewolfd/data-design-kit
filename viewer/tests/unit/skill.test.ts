import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { APIRoute } from 'astro';
import { sitePrompt, skillHref } from '../../src/lib/screens/assistant';
import { siteSkill } from '../../src/lib/screens/skill';
import { GET as indexGet } from '../../src/pages/.well-known/agent-skills/index.json.ts';
import { GET as fileGet } from '../../src/pages/.well-known/agent-skills/[name]/SKILL.md.ts';
import { GET as skillGet } from '../../src/pages/skill.md.ts';

const site = 'https://data.example';
const call = (route: APIRoute, address: string, params = {}) => {
  const url = new URL(address, site);
  return route({
    url,
    request: new Request(url),
    locals: {},
    params,
  } as never) as Promise<Response>;
};

test('an installer can go from the index to the skill, and the digest is of the same bytes', async () => {
  const index = await (await call(indexGet, '/.well-known/agent-skills/index.json')).json();
  const [skill] = index.skills;
  assert.equal(index.skills.length, 1);
  assert.equal(skill.url, `/.well-known/agent-skills/${skill.name}/SKILL.md`);
  const file = await call(fileGet, skill.url, { name: skill.name });
  assert.match(file.headers.get('content-type') ?? '', /^text\/markdown/);
  const text = await file.text();
  assert.equal(skill.digest, `sha256:${createHash('sha256').update(text).digest('hex')}`);
  assert.equal(text, await (await call(skillGet, '/skill.md')).text());
  assert.equal((await call(fileGet, '/', { name: 'other' })).status, 404);
});

test('a skill can be about one catalog, and an unknown catalog has none', async () => {
  const text = await (await call(skillGet, '/skill.md?catalog=watershed')).text();
  assert.match(text, /^---\nname: \S+-watershed\n/);
  assert.match(text, /catalogs\/watershed\?compact=1/);
  assert.doesNotMatch(text, /catalogs\/grants|'CATALOG'/);
  assert.ok(text.includes(`Open ${site}/skill.md?catalog=watershed again`));
  assert.equal((await call(skillGet, '/skill.md?catalog=nope')).status, 404);
});

test('the skill’s name and description fit the format, whatever the site and its catalogs are called', () => {
  const catalogs = Array.from({ length: 30 }, (_, at) => ({
    id: `c${at}`,
    title: `Título "${at}" <b>: #`,
    website: { url: 'https://a.example/', title: 'A', description: 'Long words. '.repeat(20) },
  }));
  for (const brand of ['Café & Données -- 2', '数据', 'x'.repeat(63) + ' y']) {
    const { name, description, text } = siteSkill(site, brand, catalogs);
    assert.match(name, /^(?=.{1,64}$)[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(description.length <= 1024);
    assert.doesNotMatch(description, /[<>\n]/);
    assert.equal(JSON.parse(/^description: (.*)$/m.exec(text)![1]!), description);
  }
});

test('the prompt and the skill give the same rules, and the prompt says where to load them again', () => {
  const catalogs = [{ id: 'a', title: 'Alpha' }];
  const prompt = sitePrompt(site, 'Sample Warehouse', catalogs).text;
  const { text } = siteSkill(site, 'Sample Warehouse', catalogs);
  assert.ok(prompt.includes(`open ${skillHref(site)} again`));
  for (const rule of [
    /Don’t switch to web search/,
    /never as zero/,
    /CREATE OR REPLACE TEMP TABLE/,
  ]) {
    assert.match(prompt, rule);
    assert.match(text, rule);
  }
  assert.doesNotMatch(text, /\b(give|tell) me\b/);
});
