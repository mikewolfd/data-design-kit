/** Rows that once showed a wrong value, hid one, or stopped a table opening. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReadRequest, ReadResult } from '../../src/domain/types';
import { apart } from '../../src/lib/screens/names';
import {
  isTooLarge,
  largeWords,
  openRows,
  readColumns,
  readFront,
  readRows,
} from '../../src/lib/screens/read';
import {
  amountColumn,
  blankWords,
  cell,
  cellText,
  dateColumn,
  drawnTime,
  filtersOf,
  groupLines,
  joined,
  shownText,
  towering,
  valueText,
  type Row,
} from '../../src/lib/screens/rows';
import { encodeExactOwnerValue } from '../../src/server/arrow-ipc-exact';
import {
  parseFilterComparable,
  scalarMatchesFilter,
  toExactAndComparable,
} from '../../src/server/hyparquet-shards';

const n = (value: number | string) => ({ $number: String(value) });
const date = (days: number) => ({ type: 'date', days: n(days) });
const time = (unit: string, value: string) => ({ type: 'timestamp', unit, value: n(value) });
const column = (name: string) => ({ name, label: name, type: '' });

test('a date or time sent as its own value reads as a date', () => {
  assert.equal(shownText(date(19723)), 'Jan 1, 2024');
  assert.equal(valueText(date(19723)), '2024-01-01');
  assert.equal(valueText(date(-1)), '1969-12-31');
  assert.equal(shownText(time('us', '1704110400000000')), 'Jan 1, 2024, 12:00');
  assert.equal(shownText(time('s', '1704067200')), 'Jan 1, 2024');
  assert.equal(
    valueText(time('ns', '1704067200000000001')),
    '2024-01-01 00:00:00.000000001',
    'every digit is kept',
  );
  assert.equal(valueText(time('ms', '-1')), '1969-12-31 23:59:59.999');
  assert.equal(drawnTime(date(1)), 86_400_000);
  const rows = [1, 2, 3, 4].map((day) => ({ when: date(day) })) as unknown as Row[];
  assert.equal(dateColumn(rows, [column('when')])?.name, 'when');
});

test('a group that only resembles a date stays a group', () => {
  assert.equal(cellText({ type: 'date', days: n(1), note: 'x' }), 'Group of values');
  assert.equal(cellText({ type: 'date', days: 'soon' }), 'Group of values');
});

test('bytes say how many there are, and the open row has them all', () => {
  const bytes = { type: 'binary', encoding: 'base64', value: 'AQID' };
  assert.equal(cellText(bytes), '3 bytes');
  assert.equal(valueText(bytes), 'AQID');
});

test('a day that does not exist is shown as it was written', () => {
  for (const day of ['2026-02-30', '2025-02-29', '2026-04-31T10:00:00'])
    assert.equal(shownText(day), day);
  assert.equal(shownText('2024-02-29'), 'Feb 29, 2024');
});

test('blank lists and text nobody can see are named, each in its own words', () => {
  assert.equal(cellText([]), 'Empty list');
  assert.equal(cellText(['', '']), '2 items');
  assert.equal(cellText(['a', '']), 'a, ');
  assert.equal(blankWords(' '), 'Only 1 space');
  assert.equal(blankWords('\t\t'), 'Only 2 tabs');
  assert.equal(blankWords('\u200B'), 'Only 1 invisible character U+200B');
  assert.equal(blankWords(' x '), undefined);
});

test('numbers that are not finite have words, and are never drawn', () => {
  assert.equal(cellText({ type: 'float', value: 'NaN' }), 'Not a number');
  assert.equal(cellText({ type: 'float', value: '-Infinity' }), '-Infinity');
  assert.deepEqual(groupLines([n(1), { type: 'float', value: 'NaN' }, date(0)]), [
    '1',
    'Not a number',
    '1970-01-01',
  ]);
});

test('the readers send NaN and the infinities by name', () => {
  const el = { name: 'x', type: 'DOUBLE' } as never;
  const node = { element: el, children: [], count: 0, path: ['x'] } as never;
  const nan = toExactAndComparable(NaN, node);
  assert.deepEqual(nan.exact, { type: 'float', value: 'NaN' });
  assert.deepEqual(toExactAndComparable(-Infinity, node).exact, {
    type: 'float',
    value: '-Infinity',
  });
  assert.deepEqual(encodeExactOwnerValue({ x: Infinity }), {
    x: { type: 'float', value: 'Infinity' },
  });
  const matches = (op: 'eq' | 'ne' | 'gt' | 'lte') =>
    scalarMatchesFilter(node, nan.comp, { column: 'x', op, value: n(5) });
  assert.deepEqual(
    [matches('eq'), matches('ne'), matches('gt'), matches('lte')],
    [false, true, false, false],
  );
});

test('an unsigned whole number is never read as a negative one', () => {
  const of = (type: string, converted_type: string) =>
    ({
      element: { name: 'x', type, converted_type },
      children: [],
      count: 0,
      path: ['x'],
    }) as never;
  const big = '18446744073709551615';
  assert.deepEqual(toExactAndComparable(-1n, of('INT64', 'UINT_64')).exact, n(big));
  assert.deepEqual(toExactAndComparable(-1n, of('INT64', 'INT_64')).exact, n(-1));
  assert.deepEqual(toExactAndComparable(-1, of('INT32', 'UINT_32')).exact, n(4294967295));
  assert.equal(parseFilterComparable(of('INT64', 'UINT_64'), n(big)), 18446744073709551615n);
  assert.throws(() => parseFilterComparable(of('INT64', 'INT_64'), n(big)));
  assert.throws(() => parseFilterComparable(of('INT64', 'UINT_64'), n(-1)));
});

const rowsOf = (name: string, values: (number | string)[]) =>
  values.map((value) => ({ [name]: n(value) })) as unknown as Row[];

test('codes and clock counts are not drawn as amounts', () => {
  const drawn = (name: string, values: (number | string)[]) =>
    amountColumn(rowsOf(name, values), [column(name)]) !== undefined;
  for (const name of ['Source subcategory', 'seconds since 1970', 'sourceCategory', 'unix_time'])
    assert.equal(drawn(name, [1, 2, 3, 4]), false, name);
  assert.equal(drawn('created_at', [1700000000, 1700000001, 1700000002]), false);
  assert.equal(drawn('response_time', [12, 40, 31]), true);
});

test('the largest numbers there are can still be sorted into bars with short names', () => {
  const [filter] = filtersOf(rowsOf('size', ['-1e308', '1e308', 0, 1, 2, 3]), [column('size')]);
  assert.deepEqual([filter?.low, filter?.high], ['-1e308', '1e308']);
  assert.equal(
    filter?.bins.reduce((sum, bin) => sum + bin.count, 0),
    6,
  );
});

test('a chart says when a few bars flatten the rest', () => {
  const marks = (amounts: number[]) => amounts.map((amount, row) => ({ row, amount }));
  assert.equal(towering(marks([1, 2, 3, 4, 5, 6, 7, 8, 9, 1000])), 1);
  assert.equal(towering(marks([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])), 0);
  assert.equal(towering(marks([0, 0, 0, 5])), 0);
});

test('columns that read the same keep their stored names', () => {
  const labels = apart([
    { name: 'name', label: 'Name' },
    { name: 'Name', label: 'Name' },
    { name: 'age', label: 'Age' },
  ]).map((item) => item.label);
  assert.deepEqual(labels, ['name', 'Name', 'Age']);
});

test('joining the columns of one row keeps awkward names', () => {
  const row = joined(
    { $object: [['$number', 'a']] } as unknown as Row,
    JSON.parse('{"__proto__":"b"}') as Row,
  );
  assert.equal(cell(row, '$number'), 'a');
  assert.equal(cell(row, '__proto__'), 'b');
});

/** A table of `total` rows whose columns each hold a stated number of letters. */
function table(widths: Record<string, number>, total = 30) {
  const asked: ReadRequest[] = [];
  const ask = async (request: ReadRequest): Promise<ReadResult> => {
    asked.push(request);
    const columns = request.columns ?? Object.keys(widths);
    if (columns.some((name) => !(name in widths)))
      throw Object.assign(new Error('unknown'), { code: 'unknown_column' });
    const from = request.cursor ? Number(request.cursor) : (request.offset ?? 0);
    const count = Math.min(request.limit!, total - from);
    if (columns.reduce((sum, name) => sum + widths[name]!, 0) * count > 512_000)
      throw Object.assign(new Error('too large'), { code: 'result_budget' });
    const rows = Array.from({ length: count }, (_, at) =>
      Object.fromEntries(columns.map((name) => [name, `${name} ${from + at}`])),
    );
    const more = from + count < total;
    return {
      status: 'ok',
      columns,
      rows,
      returned: count,
      hasMore: more,
      ...(more ? { nextCursor: String(from + count) } : {}),
    } as unknown as ReadResult;
  };
  const known = Object.keys(widths).map(column);
  return { ask, asked, known };
}
const start = {} as ReadRequest;

test('a column with huge values is left out and named, and the rest opens', async () => {
  const { ask, known } = table({ title: 10, body: 3_000_000, note: 10, amount: 5 });
  const opened = await openRows(ask, start, { known, structured: true });
  assert.deepEqual(opened.large, ['body']);
  assert.deepEqual(opened.asked, ['title', 'note', 'amount']);
  assert.equal(opened.result.rows.length, 30);
  const front = await readFront(ask, start, { known, structured: true });
  assert.deepEqual(front.large, ['body']);
  assert.match(largeWords(front.large!)!, /^“body” is left out/);
});

test('a later page can meet a huge value too', async () => {
  const { ask, asked, known } = table({ title: 10, body: 3_000_000 });
  const opened = await openRows(
    ask,
    { ...start, cursor: '25' },
    { known, structured: true },
    { limit: 25, rows: 25 },
  );
  assert.deepEqual([opened.large, opened.result.rows.length], [['body'], 5]);
  assert.equal(cell(opened.result.rows[0]!, 'title'), 'title 25', 'it carries on from row 26');
  assert.equal(asked.at(-1)!.cursor, undefined);
});

test('a table that cannot be opened at all says that size is the reason', async () => {
  const { ask, known } = table({ body: 3_000_000 });
  for (const structured of [true, false])
    await assert.rejects(openRows(ask, start, { known, structured }), isTooLarge);
});

test('an answer that is not about size is never hunted down column by column', async () => {
  let turns = 0;
  const ask = async () => {
    turns += 1;
    throw Object.assign(new Error('busy'), { code: 'server_busy' });
  };
  await assert.rejects(
    openRows(ask, start, { known: [column('a')], structured: true }),
    (error) => !isTooLarge(error),
  );
  assert.equal(turns, 1);
});

const wide = Object.fromEntries(Array.from({ length: 500 }, (_, at) => [`c${at}`, 10]));

test('a table with 500 columns opens with its first 40 in one question', async () => {
  const { ask, asked, known } = table(wide);
  const opened = await openRows(ask, start, { known, structured: true });
  assert.equal(asked.length, 1);
  assert.equal(opened.asked?.length, 40);
  const more = await readColumns(ask, start, ['c499'], 30);
  assert.deepEqual([more.length, cell(more[29]!, 'c499')], [30, 'c499 29']);
});

test('a catalog that lists columns the file lacks still opens the file', async () => {
  const { ask, known } = table(wide);
  const opened = await openRows(ask, start, {
    known: [column('gone'), ...known],
    structured: true,
  });
  assert.deepEqual([opened.asked, opened.result.columns.length], [undefined, 500]);
});

test('added columns stop with an error when the table ends early', async () => {
  const { ask } = table({ a: 1 }, 3);
  await assert.rejects(readColumns(ask, start, ['a'], 5));
  assert.equal((await readRows(ask, start)).result.rows.length, 3);
});
