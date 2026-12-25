/**
 * Proposed rule I13 in docs/standards/information-architecture.md: a new page needs a
 * thing or a question of its own. A tool cannot judge that, so this only makes a new
 * page a deliberate step. To drop the rule, delete this file.
 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const PAGES = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/pages');

/** Each page and the question that only it answers. */
const QUESTIONS: Record<string, string> = {
  'index.astro': 'What is here, and where do I start?',
  'how-it-works.astro': 'Is this for me, and how do I use it, with or without AI?',
  'add-data.astro': 'How do I get my own data in here?',
  'find.astro': 'Which dataset has what I need?',
  'dataset.astro': 'What is this, and can I use it?',
  'table.astro': 'What do the rows say?',
  'ask.astro': 'What is the answer, and how was it worked out?',
  'follow.astro': 'What does this one row lead to?',
  'changes.astro': 'What changed, and will my work still run?',
  'connections.astro': 'What does this join to, and how sure is that?',
  '404.astro': 'Why is nothing at this address, and where can I look instead?',
  'sources.astro': 'Where did it come from, and was it checked?',
};

test('I13: every page answers a question of its own', () => {
  const pages = readdirSync(PAGES, { recursive: true, encoding: 'utf8' }).filter((path) =>
    path.endsWith('.astro'),
  );
  assert.deepEqual(
    pages.sort(),
    Object.keys(QUESTIONS).sort(),
    'Add a section to an existing page, or list the new page here with its question.',
  );
  const questions = Object.values(QUESTIONS);
  assert.equal(new Set(questions).size, questions.length, 'Two pages answer the same question');
});
