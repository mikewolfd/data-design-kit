import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { APIRoute } from 'astro';
import { partly, search } from '../../style-guide/src/data/search';
import { searchText } from '../../src/lib/screens/assistant';
import { closest } from '../../src/lib/screens/closest';
import type { Entry } from '../../src/lib/screens/compact';
import { GET } from '../../src/pages/api/closest';
import { setTestPlatformContainer } from '../../src/server/container';
import { closeInMeaning, CloudflareMeaning, createMeaningFromEnv } from '../../src/server/meaning';
import type { MeaningPort, ViewerPlatformContainer } from '../../src/server/ports';
import { LIMITS } from '../../src/server/shared';

const table = (id: string, title: string, more: Partial<Entry> = {}): Entry =>
  ({ id: `x/${id}`, publisher: 'X', title, columns: [], joins: 0, ...more }) as Entry;
const judges = table('judges', 'Federal judges', { row: 'One judge' });
const schools = table('schools', 'Schools judges attended', { row: 'One degree' });
const travel = table('travel', 'Travel paid for judges', { row: 'One trip a judge was paid for' });
const votes = table('votes', 'House roll-call votes', { row: 'One vote' });
const entries = [judges, schools, travel, votes];
const ids = (matches: { entry: { id: string } }[]) => matches.map(({ entry }) => entry.id);

/** A model with one direction for each listed word, so what is close can be worked out by hand. */
const model = (words: string[][]) => {
  const sent: { texts: string[]; keep: boolean }[] = [];
  const port: MeaningPort = {
    async vectors(texts, keep) {
      sent.push({ texts, keep });
      return texts.map((text) => [
        ...words.map((group) => Number(group.some((word) => text.toLowerCase().includes(word)))),
        0.1,
      ]);
    },
  };
  return { port, sent };
};

test('tables with some of the words need at least two of them', () => {
  assert.equal(search(entries, 'overseas travel of judges').length, 0);
  assert.deepEqual(ids(partly(entries, 'overseas travel of judges')), ['x/travel']);
  assert.deepEqual(ids(partly(entries, 'overseas judges')), []);
  assert.deepEqual(ids(partly(entries, 'overseas')), []);
  /* "Housing" is homes, never the House, however many other words fit. */
  assert.deepEqual(ids(partly(entries, 'housing votes nearby')), []);
});

test('tables close in meaning come before tables with some of the words', () => {
  const query = 'overseas travel of judges';
  assert.deepEqual(closest(entries, query), { by: 'words', matches: partly(entries, query) });
  const meant = closest(entries, query, ['x/schools', 'x/gone', 'x/judges']);
  assert.equal(meant.by, 'meaning');
  assert.deepEqual(ids(meant.matches), ['x/schools', 'x/judges']);
  /* Linking tables, older copies and records of how data was made are never offered. */
  const hidden = [
    table('a', 'Travel by judges', { linking: true }),
    table('b', 'Travel by judges', { role: 'evidence' }),
  ];
  assert.deepEqual(closest(hidden, query, ['x/a', 'x/b']).matches, []);
});

test('only tables that are close are offered, and a table is sent once', async () => {
  const { port, sent } = model([['degree', 'law school'], ['trip'], ['vote']]);
  assert.deepEqual(await closeInMeaning(port, entries, 'where they went to law school'), [
    'x/schools',
  ]);
  assert.deepEqual(await closeInMeaning(port, entries, 'zebra'), ['x/judges']);
  assert.deepEqual(
    sent.map(({ texts, keep }) => [texts.length, keep]),
    [
      [4, true],
      [1, false],
      [1, false],
    ],
  );
  const changed = [...entries.slice(1), { ...judges, title: 'Judges, renamed' }];
  await closeInMeaning(port, changed, 'zebra');
  assert.deepEqual(sent.at(-2)!.texts, ['Judges, renamed. One judge']);
});

test('too many tables, and an answer of the wrong shape, are refused', async () => {
  const { port } = model([]);
  const many = Array.from({ length: LIMITS.meaningTables + 1 }, (_, at) => table(`${at}`, 'T'));
  await assert.rejects(closeInMeaning(port, many, 'judges'), { code: 'meaning_budget' });
  for (const data of [undefined, [], [[1, Number.NaN]], [[1], [1]], [[]]])
    await assert.rejects(
      new CloudflareMeaning({ run: async () => ({ data }) }).vectors(['one'], false),
      { code: 'meaning_unavailable', status: 503 },
    );
});

test('Cloudflare is asked once for tables, and every time for a search', async () => {
  const stored = new Map<string, Response>();
  const cache = {
    match: async (key: string) => stored.get(key)?.clone(),
    put: async (key: string, value: Response) => void stored.set(key, value),
  } as unknown as Cache;
  let runs = 0;
  const ai = {
    run: async (_: string, { text, pooling }: { text: string[]; pooling: 'cls' }) => {
      runs += 1;
      assert.equal(pooling, 'cls');
      return { data: text.map(() => [1, 0]) };
    },
  };
  const meaning = () => new CloudflareMeaning(ai, async () => cache);
  assert.deepEqual(await meaning().vectors(['a', 'b'], true), [
    [1, 0],
    [1, 0],
  ]);
  await meaning().vectors(['a', 'b'], true);
  assert.equal(runs, 1);
  await meaning().vectors(['a'], false);
  await meaning().vectors(['a'], false);
  assert.equal(runs, 3);
  assert.equal(stored.size, 1);
});

afterEach(() => setTestPlatformContainer(undefined));
const ask = (query: string) =>
  GET({
    url: new URL(`https://site.example/api/closest?q=${query}`),
    locals: {},
  } as unknown as Parameters<APIRoute>[0]) as Promise<Response>;

test('looking by meaning is off until the site is given a model', async () => {
  assert.equal(createMeaningFromEnv({}), undefined);
  assert.ok(createMeaningFromEnv({ DDK_MEANING_URL: 'http://127.0.0.1:8080/v1/embeddings' }));
  assert.ok(createMeaningFromEnv({ AI: { run: async () => ({}) } }));
  setTestPlatformContainer({} as ViewerPlatformContainer);
  assert.deepEqual(await (await ask('judges')).json(), { available: false, tables: [] });
  for (const query of ['', 'a'.repeat(LIMITS.meaningQuery + 1)]) {
    const refused = await ask(query);
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).error.code, 'invalid_request');
  }
});

test('an assistant is told that the closest tables may not be about the search', () => {
  const said = (meant: string[]) =>
    searchText('https://site.example', 'overseas travel of judges', [], {
      looked: 4,
      silent: [],
      rows: { outcome: 'closed' },
      titles: new Map(),
      close: closest(entries, 'overseas travel of judges', meant),
    });
  assert.match(said([]), /nothing found/);
  assert.match(said([]), /They have some of the words, so check .*\n- Travel paid for judges/);
  assert.match(
    said(['x/schools']),
    /may not be about this, so check .*\n- Schools judges attended/,
  );
});
