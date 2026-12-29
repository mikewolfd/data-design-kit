import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { textTime } from '../../src/domain/temporal';
import type { ReadRequest, ReadResult } from '../../src/domain/types';
import { openFound, openNewest, openRows, readFront } from '../../src/lib/screens/read';
import {
  beginsNewest,
  firstColumns,
  frontOf,
  nameColumn,
  newestColumn,
  openingColumns,
  type Row,
} from '../../src/lib/screens/rows';
import { queryRemoteParquetShards } from '../../src/server/hyparquet-shards';
import { rowsBudget } from '../../src/server/shared';

const column = (name: string, type = '') => ({ name, label: name, type });
const n = (value: number) => ({ $number: String(value) });

/** One roll-call vote after another, the way the member vote tables are kept: every column a code but a few. */
const votes = Array.from({ length: 100 }, (_, at) => ({
  record_sha256: at.toString(16).padStart(64, 'a'),
  vote_id: `house-119-1-${at}`,
  congress: n(119),
  session: n(1),
  roll_call_number: n(372),
  bioguide_id: `A000${100 + at}`,
  retrieved_at: '2026-12-01T10:00:00Z',
  chamber: 'house',
  party: ['Democrat', 'Republican'][at % 2]!,
  state: ['Ohio', 'Utah', 'Iowa'][at % 3]!,
  member_name: `Member Number ${at}`,
  position: ['Yea', 'Nay', 'Not Voting'][at % 3]!,
  vote_date: '2026-12-18',
})) as unknown as Row[];
const voteColumns = Object.keys(votes[0]!).map((name) => column(name));

test('a table opens with who, when and what was decided, and ends with codes, without fingerprints', () => {
  assert.deepEqual(openingColumns(votes, voteColumns), [
    'member_name',
    'vote_date',
    'position',
    'chamber',
    'party',
    'state',
    'congress',
    'session',
    'roll_call_number',
    'vote_id',
    'bioguide_id',
    'retrieved_at',
  ]);
});

test('a person is named by the last name, with the first name beside it', () => {
  const members = [
    ['A000001', 'Fred', 'Aandahl', '1951-01-03'],
    ['A000002', 'Watkins', 'Abbitt', '1947-01-03'],
    ['A000003', 'Joel', 'Abbott', '1817-12-01'],
    ['A000004', 'Amos', 'Abbott', '1843-12-04'],
  ].map(([bioguide_id, name_first, name_last, first_term_start]) => ({
    bioguide_id,
    name_first,
    name_last,
    first_term_start,
  })) as unknown as Row[];
  const columns = Object.keys(members[0]!).map((name) => column(name));
  assert.deepEqual(openingColumns(members, columns).slice(0, 3), [
    'name_last',
    'name_first',
    'first_term_start',
  ]);
  assert.deepEqual(firstColumns(members, columns, 2), ['name_last', 'name_first']);
});

test('of two names, the one most rows share doesn’t lead', () => {
  const drugs = [
    ['Oxiconazole Nitrate', 'Overall'],
    ['Oxiconazole Nitrate', 'Sun Pharma'],
    ['Atomoxetine HCl', 'Overall'],
    ['Atomoxetine HCl', 'Teva USA'],
    ['Pen Needle', 'Overall'],
    ['Pen Needle', 'Owen Mumford'],
  ].map(([brand_name, manufacturer_name]) => ({ brand_name, manufacturer_name })) as Row[];
  const columns = ['manufacturer_name', 'brand_name'].map((name) => column(name));
  assert.equal(nameColumn(drugs, columns)?.name, 'brand_name');
  /* A search that found nothing still has a page to draw. */
  assert.doesNotThrow(() => openingColumns([], columns));
});

test('the few columns on a dataset page include the outcome and leave out codes', () => {
  const front = frontOf(votes, voteColumns, 'more');
  assert.deepEqual(
    front.columns.map(({ name }) => name),
    ['member_name', 'vote_date', 'position', 'party', 'chamber', 'state'],
  );
});

test('the few columns about a witness say whose they are, not where the file keeps them', () => {
  const rows = Array.from({ length: 100 }, (_, at) => ({
    witness_key: `w-${1000 + at}-key`,
    occasion: ['hearing', 'markup'][at % 2]!,
    source: ['house', 'senate'][at % 2]!,
    source_locator: ['witness/0', 'witness/1', 'witness/2'][at % 3]!,
    name: `Witness Number ${at}`,
    position: `Director of ${at}`,
    panel: n(at % 3),
    organization: `Organization ${at}`,
    location: 'Denver, CO',
    display_order: n(at % 9),
  })) as unknown as Row[];
  const shown = frontOf(
    rows,
    Object.keys(rows[0]!).map((name) => column(name)),
    'more',
  ).columns.map(({ name }) => name);
  assert.deepEqual(shown.slice(0, 4), ['name', 'position', 'organization', 'occasion']);
  assert.ok(!shown.includes('source_locator') && !shown.includes('display_order'));
});

test('the few columns of a table never include its place in a list while others say more', () => {
  const rows = Array.from({ length: 30 }, (_, at) => ({
    event_id: n(5000 + at),
    name: `Witness Number ${at}`,
    position: `Director of ${at}`,
    organization: `Organization ${at}`,
    display_order: n(at % 9),
  })) as unknown as Row[];
  const shown = frontOf(
    rows,
    Object.keys(rows[0]!).map((name) => column(name)),
    'more',
  ).columns.map(({ name }) => name);
  assert.deepEqual(shown, ['name', 'position', 'organization', 'event_id']);
});

test('a table full of amounts still says where each row is before them', () => {
  const amounts = Array.from({ length: 50 }, (_, at) => `ballots_${at}_cast`);
  const rows = Array.from({ length: 20 }, (_, at) => ({
    county: `County of ${at}`,
    ...Object.fromEntries(amounts.map((name, by) => [name, n(at * by + 1)])),
    state: ['Ohio', 'Utah'][at % 2]!,
  })) as unknown as Row[];
  const names = ['county', ...amounts, 'state'];
  assert.deepEqual(
    openingColumns(
      rows,
      names.map((name) => column(name)),
    ).slice(0, 3),
    ['county', 'state', 'ballots_0_cast'],
  );
});

test('only a date that says how new a row is puts the newest first', () => {
  const named = (...names: string[]) =>
    newestColumn(names.map((name) => column(name, 'date')))?.name;
  assert.equal(named('updated_at', 'birth_date', 'end_date', 'vote_date'), 'vote_date');
  assert.equal(named('retrieved_at', 'expiration_date', 'date_of_birth'), undefined);
  assert.equal(named('dump_date', 'observed_at', 'recorded_at', 'snapshot_date'), undefined);
  assert.equal(newestColumn([column('open_day', 'integer')]), undefined);
  assert.equal(
    newestColumn(voteColumns)?.name,
    'vote_date',
    'a date kept as text is known by name',
  );
  assert.equal(newestColumn(voteColumns, votes)?.name, 'vote_date');
  assert.equal(beginsNewest([{ day: '9999-12-31' }] as Row[], 'day'), false);
  assert.equal(beginsNewest([{ day: null }] as Row[], 'day'), false);
  assert.equal(beginsNewest([{ day: '2026-12-18' }] as Row[], 'day'), true);
});

test('a picture is drawn from the newest rows or a whole table, never from an arbitrary first page', () => {
  const rows = Array.from({ length: 20 }, (_, at) => ({
    title: `Payment ${at}`,
    paid: n(at * 3),
    day: `2026-01-${String(at + 1).padStart(2, '0')}`,
  })) as unknown as Row[];
  const columns = ['title', 'paid', 'day'].map((name) => column(name));
  const kind = (...rest: [Parameters<typeof frontOf>[2], ...any[]]) =>
    frontOf(rows, columns, ...rest).picture.kind;
  assert.equal(kind('more', 900), 'rows');
  assert.equal(kind('unknown'), 'rows');
  assert.equal(kind('whole', 20), 'time');
  assert.equal(kind('more', 900, false, columns[2]), 'time');
});

type Kind = {
  fail?: boolean;
  last?: string;
  days?: (at: number) => string;
  slow?: number;
  name?: string;
};
/** A reader of 300 dated rows, oldest first, that sorts when asked. */
function reader(
  type: string,
  { fail, last = '2026-06-01', days, slow = 0, name = 'vote_day' }: Kind = {},
) {
  const all = Array.from({ length: 300 }, (_, at) => ({
    title: `Rule ${at}`,
    [name]:
      days?.(at) ??
      (at === 299 ? last : new Date(Date.UTC(2025, 0, 1 + at)).toISOString().slice(0, 10)),
  }));
  const asked: ReadRequest[] = [];
  const ask = async (request: ReadRequest) => {
    asked.push(request);
    if (request.sort && slow) await new Promise((done) => setTimeout(done, slow));
    if (fail && request.sort) throw Object.assign(new Error('slow'), { code: 'read_interrupted' });
    const by = request.sort?.[0]?.column ?? '';
    const rows = by
      ? [...all].sort((a, b) => String(b[by as 'title']).localeCompare(String(a[by as 'title'])))
      : all;
    return {
      status: 'ok',
      columns: ['title', name],
      rows: rows.slice(0, request.limit),
      rowOrder: by ? 'query-result' : 'source-row',
      hasMore: true,
    } as unknown as ReadResult;
  };
  const table = { known: [column('title'), column(name, type)], structured: true, sortable: true };
  return { asked, ask, table, request: { catalogId: 'c' } as ReadRequest };
}

test('a small table opens with its newest rows, and both questions go out at once', async () => {
  for (const type of ['date', 'string', '']) {
    const { asked, ask, table, request } = reader(type);
    const opening = openNewest(ask, request, table);
    assert.equal(asked.length, 2, 'nothing waits for the plain rows to name the date');
    const opened = await opening;
    assert.equal(opened.newest?.name, 'vote_day');
    assert.equal(opened.result.rows[0]!.vote_day, '2026-06-01');
  }
});

test('a table keeps its own order when it is large, when sorting fails, or when the newest date is a stand-in', async () => {
  const large = reader('date');
  const opened = await openNewest(large.ask, large.request, { ...large.table, sortable: false });
  assert.equal(opened.newest ?? opened.later, undefined);
  assert.equal(large.asked.length, 1);
  for (const { ask, request, table } of [
    reader('date', { fail: true }),
    reader('string', { fail: true }),
    reader('date', { last: '9999-12-31' }),
    reader('string', { last: 'unknown' }),
  ]) {
    const front = await readFront(ask, request, table);
    assert.equal(front.newest, undefined);
    assert.equal(front.filed, true);
    assert.equal(front.rows[0]!.vote_day, '2025-01-01');
  }
});

test('the newest rows open even when sorting takes longer, so a link always shows the same rows', async () => {
  const { ask, request, table } = reader('string', { slow: 1500 });
  const opened = await openNewest(ask, request, table);
  assert.equal(opened.newest?.name, 'vote_day');
});

test('a sort that never ends gives way to the plain rows, and can still be asked for', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ask, request, table } = reader('string', { slow: 60_000 });
  const opening = openNewest(ask, request, table);
  t.mock.timers.tick(8000);
  const opened = await opening;
  assert.equal(opened.newest, undefined);
  assert.equal(opened.later?.name, 'vote_day');
});

test('a date only the rows reveal is offered, never waited for', async () => {
  const { asked, ask, request, table } = reader('string', { name: 'filed' });
  const opened = await openNewest(ask, request, table);
  assert.equal(asked.length, 1);
  assert.equal(opened.newest, undefined);
  assert.equal(opened.later?.name, 'filed');
});

test('dates kept as text are read however they are written, and never guessed', () => {
  const day = (text: string) => {
    const time = textTime(text);
    return time === undefined ? undefined : new Date(time).toISOString().slice(0, 16);
  };
  assert.equal(day('21-Dec-2026'), '2026-12-21T00:00');
  assert.equal(day('9-Sep-2025'), '2025-09-09T00:00');
  assert.equal(day('September 30, 2026,  09:29 PM'), '2026-09-30T21:29');
  assert.equal(day('December 20, 2026,  12:05 AM'), '2026-12-20T00:05');
  assert.equal(day('Sept. 3, 2025'), '2025-09-03T00:00');
  assert.equal(day('2026-12-21T10:00:00Z'), '2026-12-21T10:00');
  for (const text of ['3/4/2026', '31-Feb-2026', 'Marching 3, 2026', '2026', '12 votes 2026', ''])
    assert.equal(day(text), undefined, text);
});

/** Votes of one member as the two chambers date them, in an order that means nothing. */
function foundVotes({ total = 300, fail = false, ignores = false } = {}) {
  const written = (at: number) => {
    const date = new Date(Date.UTC(2025, 0, 1 + at));
    const [month, year] = [
      date.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }),
      date.getUTCFullYear(),
    ];
    return at % 2
      ? `${date.getUTCDate()}-${month.slice(0, 3)}-${year}`
      : `${month} ${String(date.getUTCDate()).padStart(2, '0')}, ${year},  09:29 PM`;
  };
  const all = Array.from({ length: total }, (_, at) => ({
    vote: `Vote number ${at}`,
    vote_date: written(at),
  }));
  const asked: ReadRequest[] = [];
  const ask = async (request: ReadRequest) => {
    asked.push(request);
    if (request.sort && fail) throw Object.assign(new Error('slow'), { code: 'read_interrupted' });
    const read = (text: string) => (ignores ? text : textTime(text)!);
    const rows = request.sort
      ? [...all].sort((a, b) => (read(a.vote_date) < read(b.vote_date) ? 1 : -1))
      : all;
    return {
      status: 'ok',
      columns: ['vote', 'vote_date'],
      rows: rows.slice(0, request.limit),
      hasMore: total > request.limit!,
    } as unknown as ReadResult;
  };
  const known = [column('vote', 'string'), column('vote_date', 'string')];
  const table = { known, structured: true, sortsFound: true };
  const filters = [{ column: 'member_name', op: 'eq', value: 'Moreno (R-OH)' }];
  return { asked, ask, table, request: { filters } as unknown as ReadRequest };
}

test('the rows a search finds open with the newest, also where dates are text in two styles', async () => {
  const { asked, ask, request, table } = foundVotes();
  const opened = await openFound(ask, request, table);
  assert.equal(opened.newest?.name, 'vote_date');
  assert.equal(opened.result.rows[0]!.vote, 'Vote number 299');
  assert.deepEqual(asked.at(-1)!.sort, [{ column: 'vote_date', direction: 'desc', as: 'date' }]);
  assert.deepEqual(asked.at(-1)!.filters, request.filters);
});

test('a search that can’t be sorted shows what it found first and claims no order', async () => {
  const failed = foundVotes({ fail: true });
  const opened = await openFound(failed.ask, failed.request, failed.table);
  assert.equal(opened.newest, undefined);
  assert.equal(opened.later?.name, 'vote_date');
  assert.equal(opened.result.rows[0]!.vote, 'Vote number 0');
  /* A reader that sorts such dates by the alphabet is not believed. */
  const wrong = foundVotes({ ignores: true });
  assert.equal((await openFound(wrong.ask, wrong.request, wrong.table)).newest, undefined);
  const large = foundVotes();
  await openFound(large.ask, large.request, { ...large.table, sortsFound: false });
  assert.equal(large.asked.length, 1);
  const one = foundVotes({ total: 1 });
  await openFound(one.ask, one.request, one.table);
  assert.equal(one.asked.length, 1, 'one match needs no order');
});

test('an order by one and the same day is never claimed', async () => {
  const same = reader('date', { days: () => '2026-12-01' });
  const opened = await openNewest(same.ask, same.request, same.table);
  assert.equal(opened.newest ?? opened.later, undefined);
  /* A page of one busy day is still the newest when the table begins with another. */
  const busy = reader('date', { days: (at) => (at < 100 ? '2020-01-01' : '2026-12-01') });
  assert.equal((await openNewest(busy.ask, busy.request, busy.table)).newest?.name, 'vote_day');
});

function python(): string {
  for (const bin of [
    process.env.DDK_TEST_PYTHON,
    resolve(process.cwd(), '../.venv/bin/python'),
    'python3',
  ]) {
    if (!bin) continue;
    try {
      execFileSync(bin, ['-c', 'import pyarrow.parquet'], { stdio: 'ignore' });
      return bin;
    } catch {}
  }
  throw new Error(
    'A Python interpreter with pyarrow installed (DDK_TEST_PYTHON or python3) is required.',
  );
}

test('a sorted page reads the sort column first and the other columns only for its own rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ddk-newest-'));
  /* Two files of three row groups. Days repeat and some are blank, so ties and blanks have to keep file order. */
  const script = `
import sys, calendar, pyarrow as pa, pyarrow.parquet as pq
def said(month, day, short):
    name = calendar.month_name[month]
    return f"{day}-{name[:3]}-2026" if short else f"{name} {day}, 2026"
for file in range(2):
    schema = pa.schema([("day", pa.string()), ("id", pa.int64()), ("tags", pa.list_(pa.string())), ("body", pa.string()), ("kind", pa.string()), ("said", pa.string())])
    w = pq.ParquetWriter(f"{sys.argv[1]}/{file}.parquet", schema, compression="NONE", use_dictionary=False, data_page_size=4096, write_page_index=True)
    for group in range(3):
        ids = [file * 3000 + group * 1000 + i for i in range(1000)]
        w.write_table(pa.table({
            "day": [None if i % 97 == 0 else f"2026-{(i * 7) % 12 + 1:02d}-{(i * 13) % 28 + 1:02d}" for i in ids],
            "id": ids,
            "tags": [[f"t{i}", "x"] for i in ids],
            "body": [f"row {i} " + "words " * 60 for i in ids],
            "kind": [f"k{i % 5}" for i in ids],
            "said": [None if i % 97 == 0 else said((i * 7) % 12 + 1, (i * 13) % 28 + 1, i % 2) for i in ids],
        }, schema=schema))
    w.close()
`;
  execFileSync(python(), ['-c', script, root], { stdio: 'pipe' });
  const files = await Promise.all([0, 1].map((file) => readFile(join(root, `${file}.parquet`))));
  const server = http.createServer((req, res) => {
    const bytes = files[Number(req.url!.slice(1, 2))]!;
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': bytes.length, 'Accept-Ranges': 'bytes' }).end();
      return;
    }
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range!)!;
    const part = bytes.subarray(Number(from), Number(to) + 1);
    res
      .writeHead(206, {
        'Content-Range': `bytes ${from}-${Number(from) + part.length - 1}/${bytes.length}`,
        'Content-Length': part.length,
      })
      .end(part);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  /* The expected order is worked out here from the rule that made the rows, not by the reader. */
  const day = (i: number) =>
    i % 97 === 0
      ? ''
      : `2026-${String(((i * 7) % 12) + 1).padStart(2, '0')}-${String(((i * 13) % 28) + 1).padStart(2, '0')}`;
  const expected = Array.from({ length: 6000 }, (_, i) => i).sort((a, b) =>
    day(a) === day(b) ? a - b : day(a) < day(b) ? 1 : -1,
  );
  const read = (
    rest: { limit: number } & Partial<Parameters<typeof queryRemoteParquetShards>[0]>,
  ) =>
    queryRemoteParquetShards({
      shards: files.map((bytes, file) => ({
        url: `http://127.0.0.1:${port}/${file}.parquet`,
        byteSize: bytes.length,
      })),
      sort: [{ column: 'day', direction: 'desc' }],
      deadline: Date.now() + 20_000,
      allowInsecureHttp: true,
      ...rest,
    });
  try {
    for (const offset of [0, 40, 5980]) {
      const out = await read({ limit: 40, offset });
      const ids = expected.slice(offset, offset + 40);
      assert.deepEqual(
        out.rows.map((row) => [row.day, row.id, row.tags, String(row.body).slice(0, 9)]),
        ids.map((i) => [day(i) || null, n(i), [`t${i}`, 'x'], `row ${i} words`.slice(0, 9)]),
      );
      assert.equal(out.totalMatched, 6000);
      assert.equal(out.hasMore, offset + 40 < 6000);
    }
    /* The rows that match a search are found and sorted from two columns, and only the page is read in full. */
    const picked = expected.filter((i) => i % 5 === 2);
    for (const offset of [0, 40]) {
      const out = await read({
        limit: 40,
        offset,
        filters: [{ column: 'kind', op: 'eq', value: 'k2' }],
      });
      assert.deepEqual(
        out.rows.map((row) => row.id),
        picked.slice(offset, offset + 40).map(n),
      );
      assert.equal(out.totalMatched, picked.length);
    }
    /* The same days written the way people write them come in the same order, and not in that of the alphabet. */
    const said = await read({
      limit: 40,
      filters: [{ column: 'kind', op: 'eq', value: 'k2' }],
      sort: [{ column: 'said', direction: 'desc', as: 'date' }],
    });
    assert.deepEqual(
      said.rows.map((row) => row.id),
      picked.slice(0, 40).map(n),
    );
    /* The date can order the rows without being one of the columns asked for. */
    const some = await read({ limit: 3, columns: ['id'] });
    assert.deepEqual(
      some.rows,
      expected.slice(0, 3).map((i) => ({ id: n(i) })),
    );
    const few = await read({ limit: 3 });
    const whole = files.reduce((sum, bytes) => sum + bytes.length, 0);
    assert.ok(
      few.telemetry.bytesFetched < whole / 3,
      `${few.telemetry.bytesFetched} of ${whole} bytes`,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  }
});

test('a table of long documents opens without them in two questions, and none of them is read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ddk-documents-'));
  const script = `
import sys, pyarrow as pa, pyarrow.parquet as pq
ids = list(range(300))
pq.write_table(pa.table({
    "id": [f"CHRG-{i}" for i in ids],
    "title": [f"Hearing number {i}" for i in ids],
    "body_text": [f"{i} " + "words " * 25000 for i in ids],
    "body_note": [f"{i} " + "note " * 100 for i in ids],
}), sys.argv[1], row_group_size=100, compression="NONE", use_dictionary=False)
`;
  const path = join(root, 'a.parquet');
  execFileSync(python(), ['-c', script, path], { stdio: 'pipe' });
  const bytes = await readFile(path);
  let sent = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': bytes.length, 'Accept-Ranges': 'bytes' }).end();
      return;
    }
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range!)!;
    const part = bytes.subarray(Number(from), Number(to) + 1);
    sent += part.length;
    res
      .writeHead(206, {
        'Content-Range': `bytes ${from}-${Number(from) + part.length - 1}/${bytes.length}`,
        'Content-Length': part.length,
      })
      .end(part);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const asked: ReadRequest[] = [];
  const ask = async (request: ReadRequest) => {
    asked.push(request);
    const out = await queryRemoteParquetShards({
      shards: [{ url: `http://127.0.0.1:${port}/a.parquet`, byteSize: bytes.length }],
      limit: request.limit!,
      deadline: Date.now() + 20_000,
      allowInsecureHttp: true,
      ...(request.columns ? { columns: request.columns } : {}),
      ...(request.refuseLarge ? { refuseLarge: true } : {}),
    });
    return rowsBudget({ ...out, status: 'ok' }) as unknown as ReadResult;
  };
  const known = ['id', 'title', 'body_text', 'body_note'].map((name) => column(name));
  try {
    const opened = await openRows(ask, {} as ReadRequest, { known, structured: true });
    assert.deepEqual(opened.large, ['body_text']);
    assert.deepEqual(opened.asked, ['id', 'title', 'body_note']);
    assert.equal(opened.result.rows.length, 100);
    assert.equal(asked.length, 2);
    assert.ok(sent < 1_000_000, `${sent} of ${bytes.length} bytes`);
    /* Someone who names the column and a few rows still gets it. */
    const few = await ask({ limit: 2, columns: ['body_text'], refuseLarge: true } as ReadRequest);
    assert.equal(few.rows.length, 2);
    /* A page that is only somewhat too large is read, and then says what each column takes. */
    await assert.rejects(ask({ limit: 5 } as ReadRequest), (error: any) => {
      assert.equal(error.code, 'result_budget');
      assert.ok(error.data.columnBytes.body_text > 150_000);
      return true;
    });
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  }
});
