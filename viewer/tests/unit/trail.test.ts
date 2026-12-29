import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'astro';
import { readPicks } from '../../src/lib/screens/picks';

const TRAIL_COMPONENT = resolve('style-guide/src/components/Trail.astro');

test('Trail.astro renders distinct table counts, single trailing periods, and custom or fallback button labels', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ddk-trail-test-'));
  const pagesDir = join(root, 'src', 'pages');
  mkdirSync(pagesDir, { recursive: true });
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'));
  const fixtures = readPicks({
    questions: [
      {
        asks: 'How does record A link across two tables?',
        own: 'Check my own record:',
        read: 'June 2026',
        steps: [
          {
            catalog: 'alpha',
            dataset: 'first',
            column: 'code',
            value: 'A',
            link: 'First lookup',
            finds: 'Found first row.',
            source: 'From first source.',
          },
          {
            catalog: 'alpha',
            dataset: 'first',
            column: 'code',
            value: 'A2',
            link: 'Second lookup in same table',
            finds: 'Found second row in first table.',
            source: 'From first source',
          },
          {
            catalog: 'alpha',
            dataset: 'second',
            column: 'code',
            value: 'A',
            link: 'Linked row',
            finds: 'Found linked row.',
            source: 'From second source.',
          },
        ],
      },
      {
        asks: 'Which record matches B?',
        own: 'Check my own code:',
        read: 'July 2026',
        tryLabel: 'Ask your AI about your own code',
        note: 'Some codes match two records.',
        steps: [
          {
            catalog: 'alpha',
            dataset: 'first',
            column: 'code',
            value: 'B',
            link: 'Lookup B',
            finds: 'Found B.',
            row: { code: 'B', year: 2026 },
            source: 'From source one',
          },
          {
            catalog: 'alpha',
            dataset: 'second',
            column: 'code',
            value: 'B',
            link: 'Follow B',
            finds: 'Followed B.',
            source: 'From source two',
          },
        ],
      },
    ],
  }).questions;
  assert.equal(fixtures.length, 2);

  writeFileSync(
    join(pagesDir, 'index.astro'),
    `---\nimport Trail from ${JSON.stringify(TRAIL_COMPONENT)};\nconst items = ${JSON.stringify(fixtures)};\n---\n{items.map((item) => <section><Trail question={item} href={(step) => \`/table?id=\${step.id}&v=\${step.value}\`} /></section>)}\n`,
  );
  try {
    await build({ root, output: 'static', logLevel: 'silent' });
    const html = readFileSync(join(root, 'dist', 'index.html'), 'utf8');
    const [fallback, custom] = html.match(/<section>[\s\S]*?<\/section>/g) ?? [];
    assert.ok(fallback && custom, 'expected two rendered Trail sections');
    // Distinct table count: 3 steps across 2 tables renders "Two tables", never "Three tables".
    assert.match(fallback, /Two tables, read in June 2026/);
    assert.doesNotMatch(fallback, /Three tables/);
    // Single trailing period even when source already ends with '.'.
    assert.match(fallback, /From first source\. <a /);
    assert.match(fallback, /From second source\. <a /);
    assert.doesNotMatch(fallback, /\.\./);
    // Generic fallback button label when tryLabel is omitted.
    assert.match(fallback, />Ask your AI about your own<\/button>/);
    // Custom tryLabel when provided.
    assert.match(custom, /Two tables, read in July 2026/);
    assert.match(custom, />Ask your AI about your own code<\/button>/);
    /* One row is named only when the step says which, and a note shows only where there is one. */
    assert.match(custom, />See the row<\/a>/);
    assert.match(custom, />See the rows<\/a>/);
    assert.match(custom, /Some codes match two records\./);
    assert.doesNotMatch(fallback, />See the row<\/a>|class="quiet small"><\/p>/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
