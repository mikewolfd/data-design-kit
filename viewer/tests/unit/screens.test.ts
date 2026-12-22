import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ReadResult } from '../../src/domain/types';
import {
  atlasOf,
  fromElsewhere,
  sharedThings,
  type CompactCatalog,
  type Entry,
} from '../../src/lib/screens/compact';
import { datasetHref, oldLinkTarget, placeOf } from '../../src/lib/screens/links';
import { columnsOf, dayWords, sizeWords, thingOf } from '../../src/lib/screens/names';
import { readRows } from '../../src/lib/screens/read';
import {
  blankWords,
  cell,
  cellText,
  filtersOf,
  frontOf,
  pictureOf,
  valueText,
  type Row,
  type RowColumn,
} from '../../src/lib/screens/rows';
import { parseViewerTheme, themeStyles, workbenchStyles } from '../../src/lib/theme';

const old = (query: string) => oldLinkTarget(new URLSearchParams(query));

test('links shared before the new screens lead to the screen that took their place', () => {
  assert.equal(old(''), undefined);
  assert.equal(old('theme=x'), undefined);
  assert.equal(old('catalog=a&dataset=b'), '/dataset?catalog=a&dataset=b');
  assert.equal(
    old('catalog=a&dataset=b&tab=Data&version=v%2F1&snapshot=abc'),
    '/table?catalog=a&dataset=b&version=v%2F1&snapshot=abc',
  );
  assert.equal(old('catalog=a&dataset=b&tab=Connections'), '/connections?catalog=a&dataset=b');
  assert.equal(old('catalog=a&dataset=b&tab=Evidence'), '/sources?catalog=a&dataset=b');
  assert.equal(old('catalog=a&dataset=b&tab=Query'), '/workbench?catalog=a&dataset=b&tab=Query');
  assert.equal(
    old('catalog=a&dataset=b&tab=Connections&recipe=r'),
    '/workbench?catalog=a&dataset=b&tab=Connections&recipe=r',
  );
  assert.equal(old('view=datamap'), '/workbench?view=datamap');
  assert.equal(old('catalog=a'), '/find?catalog=a');
  assert.equal(old('catalog=a&q=two+words'), '/find?q=two+words&catalog=a');
});

test('a dataset name with a slash or space survives its address', () => {
  assert.deepEqual(placeOf('cat/folder/name'), { catalog: 'cat', dataset: 'folder/name' });
  assert.equal(datasetHref('cat/a b&c'), '/dataset?catalog=cat&dataset=a+b%26c');
});

test('a link to another publisher names that publisher, and a link within one does not', () => {
  const entry = (publisher: string) => ({ publisher }) as Entry;
  assert.equal(fromElsewhere(entry('River office'), entry('Lake office')), 'from Lake office');
  assert.equal(fromElsewhere(entry('River office'), entry('River office')), '');
});

test('reading one cell never lists every column, so wide rows stay fast', () => {
  const row = new Proxy(
    { state: 'Open' },
    {
      ownKeys: () => {
        throw new Error('listed every column');
      },
    },
  );
  assert.equal(cell(row as unknown as Row, 'state'), 'Open');
});

test('names are said in words and nested columns can be found', () => {
  const [column] = columnsOf([
    {
      name: 'party_totals',
      logicalType: 'array',
      items: { name: 'item', properties: [{ name: 'party_name' }] },
    },
  ] as never);
  assert.equal(column!.label, 'Party totals');
  assert.deepEqual(column!.inside, ['Party name']);
  assert.equal(thingOf(['station_code'], ['code'], 'Stations'), 'station code');
  assert.equal(dayWords('2026-12-20'), 'December 20, 2026');
  assert.equal(dayWords('last spring'), 'last spring');
  assert.equal(sizeWords(1_900_000), '1.9 MB');
});

test('blank values keep their different meanings and numbers keep every digit', () => {
  assert.deepEqual([undefined, null, '', []].map(blankWords), [
    'Not in this row',
    'No value',
    'Empty text',
    'Empty list',
  ]);
  assert.equal(blankWords(0), undefined);
  assert.equal(blankWords(false), undefined);
  assert.equal(valueText({ $number: '9007199254740993' }), '9007199254740993');
  assert.equal(valueText({ $number: '1.10' }), '1.10');
  assert.equal(cellText([{ a: 1 }]), '1 item');
});

const column = (name: string): RowColumn => ({ name, label: name, type: '' });
const number = (value: number) => ({ $number: String(value) });
const many = (make: (at: number) => Record<string, unknown>, n = 20) =>
  Array.from({ length: n }, (_, at) => make(at)) as Row[];
const day = (at: number) => `2026-${String((at % 12) + 1).padStart(2, '0')}-11`;

test('rows are drawn by date, by size, by kind or not at all', () => {
  const votes = many((at) => ({
    title: `Vote ${at} on something`,
    day: day(at),
    yea: number(at),
    nay: number(20 - at),
  }));
  const both = pictureOf(votes, ['title', 'day', 'yea', 'nay'].map(column));
  assert.ok(both.kind === 'time' && both.against?.name === 'nay');
  const times = both.marks.map((mark) => mark.time!);
  assert.deepEqual(
    times,
    [...times].sort((a, b) => a - b),
  );

  /* Rows with amounts and no dates still get a picture. */
  const sizes = pictureOf(
    many((at) => ({ name: `Lake ${at}`, area: number((at * 7) % 20) })),
    ['name', 'area'].map(column),
  );
  assert.ok(sizes.kind === 'ranked');
  assert.deepEqual(
    sizes.marks.map((mark) => mark.amount),
    Array.from({ length: 20 }, (_, at) => at),
  );

  const kinds = pictureOf(
    many((at) => ({ name: `Row ${at}`, state: at % 3 ? 'Open' : 'Closed' })),
    ['name', 'state'].map(column),
  );
  assert.ok(
    kinds.kind === 'kinds' && kinds.tallies[0]!.value === 'Open' && kinds.tallies[0]!.count === 13,
  );
  assert.equal(
    pictureOf(
      many((at) => ({ id: number(at) })),
      [column('id')],
    ).kind,
    'rows',
    'an identifier is never drawn as an amount',
  );
  assert.equal(pictureOf([], []).kind, 'rows');
});

test('rows with nothing to draw are counted, not hidden', () => {
  const picture = pictureOf(
    many((at) => ({ size: at < 4 ? null : number(at) })),
    [column('size')],
  );
  assert.ok(picture.kind === 'ranked' && picture.left === 4 && picture.marks.length === 16);
});

test('the front of a page carries only the columns it draws and shortens long text', () => {
  const columns = Array.from({ length: 500 }, (_, at) => column(`c${at}`));
  const rows = many(
    () => Object.fromEntries(columns.map(({ name }) => [name, 'long '.repeat(200)])),
    5,
  );
  const front = frontOf(rows, columns, true, 900);
  assert.ok(front.columns.length <= 9);
  assert.ok(JSON.stringify(front).length < 30_000);
  assert.equal(front.total, 900);
});

test('every filter bar counts exactly the rows it would leave', () => {
  const rows = many(
    (at) => ({ day: day(at), amount: number(at * 1.5), kind: ['a', 'b', ''][at % 3] }),
    40,
  );
  const filters = filtersOf(rows, ['day', 'amount', 'kind'].map(column));
  assert.equal(filters.length, 3);
  for (const filter of filters) {
    for (const bin of filter.bins)
      assert.equal(
        rows.filter((row) => bin.test((row as Record<string, unknown>)[filter.column.name])).length,
        bin.count,
      );
    assert.equal(
      filter.bins.reduce((sum, bin) => sum + bin.count, 0),
      40,
    );
  }
  /* A blank is shown as a choice, but a server is never asked for the words this page uses for it. */
  const blank = filters
    .find((filter) => filter.shape === 'list')!
    .bins.find((bin) => bin.label === 'Empty text')!;
  assert.equal(blank.exact, undefined);
});

test('a page of rows that is too large is asked for again, smaller, and other failures are not', async () => {
  const asked: number[] = [];
  const ok = (limit: number) =>
    ({ status: 'ok', rows: [], columns: [], returned: limit }) as unknown as ReadResult;
  const request = { catalogId: 'a' } as never;
  const { limit } = await readRows(async (body) => {
    asked.push(body.limit!);
    if (body.limit! > 5) throw Object.assign(new Error('big'), { code: 'result_budget' });
    return ok(5);
  }, request);
  assert.deepEqual([asked, limit], [[100, 25, 5], 5]);
  asked.length = 0;
  await assert.rejects(
    readRows(async (body) => {
      asked.push(body.limit!);
      throw Object.assign(new Error('no'), { code: 'deadline' });
    }, request),
  );
  assert.deepEqual(asked, [100]);
});

const entry = (id: string): Entry => ({
  id,
  publisher: id.split('/')[0]!,
  title: id,
  columns: [],
  joins: 0,
  rows: false,
  kept: false,
});
const catalog = (
  id: string,
  names: string[],
  more: Partial<CompactCatalog> = {},
): CompactCatalog => ({
  id,
  catalogId: `urn:${id}`,
  title: id,
  example: false,
  searchable: false,
  entries: names.map((name) => entry(`${id}/${name}`)),
  joins: [],
  outside: [],
  builtFrom: [],
  ...more,
});

test('links between catalogs appear only once both have answered', () => {
  const one = catalog('one', ['bills'], {
    outside: [
      {
        from: 'one/bills',
        fromColumns: ['bill_id'],
        toColumns: ['bill_id'],
        catalogId: 'urn:two',
        dataset: 'laws',
      },
    ],
  });
  assert.equal(atlasOf([one], [{ id: 'two', title: 'Two' }]).joins.length, 0);
  const both = atlasOf([one, catalog('two', ['laws'])]);
  assert.equal(both.joins[0]!.to, 'two/laws');
  assert.equal(both.entries.get('two/laws')!.joins, 1);
  assert.deepEqual(
    sharedThings(both).map(({ name, datasets }) => [name, datasets.length]),
    [['bill', 2]],
  );
});

test('a theme names one of the ready-made palettes and an operator’s own colors still win', () => {
  assert.equal(parseViewerTheme().palette, 'grove');
  assert.equal(parseViewerTheme({ palette: 'newsprint' }).palette, 'newsprint');
  assert.throws(() => parseViewerTheme({ palette: 'red}' }), /palette must be/);
  const own = workbenchStyles(parseViewerTheme({ colors: { accent: '#123456' } }));
  assert.deepEqual(
    [own.palette, own.style],
    [false, themeStyles(parseViewerTheme({ colors: { accent: '#123456' } }))],
  );
  const shared = workbenchStyles(parseViewerTheme());
  assert.ok(
    shared.palette &&
      shared.style.includes('--accent: var(--mark)') &&
      !shared.style.includes('--ink:'),
  );
});

test('the site serves the same fonts the style guide was drawn with', () => {
  for (const name of ['newsreader-display-latin.woff2', 'libre-franklin-latin-wght-normal.woff2'])
    assert.ok(
      readFileSync(new URL(`../../public/fonts/${name}`, import.meta.url)).equals(
        readFileSync(new URL(`../../style-guide/public/fonts/${name}`, import.meta.url)),
      ),
    );
});
