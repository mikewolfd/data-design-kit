import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  changes,
  INVENTORY,
  inventory,
  pagesWith,
  textsIn,
} from '../../scripts/content-inventory.ts';

const again = 'run `npx tsx scripts/content-inventory.ts` in viewer/ and commit the result';

test('the content inventory lists the words the pages have now', () => {
  const kept = readFileSync(new URL(`../../${INVENTORY}`, import.meta.url), 'utf8');
  assert.equal(kept === inventory(), true, `The words on a page changed, so ${again}.`);
});

test('every proposed rewrite is about words that are still on a page', () => {
  const files = new Set([...pagesWith().values()].flat());
  const seen = new Set<string>();
  for (const { file, now, better, why } of changes()) {
    assert.ok(files.has(file), `${file} is not part of any page. Fix or remove its entries.`);
    assert.ok(
      textsIn(file).includes(now),
      `${file} no longer says “${now}”. Remove its entry from docs/content-review.json, then ${again}.`,
    );
    assert.ok(better && why && better !== now, `“${now}” needs a better line and a reason.`);
    assert.ok(!seen.has(`${file}|${now}`), `“${now}” in ${file} is listed twice.`);
    seen.add(`${file}|${now}`);
  }
});

test('the inventory reads whole sentences, choices and spoken labels, and leaves code out', () => {
  const sources = textsIn('src/components/screens/SourcesScreen.astro');
  assert.ok(sources.includes('Has anyone checked it?'));
  assert.ok(textsIn('style-guide/src/components/Looked.tsx').includes('Where we looked'));
  assert.ok(textsIn('style-guide/src/components/Both.tsx').includes('include'));
  assert.equal(
    sources.some((text) => /class=|var\(--/.test(text)),
    false,
  );
});

/** Phrases the December 2026 audit removed, because they mislead or only make sense in the code. */
const retired =
  /\bnobody\b|\bcarr(y|ies)\b|row meaning|\bonward\b|straight to|\blayouts?\b|\bthe reader\b|its reader|take out|(look|search) again|data itself is|clear result|went unread|not known: /i;

test('no page brings back a phrase the content audit retired', () => {
  /* These four talk about the design, not to someone looking for data. */
  const about = new Set(['index.astro', 'whole.astro', 'states.astro', 'made.astro']);
  const samples = ['pages', 'components'].flatMap((folder) =>
    readdirSync(new URL(`../../style-guide/src/${folder}/`, import.meta.url))
      .filter((name) => /\.(astro|tsx)$/.test(name) && !about.has(name))
      .map((name) => `style-guide/src/${folder}/${name}`),
  );
  const files = new Set([...[...pagesWith().values()].flat(), ...samples]);
  const back = [...files].flatMap((file) =>
    textsIn(file)
      .filter((text) => retired.test(text) && !text.startsWith('retained '))
      .map((text) => `${file}: ${text}`),
  );
  assert.deepEqual(back, [], 'See “Lines we fixed” in docs/content-guide.md for what to write.');
});
