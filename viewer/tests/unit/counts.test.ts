/** What a count counts is said in the publisher's words wherever the number is, and a silent publisher is said to be silent. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { workedText } from '../../src/lib/screens/assistant';
import {
  countedIn,
  countedText,
  countParts,
  countWords,
  isCount,
  labelOf,
} from '../../src/lib/screens/counts';
import { columnsIn } from '../../src/lib/screens/read';
import type { ReadResult } from '../../src/domain/types';

const posted = 'Comment records posted, not comments received.';
const docket = {
  title: 'Dockets',
  as: 'feed-summary',
  row: 'One docket. It can hold many documents.',
  counts: [
    { name: 'comment_count', label: 'Comment count', says: posted },
    { name: 'document_count', label: 'Document count', says: '' },
  ],
};
const comments = {
  title: 'Comments',
  as: 'comments',
  row: 'One posted comment. It can stand for many.',
  counts: [],
};

test('a count is known by its name, and never when it holds text', () => {
  for (const name of ['comment_count', 'count', 'commentCount', 'num_votes', 'counts_by_day'])
    assert.ok(isCount({ name, type: 'integer' }), name);
  for (const name of ['country', 'county_id', 'account_total', 'fr_doc_num', 'discount'])
    assert.ok(!isCount({ name, type: 'integer' }), name);
  assert.ok(!isCount({ name: 'page_count', type: 'string' }));
});

test('a note that only repeats the name is not told as an answer', () => {
  const said = (says: string) => countWords({ name: 'comment_count', says });
  assert.equal(said(posted), posted);
  assert.equal(said('Number of comments.'), 'The publisher says only “Number of comments”.');
  assert.equal(said(''), 'The publisher doesn’t say what this counts.');
});

test('a long note opens with its first sentence and loses nothing', () => {
  const says =
    `${posted} ${'An agency can post one record for a whole mailing. '.repeat(8)}`.trim();
  const { says: first, more } = countParts({ name: 'comment_count', says });
  assert.equal(first, posted);
  assert.equal(`${first} ${more}`, says);
});

test('the note travels with the column to the rows', () => {
  const known = [
    labelOf({ name: 'comment_count', label: 'Comments', type: 'integer', says: posted }),
    labelOf({ name: 'title', label: 'Title', type: 'string', says: 'The title.' }),
  ];
  assert.deepEqual(known[1], { name: 'title', label: 'Title', type: 'string' });
  const [count, title] = columnsIn(
    { columns: ['comment_count', 'title'], rows: [] } as unknown as ReadResult,
    known,
  );
  assert.equal(count?.counts, posted);
  assert.equal(title && 'counts' in title, false);
});

test('an answer explains the counts it uses and the rows it counts, and nothing else', () => {
  const used = (sql: string, columns: string[] = []) =>
    countedText(countedIn([docket, comments], { sql, columns }));
  assert.deepEqual(used('SELECT sum(comment_count) AS n FROM "feed-summary"', ['n']), [
    `comment_count in Dockets: ${posted}`,
  ]);
  assert.deepEqual(used('SELECT * FROM "feed-summary"', ['title', 'comment_count']), [
    `comment_count in Dockets: ${posted}`,
  ]);
  assert.deepEqual(used('SELECT count(*) AS n FROM comments', ['n']), [
    'One row of Comments: One posted comment. It can stand for many.',
  ]);
  assert.deepEqual(used(`SELECT title FROM "feed-summary" WHERE title = 'comment_count'`), []);
  assert.deepEqual(used('SELECT title FROM "feed-summary" -- comment_count'), []);
  assert.deepEqual(used('SELECT document_count FROM "feed-summary"', ['document_count']), [
    'document_count in Dockets: The publisher doesn’t say what this counts.',
  ]);
});

test('text for assistants says it right after the answer', () => {
  const text = workedText('https://data.example', 'demo', {
    sql: 'SELECT comment_count FROM "feed-summary"',
    rows: [{ comment_count: 17682 }],
    columns: ['comment_count'],
    more: false,
    pages: [],
    opens: false,
    counted: countedIn([docket], { columns: ['comment_count'] }),
  });
  assert.match(text, /17682\s+What the numbers count, in the publisher’s words/);
  assert.ok(text.includes(posted));
});
