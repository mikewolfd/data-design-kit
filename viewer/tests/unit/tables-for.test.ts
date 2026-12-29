import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Entry } from '../../src/lib/screens/compact';
import { handleMcpRequest, type McpDeps } from '../../src/pages/api/mcp';
import { tablesFor } from '../../src/lib/screens/tables-for';
import { search } from '../../style-guide/src/data/search';

const table = (id: string, title: string, more: Partial<Entry> = {}): Entry =>
  ({ id: `x/${id}`, publisher: 'X', title, columns: [], joins: 0, ...more }) as Entry;
const members = table('members', 'Members of Congress', { row: 'One member' });
const zips = table('zips', 'ZIP Codes and congressional districts', {
  row: 'One ZIP Code in one district',
});
const offices = table('offices', 'House office phone list', {
  row: 'One office',
  about: 'Offices of members of Congress, with the ZIP Code of each building.',
});
const votes = table('votes', 'House roll-call votes', { row: 'One vote' });
const entries = [offices, votes, members, zips];
const ids = (query: string) => tablesFor(entries, query).found.map(({ entry }) => entry.id);

test('tables about part of a question come before one that only mentions all of it', () => {
  const query = 'members of congress by zip code';
  assert.deepEqual(
    search(entries, query).map(({ entry, passing }) => [entry.id, Boolean(passing)]),
    [['x/offices', true]],
    'the only table with every word has them in passing',
  );
  const found = ids(query);
  assert.deepEqual(found.slice(0, 2).sort(), ['x/members', 'x/zips']);
  assert.ok(found.includes('x/offices'), 'the table that mentions it is still named');
  assert.ok(!found.includes('x/votes'));
  assert.equal(new Set(found).size, found.length, 'no table is named twice');
});

test('on a two-word query, tables about either word rank ahead of a table mentioning both in passing', () => {
  const bills = table('bills', 'Federal bills', { row: 'One bill' });
  const passingBoth = table('digest', 'Weekly news digest', {
    row: 'One newsletter issue',
    about: 'Mentions bills and votes in passing.',
  });
  const set = [passingBoth, bills, votes];
  assert.deepEqual(
    search(set, 'bills votes').map(({ entry, passing }) => [entry.id, Boolean(passing)]),
    [['x/digest', true]],
  );
  const { found, matchedWords } = tablesFor(set, 'bills votes');
  assert.deepEqual(
    found.map(({ entry }) => entry.id),
    ['x/bills', 'x/votes', 'x/digest'],
  );
  assert.deepEqual(matchedWords, ['bills', 'votes']);
});

test('a table about the whole question is enough by itself', () => {
  assert.deepEqual(tablesFor(entries, 'members of congress'), {
    found: search(entries, 'members of congress'),
    matchedWords: [],
    words: [],
  });
});

test('a word no table is about is told apart from those that some table is about', () => {
  const { found, matchedWords, words } = tablesFor(entries, 'insulin votes');
  assert.deepEqual(
    found.map(({ entry }) => entry.id),
    ['x/votes'],
  );
  assert.deepEqual(matchedWords, ['votes']);
  assert.deepEqual(words, ['insulin', 'votes']);
  assert.deepEqual(ids('zzzz qqqq'), []);
});

test('an assistant is told how to use the tools as it connects', async () => {
  const unused = async () => {
    throw new Error('unexpected');
  };
  const { result } = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    },
    {
      store: { list: async () => ({ catalogs: [], unavailable: [] }), snapshot: unused },
      access: { read: unused, query: unused, sql: unused },
    } as unknown as McpDeps,
  )) as { result: { instructions?: string } };
  assert.match(result.instructions ?? '', /Start with catalog_browse/);
  assert.match(result.instructions ?? '', /Treat a blank as not reported/);
  assert.ok(result.instructions!.length < 4000, 'some apps cut long instructions');
});
