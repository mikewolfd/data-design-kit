/** What a publisher says about its tables and columns, in Apache Ossie's words, comes before what names suggest. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { search } from '../../style-guide/src/data/search';
import type { Entry } from '../../src/lib/screens/compact';
import { labelOf } from '../../src/lib/screens/counts';
import { columnsOf, synonymsOf } from '../../src/lib/screens/names';
import {
  amountColumn,
  dateColumn,
  mayHoldAmountsOverTime,
  newestColumn,
} from '../../src/lib/screens/rows';

const semantics = (value: unknown) => ({
  customProperties: [{ vendor: 'ddk', property: 'semantics', value }],
});
const said = (fields: unknown[]) =>
  columnsOf(fields as Parameters<typeof columnsOf>[0]).map((column) => labelOf(column));

test('a column carries its other names and its stated use', () => {
  const [plain, date, year] = columnsOf([
    { name: 'plain' },
    {
      name: 'filed',
      synonyms: [{ synonym: ' filing date ' }, {}],
      ...semantics({ is_time: true }),
    },
    { name: 'score', ...semantics({ default_aggregation: 'none' }) },
  ] as unknown as Parameters<typeof columnsOf>[0]);
  assert.deepEqual([plain.also, plain.time, plain.notAmount], [undefined, undefined, undefined]);
  assert.deepEqual([date.also, date.time], [['filing date'], true]);
  assert.equal(year.notAmount, true);
  assert.deepEqual(synonymsOf(undefined), []);
  const synonyms = [
    { synonym: 'Vote' },
    { synonym: 'Old name', status: 'retired' },
    { synonym: 'vote', status: 'deprecated' },
    { synonym: ' Vote ' },
  ];
  assert.deepEqual(synonymsOf({ name: 'a', synonyms }), ['Vote']);
});

const rows = [1, 2, 3, 4].map((day) => ({
  vote_date: `2026-03-0${day}`,
  loaded_at: `2026-04-0${day}`,
  score: day * 10,
  paid: day * 5,
}));
const fields = (more: Record<string, unknown> = {}) =>
  said(
    [
      { name: 'vote_date', logicalType: 'date' },
      { name: 'loaded_at', logicalType: 'date' },
      { name: 'score', logicalType: 'number' },
      { name: 'paid', logicalType: 'number' },
    ].map((field) => ({ ...field, ...((more[field.name] as object) ?? {}) })),
  );

test('the stated date orders and draws the rows, and names decide without one', () => {
  for (const pick of [
    (columns: ReturnType<typeof fields>) => newestColumn(columns)?.name,
    (columns: ReturnType<typeof fields>) => newestColumn(columns, rows)?.name,
    (columns: ReturnType<typeof fields>) => dateColumn(rows, columns)?.name,
  ]) {
    assert.equal(pick(fields()), 'vote_date');
    assert.equal(pick(fields({ loaded_at: semantics({ is_time: true }) })), 'loaded_at');
    assert.notEqual(pick(fields({ vote_date: semantics({ is_time: false }) })), 'vote_date');
  }
});

test('a stated time that is not a date leaves the choice to names', () => {
  assert.equal(newestColumn(fields({ score: semantics({ is_time: true }) }))?.name, 'vote_date');
});

test('numbers that must not be added up are not drawn as amounts', () => {
  const none = semantics({ default_aggregation: 'none' });
  assert.equal(amountColumn(rows, fields())?.name, 'score');
  assert.equal(amountColumn(rows, fields({ score: none }))?.name, 'paid');
  assert.equal(mayHoldAmountsOverTime(fields({ score: none, paid: none })), false);
});

test('Find matches the other names of tables and columns, and says so', () => {
  const table = (id: string, title: string, more: Partial<Entry> = {}): Entry =>
    ({ id: `x/${id}`, publisher: 'X', title, columns: [], joins: 0, ...more }) as Entry;
  const entries = [
    table('col', 'Filings', {
      columns: ['cmte_id'],
      columnsAlso: [{ name: 'super pac', column: 'cmte_id' }],
    }),
    table('named', 'Independent spenders', { also: ['Super PAC'] }),
    table('other', 'House votes'),
  ];
  const found = search(entries, 'super pac');
  assert.deepEqual(
    found.map(({ entry }) => entry.id),
    ['x/named', 'x/col'],
  );
  assert.match(JSON.stringify(found[0]), /also calls it/);
});
