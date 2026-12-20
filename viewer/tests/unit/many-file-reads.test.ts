import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import {
  clearParquetFooterCache,
  queryRemoteParquetShards,
  type RemoteParquetShardInput,
  type RemoteReadOptions,
} from '../../src/server/hyparquet-shards';

// Twelve files of three rows. Each is over 64 KB, so its key columns sit outside the part read first:
// a file ruled out by its statistics takes one request and a searched one takes two.
const GENERATOR = String.raw`
import os, random, sys
import pyarrow as pa, pyarrow.parquet as pq
out, rng = sys.argv[1], random.Random(3)
for i in range(12):
    pq.write_table(pa.table({
        'own': ['file%02d' % i] * 3, 'wide': ['a', 'm%02d' % i, 'z'], 'n': [3 * i, 3 * i + 1, 3 * i + 2],
        'body': [rng.randbytes(60_000).hex() for _ in range(3)],
    }), os.path.join(out, 'part%02d' % i), use_dictionary=False, compression='none')
# Files whose footers take about 150 KB and over 512 KB.
for name, groups in (('medium', 40), ('large', 300)):
    for i in range(7):
        pq.write_table(pa.table({'key': ['k'] * groups, **{'c%d' % c: ['%d-%0200d' % (i, r) for r in range(groups)] for c in range(4)}}),
                       os.path.join(out, name + str(i)), row_group_size=1)
# A file that takes many requests to search: no row group is ruled out, and each key column is apart.
pq.write_table(pa.table({'key': ['a', 'z'] * 20, **{'c%d' % c: [rng.randbytes(5_000).hex() for _ in range(40)] for c in range(4)}}),
               os.path.join(out, 'busy'), row_group_size=2, use_dictionary=False)
`;
const FILES = 12;
const FIRST_READ = 65_536;
const files = new Map<string, Buffer>();

before(() => {
  const out = mkdtempSync(join(tmpdir(), 'ddk-many-files-'));
  try {
    execFileSync(process.env.DDK_TEST_PYTHON ?? resolve('../.venv/bin/python'), [
      '-c',
      GENERATOR,
      out,
    ]);
    for (const name of readdirSync(out)) files.set(name, readFileSync(join(out, name)));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
after(() => clearParquetFooterCache());

const parts = () => Array.from({ length: FILES }, (_, i) => 'part' + String(i).padStart(2, '0'));
const shardsOf = (names: string[], extra: Partial<RemoteParquetShardInput> = {}) =>
  names.map((name) => ({
    url: `https://files.example.org/${name}`,
    byteSize: files.get(name)!.length,
    ...extra,
  }));
const eq = (column: string, value: string) => ({ column, op: 'eq' as const, value });
const read = (options: Partial<RemoteReadOptions>) => {
  clearParquetFooterCache();
  return queryRemoteParquetShards({
    shards: shardsOf(parts()),
    columns: ['n'],
    limit: 5,
    deadline: Date.now() + 10_000,
    ...options,
  });
};
const numbers = (rows: any[]) => rows.map((row) => Number(row.n.$number));

/** Serve ranges a few milliseconds late, noting the order of requests and the most open at once. */
function serve(
  t: TestContext,
  answer?: (name: string) => Response | void,
  delay = (_name: string) => 5,
) {
  const seen = { asked: [] as string[], open: 0, most: 0, aborted: 0 };
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const name = new URL(String(input)).pathname.slice(1);
    seen.asked.push(name);
    seen.most = Math.max(seen.most, ++seen.open);
    try {
      await new Promise((done) => setTimeout(done, delay(name)));
      if (init.signal?.aborted) seen.aborted++;
      init.signal?.throwIfAborted();
    } finally {
      seen.open--;
    }
    const bytes = files.get(name)!;
    const headers = { etag: '"v1"', 'content-length': String(bytes.length) };
    if (init.method === 'HEAD') return new Response(null, { headers });
    const custom = answer?.(name);
    if (custom) return custom;
    const [, start, end] = /^bytes=(\d+)-(\d+)$/
      .exec(new Headers(init.headers).get('range')!)!
      .map(Number);
    return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });
  return seen;
}

test('filtered, sorted and point reads open files in parallel, and answer and count as if in turn', async (t) => {
  const ruledOut = serve(t);
  const last = await read({ filters: [eq('own', 'file11')] });
  assert.deepEqual(
    [last.outcome, numbers(last.rows), last.totalMatched],
    ['complete', [33, 34, 35], 3],
  );
  assert.equal(ruledOut.most, 6, 'a Worker may have six connections open');
  // One request a file, then the key and the value of the file that matches.
  assert.deepEqual([last.telemetry.rangeRequests, ruledOut.asked.length], [FILES + 2, FILES + 2]);
  assert.deepEqual([last.telemetry.shardsRead, last.telemetry.unusedAhead], [FILES, undefined]);
  // The first file may fill the page, so the others wait for it.
  assert.deepEqual(ruledOut.asked.slice(0, 1), ['part00']);
  t.mock.restoreAll();

  for (const [options, rows] of [
    [{ filters: [eq('wide', 'm07')], pointLookup: true }, [22]],
    [{ sort: [{ column: 'own', direction: 'desc' as const }], limit: 4 }, [33, 34, 35, 30]],
  ] as const) {
    const seen = serve(t);
    const found = await read(options as Partial<RemoteReadOptions>);
    assert.deepEqual(numbers(found.rows), rows);
    assert.deepEqual([seen.most > 1, found.telemetry.shardsRead], [true, FILES]);
    assert.equal(found.telemetry.rangeRequests, seen.asked.length);
    t.mock.restoreAll();
  }

  // Every page, in file order, with no gap or repeat.
  serve(t);
  const all: number[] = [];
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const page = await read({ filters: [{ column: 'wide', op: 'gte', value: 'a' }], offset });
    all.push(...numbers(page.rows));
    offset = page.nextOffset;
  }
  assert.deepEqual(all, [...Array(3 * FILES).keys()]);
});

test('an unfiltered page opens only the files it needs, one after another', async (t) => {
  const seen = serve(t);
  const first = await read({ limit: 3 });
  assert.deepEqual([numbers(first.rows), first.hasMore], [[0, 1, 2], true]);
  assert.deepEqual([...new Set(seen.asked)], ['part00']);
  seen.asked.length = 0;
  const later = await read({ limit: 3, offset: 8 });
  assert.deepEqual(numbers(later.rows), [8, 9, 10]);
  assert.deepEqual([...new Set(seen.asked)], ['part00', 'part01', 'part02', 'part03']);
  assert.deepEqual([seen.most, later.telemetry.unusedAhead], [1, undefined]);
});

test('a page filled early cancels the files behind it and reports them apart', async (t) => {
  const seen = serve(t, undefined, (name) => (name > 'part01' ? 60 : 5));
  const page = await read({ filters: [eq('wide', 'a')], limit: 1 });
  assert.deepEqual([numbers(page.rows), page.hasMore, page.nextOffset], [[0], true, 1]);
  const { rangeRequests, shardsRead, unusedAhead } = page.telemetry;
  assert.equal(shardsRead, 2);
  assert.deepEqual(
    [unusedAhead!.files, rangeRequests + unusedAhead!.rangeRequests],
    [5, seen.asked.length],
  );
  await new Promise((done) => setTimeout(done, 80));
  assert.deepEqual(
    [seen.aborted, seen.asked.length],
    [5, rangeRequests + unusedAhead!.rangeRequests],
  );
});

test('request and byte limits stop a read where they would in turn', async (t) => {
  serve(t);
  // Each file takes two requests. A file always gets one, so a limit can be passed by that one.
  for (let maxRequests = 1; maxRequests <= 2 * FILES + 1; maxRequests++) {
    const found = await read({ filters: [eq('wide', 'q')], maxRequests });
    const made = maxRequests >= 2 * FILES ? 2 * FILES : maxRequests + 1 - (maxRequests % 2);
    assert.deepEqual(
      [found.outcome, found.errorCode, found.telemetry.rangeRequests, found.telemetry.shardsRead],
      maxRequests >= 2 * FILES
        ? ['exhausted_empty', undefined, made, FILES]
        : ['incomplete', 'remote_budget', made, (made + 1) / 2],
      `${maxRequests} requests`,
    );
  }
  // Files opened ahead are held to what a busy file before them leaves. Each takes two requests here.
  const busy = { columns: ['key'], filters: [eq('key', 'q')] };
  const alone = (await read({ shards: shardsOf(['busy']), ...busy })).telemetry.rangeRequests;
  assert.ok(alone > 10);
  for (const [spare, made] of [
    [0, 1],
    [1, 1],
    [2, 3],
    [3, 3],
    [4, 4],
  ] as const) {
    const used = 2 + alone;
    const found = await read({
      shards: shardsOf(['medium0', 'busy', 'medium1', 'medium2']),
      ...busy,
      maxRequests: used + spare,
    });
    assert.deepEqual(
      [found.outcome, found.telemetry.rangeRequests],
      [spare < 4 ? 'incomplete' : 'exhausted_empty', used + made],
      `${spare} to spare`,
    );
  }
  for (const reached of [1, 4, 9]) {
    const found = await read({
      filters: [eq('own', 'none')],
      maxBytesFetched: reached * FIRST_READ,
    });
    assert.deepEqual([found.outcome, found.errorCode], ['incomplete', 'remote_budget']);
    assert.match(found.reason!, /byte fetch limit/);
    assert.deepEqual(
      [found.telemetry.shardsRead, found.telemetry.bytesFetched],
      [reached, reached * FIRST_READ],
    );
  }
});

test('one bad file fails the read in its turn, and only if the read reaches it', async (t) => {
  for (const [bad, reason] of [
    [() => new Response(null, { status: 404 }), /returned HTTP 404/],
    [
      () =>
        new Response(new Uint8Array(FIRST_READ), {
          status: 206,
          headers: {
            'content-range': `bytes ${files.get('part07')!.length - FIRST_READ}-${files.get('part07')!.length - 1}/${files.get('part07')!.length}`,
          },
        }),
      /missing Parquet PAR1/,
    ],
    [
      () => {
        throw new Error('reset');
      },
      /Range request failed: reset/,
    ],
  ] as const) {
    serve(t, (name) => (name === 'part07' ? bad() : undefined));
    const failed = await read({ filters: [eq('own', 'file11')] });
    assert.match(failed.reason!, reason);
    assert.deepEqual(
      [failed.rows, failed.telemetry.shardsRead, failed.telemetry.rangeRequests],
      [[], 7, 8],
    );
    const before = await read({ filters: [{ column: 'wide', op: 'gte', value: 'm' }], limit: 8 });
    assert.deepEqual([before.outcome, before.rows.length], ['more', 8]);
    t.mock.restoreAll();
  }
  serve(t, (name) => (name === 'part07' ? new Response(null, { status: 412 }) : undefined));
  await assert.rejects(read({ filters: [eq('own', 'file11')] }), { code: 'upstream_mutated' });
});

test('a canceled read asks for nothing more', async (t) => {
  const caller = new AbortController();
  const seen = serve(t, (name) => {
    if (name === 'part02') caller.abort();
  });
  const stopped = await read({ filters: [eq('own', 'file11')], signal: caller.signal });
  assert.deepEqual(
    [stopped.outcome, stopped.errorCode, stopped.rows],
    ['interrupted', 'read_interrupted', []],
  );
  const asked = seen.asked.length;
  await new Promise((done) => setTimeout(done, 30));
  assert.deepEqual([seen.asked.length, asked < FILES], [asked, true]);
});

test('files ahead hold their stored footers, and only the start of a large one', async (t) => {
  for (const name of ['medium', 'large']) {
    serve(t);
    const names = Array.from({ length: 7 }, (_, i) => name + i);
    const footers = names.map(
      (file) => files.get(file)!.readUInt32LE(files.get(file)!.length - 8) + 8,
    );
    assert.ok(
      footers.every((bytes) =>
        name === 'medium' ? bytes > FIRST_READ && bytes < 512 * 1024 : bytes > 512 * 1024,
      ),
    );
    // Two matches in the first file end a point lookup with five files on their way.
    const found = await read({
      shards: shardsOf(names),
      columns: ['c0'],
      filters: [eq('key', 'k')],
      pointLookup: true,
    });
    assert.equal(found.outcome, 'ambiguous');
    const { files: unused, bytesFetched } = found.telemetry.unusedAhead!;
    assert.equal(unused, 5);
    const most = footers
      .slice(1, 6)
      .reduce((sum, bytes) => sum + (name === 'medium' ? bytes : FIRST_READ), 0);
    assert.ok(bytesFetched > 0 && bytesFetched <= most, `${bytesFetched} of at most ${most}`);
    t.mock.restoreAll();
  }
});

test('files in an object store open in parallel; live files are checked in their turn', async (t) => {
  let open = 0;
  let most = 0;
  const wait = async () => {
    most = Math.max(most, ++open);
    await new Promise((done) => setTimeout(done, 5));
    open--;
  };
  const objectStore = {
    head: async (key: string) => {
      await wait();
      return { etag: 'v1', size: files.get(key)!.length };
    },
    getBytes: async (key: string, { offset = 0, length = 0 } = {}) => {
      await wait();
      return new Uint8Array(files.get(key)!.subarray(offset, offset + length));
    },
  };
  const shards = parts().map((name) => ({
    url: name,
    objectKey: name,
    byteSize: files.get(name)!.length,
  }));
  const stored = await read({ shards, objectStore, filters: [eq('own', 'file11')] });
  assert.deepEqual(
    [numbers(stored.rows), most, stored.telemetry.rangeRequests],
    [[33, 34, 35], 6, 2 * FILES + 2],
  );

  // A file without a cataloged size is asked for it once, whichever kind it is.
  const sized = serve(t);
  for (const unsized of [
    { shards: shardsOf(parts(), { byteSize: undefined }) },
    { shards: shards.map((shard) => ({ ...shard, byteSize: undefined })), objectStore },
  ]) {
    const found = await read({ ...unsized, filters: [eq('own', 'none')], maxRequests: 2 * FILES });
    assert.deepEqual(
      [found.outcome, found.telemetry.rangeRequests],
      ['exhausted_empty', 2 * FILES],
    );
  }
  assert.equal(sized.asked.length, 2 * FILES);
  t.mock.restoreAll();

  const seen = serve(t);
  const live = await read({
    shards: shardsOf(parts(), { liveExternal: true }),
    filters: [eq('own', 'file11')],
  });
  assert.deepEqual([numbers(live.rows), seen.asked.length], [[33, 34, 35], 2 * FILES + 2]);
  assert.deepEqual(seen.asked.slice(0, 4), ['part00', 'part00', 'part01', 'part01']);
});
