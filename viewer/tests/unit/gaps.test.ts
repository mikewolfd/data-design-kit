import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogDataset, CatalogSnapshot, CatalogVersion } from '../../src/domain/types';
import { kindOf, sampleOf, typedColumns, typedValue } from '../../src/lib/screens/find';
import { fillsOf, gapsOf, gapWarning } from '../../src/lib/screens/gaps';
import { guidesFor, type Guide } from '../../src/lib/screens/guides';
import { columnsOf } from '../../src/lib/screens/names';
import type { Row } from '../../src/lib/screens/rows';
import { inSql, joinLine, nearOf, tableName } from '../../src/lib/screens/tables';

const dataset = { id: 'urn:d', alias: 'bills' } as CatalogDataset;
const version = { id: 'urn:v', dataset: 'bills', sources: ['urn:s:house'] } as CatalogVersion;
const holding = (more: object): CatalogSnapshot =>
  ({
    catalog: { sources: [{ id: 'urn:s:house', scope: 'House votes' }] },
    ...more,
  }) as unknown as CatalogSnapshot;
const gap = (more: object) => ({
  sourceId: 'urn:s:house',
  editionOrPeriod: '2024',
  reason: 'incomplete_acquisition',
  expectedCount: 1500,
  observedCount: 1200,
  units: 'votes',
  expectationSource: 'House index',
  observationTime: '2026-12-03T00:00:00Z',
  scope: {},
  isValidEmpty: false,
  isDenominatorUnknown: false,
  ...more,
});

test('a gap says how much is here, and only one that could matter is a warning', () => {
  const { own, others } = gapsOf(
    holding({
      sourceGaps: [
        gap({ reason: 'valid_empty', isValidEmpty: true, expectedCount: 0, observedCount: 0 }),
        gap({}),
        gap({ sourceId: 'urn:s:senate' }),
        gap({ sourceId: 'urn:s:court', scope: { dataset: 'bills' }, reason: 'not_requested' }),
      ],
    }),
    dataset,
    version,
  );
  assert.equal(own.length, 3);
  assert.equal(others.length, 1);
  assert.equal(own[0]!.title, 'House votes');
  assert.equal(own[0]!.amount, '1,200 of 1,500 votes are here.');
  assert.deepEqual(
    own.map((item) => item.matters),
    [true, false, false],
  );
  assert.equal(own[1]!.amount, undefined);
  assert.match(gapWarning(own)!.says, /House votes, 2024: 1,200 of 1,500 votes are here/);
  assert.equal(gapWarning(own.slice(1)), undefined);
});

test('a total nobody knows is never made up, and exact counts keep every digit', () => {
  const amount = (more: object) =>
    gapsOf(holding({ sourceGaps: [gap(more)] }), dataset, version).own[0]!.amount;
  assert.equal(
    amount({ isDenominatorUnknown: true, expectedCount: null, observedCount: 0 }),
    '0 votes here. The publisher says the full number isn’t known.',
  );
  assert.equal(
    amount({ expectedCount: null }),
    '1,200 votes here. How many there should be is not stated.',
  );
  assert.equal(
    amount({
      expectedCount: { $number: '9007199254740993' },
      observedCount: { $number: '9007199254740992' },
    }),
    '9,007,199,254,740,992 of 9,007,199,254,740,993 votes are here.',
  );
});

test('a source with a reason nobody expected still counts, and a full one does not', () => {
  const { own } = gapsOf(
    holding({ sourceGaps: [gap({ reason: 'lost_in_move' }), gap({ observedCount: 1500 })] }),
    dataset,
    version,
  );
  assert.equal(own[0]!.says, 'Reason given: lost in move.');
  assert.deepEqual(
    own.map((item) => item.matters),
    [true, false],
  );
});

const columns = columnsOf(
  ['id', 'title', 'signed', 'vetoed'].map((name) => ({ name, logicalType: 'string' })) as never,
);
const fill = (placedRows: unknown, totalRows: unknown, more = {}) => ({
  placedRows,
  totalRows,
  ...more,
});
test('fill shares never round to all or none, and a column nobody measured says so', () => {
  const summary = {
    totalRows: 100000,
    observationTime: '2026-12-03T00:00:00Z',
    fieldAvailability: {
      id: fill(100000, 100000),
      title: fill({ $number: '99999' }, { $number: '100000' }, { emptyTextCount: 1 }),
      signed: fill(3, 100000, { nullValueCount: 99997 }),
    },
  };
  const wanted = (more: object) => fillsOf(holding(more), columns, version);
  for (const kept of [{ 'urn:v': summary }, [{ versionId: 'urn:v', ...summary }]]) {
    const fills = wanted({ availabilitySummaries: kept })!;
    assert.deepEqual(
      fills.some.map((item) => [item.name, item.words, item.filled]),
      [
        ['signed', 'Under 1%', '3'],
        ['title', '99.9%', '99,999'],
      ],
    );
    assert.deepEqual(fills.some[1]!.why, ['1 hold empty text']);
    assert.equal(fills.full, 1);
    assert.deepEqual(fills.unmeasured, ['Vetoed']);
  }
  assert.equal(wanted({ availabilitySummaries: { 'urn:other': summary } }), undefined);
  assert.equal(wanted({}), undefined);
});

test('a count that cannot be right is left out, not drawn', () => {
  const fills = fillsOf(
    holding({
      availabilitySummaries: {
        'urn:v': { fieldAvailability: { id: fill(5, 4), title: fill(0, 0), signed: fill(1, 4) } },
      },
    }),
    columns,
    version,
  )!;
  assert.deepEqual(
    fills.some.map((item) => item.name),
    ['signed'],
  );
  assert.deepEqual(fills.unmeasured, ['ID', 'Title', 'Vetoed']);
});

const row = (value: object) => value as unknown as Row;
const label = (name: string, type: string) => ({ name, label: name, type });
test('a typed value is asked for as the kind of value the column holds', () => {
  const rows = [
    row({
      n: { $number: '1.50' },
      code: '007',
      ok: true,
      day: { type: 'date', days: { $number: '20000' } },
    }),
  ];
  assert.equal(kindOf(label('n', 'number'), rows), 'number');
  /* The catalog calls it a number, but its rows hold text. */
  assert.equal(kindOf(label('code', 'integer'), rows), 'string');
  assert.equal(kindOf(label('ok', ''), rows), 'boolean');
  assert.equal(kindOf(label('day', 'date'), rows), 'date');
  /* With no rows to ask, what they said before counts for more than the catalog. */
  assert.equal(kindOf(label('ok', 'string'), [], 'boolean'), 'boolean');
  assert.equal(kindOf(label('ok', 'string'), rows, 'number'), 'boolean');
  assert.equal(sampleOf('n', rows), '1.50');
  assert.equal(sampleOf('day', rows), '2024-10-04');
  assert.deepEqual(typedValue('number', ' 9007199254740993.10 '), {
    value: { $number: '9007199254740993.10' },
  });
  assert.deepEqual(typedValue('string', ' Smith '), { value: ' Smith ' });
  assert.ok('wrong' in typedValue('integer', '1,200'));
  assert.ok('wrong' in typedValue('date', '2026-02-30'));
  assert.ok('wrong' in typedValue('timestamp', 'yesterday'));
  assert.ok('wrong' in typedValue('string', ''));
});

test('lists, groups and bytes are not offered, because nobody can type them', () => {
  const rows = [
    row({ tags: ['a'], raw: { type: 'binary', encoding: 'base64', value: 'AAE=' }, id: 'x' }),
  ];
  assert.deepEqual(
    typedColumns([label('tags', 'array'), label('raw', 'string'), label('id', 'string')], rows).map(
      (column) => column.name,
    ),
    ['id'],
  );
});

test('added tables get names SQL accepts, and never the same one twice', () => {
  assert.equal(tableName('bills', []), 'bills');
  assert.equal(tableName('Bills', ['bills']), 'Bills_2');
  assert.equal(tableName('eia/plants 2024', []), 'eia_plants_2024');
  assert.equal(tableName('2024', []), 't_2024');
  assert.equal(inSql('roll-call'), '"roll-call"');
  assert.equal(inSql('Year'), '"Year"');
  assert.equal(inSql('year'), 'year');
});

test('a stated link is written as a join from either end, and a nested one is not', () => {
  const join = { from: 'c/votes', to: 'c/bills', thing: '' };
  const joins = [
    { ...join, fromColumns: ['bill_id', 'Year'], toColumns: ['id', 'year'] },
    { ...join, to: 'c/people', fromColumns: ['voter.id'], toColumns: ['id'] },
  ];
  assert.deepEqual(nearOf({ joins }, 'c/votes').length, 1);
  assert.equal(
    joinLine('bills', 'votes', nearOf({ joins }, 'c/bills')[0]!),
    'JOIN votes ON bills.id = votes.bill_id AND bills.year = votes."Year"',
  );
});

test('a publisher’s note waits for the question it was written for', () => {
  const guide = (id: string, asks: string[]) => ({ id, asks }) as Guide;
  const guides = [guide('any', []), guide('a', ['a']), guide('elsewhere', ['z'])];
  const shown = (open: string) => guidesFor(guides, open, ['a', 'b']).map((item) => item.id);
  assert.deepEqual(shown('a'), ['any', 'a', 'elsewhere']);
  assert.deepEqual(shown('b'), ['any', 'elsewhere']);
});
