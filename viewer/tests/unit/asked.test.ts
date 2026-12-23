/** What a question typed in someone's own words leads to. */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Plain, Question } from '../../src/lib/screens/ask';
import { likeQuestions, likeTables, readyOf, subjectWords } from '../../src/lib/screens/asked';
import type { Entry } from '../../src/lib/screens/compact';

const question = (title: string, reads: string) =>
  ({ id: title, title, blanks: [], inputs: [{ title: reads }] }) as unknown as Question;
const entry = (id: string, title: string, columns: string[] = []) =>
  ({
    id: `c/${id}`,
    publisher: 'Office',
    title,
    columns,
    joins: 0,
    kept: false,
  }) as unknown as Entry;
const titles = (found: { title: string }[]) => found.map(({ title }) => title);

const tables = [
  entry('votes', 'How each member of Congress voted'),
  entry('spending', 'Medicare drug spending', ['total_spending']),
  entry('machines', 'Voting machines by county'),
  entry('bills', 'Bills in Congress'),
];

test('the words that only ask are left out, and the subject stays', () => {
  assert.deepEqual(subjectWords('How many bills did the House pass?'), ['bill', 'house', 'pass']);
  assert.deepEqual(subjectWords('How many are there?'), []);
});

test('a sentence finds tables although no table has every word', () => {
  assert.equal(
    titles(likeTables('How much did Medicare spend on Eliquis last year?', tables))[0],
    'Medicare drug spending',
  );
  assert.equal(
    titles(likeTables('Which voting machines does Maricopa county use?', tables))[0],
    'Voting machines by county',
  );
  assert.deepEqual(likeTables('zebra crossings', tables), []);
  assert.deepEqual(likeTables('how many?', tables), []);
  const passing = { ...tables[3]!, about: 'Includes a crossing of the floor' };
  assert.deepEqual(likeTables('zebra crossings', [passing]), []);
});

test('a question about how many finds the tables that already hold the count', () => {
  const totals = {
    ...entry('totals', 'Agency totals', ['agency', 'comment_count']),
    row: 'One agency with its comments',
  };
  const links = entry('links', 'Committee links', ['comment_count', 'page_count']);
  const comments = entry('comments', 'Public comments');
  const all = [comments, links, totals];
  assert.deepEqual(titles(likeTables('How many comments did the EPA get?', all)), [
    'Agency totals',
    'Committee links',
    'Public comments',
  ]);
  /* Without "how many", and for a count of something else, nothing changes. */
  assert.equal(titles(likeTables('Which comments mention water?', all))[0], 'Public comments');
  assert.ok(!titles(likeTables('How many votes?', all)).includes('Committee links'));
  assert.ok(
    !titles(likeTables('How many votes did the comments get?', [links])).includes(
      'Committee links',
    ),
  );
});

test('an earlier copy of a table is never offered', () => {
  const old = { ...tables[1]!, kept: true };
  assert.deepEqual(likeTables('Medicare spending', [old]), []);
});

test('questions about the same things come first, and unrelated ones stay out', () => {
  const questions = [
    question('Find hearings by committee', 'Hearings'),
    question('Which witnesses spoke at a hearing?', 'Hearing witnesses'),
    question('Which drugs cost the most?', 'Medicare drug spending'),
  ];
  assert.deepEqual(titles(likeQuestions('who were the witnesses at that hearing', questions)), [
    'Which witnesses spoke at a hearing?',
  ]);
});

const column = (name: string, label: string, type: string) => ({ name, label, type });
const plain = {
  counts: [column('party', 'Party', 'string'), column('st', 'State', 'string')],
  amounts: [column('total', 'Total spending', 'number'), column('n', 'State tax', 'number')],
  texts: [column('name', 'Name', 'string')],
} as unknown as Plain;

test('a plain question is filled in only from columns the reader named', () => {
  assert.deepEqual(readyOf('How many are there for each party?', plain), [
    {
      title: 'How many rows are there for each Party?',
      with: { q: 'count', 'with.column': 'party' },
    },
  ]);
  assert.deepEqual(readyOf('Who has the lowest total spending?', plain)[0]!.with, {
    q: 'most',
    'with.column': 'total',
    'with.way': 'lowest',
  });
  assert.equal(
    readyOf('Which rows say “clean water”?', plain)[0]!.with['with.text'],
    'clean water',
  );
  assert.deepEqual(readyOf('What about the weather?', plain), []);
  const counts = {
    ...plain,
    amounts: [column('comment_count', 'Comment count', 'integer')],
  } as unknown as Plain;
  assert.deepEqual(
    readyOf('How many comments did the EPA get?', counts).map(({ title }) => title),
    ['Which rows have the highest Comment count?'],
  );
  assert.deepEqual(readyOf('Which comments did the EPA get?', counts), []);
});
