/** Rows that once showed a wrong value, hid one, or stopped a table opening. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReadRequest, ReadResult } from '../../src/domain/types';
import { apart } from '../../src/lib/screens/names';
import {
  isTooLarge,
  largeWords,
  openRows,
  readFront,
  readRows,
  readWhole,
  reopenRows,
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
  holdsNumbers,
  nameColumn,
  openingColumns,
  shownText,
  towering,
  valueText,
  type Row,
} from '../../src/lib/screens/rows';
import { encodeExactOwnerValue } from '../../src/server/arrow-ipc-exact';
import {
  buildHyparquetFilter,
  parseFilterComparable,
  scalarMatchesFilter,
  toExactAndComparable,
} from '../../src/server/hyparquet-shards';
import { frontInTime } from '../../src/server/screens';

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
  assert.equal(shownText('2026-12-23T02:06:16Z'), 'Dec 23, 2026, 02:06:16 UTC');
  assert.equal(shownText('2026-12-20T11:26:09.522260+00:00'), 'Dec 20, 2026, 11:26:09 UTC');
  assert.equal(shownText('2008-03-13T04:00:00Z'), 'Mar 13, 2008, 04:00 UTC');
  assert.equal(shownText('2008-03-13T00:00:00Z'), 'Mar 13, 2008');
  assert.equal(shownText('2008-03-13T04:00:00'), 'Mar 13, 2008, 04:00');
  /* Another time zone, an hour that does not exist and a day that does not exist stay as written. */
  for (const odd of ['2008-03-13T04:00:00-05:00', '2008-03-13T25:00:00Z', '2023-02-29T04:00:00Z'])
    assert.equal(shownText(odd), odd);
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

test('a row group is never skipped by “not equal” when it could hold NaN', () => {
  const of = (type: string) =>
    new Map([
      ['x', { element: { name: 'x', type }, children: [], count: 0, path: ['x'] } as never],
    ]);
  const not5 = [{ column: 'x', op: 'ne' as const, value: n(5) }];
  assert.equal(buildHyparquetFilter(not5, of('DOUBLE')), undefined);
  assert.equal(buildHyparquetFilter(not5, of('FLOAT')), undefined);
  assert.deepEqual(buildHyparquetFilter(not5, of('INT32')), { x: { $ne: 5 } });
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

test('a yes or no typed into a link means what it says', () => {
  const node = {
    element: { name: 'answer', type: 'BOOLEAN' },
    children: [],
    count: 0,
    path: ['answer'],
  } as never;
  assert.equal(parseFilterComparable(node, 'false'), false);
  assert.equal(parseFilterComparable(node, false), false);
  assert.equal(parseFilterComparable(node, 'true'), true);
  /* The filter that skips whole parts of a file has to agree. */
  const pushed = buildHyparquetFilter(
    [{ column: 'answer', op: 'eq', value: 'false' }],
    new Map([['answer', node]]),
  );
  assert.deepEqual(pushed, { answer: { $eq: false } });
  for (const other of ['no', '', 'False', n(0)])
    assert.throws(() => parseFilterComparable(node, other), { code: 'invalid_parameters' });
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

test('a wide table opens with dates and amounts before codes, also when amounts are kept as text', () => {
  const names = [
    'Agency code',
    'Bureau code',
    'Zip',
    'Agency name',
    'Account name',
    '1962',
    '1986',
    '1987',
    'Day',
  ];
  const rows = Array.from({ length: 20 }, (_, at) => ({
    'Agency code': n(at),
    'Bureau code': n(at * 2),
    Zip: `0${1000 + at}`,
    'Agency name': ['Treasury', 'Health'][at % 2]!,
    'Account name': `Account number ${at}`,
    '1962': '0',
    '1986': `${at + 1},086`,
    '1987': `-${at + 1}`,
    Day: date(20000 + at),
  })) as Row[];
  const open = (limit?: number) =>
    openingColumns(
      rows,
      names.map((name) => column(name)),
      limit,
    );
  assert.deepEqual(open().slice(0, 6), [
    'Account name',
    'Day',
    '1962',
    '1986',
    '1987',
    'Agency name',
  ]);
  assert.deepEqual(new Set(open().slice(6)), new Set(['Zip', 'Agency code', 'Bureau code']));
  /* Too many years for the room: the newest stay. */
  assert.deepEqual(open(4), ['Account name', 'Day', '1986', '1987']);
  assert.ok(holdsNumbers(rows, '1986'));
  assert.ok(!holdsNumbers(rows, 'Zip'));
});

test('a code that names the rows still opens the table', () => {
  const rows = Array.from({ length: 10 }, (_, at) => ({
    record: n(at),
    level: n(at * 3),
    station_code: ['ALDER', 'BIRCH'][at % 2]!,
  })) as Row[];
  const columns = ['record', 'level', 'station_code'].map((name) => column(name));
  assert.equal(nameColumn(rows, columns)?.name, 'station_code');
  assert.deepEqual(openingColumns(rows, columns), ['station_code', 'record', 'level']);
});

test('a very wide table is asked for a few rows first, and opens with what they say matters', async () => {
  const known = [
    ...Array.from({ length: 70 }, (_, at) => column(`part_${at}_code`)),
    column('title'),
    column('paid'),
  ];
  const asked: ReadRequest[] = [];
  const ask = async (request: ReadRequest) => {
    asked.push(request);
    const columns = request.columns ?? known.map(({ name }) => name);
    const rows = Array.from({ length: request.limit! }, (_, at) =>
      Object.fromEntries(
        columns.map((name) => [
          name,
          name === 'title' ? `Payment ${at}` : name === 'paid' ? `${at},100` : 'x',
        ]),
      ),
    );
    return { status: 'ok', columns, rows, returned: rows.length } as unknown as ReadResult;
  };
  const request = { catalogId: 'c' } as ReadRequest;
  const { asked: columns } = await openRows(ask, request, {
    known,
    structured: true,
    telling: true,
  });
  assert.deepEqual(columns!.slice(0, 2), ['title', 'paid']);
  assert.equal(columns!.length, 40);
  assert.deepEqual(
    asked.map(({ limit }) => limit),
    [25, 100],
  );
  /* A search asks once more at most, keeps the columns it is given and adds the one it searched. */
  const filters = [{ column: 'part_60_code', op: 'eq' as const, value: 'x' }];
  const search = { ...request, filters };
  const table = { known, structured: true, telling: true };
  asked.length = 0;
  const again = await openRows(ask, search, table, undefined, {
    before: columns!,
    also: 'part_60_code',
  });
  assert.deepEqual(again.asked, ['title', 'part_60_code', ...columns!.slice(1)]);
  assert.equal(asked.length, 1);
  asked.length = 0;
  const linked = await openRows(ask, search, table, undefined, { also: 'part_60_code' });
  assert.deepEqual(linked.asked, again.asked);
  assert.deepEqual(
    asked.map((body) => [body.limit, Boolean(body.filters)]),
    [
      [25, false],
      [100, true],
    ],
  );
  /* When the small question fails, the table still opens. */
  const poor = async (wanted: ReadRequest) => {
    if (!wanted.columns) throw Object.assign(new Error('slow'), { code: 'timeout' });
    return ask(wanted);
  };
  const plain = await openRows(poor, request, { known, structured: true, telling: true });
  assert.deepEqual(
    plain.asked,
    known.slice(0, 40).map(({ name }) => name),
  );
});

test('a rounding error next to a wide range is drawn as zero, and a small range keeps its own ends', () => {
  const [wide] = filtersOf(rowsOf('size', ['2.1e-17', 1, 2, 3, 4]), [column('size')]);
  assert.equal(wide!.low, '0');
  assert.match(wide!.bins[0]!.label, /^0 to /);
  const [tiny] = filtersOf(rowsOf('size', ['2.1e-17', '3e-17', '4e-17', '5e-17', '6e-17']), [
    column('size'),
  ]);
  assert.equal(tiny!.low, '2.1e-17');
});

test('the largest numbers there are can still be sorted into bars with short names', () => {
  const [filter] = filtersOf(rowsOf('size', ['-1e308', '1e308', 0, 1, 2, 3]), [column('size')]);
  assert.deepEqual([filter?.low, filter?.high], ['-1e308', '1e308']);
  assert.equal(
    filter?.bins.reduce((sum, bin) => sum + bin.count, 0),
    6,
  );
});

test('a stand-in date does not squeeze the other dates into one bar', () => {
  const bars = (dates: string[]) => {
    const rows = dates.map((when) => ({ when })) as unknown as Row[];
    const filter = filtersOf(rows, [column('when')])[0]!;
    assert.equal(
      filter.bins.reduce((sum, bin) => sum + bin.count, 0),
      dates.length,
      'every row stays in one bar',
    );
    for (const bin of filter.bins)
      assert.equal(rows.filter((row) => bin.test(cell(row, 'when'))).length, bin.count);
    return [filter.bins.length, filter.low, filter.high, filter.bins.at(-1)!.count];
  };
  const months = ['01', '02', '03', '04', '05', '06'].map((month) => `2024-${month}-10`);
  assert.deepEqual(bars(months), [3, 'Jan 2024', 'Jun 2024', 2]);
  assert.deepEqual(bars([...months, '9999-12-31']), [4, 'Jan 2024', 'After Jun 2024', 1]);
  assert.deepEqual(
    bars([...months, ...Array.from({ length: 20 }, () => '9999-12-31')]),
    [4, 'Jan 2024', 'After Jun 2024', 20],
    'also when most rows hold it',
  );
  assert.deepEqual(bars(['0001-01-01', ...months]), [4, 'Before Jan 2024', 'Jun 2024', 2]);
  assert.deepEqual(
    bars(['0001-01-01', ...months, '9999-12-31']),
    [5, 'Before Jan 2024', 'After Jun 2024', 1],
    'never more than five',
  );
  assert.deepEqual(bars([...months, '2099-01-01']), [4, 'Jan 2024', 'After Jun 2024', 1]);
  assert.deepEqual(
    bars([...months, '2025-01-10']),
    [5, 'Jan 2024', 'Jan 2025', 1],
    'a gap of months is ordinary',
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

/* Two live tables of 80 and 96 million rows have an index of their own parts that is over the read limit. */
test('a file too big to open says so, and a search that ran out is not repeated', async () => {
  let turns = 0;
  const ask = async (): Promise<ReadResult> => {
    turns += 1;
    return {
      status: 'unknown',
      rows: [],
      columns: [],
      error: { code: 'remote_budget', message: 'Remote Parquet byte fetch limit reached.' },
    } as unknown as ReadResult;
  };
  await assert.rejects(
    openRows(ask, start, { known: [column('a')], structured: true }),
    isTooLarge,
  );
  assert.equal(turns, 3, 'fewer rows may still fit');
  turns = 0;
  await assert.rejects(
    readRows(ask, { ...start, filters: [{ column: 'a', op: 'eq', value: 'x' }] }),
    isTooLarge,
  );
  assert.equal(turns, 1);
});

const wide = Object.fromEntries(Array.from({ length: 500 }, (_, at) => [`c${at}`, 10]));

test('a table with 500 columns opens with its first 40 in one question', async () => {
  const { ask, asked, known } = table(wide);
  const opened = await openRows(ask, start, { known, structured: true });
  assert.equal(asked.length, 1);
  assert.equal(opened.asked?.length, 40);
  const { rows } = await reopenRows(ask, start, ['c0', 'c499'], 30);
  assert.deepEqual(rows[29], { c0: 'c0 29', c499: 'c499 29' });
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
  await assert.rejects(reopenRows(ask, start, ['a'], 5));
  assert.equal((await readRows(ask, start)).result.rows.length, 3);
});

test('an open row is completed from one answer, and never from a different row', async () => {
  const { ask, asked } = table({ a: 1, b: 1, c: 1 });
  const row = { a: 'a 3' } as unknown as Row;
  const rest = { seen: ['a'], missing: ['b', 'c'], all: true };
  assert.deepEqual(await readWhole(ask, start, row, { ...rest, offset: 3 }), {
    a: 'a 3',
    b: 'b 3',
    c: 'c 3',
  });
  assert.equal(asked.length, 1);
  /* A reader that changes its order between two questions answers with another row. */
  await assert.rejects(
    readWhole(ask, start, row, { ...rest, offset: 4 }),
    (error: { code?: string }) => error.code === 'row_moved',
  );
});

test('nothing more is read for a page that has already answered', async () => {
  const widths = Object.fromEntries(
    Array.from({ length: 60 }, (_, at) => [`c${at}`, at % 2 ? 3_000_000 : 5]),
  );
  const { ask, asked, known } = table(widths);
  const container = {
    catalogService: {
      read: async (request: ReadRequest) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return ask(request);
      },
    },
  } as never;
  assert.equal(await frontInTime(container, start, { known, structured: true }, 150), undefined);
  const before = asked.length;
  await new Promise((resolve) => setTimeout(resolve, 200));
  /* Two questions can already be on their way. */
  assert.ok(asked.length <= before + 2, `${asked.length - before} more reads`);
});

/** A reader that keeps whole rows in the file's order, and chosen columns in an order of their own. */
function twoOrders(widths: Record<string, number>, total = 60) {
  const names = Object.keys(widths);
  const asked: ReadRequest[] = [];
  const ask = async (request: ReadRequest): Promise<ReadResult> => {
    asked.push(request);
    const columns = request.columns ?? names;
    if (columns.length > 256 && request.columns)
      throw Object.assign(new Error('too many'), { code: 'invalid_request' });
    const from = request.offset ?? Number(request.cursor ?? 0);
    const numbers = Array.from({ length: Math.min(request.limit!, total - from) }, (_, at) =>
      request.columns ? total - 1 - from - at : from + at,
    );
    if (from > 0 && columns.reduce((sum, name) => sum + widths[name]!, 0) * numbers.length > 1e6)
      throw Object.assign(new Error('too large'), { code: 'result_budget' });
    return {
      status: 'ok',
      columns,
      rows: numbers.map((n) => Object.fromEntries(columns.map((name) => [name, `${name} ${n}`]))),
      rowOrder: request.columns ? 'query-result' : 'source-row',
      hasMore: from + numbers.length < total,
    } as unknown as ReadResult;
  };
  return { ask, asked, known: names.map(column) };
}

test('a row of a wide table opens in full when chosen columns come in another order', async () => {
  for (const size of [100, 500]) {
    const widths = Object.fromEntries(Array.from({ length: size }, (_, at) => [`c${at}`, 5]));
    const { ask, known } = twoOrders(widths);
    const { result, asked } = await openRows(ask, start, { known, structured: true });
    const row = result.rows[7] as Row;
    const whole = await readWhole(ask, start, row, {
      offset: 7,
      seen: asked!,
      missing: known.map(({ name }) => name).filter((name) => !asked!.includes(name)),
      all: true,
      order: result.rowOrder!,
    });
    assert.equal(Object.keys(whole).length, size);
    assert.deepEqual(
      [cell(whole, 'c0'), cell(whole, `c${size - 1}`)],
      ['c0 52', `c${size - 1} 52`],
    );
  }
});

test('a later page never goes on in another order, which would repeat and miss rows', async () => {
  const { ask, known } = twoOrders({ title: 10, body: 3_000_000 });
  const first = await openRows(ask, start, { known, structured: true });
  assert.equal(first.result.rowOrder, 'source-row');
  await assert.rejects(
    openRows(
      ask,
      { ...start, offset: 25 },
      { known, structured: true },
      { limit: 25, rows: 25, order: first.result.rowOrder! },
    ),
    isTooLarge,
  );
});

test('zeros that only pad a number are left out, and no other digit is', () => {
  const said = (text: string) => shownText({ $number: text });
  assert.equal(said('10454.600000000000'), '10454.60');
  assert.equal(said('5.000000'), '5.00');
  assert.equal(said('-0.001200'), '-0.0012');
  for (const kept of ['36000.00', '0.10', '1.2345', '100', '0.100000000000000001'])
    assert.equal(said(kept), kept);
});
