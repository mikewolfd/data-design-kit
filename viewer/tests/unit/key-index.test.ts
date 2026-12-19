import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import { clearParquetFooterCache } from '../../src/server/hyparquet-shards';
import { KEY_INDEX_EXT, queryRemoteRows, type KeyIndex } from '../../src/server/key-index';

// The generator writes the source rows as JSON as well as Parquet. Expected results come from
// filtering that JSON, never from the reader. Files: 700 rows, none, 500, 800 (no page index).
const GENERATOR = String.raw`
import hashlib, json, os, random, sys
import pyarrow as pa, pyarrow.parquet as pq
out, rng = sys.argv[1], random.Random(7)
COUNTS = [700, 0, 500, 800]
TOTAL = sum(COUNTS)
OWNERS = {699: 'two', 700: 'two'}
OWNERS.update({i: 'ten' for i in [0, 1, 199, 200, 650, 1199, 1200, 1500, 1501, 1999]})
OWNERS.update({i: 'heavy' for i in range(25, TOTAL, 170)})
rows = []
for i in range(TOTAL):
    owner = OWNERS.get(i) or ('many' if i % 15 == 4 else None if i % 50 == 7 else 'o%d' % i)
    rows.append({
        'id': str(99500 + i * 700), 'owner': owner,
        # part_b runs backwards, so index order within one part_a is the reverse of file order.
        'part_a': 'p%d' % (i % 9), 'part_b': '%05d' % (TOTAL - i),
        'kind': 'x' if i % 3 else 'y', 'n': i,
        'body': rng.randbytes(50_000).hex() if owner == 'heavy' else 'row %d' % i,
    })
schema = pa.schema([(c, pa.int64() if c == 'n' else pa.string()) for c in rows[0]])
members, at = [], 0
for f, count in enumerate(COUNTS):
    path = os.path.join(out, 'part%d.parquet' % f)
    pq.write_table(pa.Table.from_pylist(rows[at:at + count], schema), path, row_group_size=200,
                   write_page_index=f < 3, max_rows_per_page=40)
    data = open(path, 'rb').read()
    members.append({'sha256': 'sha256:' + hashlib.sha256(data).hexdigest(), 'rows': count, 'byteSize': len(data)})
    at += count

def index(name, columns, members=members, shift=0):
    order = sorted(range(TOTAL), key=lambda i: [(rows[i][c] is None, (rows[i][c] or '').encode()) for c in columns] + [i])
    table = pa.table({**{c: pa.array([rows[i][c] for i in order], pa.string()) for c in columns},
                      '__row_pos': pa.array([(i + shift) % TOTAL for i in order], pa.int64())})
    facts = {'version': 1, 'table': 'observations', 'identity': columns, 'rows': TOTAL,
             'null_keys': 0, 'duplicate_keys': 0, 'members': members}
    pq.write_table(table.replace_schema_metadata({'spicy_regs.key_index.v1': json.dumps(facts)}),
                   os.path.join(out, name + '.parquet'), compression='zstd', row_group_size=400,
                   write_page_index=True, max_rows_per_page=64, use_dictionary=columns[:-1])

index('by-id', ['id'])
index('by-owner', ['owner'])
index('by-parts', ['part_a', 'part_b'])
index('other-files', ['owner'], members=[{**members[0], 'sha256': 'sha256:' + '0' * 64}, *members[1:]])
index('wrong-rows', ['owner'], shift=1)
bad = bytearray(open(os.path.join(out, 'by-owner.parquet'), 'rb').read())
footer = len(bad) - 8 - int.from_bytes(bad[-8:-4], 'little')
bad[footer:footer + 40] = bytes([255]) * 40
open(os.path.join(out, 'bad-footer.parquet'), 'wb').write(bad)
pq.write_table(pq.read_table(os.path.join(out, 'by-owner.parquet')).replace_schema_metadata({}),
               os.path.join(out, 'no-facts.parquet'))
pq.write_table(pa.Table.from_pylist(rows, schema), os.path.join(out, 'single.parquet'), row_group_size=250)
data = open(os.path.join(out, 'single.parquet'), 'rb').read()
single = [{'sha256': 'sha256:' + hashlib.sha256(data).hexdigest(), 'rows': TOTAL, 'byteSize': len(data)}]
index('single-by-owner', ['owner'], members=single)
json.dump(rows, open(os.path.join(out, 'rows.json'), 'w'))
`;

type Row = { id: string; owner: string | null; part_a: string; part_b: string; kind: string; n: number; body: string };
const COLUMNS = ['id', 'owner', 'part_a', 'part_b', 'kind', 'n', 'body'];
const BASE = 'https://keys.example.org';
const PARTS = ['part0', 'part1', 'part2', 'part3'];
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const files = new Map<string, Uint8Array>();
let rows: Row[];

before(() => {
  const out = mkdtempSync(join(tmpdir(), 'ddk-key-index-'));
  try {
    execFileSync(process.env.DDK_TEST_PYTHON ?? resolve('../.venv/bin/python'), ['-c', GENERATOR, out]);
    rows = JSON.parse(readFileSync(join(out, 'rows.json'), 'utf8'));
    for (const name of readdirSync(out)) files.set(name.replace('.parquet', ''), readFileSync(join(out, name)));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
after(() => clearParquetFooterCache());

const keyIndex = (name: string, columns: string[]): KeyIndex => ({
  dataset: 'observations', columns, url: `${BASE}/${name}`, byteSize: files.get(name)?.length ?? 1, rows: rows.length,
});
const INDEXES = () => [keyIndex('by-id', ['id']), keyIndex('by-owner', ['owner']), keyIndex('by-parts', ['part_a', 'part_b'])];

/** Serve the fixtures over ranged GET and record which files each read opens. */
function serve(t: TestContext, onRequest?: (name: string, start: number) => Response | void, etag = '"v1"') {
  clearParquetFooterCache();
  const opened: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    opened.push(name);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range')!)!.map(Number);
    const custom = onRequest?.(name, start!);
    if (custom) return custom;
    init.signal?.throwIfAborted();
    const bytes = files.get(name);
    if (!bytes) return new Response(null, { status: 404 });
    return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206, headers: { etag, 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });
  return opened;
}

/** Mount a catalog release that pins the fixture files and names `indexes`. */
async function mount(indexes: KeyIndex[], names = PARTS, disclosed = COLUMNS) {
  const fixture = (name: string) => JSON.parse(readFileSync(`fixtures/watershed/${name}`, 'utf8'));
  const [catalog, lock] = [fixture('catalog.ddk.json'), fixture('catalog.lock.json')];
  const members = names.map((name) => ({
    path: `${BASE}/${name}`, sha256: sha256(files.get(name)!), byteSize: files.get(name)!.length,
    rowCount: name === 'single' ? rows.length : [700, 0, 500, 800][PARTS.indexOf(name)],
  }));
  const [rep, version] = [catalog.representations[0], catalog.versions[0]];
  delete rep.location;
  rep.mediaType = 'application/vnd.apache.parquet';
  if (members.length > 1) rep.members = members;
  else {
    const [{ path: location, sha256: digest, ...size }] = members as [(typeof members)[0]];
    Object.assign(rep, { location, ...size });
    version.reference.value = { location, sha256: digest };
  }
  catalog.extensions[KEY_INDEX_EXT] = { schemaVersion: 1, indexes };
  const assembly = catalog.extensions['urn:ddk:catalog:assembly'];
  assembly.datasetDefinitions.observations.properties = COLUMNS.map((name) => ({
    name, logicalType: name === 'n' ? 'integer' : 'string', physicalType: name === 'n' ? 'int64' : 'string',
  }));
  assembly.disclosedDefinitionPaths.observations = disclosed.map((field) => [{ field }]);
  const stored: Record<string, Uint8Array> = {
    'catalog.ddk.json': Buffer.from(JSON.stringify(catalog)),
    'catalog.report.json': readFileSync('fixtures/watershed/catalog.report.json'),
  };
  for (const output of lock.extensions['urn:ddk:catalog:output-set'])
    if (stored[output.path]) output.sha256 = sha256(stored[output.path]!);
  stored['catalog.lock.json'] = Buffer.from(JSON.stringify(lock));
  const service = new CloudflareEdgeCatalogService(
    { head: async () => ({}), getBytes: async (key) => stored[key]! },
    [{ id: 'keys', prefix: '', lockSha256: sha256(stored['catalog.lock.json']!) }],
  );
  const scope = {
    catalogId: 'keys', datasetId: catalog.datasets[0].id, versionId: version.id, representationId: rep.id,
  };
  const read = (request: object, signal?: AbortSignal): Promise<any> => service.read({ ...scope, ...request }, { signal });
  return {
    read,
    async pages(request: object) {
      const pages = [await read(request)];
      while (pages.at(-1).nextCursor) pages.push(await read({ ...request, cursor: pages.at(-1).nextCursor }));
      return pages;
    },
  };
}

const eq = (column: string, value: unknown) => ({ column, op: 'eq', value });
const exact = (found: Row[]) => found.map((row) => ({ ...row, n: { $number: String(row.n) } }));
const telemetry = (page: any) => page.readEvidence.details;

/** Every page together must equal the source rows that pass `keep`, in file order, with no gap or repeat. */
function assertAllRows(pages: any[], keep: (row: Row) => boolean, path = 'key-index') {
  const expected = rows.filter(keep);
  assert.deepEqual(pages.flatMap((page) => page.rows), exact(expected));
  assert.equal(pages.at(-1).hasMore, false);
  assert.equal(pages.at(-1).total, expected.length);
  for (const page of pages) assert.equal(telemetry(page).accessPath, path, telemetry(page).keyIndex?.notUsed);
}

test('a unique key opens only the file that holds it, whatever the length of the ID', async (t) => {
  const opened = serve(t);
  const { pages } = await mount(INDEXES());
  for (const row of [rows[0]!, rows[2]!, rows[699]!, rows[700]!, rows[1199]!, rows[1200]!, rows[1999]!]) {
    clearParquetFooterCache();
    opened.length = 0;
    assertAllRows(await pages({ filters: [eq('id', row.id)] }), ({ id }) => id === row.id);
    const part = row.n < 700 ? 'part0' : row.n < 1200 ? 'part2' : 'part3';
    assert.deepEqual([...new Set(opened)], ['by-id', part]);
  }
  assert.deepEqual([...new Set(rows.map(({ id }) => id.length))], [5, 6, 7]);
});

test('a missing key is an exact empty answer', async (t) => {
  serve(t);
  const { pages } = await mount(INDEXES());
  for (const id of ['99501', '0', '', '\u{10ffff}']) assertAllRows(await pages({ filters: [eq('id', id)] }), (row) => row.id === id);
});

test('repeated keys page in file order across file boundaries, exactly as a scan does', async (t) => {
  serve(t);
  const indexed = await mount(INDEXES());
  const scanned = await mount([]);
  for (const [owner, matches] of [['two', 2], ['ten', 10], ['many', 132]] as const) {
    assert.equal(rows.filter((row) => row.owner === owner).length, matches);
    for (const limit of [1, 7, 100]) {
      const request = { filters: [eq('owner', owner)], limit };
      const pages = await indexed.pages(request);
      assertAllRows(pages, (row) => row.owner === owner);
      assert.equal(pages.length, Math.ceil(matches / limit));
      const same = ({ rows, total, hasMore, outcome, columns, rowPositions }: any) =>
        ({ rows, total, hasMore, outcome, columns, rowPositions });
      assert.deepEqual(pages.map(same), (await scanned.pages(request)).map(same));
    }
  }
  const past = { filters: [eq('owner', 'ten')], offset: 30 };
  const [a, b] = [await indexed.read(past), await scanned.read(past)];
  assert.deepEqual([a.rows, a.total, a.hasMore, a.outcome], [b.rows, b.total, b.hasMore, b.outcome]);
});

test('the first column of a two-part key returns file order, not index order', async (t) => {
  serve(t);
  const { pages } = await mount(INDEXES());
  assertAllRows(await pages({ filters: [eq('part_a', 'p4')], limit: 50 }), (row) => row.part_a === 'p4');
  const row = rows[1300]!;
  assertAllRows(await pages({ filters: [eq('part_b', row.part_b), eq('part_a', row.part_a)] }), ({ n }) => n === 1300);
});

test('filters the index does not cover are applied to the rows it finds', async (t) => {
  serve(t);
  const { pages } = await mount(INDEXES());
  const many = eq('owner', 'many');
  assertAllRows(await pages({ filters: [eq('kind', 'y'), many], limit: 7 }), (r) => r.owner === 'many' && r.kind === 'y');
  assertAllRows(await pages({ filters: [many, { column: 'n', op: 'gte', value: 1400 }], limit: 7 }),
    (r) => r.owner === 'many' && r.n >= 1400);
  assertAllRows(await pages({ filters: [many, eq('kind', 'z')] }), () => false);
  assertAllRows(await pages({ filters: [many, eq('owner', 'ten')] }), () => false);
  // Two leading columns beat one, and the third filter is still applied.
  assertAllRows(await pages({ filters: [eq('part_a', 'p4'), eq('part_b', rows[4]!.part_b), eq('owner', 'ten')] }), () => false);
});

test('null keys, ranges and sorted reads scan as before', async (t) => {
  const opened = serve(t);
  const { pages } = await mount(INDEXES());
  assertAllRows(await pages({ filters: [eq('owner', null)], limit: 30 }), (row) => row.owner === null, 'scan');
  assertAllRows(await pages({ filters: [{ column: 'id', op: 'in', value: [rows[5]!.id] }] }), ({ n }) => n === 5, 'scan');
  assertAllRows(await pages({ filters: [eq('owner', 'ten')], sort: [{ column: 'n' }] }), (r) => r.owner === 'ten', 'scan');
  assert.ok(!opened.some((name) => name.startsWith('by-')));
});

test('a single-file dataset is matched by the digest on its version', async (t) => {
  serve(t);
  const { pages } = await mount([keyIndex('single-by-owner', ['owner'])], ['single']);
  assertAllRows(await pages({ filters: [eq('owner', 'many')], limit: 40 }), (row) => row.owner === 'many');
  const stale = await mount([keyIndex('by-owner', ['owner'])], ['single']);
  assertAllRows(await stale.pages({ filters: [eq('owner', 'ten')] }), (row) => row.owner === 'ten', 'scan');
});

test('an index that is stale, damaged, missing or wrong is discarded for a scan', async (t) => {
  for (const [name, why] of [
    ['other-files', /other files/], ['bad-footer', /./], ['no-facts', /other files/],
    ['absent', /remote_incomplete/], ['wrong-rows', /do not match/],
  ] as const) {
    await t.test(name, async (t) => {
      serve(t);
      const { pages } = await mount([keyIndex(name, ['owner'])]);
      const found = await pages({ filters: [eq('owner', 'ten')], limit: 4 });
      assertAllRows(found, (row) => row.owner === 'ten', 'scan');
      assert.match(telemetry(found[0]).keyIndex.notUsed, why);
      // A wrong index can also hide behind filters it does not answer.
      assertAllRows(await pages({ filters: [eq('owner', 'ten'), eq('kind', 'x')] }),
        (row) => row.owner === 'ten' && row.kind === 'x', 'scan');
    });
  }
  await t.test('size differs from the catalog', async (t) => {
    serve(t);
    const { pages } = await mount([{ ...keyIndex('by-owner', ['owner']), byteSize: files.get('by-owner')!.length - 1 }]);
    assertAllRows(await pages({ filters: [eq('owner', 'ten')] }), (row) => row.owner === 'ten', 'scan');
  });
  await t.test('weak ETag', async (t) => {
    serve(t, undefined, 'W/"v1"');
    const { pages } = await mount(INDEXES());
    assertAllRows(await pages({ filters: [eq('owner', 'ten')] }), (row) => row.owner === 'ten', 'scan');
  });
  await t.test('ETag changes between ranges', async (t) => {
    let requests = 0;
    serve(t, (name) => {
      if (name === 'by-owner' && ++requests > 1) return new Response(null, { status: 412 });
    });
    const { pages } = await mount(INDEXES());
    assertAllRows(await pages({ filters: [eq('owner', 'ten')] }), (row) => row.owner === 'ten', 'scan');
    assert.ok(requests > 1);
  });
});

test('a cursor continues by scanning when the index disappears between pages', async (t) => {
  let gone = false;
  serve(t, (name) => {
    if (gone && name === 'by-owner') return new Response(null, { status: 404 });
  });
  const { read } = await mount(INDEXES());
  const request = { filters: [eq('owner', 'ten')], limit: 6 };
  const first = await read(request);
  gone = true;
  clearParquetFooterCache();
  const second = await read({ ...request, cursor: first.nextCursor });
  assert.deepEqual([first, second].map((page) => telemetry(page).accessPath), ['key-index', 'scan']);
  assert.deepEqual([...first.rows, ...second.rows], exact(rows.filter((row) => row.owner === 'ten')));
  assert.equal(second.hasMore, false);
});

test('a page of large rows stops early and continues where it stopped', async (t) => {
  serve(t);
  const { pages } = await mount(INDEXES());
  const heavy = (row: Row) => row.owner === 'heavy';
  // Twelve rows of 100 KB exceed the 512 KB response budget, which fails a scan outright.
  const found = await pages({ filters: [eq('owner', 'heavy')] });
  assertAllRows(found, heavy);
  assert.deepEqual(found.map((page) => page.rows.length), [4, 4, 4]);
  assert.ok(found.every((page) => page.rowPositions[0] === found.slice(0, found.indexOf(page)).flatMap((p) => p.rows).length));

  // The same for bytes and requests fetched, with and without a filter the index does not answer.
  const shards = PARTS.map((name, i) => ({
    url: `${BASE}/${name}`, sha256: sha256(files.get(name)!), byteSize: files.get(name)!.length, rowCount: [700, 0, 500, 800][i]!,
  }));
  for (const extra of [[], [{ column: 'n', op: 'gte' as const, value: 0 }]]) {
    for (const budget of [{ maxBytesFetched: 400_000 }, { maxRequests: extra.length ? 20 : 9 }]) {
      const owner = 'maxRequests' in budget ? 'many' : 'heavy';
      const got: unknown[] = [];
      let reads = 0;
      for (let offset: number | undefined = 0; offset !== undefined; reads++) {
        const page = await queryRemoteRows({
          shards, keyIndexes: INDEXES(), filters: [{ column: 'owner', op: 'eq', value: owner }, ...extra],
          limit: 100, offset, timeoutMs: 10_000, ...budget,
        });
        assert.equal(page.telemetry.accessPath, 'key-index', String(page.telemetry.keyIndex?.notUsed));
        assert.ok(page.rows.length > 0);
        got.push(...page.rows);
        offset = page.nextOffset;
      }
      assert.ok(reads > 2, `${JSON.stringify(budget)} took ${reads} reads`);
      assert.deepEqual(got, exact(rows.filter((row) => row.owner === owner)));
    }
  }
});

test('a canceled read stops without scanning, and a slow one keeps the rows it has', async (t) => {
  // Before the first row, and once the rows of earlier row groups are ready.
  for (const file of ['part0', 'part3']) {
    const canceled = new AbortController();
    const opened = serve(t, (name, start) => {
      if (name === file && (file === 'part0' || start < 50_000)) canceled.abort();
    });
    const { read } = await mount(INDEXES());
    const result = await read({ filters: [eq('owner', 'many')], limit: 100 }, canceled.signal);
    assert.deepEqual([result.outcome, result.rows, telemetry(result).accessPath], ['interrupted', [], 'key-index']);
    assert.equal(opened.filter((name) => name === 'part0').length > 1, file === 'part3');
    t.mock.restoreAll();
  }

  const real = Date.now;
  let late = 0;
  t.mock.method(Date, 'now', () => real() + late);
  serve(t, (name, start) => {
    if (name === 'part3' && start < 50_000) late = 60_000;
  });
  const slow = await (await mount(INDEXES())).read({ filters: [eq('owner', 'many')], limit: 100 });
  assert.equal(slow.outcome, 'more');
  assert.ok(slow.nextCursor && slow.rows.length > 0 && slow.rows.length < 100);
  assert.deepEqual(slow.rows, exact(rows.filter((row) => row.owner === 'many').slice(0, slow.rows.length)));
});

test('a point lookup tells one match from several through the index', async (t) => {
  serve(t);
  const { read } = await mount(INDEXES());
  const one = await read({ pointLookup: { id: rows[42]!.id } });
  assert.deepEqual([one.outcome, one.rows, telemetry(one).accessPath], ['complete', exact([rows[42]!]), 'key-index']);
  const several = await read({ pointLookup: { owner: 'ten' } });
  assert.deepEqual([several.outcome, several.rows, several.total], ['ambiguous', [], 2]);
  const none = await read({ pointLookup: { id: 'none' } });
  assert.deepEqual([none.outcome, none.rows], ['exhausted_empty', []]);
});

test('withheld columns stay withheld on the indexed path', async (t) => {
  const opened = serve(t);
  const { read } = await mount(INDEXES(), PARTS, ['id', 'kind']);
  await assert.rejects(read({ filters: [eq('owner', 'ten')] }), { code: 'disclosure_refused' });
  assert.deepEqual(opened, []);
  const page = await read({ filters: [eq('id', rows[0]!.id)] });
  assert.equal(telemetry(page).accessPath, 'key-index');
  assert.deepEqual(page.rows, [{ id: rows[0]!.id, kind: rows[0]!.kind }]);
});

test('plain offsets pass over files by their cataloged row counts', async (t) => {
  const opened = serve(t);
  const { read } = await mount([]);
  for (const [offset, first] of [[1195, 'part2'], [1200, 'part3'], [5000, 'part3']] as const) {
    opened.length = 0;
    clearParquetFooterCache();
    const page = await read({ offset, limit: 10 });
    assert.deepEqual(page.rows, exact(rows.slice(offset, offset + 10)));
    assert.equal(page.hasMore, offset + 10 < rows.length);
    assert.equal(opened[0], first);
    assert.deepEqual(page.columns, COLUMNS);
  }
});
