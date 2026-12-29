import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import * as duck from '@duckdb/duckdb-wasm/blocking';
import { textNumber, textOrder } from '../../src/domain/order';
import { rowsSql, sheetSql } from '../../src/lib/engine/sql';
import { cell, type Row } from '../../src/lib/screens/rows';
import {
  kindOfOrder,
  nextOrder,
  orderAsked,
  orderWords,
  sortedRows,
  sortKey,
  writeOrder,
  type Order,
} from '../../src/lib/screens/sorting';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import { resolveRequestContainer } from '../../src/server/container';
import { fittingSorted, rowsBudget } from '../../src/server/shared';
import {
  exampleOf,
  firstAsked,
  holdsText,
  startsInside,
  typedPart,
} from '../../src/lib/screens/find';
import { askInTurn, type Ask } from '../../src/lib/screens/read';
import {
  queryRemoteParquetShards,
  type RemoteParquetShardInput,
} from '../../src/server/hyparquet-shards';

const column = (name: string, type = '') => ({ name, label: name, type });
const n = (value: number) => ({ $number: String(value) });

test('numbers kept as text are read the way people write them', () => {
  for (const [text, value] of [
    ['1,234.50', 1234.5],
    [' $5 ', 5],
    ['-$5', -5],
    ['$-5', -5],
    ['(200)', -200],
    ['12.5%', 12.5],
    ['.5', 0.5],
    ['1e3', 1000],
    ['00042', 42],
    ['4032020201182345678', 4032020201182345678n],
  ] as const)
    assert.equal(textNumber(text), value, text);
  for (const text of ['', '1,23', '12 Main St', '3/4/2026', '1-2', '--5', 'N/A', '$'])
    assert.equal(textNumber(text), undefined, text);
  assert.equal(textOrder('  Zebra ', 'words'), 'zebra');
  assert.equal(textOrder('  ', 'words'), null);
  assert.equal(textOrder('soon', 'date'), null);
});

test('a column is sorted by what its values are, whatever type the file gives them', () => {
  const kind = (...values: unknown[]) =>
    kindOfOrder(values.map((v) => ({ v })) as unknown as Row[], 'v');
  assert.equal(kind('21-Dec-2026', 'September 30, 2026,  09:29 PM', null), 'date');
  assert.equal(kind({ type: 'date', days: n(20000) }), 'date');
  assert.equal(kind('1,200', '35', ''), 'number');
  assert.equal(kind(n(3), null), 'number');
  assert.equal(kind(true, false), 'answer');
  assert.equal(kind('Ohio', '12'), 'words');
  assert.equal(kind(null), 'words');
  assert.equal(kind(['a']), undefined, 'a list has no order');
  assert.equal(kind({ type: 'binary', encoding: 'base64', value: 'AA==' }), undefined);
});

test('a heading goes through both orders and back, starting with the more useful one', () => {
  const steps = (kind: Order['kind']) => {
    const one = nextOrder(column('v'), kind, undefined);
    const two = nextOrder(column('v'), kind, one);
    return [orderWords(one!), orderWords(two!), nextOrder(column('v'), kind, two)];
  };
  assert.deepEqual(steps('words'), ['v, A to Z', 'v, Z to A', undefined]);
  assert.deepEqual(steps('number'), ['v, highest first', 'v, lowest first', undefined]);
  assert.deepEqual(steps('date'), ['v, newest first', 'v, oldest first', undefined]);
  const other = nextOrder(column('w'), 'words', {
    column: column('v'),
    kind: 'words',
    down: false,
  });
  assert.equal(other?.column.name, 'w');
});

test('an address keeps the order, and one that makes no sense is left out', () => {
  const order: Order = { column: column('amount'), kind: 'number', down: true };
  const address = new URL('https://example.org/table?catalog=a');
  writeOrder(address, order);
  assert.equal(address.search, '?catalog=a&sort=amount&order=highest');
  assert.deepEqual(orderAsked(address.search, column), order);
  assert.equal(orderAsked('?sort=amount&order=sideways', column), undefined);
  assert.equal(orderAsked('?order=highest', column), undefined);
  writeOrder(address, undefined);
  assert.equal(address.search, '?catalog=a');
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

/** Makes a Parquet file with a script, and answers questions about it from a local server. */
async function withFile(
  script: string,
  use: (
    read: (
      rest: { limit: number } & Partial<Parameters<typeof queryRemoteParquetShards>[0]>,
      before?: RemoteParquetShardInput[],
    ) => ReturnType<typeof queryRemoteParquetShards>,
    shard: RemoteParquetShardInput,
  ) => Promise<void>,
  input = '',
) {
  const root = await mkdtemp(join(tmpdir(), 'ddk-sorting-'));
  const path = join(root, 'a.parquet');
  execFileSync(python(), ['-c', script, path], { input, stdio: 'pipe' });
  const { size } = await stat(path);
  const file = await open(path);
  const server = http.createServer(async (req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': size, 'Accept-Ranges': 'bytes' }).end();
      return;
    }
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range!)!.map(Number);
    const part = Buffer.alloc(Math.min(to!, size - 1) - from! + 1);
    await file.read(part, 0, part.length, from);
    res
      .writeHead(206, {
        'Content-Range': `bytes ${from}-${from! + part.length - 1}/${size}`,
        'Content-Length': part.length,
      })
      .end(part);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  try {
    const shard = { url: `http://127.0.0.1:${port}/a.parquet`, byteSize: size };
    await use(
      (rest, before = []) =>
        queryRemoteParquetShards({
          shards: [...before, shard],
          deadline: Date.now() + 20_000,
          allowInsecureHttp: true,
          ...rest,
        }),
      shard,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await file.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('the page, the reader and the download put a column in the same order', async () => {
  const months = ['January', 'February', 'March', 'September', 'December'];
  const rows = Array.from({ length: 300 }, (_, i) => {
    const day = ((i * 13) % 28) + 1;
    const month = months[(i * 7) % 5]!;
    return {
      id: String(i),
      paid: [
        null,
        'unknown',
        '',
        `(${i})`,
        `$${(i * 7919).toLocaleString('en-US')}.25`,
        `${i}%`,
        `40320202011823456${i}`,
      ][i % 7]!,
      who: ['alder', ' Birch', 'CEDAR', '', 'dogwood', null][(i * 5) % 6]!,
      day: [
        `${day}-${month.slice(0, 3)}-2026`,
        `${month} ${day}, 2025,  0${(i % 9) + 1}:29 PM`,
        `2024-02-${String(day).padStart(2, '0')}`,
        'not yet',
        null,
      ][i % 5]!,
    };
  });
  const require = createRequire(import.meta.url);
  const db = await duck.createDuckDB(
    {
      base: {
        mainWorker: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-base.worker.cjs'),
        mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-base.wasm'),
      },
    },
    new duck.VoidLogger(),
    duck.NODE_RUNTIME,
  );
  await db.instantiate();
  const engine = db.connect();
  const text = (value: string | null) =>
    value === null ? 'NULL' : `'${value.replaceAll("'", "''")}'`;
  engine.query(
    `CREATE TABLE rows AS SELECT * FROM (VALUES ${rows
      .map((row) => `(${Object.values(row).map(text).join(', ')})`)
      .join(', ')}) t(id, paid, who, day)`,
  );
  await withFile(
    'import json, sys, pyarrow as pa, pyarrow.parquet as pq\npq.write_table(pa.Table.from_pylist(json.load(sys.stdin)), sys.argv[1], row_group_size=70)',
    async (read) => {
      for (const [name, kind] of [
        ['paid', 'number'],
        ['who', 'words'],
        ['day', 'date'],
      ] as const)
        for (const down of [false, true]) {
          const order: Order = { column: column(name), kind, down };
          const key = (row: Row) => {
            const value = cell(row, name) as string | null;
            return value === null ? null : textOrder(value, kind);
          };
          const page = sortedRows(rows as unknown as Row[], order);
          const out = await read({ limit: 100, offset: 0, sort: [sortKey(order)] });
          assert.deepEqual(
            out.rows.map((row) => row.id),
            page.slice(0, 100).map((row) => row.id),
            `${name}, the reader`,
          );
          const answer = engine.query(rowsSql('rows', [], sortKey(order))).toArray();
          /* Equal values may come in any order in a download, so their values are compared and not their rows. */
          assert.deepEqual(
            answer.map((row) => key(row.toJSON() as Row)),
            page.map(key),
            `${name}, the download`,
          );
          /* The file that is saved asks for every column again as text, and that keeps the order too. */
          const columns = Object.keys(rows[0]!).map((name) => ({ name, type: 'VARCHAR' }));
          const saved = engine.query(sheetSql(rowsSql('rows', [], sortKey(order)), columns, 1000));
          assert.deepEqual(
            saved.toArray().map((row) => key(row.toJSON() as Row)),
            page.map(key),
            `${name}, the saved file`,
          );
          const keys = page.map(key);
          const blank = keys.indexOf(null);
          assert.ok(
            blank > 0 && keys.slice(blank).every((item) => item === null),
            'blanks come last',
          );
        }
    },
    JSON.stringify(rows),
  );
  /* A download is far longer than a page, and arrives in many parts. */
  engine.query(
    'CREATE TABLE many AS SELECT i AS id, (i * 7919) % 300007 AS paid FROM range(300000) t(i)',
  );
  const down = { column: 'paid', direction: 'desc' as const };
  const columns = ['id', 'paid'].map((name) => ({ name, type: 'BIGINT' }));
  let rowsSeen = 0;
  let last = Infinity;
  const parts = await engine.send(sheetSql(rowsSql('many', [], down), columns, 1_000_000), true);
  for await (const part of parts)
    for (const row of part.toArray()) {
      assert.ok(Number(row.paid) < last, `row ${rowsSeen} is out of order`);
      last = Number(row.paid);
      rowsSeen += 1;
    }
  assert.equal(rowsSeen, 300_000);
  engine.close();
});

test('a row group larger than is held at once is sorted whole, and every row is counted once', async () => {
  const rows = 600_000;
  const value = (i: number) => (i * 7919) % 600_011;
  await withFile(
    `
import sys, pyarrow as pa, pyarrow.parquet as pq
pq.write_table(pa.table({"v": pa.array([(i * 7919) % 600011 for i in range(${rows})], pa.int64()), "id": pa.array(range(${rows}), pa.int64())}), sys.argv[1], row_group_size=${rows})
`,
    async (read) => {
      const expected = Array.from({ length: rows }, (_, i) => i).sort(
        (a, b) => value(b) - value(a),
      );
      const out = await read({ limit: 50, sort: [{ column: 'v', direction: 'desc' }] });
      assert.deepEqual(
        out.rows.map((row) => row.id),
        expected.slice(0, 50).map(n),
      );
      assert.equal(out.totalMatched, rows);
      /* One large sort at a time: the second is turned down at once, and the next one after it runs. */
      const sort = [{ column: 'v', direction: 'desc' as const }];
      const [first, second] = await Promise.allSettled([
        read({ limit: 5, sort }),
        read({ limit: 5, sort }),
      ]);
      const [ran, refused] = first.status === 'fulfilled' ? [first, second] : [second, first];
      assert.equal(ran.status === 'fulfilled' && ran.value.rows.length, 5);
      assert.equal(refused.status === 'rejected' && refused.reason.code, 'sort_busy');
      assert.equal((await read({ limit: 5, sort })).rows.length, 5);
    },
  );
});

test('a page of large rows from all over a file stops early, and the next page goes on from there', async () => {
  await withFile(
    `
import sys, os, pyarrow as pa, pyarrow.parquet as pq
pq.write_table(pa.table({"v": [(i * 5) % 64 for i in range(64)], "note": [os.urandom(600000).hex() for _ in range(64)]}), sys.argv[1], row_group_size=8, compression="NONE", use_dictionary=False)
`,
    async (read) => {
      const seen: unknown[] = [];
      const first = await read({ limit: 16, sort: [{ column: 'v', direction: 'asc' }] });
      assert.ok(first.rows.length > 0 && first.rows.length < 16, `${first.rows.length} rows`);
      assert.equal(first.hasMore, true);
      assert.equal(first.nextOffset, first.rows.length);
      seen.push(...first.rows.map((row) => row.v));
      const second = await read({
        limit: 16,
        offset: first.nextOffset!,
        sort: [{ column: 'v', direction: 'asc' }],
      });
      seen.push(...second.rows.map((row) => row.v));
      assert.deepEqual(
        seen,
        seen.map((_, at) => n(at)),
      );
      /* The column itself is too large to sort by, and that is known before any of it is read. */
      const refused = await read({ limit: 16, sort: [{ column: 'note', direction: 'asc' }] });
      assert.equal(refused.errorCode, 'remote_budget');
      assert.ok(refused.telemetry.bytesFetched < 200_000);
    },
  );
});

test('a search in a file of many row groups finds its newest matches within the limit on requests', async () => {
  const groups = 120;
  const size = 3000;
  await withFile(
    `
import sys, os, pyarrow as pa, pyarrow.parquet as pq
names = [f"Member {i:04d}" for i in range(1000)]
with pq.ParquetWriter(sys.argv[1], pa.schema([("id", pa.int64()), ("who", pa.string()), ("note", pa.string()), ("day", pa.string())]), write_page_index=True, data_page_size=1024, write_batch_size=256) as out:
    for g in range(${groups}):
        ids = range(g * ${size}, (g + 1) * ${size})
        out.write_table(pa.table({
            "id": pa.array(ids, pa.int64()),
            "who": [names[i * 7 % 1000] for i in ids],
            "note": [os.urandom(20).hex() for _ in ids],
            "day": [f"{i * 11 % 28 + 1:02d}-{['Jan', 'Mar', 'Dec'][g % 3]}-{1900 + g * 53 % ${groups}}" for i in ids],
        }), row_group_size=${size})
`,
    async (read) => {
      const day = (id: number) => {
        const group = Math.floor(id / size);
        return (
          (1900 + ((group * 53) % groups)) * 10_000 +
          [1, 3, 12][group % 3]! * 100 +
          ((id * 11) % 28)
        );
      };
      const matches = Array.from({ length: groups * size }, (_, id) => id).filter(
        (id) => (id * 7) % 1000 === 301,
      );
      const expected = [...matches].sort((a, b) => day(b) - day(a) || a - b).slice(0, 100);
      const out = await read({
        limit: 100,
        filters: [{ column: 'who', op: 'eq', value: 'Member 0301' }],
        sort: [{ column: 'day', direction: 'desc', as: 'date' }],
      });
      assert.equal(out.reason, undefined);
      assert.deepEqual(
        out.rows.map((row) => row.id),
        expected.map(n),
      );
      assert.equal(out.totalMatched, matches.length);
      /* Every row group has a match. The limit used to be 256 requests, and this search needed more. */
      assert.equal(out.telemetry.rowGroupsScanned, groups);
      assert.ok(out.telemetry.rangeRequests < 400, `${out.telemetry.rangeRequests} requests`);
    },
  );
});

test('a large sort that was given up doesn’t keep the next one waiting', async (t) => {
  await withFile(
    `
import sys, pyarrow as pa, pyarrow.parquet as pq
pq.write_table(pa.table({"v": pa.array(range(150000), pa.int64())}), sys.argv[1], row_group_size=10000)
`,
    async (read) => {
      const sort = [{ column: 'v', direction: 'desc' as const }];
      const real = globalThis.fetch;
      let stall = true;
      let asked = 0;
      t.mock.method(globalThis, 'fetch', (...call: Parameters<typeof fetch>) => {
        if (!stall || ++asked < 4) return real(...call);
        return new Promise<Response>((_, reject) =>
          call[1]?.signal?.addEventListener('abort', () => reject(new Error('stopped'))),
        );
      });
      /* This one stops answering after its first few requests, as a read does when its visitor has left. */
      const left = new AbortController();
      const first = read({ limit: 5, sort, signal: left.signal });
      while (asked < 4) await new Promise((done) => setTimeout(done, 5));
      stall = false;
      await assert.rejects(read({ limit: 5, sort }), { code: 'sort_busy' });
      const now = Date.now;
      const clock = t.mock.method(Date, 'now', () => now() + 5000);
      assert.equal((await read({ limit: 5, sort })).rows.length, 5);
      clock.mock.restore();
      /* Where the reader is told that the visitor left, the next sort can start at once. */
      stall = true;
      asked = 0;
      left.abort();
      await first;
      const leaving = new AbortController();
      const second = read({ limit: 5, sort, signal: leaving.signal });
      while (asked < 4) await new Promise((done) => setTimeout(done, 5));
      stall = false;
      leaving.abort();
      assert.equal((await second).outcome, 'interrupted');
      assert.equal((await read({ limit: 5, sort })).rows.length, 5);
    },
  );
});

test('a page waits its turn to sort, and tries any other quick failure once more', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { signal } = new AbortController();
  const answers = (codes: string[]) => {
    let asked = 0;
    const ask = async () => {
      const code = codes[asked++];
      if (code) throw Object.assign(new Error(code), { code });
      return { status: 'ok' } as Awaited<ReturnType<Ask>>;
    };
    return { ask, asked: () => asked };
  };
  const run = async (codes: string[], stop = signal) => {
    const { ask, asked } = answers(codes);
    let end: unknown;
    void askInTurn(
      ask,
      stop,
    )({} as Parameters<Ask>[0]).then(
      () => (end = 'ok'),
      (error) => (end = error.code),
    );
    for (let i = 0; i < 30 && !end; i++) {
      await new Promise((done) => setImmediate(done));
      t.mock.timers.tick(1000);
    }
    return [end, asked()];
  };
  assert.deepEqual(await run(['sort_busy', 'sort_busy', 'sort_busy']), ['ok', 4]);
  assert.deepEqual(await run(Array(40).fill('sort_busy')), ['sort_busy', 11]);
  assert.deepEqual(await run(['request_failed']), ['ok', 2]);
  assert.deepEqual(await run(['request_failed', 'request_failed']), ['request_failed', 2]);
  assert.deepEqual(await run(['remote_budget']), ['remote_budget', 1]);
  assert.deepEqual(await run(['sort_busy'], AbortSignal.abort()), ['sort_busy', 1]);
});

test('a sorted page too large to send keeps the rows that fit, so nothing is sorted twice', () => {
  const page = (size: number) =>
    Array.from({ length: 100 }, (_, id) => ({ id, note: 'x'.repeat(size) }));
  const some = fittingSorted(page(10_000));
  assert.ok(some.length > 25 && some.length < 100, `${some.length} rows`);
  assert.deepEqual(some, page(10_000).slice(0, some.length));
  assert.equal(rowsBudget({ rows: some, columns: ['id', 'note'] }).rows, some);
  assert.equal(fittingSorted(page(100)).length, 100);
  /* Where hardly any row fits, the reader is told what takes the room and leaves that column out. */
  assert.throws(() => rowsBudget({ rows: fittingSorted(page(200_000)), columns: ['id', 'note'] }), {
    code: 'result_budget',
  });
});

test('part of a value is found wherever it stands, newest first, and the download finds the same rows', async () => {
  const names = [
    'Moreno (R-OH)',
    'Grassley (R-IA)',
    'de la Cruz MORENO',
    '',
    null,
    'Marino (D-PA)',
  ];
  const rows = Array.from({ length: 900 }, (_, i) => ({
    id: String(i),
    /* Only the middle row groups hold a name with "marino", and their bounds say nothing about it. */
    who: i % 6 === 5 && (i < 300 || i > 500) ? 'zz' : names[i % 6]!,
    day: `${String((i % 28) + 1).padStart(2, '0')}-Mar-${2000 + ((i * 7) % 20)}`,
    size: String(i),
  }));
  await withFile(
    `
import json, sys, pyarrow as pa, pyarrow.parquet as pq
rows = json.load(sys.stdin)
for row in rows: row["size"] = int(row["size"])
pq.write_table(pa.Table.from_pylist(rows), sys.argv[1], row_group_size=100, write_page_index=True)
`,
    async (read) => {
      const inside = (value: string) => [{ column: 'who', op: 'contains' as const, value }];
      const has = (value: string) =>
        rows.filter(({ who }) => who?.toLowerCase().includes(value.toLowerCase()));
      for (const value of ['moreno', 'marino', 'e', '(R-', '%', '_']) {
        const wanted = has(value);
        const plain = await read({ limit: 1000, findFirst: true, filters: inside(value) });
        assert.deepEqual(
          plain.rows.map(({ id }) => id),
          wanted.map(({ id }) => id),
          value,
        );
        assert.equal(plain.hasMore, false);
        const sort = [{ column: 'day', direction: 'desc' as const, as: 'date' as const }];
        const sorted = await read({ limit: 1000, sort, filters: inside(value) });
        const newest = sortedRows(wanted as unknown as Row[], {
          column: column('day'),
          kind: 'date',
          down: true,
        });
        assert.deepEqual(
          sorted.rows.map(({ id }) => id),
          newest.map((row) => row.id),
          `${value}, newest first`,
        );
      }
      const none = await read({ limit: 5, findFirst: true, filters: inside('nobody') });
      assert.deepEqual([none.rows.length, none.outcome], [0, 'exhausted_empty']);
      assert.equal(none.telemetry.rowGroupsScanned, 9, 'every row group was looked through');
      await assert.rejects(
        read({ limit: 5, filters: [{ column: 'size', op: 'contains', value: '12' }] }),
        { code: 'invalid_filter' },
      );
    },
    JSON.stringify(rows),
  );
  assert.equal(
    rowsSql('rows', [{ column: 'who', value: "O'Hare", part: true }]),
    `SELECT * FROM "rows" WHERE contains(translate(strip_accents(lower("who")), '‘’ʼ', ''''''''), translate(strip_accents(lower('O''Hare')), '‘’ʼ', ''''''''))`,
  );
});

test('a column with too much text to look through is turned down before it is read', async () => {
  await withFile(
    `
import sys, os, pyarrow as pa, pyarrow.parquet as pq
pq.write_table(pa.table({"id": list(range(60)), "note": [os.urandom(500000).hex() for _ in range(60)]}), sys.argv[1], row_group_size=10, compression="NONE", use_dictionary=False)
`,
    async (read, shard) => {
      const filters = [{ column: 'note', op: 'contains' as const, value: 'abc' }];
      const refused = await read({ limit: 5, findFirst: true, filters });
      assert.equal(refused.errorCode, 'remote_budget');
      assert.ok(refused.telemetry.bytesFetched < 200_000);

      /* The page then asks the query server. When that can't say either, the page hears the first refusal. */
      const snapshot = structuredClone(
        await (await resolveRequestContainer()).catalogService.snapshot('watershed'),
      );
      const { catalog, identity } = snapshot;
      const dataset = catalog.datasets.find(({ alias }) => alias === 'observations')!;
      const file = catalog.representations.find(
        (item) =>
          item.availability === 'available' &&
          catalog.versions.some(
            ({ id, dataset: of }) =>
              id === item.version && [dataset.id, dataset.alias].includes(of),
          ),
      )!;
      file.location = shard.url;
      delete file.members;
      const asked: { limit: number; offset: number }[] = [];
      const columns = ['id', 'note'];
      const lookFor = async (found: object | undefined, options: object, cursor?: string) => {
        const edge = Object.assign(Object.create(CloudflareEdgeCatalogService.prototype), {
          registrations: new Map([['watershed', { allowInsecureRemoteHttp: true }]]),
          loadBundle: async () => ({ snapshot, resolvedPrefix: '', outputFiles: new Map() }),
          storeFor: () => undefined,
          queryServer: {},
          lookInside: async (_: unknown, __: unknown, wanted: (typeof asked)[number]) => {
            asked.push(wanted);
            return found;
          },
        });
        const { catalogSha256 } = identity;
        const binding = {
          datasetId: dataset.id,
          versionId: file.version,
          representationId: file.id,
        };
        const request = { catalogId: 'watershed', catalogSha256, ...binding, filters, limit: 5 };
        return edge.read({ ...request, columns, ...(cursor ? { cursor } : {}) }, options);
      };
      const askServer = { askServer: true };
      const rows = [{ id: n(1), note: 'abc' }];
      const first = await lookFor({ rows, columns, more: true }, askServer);
      assert.deepEqual([first.status, first.rows, first.hasMore], ['ok', rows, true]);
      assert.equal(first.total, undefined);
      const last = await lookFor({ rows, columns, more: false }, askServer, first.nextCursor);
      assert.deepEqual([last.outcome, last.total, last.nextCursor], ['complete', 2, undefined]);
      assert.deepEqual(
        asked.map(({ offset }) => offset),
        [0, 1],
      );
      /* Empty page at offset 0 keeps total: 0; empty page past offset 0 omits total; non-empty page at offset 50 reports total: 51. */
      const edge50 = Object.assign(Object.create(CloudflareEdgeCatalogService.prototype), {
        registrations: new Map([['watershed', { allowInsecureRemoteHttp: true }]]),
        loadBundle: async () => ({ snapshot, resolvedPrefix: '', outputFiles: new Map() }),
        storeFor: () => undefined,
        queryServer: {},
        lookInside: async (_: unknown, __: unknown, wanted: (typeof asked)[number]) => {
          asked.push(wanted);
          return wanted.offset === 0
            ? { rows: [], columns, more: false }
            : { rows: [], columns, more: false };
        },
      });
      const baseReq = {
        catalogId: 'watershed',
        catalogSha256: identity.catalogSha256,
        datasetId: dataset.id,
        versionId: file.version,
        representationId: file.id,
        filters,
        columns,
        limit: 5,
      };
      const emptyStart = await edge50.read({ ...baseReq, offset: 0 }, askServer);
      assert.equal(emptyStart.total, 0);
      const emptyPastEnd = await edge50.read({ ...baseReq, offset: 50 }, askServer);
      assert.equal(emptyPastEnd.total, undefined);
      assert.equal('total' in emptyPastEnd, false);
      const onePast50 = await lookFor({ rows, columns, more: false }, askServer, undefined);
      assert.equal(onePast50.total, 1);
      const edge51 = Object.assign(Object.create(CloudflareEdgeCatalogService.prototype), {
        registrations: new Map([['watershed', { allowInsecureRemoteHttp: true }]]),
        loadBundle: async () => ({ snapshot, resolvedPrefix: '', outputFiles: new Map() }),
        storeFor: () => undefined,
        queryServer: {},
        lookInside: async () => ({ rows, columns, more: false }),
      });
      const rowAt50 = await edge51.read({ ...baseReq, offset: 50 }, askServer);
      assert.equal(rowAt50.total, 51);
      /* An aborted signal never falls back to askServer even on remote_budget or interruption. */
      const beforeAbort = asked.length;
      const stopped = new AbortController();
      stopped.abort();
      const abortedRead = await edge50.read(
        { ...baseReq, offset: 0 },
        { askServer: true, signal: stopped.signal },
      );
      assert.equal(abortedRead.status, 'unknown');
      assert.equal(abortedRead.outcome, 'incomplete');
      assert.equal(abortedRead.error.code, 'remote_budget');
      assert.equal(asked.length, beforeAbort);
      assert.equal((await lookFor(undefined, askServer)).error.code, 'remote_budget');
      assert.equal((await lookFor({ rows, columns }, {})).error.code, 'remote_budget');
      assert.equal(asked.length, beforeAbort + 1);
    },
  );
});

test('part of a value is looked for to the end of a file with many hundreds of row groups', async () => {
  await withFile(
    `
import sys, pyarrow as pa, pyarrow.parquet as pq
n = 700
pq.write_table(pa.table({"id": list(range(n)), "who": [f"Judge {i}" for i in range(n)], "filler": [str(i) * 30000 for i in range(n)]}), sys.argv[1], row_group_size=1, compression="NONE", use_dictionary=False)
`,
    async (read) => {
      const inside = (value: string) =>
        read({
          limit: 5,
          findFirst: true,
          columns: ['id', 'who'],
          filters: [{ column: 'who', op: 'contains', value }],
        });
      const last = await inside('dge 699');
      assert.deepEqual([last.outcome, last.rows.map(({ id }) => id)], ['complete', [n(699)]]);
      const none = await inside('nobody');
      assert.deepEqual([none.outcome, none.telemetry.rowGroupsScanned], ['exhausted_empty', 700]);
      assert.ok(none.telemetry.rangeRequests > 512, 'each row group took a request');
    },
  );
});

test('a name in nearly every row group fills one page in time, and the next page goes on from it', async () => {
  const groups = 300;
  await withFile(
    `
import sys, pyarrow as pa, pyarrow.parquet as pq
n = ${groups} * 10
pq.write_table(pa.table({"id": list(range(n)), "who": ["Posner" if i % 10 == 3 else "Judge" for i in range(n)], "gap": [str(i) * 3000 for i in range(n)], **{f"c{k}": [f"{k}-{i}" for i in range(n)] for k in range(12)}}), sys.argv[1], row_group_size=10, compression="NONE", use_dictionary=False)
`,
    async (read) => {
      const page = (offset: number, ms = 20_000) =>
        read({
          limit: 100,
          offset,
          findFirst: true,
          deadline: Date.now() + ms,
          filters: [{ column: 'who', op: 'contains', value: 'posner' }],
        });
      const check = (rows: Awaited<ReturnType<typeof page>>['rows'], from: number) =>
        rows.forEach((row, i) => {
          const id = (from + i) * 10 + 3;
          assert.deepEqual(
            [row.id, row.who, row.c0, row.c11],
            [n(id), 'Posner', `0-${id}`, `11-${id}`],
          );
        });
      const first = await page(0);
      assert.deepEqual([first.outcome, first.rows.length, first.nextOffset], ['more', 100, 100]);
      assert.ok(first.telemetry.rowGroupsScanned < 120, 'looking stops once the page is full');
      check(first.rows, 0);
      const last = await page(200);
      assert.deepEqual([last.outcome, last.rows.length], ['complete', 100]);
      check(last.rows, 200);

      /* With slow answers, the page ends before the time does. Every row it has is whole, and it says there are more. */
      const real = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        await new Promise((done) => setTimeout(done, 40));
        return real(...args);
      };
      try {
        const started = Date.now();
        const slow = await page(0, 1500);
        assert.ok(Date.now() - started < 1500);
        assert.ok(slow.rows.length > 0 && slow.rows.length < 100, `${slow.rows.length} rows`);
        assert.deepEqual([slow.outcome, slow.nextOffset], ['more', slow.rows.length]);
        check(slow.rows, 0);
        /* Rows found before the time ran out are kept, and the search is not shown as finished. */
        const short = await read({
          limit: 100,
          findFirst: true,
          deadline: Date.now() + 1200,
          filters: [{ column: 'c0', op: 'contains', value: '0-13' }],
          columns: ['id', 'c0'],
        });
        assert.equal(short.outcome, 'interrupted');
        assert.ok(
          short.rows.length > 0 && short.rows.every(({ c0 }) => String(c0).startsWith('0-13')),
        );
        const none = await read({
          limit: 100,
          findFirst: true,
          deadline: Date.now() + 800,
          filters: [{ column: 'who', op: 'contains', value: 'nobody' }],
        });
        assert.deepEqual([none.outcome, none.rows.length], ['interrupted', 0]);
      } finally {
        globalThis.fetch = real;
      }
    },
  );
});

test('rows found before a search for part of a value fails are filled in and shown as unfinished', async () => {
  const filters = [{ column: 'who', op: 'contains' as const, value: 'posner' }];
  const whole = (rows: Awaited<ReturnType<typeof queryRemoteParquetShards>>['rows']) =>
    rows.forEach(({ id, who, note }) =>
      assert.deepEqual([who, note], ['Posner', `note ${(id as { $number: string }).$number}`]),
    );
  const small = `
import sys, os, pyarrow as pa, pyarrow.parquet as pq
n = 200
pq.write_table(pa.table({"id": list(range(n)), "who": ["Posner" if i % 10 == 3 else "Judge" for i in range(n)], "gap": ['x' * 60000 for i in range(n)], "note": [f"note {i}" for i in range(n)]}), sys.argv[1], row_group_size=10, compression="NONE", use_dictionary=False)
`;
  const large = `
import sys, os, pyarrow as pa, pyarrow.parquet as pq
pq.write_table(pa.table({"id": list(range(60)), "who": [os.urandom(500000).hex() for _ in range(60)], "gap": [""] * 60, "note": [""] * 60}), sys.argv[1], row_group_size=10, compression="NONE", use_dictionary=False)
`;
  await withFile(small, async (read, shard) => {
    /* The second file has too much text to look through. */
    await withFile(large, async (readLarge) => {
      const out = await readLarge({ limit: 100, findFirst: true, filters }, [shard]);
      assert.deepEqual(
        [out.outcome, out.errorCode, out.rows.length],
        ['incomplete', 'remote_budget', 20],
      );
      whole(out.rows);
    });

    /* A request fails halfway through the file, and those after it work again. */
    const real = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = async (...args) => {
      if (++asked === 16) throw new TypeError('connection lost');
      return real(...args);
    };
    try {
      const out = await read({ limit: 100, findFirst: true, filters });
      assert.deepEqual([out.outcome, out.errorCode], ['interrupted', 'read_interrupted']);
      assert.equal(out.rows.length, 12, 'the twelve row groups looked through before it');
      whole(out.rows);

      /* Someone who left gets nothing more read for them. */
      const left = new AbortController();
      asked = 0;
      globalThis.fetch = async (...args) => {
        if (++asked === 16) left.abort();
        return real(...args);
      };
      const gone = await read({ limit: 100, findFirst: true, filters, signal: left.signal });
      assert.deepEqual([gone.outcome, gone.rows.length], ['interrupted', 0]);
    } finally {
      globalThis.fetch = real;
    }
  });
});

test('a column of names starts with part of a value, and one of numbers and codes with all of it', () => {
  const start = (name: string, ...values: (string | null)[]) =>
    startsInside(
      { name, label: name, type: 'string' },
      values.map((value) => ({ [name]: value })) as Row[],
    );
  assert.equal(start('county', 'Maricopa County', null), true);
  assert.equal(start('member_name', 'Moreno (R-OH)', 'Grassley (R-IA)'), true);
  assert.equal(start('docket', 'ACF-2007-0125', 'EPA-2020-0001'), false);
  assert.equal(start('member_id', 'Smith'), false);
  assert.equal(start('county', null), false);
  assert.deepEqual(typedPart(' Mari '), { value: 'Mari' });
  assert.ok('wrong' in typedPart(' M '));
  assert.equal(
    holdsText({ name: 'day', label: 'Day', type: 'date' }, [{ day: '2026-01-02' }]),
    false,
  );
});

test('the look-up line opens on a name, and on a key where part of a name can’t be looked for', () => {
  const columns = ['observation_id', 'brand_name', 'claims'].map((name) => ({
    name,
    label: name,
    type: name === 'claims' ? 'integer' : 'string',
  }));
  const id = `sha256:${'d7'.repeat(32)}`;
  const rows = [{ observation_id: id, brand_name: 'Ozempic', claims: 12 }] as unknown as Row[];
  const keys = ['observation_id'];
  const opens = (name: string | undefined, inside: boolean, given = rows) =>
    firstAsked(columns, given, { name, keys, inside });
  assert.equal(opens('brand_name', true), 'brand_name');
  assert.equal(opens('brand_name', false), 'observation_id');
  /* A row named by a code, or by nothing, is asked for by its key. */
  assert.equal(opens('observation_id', true), 'observation_id');
  assert.equal(opens(undefined, true), 'observation_id');
  /* A column with nothing in it is never the first one offered while another has values. */
  assert.equal(opens('brand_name', true, [{ claims: 12 }] as unknown as Row[]), 'claims');
  assert.equal(opens('brand_name', true, []), 'observation_id');
  assert.equal(exampleOf('brand_name', rows), 'For example, Ozempic');
  assert.equal(exampleOf('observation_id', rows), undefined);
});

test('two columns with the same text are each sorted in their own way', async () => {
  const rows = [
    { id: 'a', first: '10', second: '10' },
    { id: 'b', first: '10', second: '9' },
    { id: 'c', first: 'x', second: '10' },
    { id: 'd', first: 'x', second: '9' },
  ];
  await withFile(
    'import json, sys, pyarrow as pa, pyarrow.parquet as pq\npq.write_table(pa.Table.from_pylist(json.load(sys.stdin)), sys.argv[1])',
    async (read) => {
      const out = await read({
        limit: 4,
        offset: 0,
        sort: [
          { column: 'first', direction: 'asc', as: 'words' },
          { column: 'second', direction: 'asc', as: 'number' },
        ],
      });
      assert.deepEqual(
        out.rows.map((row) => row.id),
        ['b', 'a', 'd', 'c'],
      );
    },
    JSON.stringify(rows),
  );
});
