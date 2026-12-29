import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, mentioned } from '../../style-guide/src/data/changes';
import {
  filledSql,
  mostWords,
  plainSql,
  questionsOf,
  valueOf,
  type Blank,
  type Plain,
} from '../../src/lib/screens/ask';
import type { DatasetView } from '../../src/lib/screens/dataset-view';
import {
  holds,
  sayRows,
  trailHref,
  trailIn,
  whereOf,
  type Stop,
  theOne,
} from '../../src/lib/screens/follow';
import { firstSentence } from '../../src/lib/screens/names';
import { csvOf, endedEmpty, expectsRows, type Row } from '../../src/lib/screens/rows';
import { waysToUse } from '../../src/lib/screens/use';
import type { CatalogSnapshot } from '../../src/domain/types';
import { firstPart, sheetFile, sheetOf, wholeWords } from '../../src/lib/screens/sheet';

const row = (value: Record<string, unknown>) => value as Row;
const blank = (name: string, type: Blank['type'] = 'string'): Blank => ({
  name,
  label: name,
  type,
  start: '',
  required: true,
});

test('choices are written into SQL as values, and quoted text and comments stay as they are', () => {
  const blanks = [blank('bill'), blank('least', 'number')];
  const pick = { bill: "o'hara", least: '1.50' };
  assert.equal(
    filledSql(`SELECT '?' -- why ?\nFROM t WHERE a = ? AND b > ?`, blanks, pick),
    `SELECT '?' -- why ?\nFROM t WHERE a = 'o''hara' AND b > 1.50`,
  );
  assert.equal(filledSql('a = $2 AND b = $1', blanks, pick), "a = 1.50 AND b = 'o''hara'");
  assert.equal(
    filledSql('a = $bill AND b = :least AND c::text = 1', blanks, pick),
    "a = 'o''hara' AND b = 1.50 AND c::text = 1",
  );
  assert.equal(filledSql('b > ?', [blanks[1]!], { least: '1; DROP' }), 'b > ?');
  assert.equal(filledSql('a -$1', [blanks[1]!], { least: '-5' }), 'a -(-5)');
});

test('a blank only takes the kind of value it asks for, and keeps every digit', () => {
  assert.deepEqual(valueOf(blank('n', 'number'), ' 9007199254740993.10 '), {
    $number: '9007199254740993.10',
  });
  assert.equal(valueOf(blank('n', 'integer'), '1.5'), undefined);
  assert.equal(valueOf(blank('n', 'number'), 'many'), undefined);
});

test('a plain question quotes odd column names and what a reader types', () => {
  const plain: Plain = {
    table: 'strikes',
    title: 'Strikes',
    binding: { datasetId: 'd', versionId: 'v', representationId: 'r' },
    counts: [],
    amounts: [],
    texts: [],
    shown: ['Name'],
  };
  assert.equal(
    plainSql(plain, 'count', { column: 'a "b"' }),
    'SELECT "a ""b""", count(*) AS "rows"\nFROM "strikes"\nGROUP BY "a ""b"""\nORDER BY "rows" DESC, "a ""b"""',
  );
  assert.equal(
    plainSql(plain, 'count', { column: 'Rows' }),
    'SELECT "Rows", count(*) AS "row_count"\nFROM "strikes"\nGROUP BY "Rows"\nORDER BY "row_count" DESC, "Rows"',
  );
  assert.match(
    plainSql(plain, 'mention', { column: 'Name', text: "x') OR 1=1 --" }),
    /strpos\(lower\("Name"\), 'x''\) or 1=1 --'\) > 0$/,
  );
});

test('a question this site cannot run says so and is still listed', () => {
  const snapshot = {
    id: 'cat',
    capabilities: { read: false, query: false },
    definitions: {},
    catalog: {
      project: { id: 'urn:p', title: 'River office' },
      datasets: [{ id: 'urn:d', alias: 'bills', title: 'Bills', definition: {} }],
      products: [],
      versions: [],
      representations: [],
      relationships: [],
      releases: [],
      selections: [],
      recipes: [
        {
          id: 'urn:r',
          title: 'Votes on a bill',
          sql: 'recipes/r.sql',
          inputs: { bills: 'bills' },
          relationships: [],
          parameters: {
            type: 'object',
            properties: { bill_id: { type: 'string', examples: ['119-hr-1'] } },
            required: ['bill_id'],
          },
        },
      ],
    },
  } as unknown as CatalogSnapshot;
  const [question, ...rest] = questionsOf(snapshot, 'bills');
  assert.equal(rest.length, 0);
  assert.equal(question!.run, undefined);
  assert.match(question!.why!, /can’t run it/);
  assert.equal(question!.blanks[0]!.start, '119-hr-1');
  assert.deepEqual(questionsOf(snapshot, 'other'), []);
});

test('a trail survives its address, with exact numbers', () => {
  const stops: Stop[] = [
    {
      place: { catalog: 'a', dataset: 'x y' },
      where: row({ id: { $number: '9007199254740993' } }),
    },
    {
      place: { catalog: 'b', dataset: 'z', version: 'urn:v/1' },
      where: row({ name: 'Q&A, 50%', on: true }),
    },
  ];
  const href = trailHref(stops);
  const back = trailIn(new URL(href, 'http://x').searchParams);
  assert.equal(trailHref(back), href);
  assert.deepEqual(
    back.map((stop) => stop.place),
    stops.map((stop) => stop.place),
  );
  assert.ok(back.every((stop, at) => holds(stop.where, stops[at]!.where)));
  assert.deepEqual(trailIn(new URLSearchParams('catalog=a&dataset=b&row=%7Bbroken')), []);
  assert.deepEqual(trailIn(new URLSearchParams('catalog=a&dataset=b')), []);
  assert.equal(trailIn(new URLSearchParams(`${href.split('?')[1]}&then=[]&then=x`)).length, 2);
});

test('a row is named by its stated key, and by short values when it has none', () => {
  const said = row({ note: 'n'.repeat(400), code: 'A1', name: 'River', gone: null });
  assert.deepEqual(whereOf(said, ['code']), { code: 'A1' });
  assert.deepEqual(whereOf(said, ['note']), { code: 'A1', name: 'River' });
  assert.equal(whereOf(row({ note: 'n'.repeat(400) }), []), undefined);
  assert.ok(holds(said, row({ code: 'A1' })));
  assert.ok(!holds(said, row({ code: 'A2' })));
});

test('linked rows are told apart by what differs, not by the value they were matched on', () => {
  const columns = ['bill', 'title'].map((name) => ({ name, label: name, type: 'string' }));
  const rows = ['First reading', 'Final passage'].map((title) => row({ bill: 'hr1', title }));
  assert.deepEqual(
    sayRows(rows, columns, ['bill']).map((item) => item.title),
    ['First reading', 'Final passage'],
  );
  assert.equal(sayRows([row({ bill: 'hr1' })], columns.slice(0, 1), ['bill'])[0]!.title, 'hr1');
});

test('a column whose kind was never stated is not called changed', () => {
  const changes = compare(
    [
      { name: 'a', type: 'string' },
      { name: 'b', type: '' },
      { name: 'c', type: 'string' },
    ],
    [
      { name: 'a', type: 'date' },
      { name: 'b', type: 'date' },
      { name: 'd', type: 'string' },
    ],
  );
  assert.deepEqual(changes.retyped, [{ name: 'a', was: 'string', now: 'date' }]);
  assert.deepEqual(
    [changes.gone, changes.arrived, changes.same].map((list) => list.map(({ name }) => name)),
    [['c'], ['d'], ['b']],
  );
  assert.deepEqual(mentioned('SELECT ab, c FROM t', ['a', 'c']), ['c']);
});

test('a downloaded answer keeps exact values and awkward text', () => {
  const columns = ['a', 'b, "c"'].map((name) => ({ name, label: name, type: '' }));
  assert.equal(
    csvOf([row({ a: { $number: '1.10' }, 'b, "c"': 'x\n"y"' }), row({ a: null })], columns),
    'a,"b, ""c"""\r\n1.10,"x\n""y"""\r\n,',
  );
});

test('a download is named after its table and filter, and says when rows are missing', () => {
  assert.equal(sheetFile('member-votes'), 'member-votes.csv');
  assert.equal(
    sheetFile('member-votes', { filter: ['State is Ohio', 'Vote is Yes'] }),
    'member-votes_state-is-ohio-vote-is-yes.csv',
  );
  assert.equal(
    sheetFile('How many rows?', { filter: ['Québec'], part: firstPart(1000) }),
    'how-many-rows_québec_first-1000-rows.csv',
  );
  /* However long the rest is, the name still says that rows are missing. */
  const long = sheetFile('a'.repeat(300), { filter: ['b'.repeat(300)], part: firstPart(100) });
  assert.ok(long.length < 200 && long.endsWith('_first-100-rows.csv'));
  assert.deepEqual(wholeWords('10,599,639 rows'), {
    says: 'the first 1,000,000 rows',
    first: true,
  });
  assert.deepEqual(wholeWords('10,599 rows'), { says: 'all 10,599 rows' });
  assert.deepEqual(wholeWords(undefined), { says: 'every row' });
});

test('rows saved from the page have dates a spreadsheet can read', async () => {
  const columns = ['day', 'at', 'list'].map((name) => ({ name, label: name, type: '' }));
  const at = '2025-01-02T03:04:05Z';
  const rows = [row({ day: { type: 'date', days: { $number: '14792' } }, at, list: [] })];
  /* Reading a blob as text drops the mark that lets Excel read accents, so the bytes are checked. */
  const bytes = new Uint8Array(await sheetOf(rows, columns).arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  /* Text the publisher wrote stays as it is. A time the engine wrote is made plain. */
  assert.equal(
    await sheetOf(rows, columns).text(),
    'day,at,list\r\n2010-07-02,2025-01-02T03:04:05Z,[]\r\n',
  );
  assert.equal(
    await sheetOf(rows, columns, { at: 'TIMESTAMP WITH TIME ZONE' }).text(),
    'day,at (UTC),list\r\n2010-07-02,2025-01-02 03:04:05,[]\r\n',
  );
});

test('the text people copy carries the publisher’s cautions, and code only comes with a file', () => {
  const view = {
    title: 'Votes',
    publisher: 'Senate office',
    row: 'One vote.',
    columns: [{ name: 'yea', label: 'Yea', type: 'integer', says: 'Votes for.' }],
    before: [{ says: 'Speaker elections have no count.' }],
    facts: {
      source: {
        name: 'Where it came from',
        stated: false,
        short: 'Original source not named',
        lines: [],
      },
      updated: { name: 'Last updated', stated: false, short: 'Last update not stated', lines: [] },
      covers: {
        name: 'What it covers',
        stated: true,
        lines: [{ title: 'Sampled, and still growing.' }],
      },
      leavesOut: { name: 'What it leaves out', stated: true, lines: [{ title: 'Voice votes' }] },
      terms: { name: 'Terms of use', stated: false, lines: [] },
      note: [],
      makers: [],
    },
    made: { origin: 'publisher' },
    noRows: 'The rows are not shared.',
    place: { catalog: 'senate', dataset: 'votes' },
    downloads: [{ url: 'https://x.test/v.parquet', says: 'Parquet file, 2 MB' }],
    citation: 'Senate office. Votes.',
    citationNote: 'Ours.',
  } as unknown as DatasetView;
  const ways = waysToUse(view, 'https://site.test/dataset');
  assert.deepEqual(
    ways.map((way) => way.name),
    ['Python', 'R', 'SQL', 'AI assistant', 'Citation'],
  );
  for (const way of ways.slice(0, 4)) assert.match(way.text, /Speaker elections have no count\./);
  for (const way of ways.slice(0, 4)) assert.match(way.text, /Sampled, and still growing\./);
  assert.match(ways[3]!.text, /- yea \(whole number\): Votes for\./);
  const without = waysToUse({ ...view, downloads: [], columns: [] }, 'https://site.test');
  assert.deepEqual(
    without.map((way) => way.name),
    ['Citation'],
  );
});

test('the points in U.S. do not end a sentence', () => {
  assert.equal(
    firstSentence('Strikes received by the U.S. Federal agency. More.'),
    'Strikes received by the U.S. Federal agency.',
  );
});

test('values that tie are never told as one winner', () => {
  const rows = (...counts: [unknown, number][]) =>
    counts.map(([name, n]) => row({ name, rows: { $number: String(n) } }));
  const says = (list: Row[], more?: boolean) => mostWords(list, 'name', 'rows', more);
  assert.equal(says(rows(['Open', 3], ['Shut', 1]), false), 'Open has the most, with 3 rows');
  assert.equal(says(rows([null, 3], ['Shut', 1]), false), 'A blank has the most, with 3 rows');
  assert.equal(says(rows(['a', 1], ['b', 1]), false), '2 values, each in 1 row');
  assert.equal(says(rows(['a', 1], ['b', 1]), true), 'At least 2 values, each in 1 row');
  assert.equal(
    says(rows(['a', 2], ['b', 2], ['c', 1]), false),
    'a and 1 other have the most, with 2 rows each',
  );
});

test('a question belongs to the table its answer comes from, not the first by name', () => {
  const table = (alias: string) => ({ id: `urn:${alias}`, alias, title: alias, definition: {} });
  const snapshot = {
    id: 'cat',
    capabilities: { read: false, query: false },
    definitions: {},
    catalog: {
      project: { id: 'urn:p', title: 'River office' },
      datasets: [table('aliases'), table('people')],
      products: [],
      versions: [],
      representations: [],
      relationships: [],
      releases: [],
      selections: [],
      recipes: [
        {
          id: 'urn:r',
          title: 'Who is this',
          sql: 'recipes/r.sql',
          inputs: { aliases: 'aliases', people: 'people' },
          resultDataset: 'people',
          parameters: { type: 'object', properties: {} },
          relationships: [],
        },
      ],
    },
  } as unknown as CatalogSnapshot;
  assert.deepEqual(
    questionsOf(snapshot)[0]!.inputs.map(({ key }) => key),
    ['cat/people', 'cat/aliases'],
  );
});

test('the row someone came from is named only when one row can be it', () => {
  const rows = [
    { code: 'A', year: 2023 },
    { code: 'A', year: 2024 },
    { code: 'B', year: 2024 },
  ];
  assert.equal(theOne(rows, { code: 'B' }), rows[2]);
  assert.equal(theOne(rows, { code: 'A' }), undefined);
  assert.equal(theOne(rows, { code: 'A', year: 2024 }), rows[1]);
  assert.equal(theOne(rows, { code: 'C' }), undefined);
});

test('an empty whole read is only treated as empty when the catalog does not list rows', () => {
  const emptyWhole = { end: 'whole' as const, rows: [] };
  const unknownEmpty = { end: 'unknown' as const, rows: [] };
  const oneRow = { end: 'whole' as const, rows: [{ id: 1 }] };
  assert.equal(expectsRows('14'), true);
  assert.equal(expectsRows('1'), true);
  assert.equal(expectsRows('0'), false);
  assert.equal(expectsRows(''), false);
  assert.equal(expectsRows(undefined), false);
  assert.equal(endedEmpty(emptyWhole, '14'), false);
  assert.equal(endedEmpty(emptyWhole, '1'), false);
  assert.equal(endedEmpty(emptyWhole, '0'), true);
  assert.equal(endedEmpty(emptyWhole, ''), true);
  assert.equal(endedEmpty(emptyWhole, undefined), true);
  assert.equal(endedEmpty(unknownEmpty, '0'), false);
  assert.equal(endedEmpty(oneRow, '0'), false);
  assert.equal(endedEmpty(undefined, '0'), false);
});
