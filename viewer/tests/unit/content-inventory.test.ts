import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  assert.ok(textsIn('style-guide/src/components/Both.tsx').includes('carry'));
  assert.equal(
    sources.some((text) => /class=|var\(--/.test(text)),
    false,
  );
});
