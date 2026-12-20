import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { parquetMetadata, type SchemaTree } from 'hyparquet';
import { parseIsoDateDays, sameMoment, timestampTick } from '../../src/domain/temporal';
import { CatalogAccess } from '../../src/server/access';
import { CatalogStore } from '../../src/server/catalog-store';
import { DEFAULT_DOCSPEC_BINARY, DEFAULT_DOCSPEC_SHA256 } from '../../src/server/commerce-native';
import { createDocSpecCatalogOwner } from '../../src/server/docspec-owner';
import {
  clearParquetFooterCache,
  getCachedParquetFooter,
  parseFilterComparable,
  queryRemoteParquetShards,
  setCachedParquetFooter,
} from '../../src/server/hyparquet-shards';
import { queryRemoteRows } from '../../src/server/key-index';
import { chunkLayout, readRowsAt } from '../../src/server/parquet-positions';
import { walkPages } from '../../src/server/parquet-window';
import type { ObjectByteStorePort } from '../../src/server/ports';

const FIXTURE = resolve('fixtures/watershed');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const DOCSPEC_BINARY = process.env.DDK_VIEWER_DOCSPEC_BINARY ?? process.env.DDK_DOCSPEC_BINARY ?? DEFAULT_DOCSPEC_BINARY;
const DOCSPEC_SHA256 = process.env.DDK_VIEWER_DOCSPEC_SHA256 ?? process.env.DDK_DOCSPEC_SHA256 ?? DEFAULT_DOCSPEC_SHA256;
const PYTHON_BIN = process.env.DDK_TEST_PYTHON ?? resolve('../.venv/bin/python');

test('temporal rejects invalid calendar dates and handles RFC 9557 offset+zone and whitespace trimming', () => {
  assert.equal(parseIsoDateDays('2024-02-29'), 19782);
  assert.equal(parseIsoDateDays('2024-02-30'), undefined);
  assert.equal(parseIsoDateDays('2023-02-29'), undefined);
  assert.equal(parseIsoDateDays('2024-13-01'), undefined);
  assert.equal(timestampTick('2024-02-30T00:00:00Z', 'ms'), undefined);
  assert.equal(timestampTick('2024-01-01T25:00:00Z', 'ms'), undefined);

  const ny = timestampTick('2026-03-09T17:00:00-04:00[America/New_York]', 's');
  const nySpaced = timestampTick('2026-03-09T17:00:00-04:00 [America/New_York]', 's');
  const utc = timestampTick('2026-03-09T21:00:00Z', 's');
  assert.ok(ny && nySpaced && utc);
  assert.deepEqual(ny, utc);
  assert.deepEqual(nySpaced, utc);

  assert.equal(sameMoment({ type: 'date', days: 19723 }, ' 2024-01-01 '), true);
  assert.equal(sameMoment({ type: 'date', days: 19783 }, '2024-02-30'), false);

  const dateNode = { element: { name: 'd', converted_type: 'DATE' }, children: [] } as unknown as SchemaTree;
  const tsNode = {
    element: { name: 't', logical_type: { type: 'TIMESTAMP', isAdjustedToUTC: true, unit: 'MICROS' } },
    children: [],
  } as unknown as SchemaTree;
  assert.throws(() => parseFilterComparable(dateNode, '2024-02-30'), /Invalid date filter/);
  assert.throws(() => parseFilterComparable(tsNode, '2024-02-30T12:00:00Z'), /Invalid timestamp filter/);
});

test('walkPages rejects pages overflowing chunk end and negative row counts', async () => {
  const mkHeader = (compressedSize: number, numValues: number) => {
    // Parquet PageHeader Thrift compact encoding:
    // field 1 (i32 type=0 DATA_PAGE): 0x15 0x00
    // field 2 (i32 uncompressed): 0x15 0x04
    // field 3 (i32 compressed): 0x15 <zigzag>
    // field 5 (struct DataPageHeader): 0x1c, field 1 (i32 num_values): 0x15 <zigzag>, STOP 0x00
    // STOP 0x00
    const zigzag = (n: number) => {
      const u = (n << 1) ^ (n >> 31);
      const out: number[] = [];
      let v = u >>> 0;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v >>>= 7;
      }
      out.push(v);
      return out;
    };
    return new Uint8Array([0x15, 0x00, 0x15, 0x04, 0x15, ...zigzag(compressedSize), 0x2c, 0x15, ...zigzag(numValues), 0x00, 0x00]);
  };

  const overflowHeader = mkHeader(100, 10);
  const col = { meta_data: { data_page_offset: 0n, total_compressed_size: 50n, path_in_schema: ['c'] } } as any;
  await assert.rejects(
    walkPages(async () => overflowHeader, col, 5),
    (err: any) => err?.code === 'remote_incomplete',
  );

  const negativeRowsHeader = mkHeader(10, -1);
  const colNeg = { meta_data: { data_page_offset: 0n, total_compressed_size: 200n, path_in_schema: ['c'] } } as any;
  await assert.rejects(
    walkPages(async () => negativeRowsHeader, colNeg, 5),
    (err: any) => err?.code === 'remote_incomplete',
  );
});

test('chunkLayout disables walking for legacy REPEATED primitive columns', () => {
  const column = {
    meta_data: {
      data_page_offset: 4n,
      total_compressed_size: 2_000_000n,
      path_in_schema: ['tags'],
      encoding_stats: [{ page_type: 'DATA_PAGE', encoding: 'PLAIN', count: 4 }],
    },
  } as any;
  const repeatedNode = { element: { name: 'tags', repetition_type: 'REPEATED' }, children: [] } as unknown as SchemaTree;
  const optionalNode = { element: { name: 'tags', repetition_type: 'OPTIONAL' }, children: [] } as unknown as SchemaTree;
  assert.equal(chunkLayout(column, repeatedNode).walk, false);
  assert.equal(chunkLayout(column, optionalNode).walk, true);
});

test('readRowsAt shares an atomic request budget across concurrent shard opens and never turns cut pointLookup into ambiguous', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ddk-p1-pos-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(PYTHON_BIN, [
    '-c',
    `import hashlib, json, os, random, sys
import pyarrow as pa, pyarrow.parquet as pq
out, rng = sys.argv[1], random.Random(42)
for i in range(6):
    t = pa.table({'id': [f'r{i}', 'shared'], 'body': [f'b{i}', rng.randbytes(200_000).hex()]})
    pq.write_table(t, os.path.join(out, f's{i}.parquet'))
t_idx = pa.table({'id': pa.array(['shared', 'shared'], pa.string()), '__row_pos': pa.array([1, 3], pa.int32())})
facts = {'version': 1, 'columns': ['id'], 'rows': 12, 'members': []}
pq.write_table(t_idx.replace_schema_metadata({'ddk.key_index.v1': json.dumps(facts)}), os.path.join(out, 'idx32.parquet'))
`,
    dir,
  ]);
  const sBytes = Array.from({ length: 6 }, (_, i) => readFileSync(join(dir, `s${i}.parquet`)));
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    fetches++;
    const idx = Number(/s(\d+)\.parquet$/.exec(String(input))?.[1] ?? 0);
    const bytes = sBytes[idx]!;
    if (init.method === 'HEAD') return new Response(null, { headers: { etag: '"v1"', 'content-length': String(bytes.length) } });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range')!)!.map(Number);
    return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });

  const shards = sBytes.map((b, i) => ({
    url: `https://pos.example.org/s${i}.parquet`,
    sha256: sha256(b),
    byteSize: b.length,
    rowCount: 2,
  }));
  const idxMeta = parquetMetadata(new Uint8Array(readFileSync(join(dir, 'idx32.parquet'))).buffer);

  // Concurrent nextWave opens across shards 1..5 MUST stay strictly within maxRequests=2.
  clearParquetFooterCache();
  const capped = await readRowsAt({
    shards,
    positions: [0, 2, 4, 6, 8, 10],
    answered: [],
    keySchema: idxMeta.schema,
    limit: 6,
    maxRequests: 2,
    deadline: Date.now() + 5_000,
    pageUntil: Date.now() + 5_000,
  });
  assert.ok(capped);
  assert.equal(fetches, 2);
  assert.equal(capped.outcome, 'incomplete');
  assert.equal(capped.telemetry.rangeRequests, 2);

  // When pointLookup matches=2 hits LIMITS.rowBytes on the 2nd row before verifying it, it must NOT report ambiguous.
  clearParquetFooterCache();
  const cutLookup = await readRowsAt({
    shards,
    positions: [1, 3],
    answered: [],
    matched: 2,
    pointLookup: true,
    keySchema: idxMeta.schema,
    limit: 2,
    deadline: Date.now() + 5_000,
    pageUntil: Date.now() + 5_000,
  });
  assert.ok(cutLookup);
  assert.notEqual(cutLookup.outcome, 'ambiguous');
  assert.equal(cutLookup.outcome, 'incomplete');
  assert.equal(cutLookup.errorCode, 'remote_budget');
});

test('key-index accepts plain JS numbers for __row_pos', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ddk-int32-pos-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(PYTHON_BIN, [
    '-c',
    `import hashlib, json, os, sys
import pyarrow as pa, pyarrow.parquet as pq
out = sys.argv[1]
t = pa.table({'id': ['a', 'b', 'c'], 'v': ['v0', 'v1', 'v2']})
p = os.path.join(out, 'data.parquet')
pq.write_table(t, p)
raw = open(p, 'rb').read()
facts = {'version': 1, 'columns': ['id'], 'rows': 3, 'members': [{'sha256': hashlib.sha256(raw).hexdigest(), 'rows': 3, 'byteSize': len(raw)}]}
idx = pa.table({'id': pa.array(['a', 'b', 'c'], pa.string()), '__row_pos': pa.array([0, 1, 2], pa.int32())})
pq.write_table(idx.replace_schema_metadata({'ddk.key_index.v1': json.dumps(facts)}), os.path.join(out, 'idx.parquet'))
`,
    dir,
  ]);
  const data = readFileSync(join(dir, 'data.parquet'));
  const idx = readFileSync(join(dir, 'idx.parquet'));
  const byName = new Map([['data.parquet', data], ['idx.parquet', idx]]);
  clearParquetFooterCache();
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    const buf = byName.get(name)!;
    if (init.method === 'HEAD') return new Response(null, { headers: { etag: '"v1"', 'content-length': String(buf.length) } });
    const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range')!)!.map(Number);
    return new Response(buf.subarray(s, e! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${s}-${e}/${buf.length}` },
    });
  });

  const out = await queryRemoteRows({
    shards: [{ url: 'https://idx.example.org/data.parquet', sha256: sha256(data), byteSize: data.length, rowCount: 3 }],
    keyIndexes: [{
      dataset: 'd',
      columns: ['id'],
      url: 'https://idx.example.org/idx.parquet',
      sha256: sha256(idx),
      byteSize: idx.length,
      rows: 3,
    }],
    filters: [{ column: 'id', op: 'eq', value: 'b' }],
    limit: 5,
    timeoutMs: 2_000,
  });
  assert.equal(out.outcome, 'complete');
  assert.equal(out.telemetry.accessPath, 'key-index');
  assert.deepEqual(out.rows, [{ id: 'b', v: 'v1' }]);
});

test('HttpRangeSession and ObjectByteStorePort abort stalled HEAD at deadline and evict latestEtagByUrl with footers', async (t) => {
  clearParquetFooterCache();
  const started = Date.now();
  t.mock.method(globalThis, 'fetch', async (_url: string | URL, init: RequestInit = {}) => {
    assert.equal(init.method, 'HEAD');
    return await new Promise<Response>((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    });
  });
  const httpStalled = await queryRemoteParquetShards({
    shards: [{ url: 'https://head.example.org/stalled.parquet' }],
    limit: 1,
    deadline: Date.now() + 120,
  });
  assert.equal(httpStalled.outcome, 'interrupted');
  assert.ok(Date.now() - started < 500);

  let storeSignalSeen = false;
  const store: ObjectByteStorePort = {
    head: (_key, signal) => new Promise((_, reject) => {
      storeSignalSeen = Boolean(signal);
      signal!.addEventListener('abort', () => reject(signal!.reason));
    }),
    getBytes: async () => new Uint8Array(0),
  };
  const storeStalled = await queryRemoteParquetShards({
    shards: [{ url: 'r2://stalled', objectKey: 'stalled.parquet' }],
    objectStore: store,
    limit: 1,
    deadline: Date.now() + 120,
  });
  assert.equal(storeSignalSeen, true);
  assert.equal(storeStalled.outcome, 'interrupted');

  // Verify footer cache + latestEtagByUrl eviction keeps memory bounded and forgets evicted live metadata.
  clearParquetFooterCache();
  for (let i = 0; i < 80; i++) {
    setCachedParquetFooter(`https://evict.example.org/${i}.parquet`, `"e${i}"`, 1024, {
      metadata: { row_groups: [], schema: [] } as any,
      rawMetadata: { row_groups: [], schema: [] } as any,
      schemaTree: { element: { name: 'root' }, children: [] } as any,
      rawSchemaTree: { element: { name: 'root' }, children: [] } as any,
      footerStart: 100,
      footerLen: 64,
      footerSha256: 'a'.repeat(64),
      footerTrailerSha256: 'b'.repeat(64),
      fileSize: 1024,
      etag: `"e${i}"`,
    });
  }
  assert.equal(getCachedParquetFooter('https://evict.example.org/0.parquet', '"e0"', 1024), undefined);
  assert.ok(getCachedParquetFooter('https://evict.example.org/79.parquet', '"e79"', 1024));
});

test('DocSpecCatalogOwner handles null in `in`, null orderings, `ne` null semantics, naive vs UTC timestamps, and numeric bounds', { skip: !existsSync(DOCSPEC_BINARY) }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ddk-docspec-p1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(PYTHON_BIN, [
    '-c',
    `import datetime, decimal, os, sys
import pyarrow as pa, pyarrow.parquet as pq
tbl = pa.table({
    'row': ['0', '1', '2', '3'],
    'label': pa.array(['a', 'b', None, 'c'], pa.string()),
    'day': pa.array([datetime.date(2024, 1, 1), datetime.date(2024, 1, 2), None, datetime.date(2024, 1, 3)], pa.date32()),
    'ts_naive': pa.array([1_700_000_000_000_000, 1_700_000_001_000_000, None, 1_700_000_002_000_000], pa.timestamp('us')),
    'ts_utc': pa.array([1_700_000_000_000_000, 1_700_000_001_000_000, None, 1_700_000_002_000_000], pa.timestamp('us', 'UTC')),
    'amount': pa.array([decimal.Decimal('1.50'), decimal.Decimal('2.00'), None, decimal.Decimal('3.00')], pa.decimal128(10, 2)),
})
pq.write_table(tbl, os.path.join(sys.argv[1], 'data.parquet'))
`,
    dir,
  ]);
  const dataPath = join(dir, 'data.parquet');
  const dataBytes = readFileSync(dataPath);
  const catalog = JSON.parse(readFileSync(join(FIXTURE, 'catalog.ddk.json'), 'utf8'));
  const assembly = catalog.extensions['urn:ddk:catalog:assembly'];
  catalog.versions = [catalog.versions[0]];
  catalog.representations = [catalog.representations[0]];
  catalog.datasets = [catalog.datasets[0]];
  catalog.releases = [{ ...catalog.releases[0], members: [catalog.versions[0].id] }];
  catalog.selections = [{ ...catalog.selections[0], release: catalog.releases[0].id }];
  catalog.relationships = [];
  catalog.identities = [catalog.identities[0]];
  catalog.identities[0].dataset = catalog.datasets[0].alias;
  catalog.identities[0].fields = [{ path: [{ field: 'row' }], virtual: false }];
  const loc = pathToFileURL(dataPath).href;
  Object.assign(catalog.representations[0], { location: loc, mediaType: 'application/vnd.apache.parquet', byteSize: dataBytes.length, rowCount: 4 });
  Object.assign(catalog.versions[0].reference, { scheme: 'urn:ddk:version:local-file-sha256', value: { location: loc, sha256: sha256(dataBytes) } });
  assembly.datasetDefinitions[catalog.datasets[0].alias].properties = [
    { name: 'row', logicalType: 'string' },
    { name: 'label', logicalType: 'string' },
    { name: 'day', logicalType: 'date' },
    { name: 'ts_naive', logicalType: 'timestamp' },
    { name: 'ts_utc', logicalType: 'timestamp' },
    { name: 'amount', logicalType: 'number' },
  ];
  assembly.disclosedDefinitionPaths[catalog.datasets[0].alias] =
    ['row', 'label', 'day', 'ts_naive', 'ts_utc', 'amount'].map((field) => [{ field }]);

  const catJson = Buffer.from(JSON.stringify(catalog));
  const repJson = readFileSync(join(FIXTURE, 'catalog.report.json'));
  const lock = JSON.parse(readFileSync(join(FIXTURE, 'catalog.lock.json'), 'utf8'));
  for (const out of lock.extensions['urn:ddk:catalog:output-set']) {
    if (out.path === 'catalog.ddk.json') out.sha256 = sha256(catJson);
    if (out.path === 'catalog.report.json') out.sha256 = sha256(repJson);
  }
  const lockJson = Buffer.from(JSON.stringify(lock));
  const catDir = join(dir, 'cat');
  execFileSync('mkdir', ['-p', catDir]);
  await Promise.all([
    import('node:fs/promises').then((fs) => fs.writeFile(join(catDir, 'catalog.ddk.json'), catJson)),
    import('node:fs/promises').then((fs) => fs.writeFile(join(catDir, 'catalog.report.json'), repJson)),
    import('node:fs/promises').then((fs) => fs.writeFile(join(catDir, 'catalog.lock.json'), lockJson)),
  ]);

  const owner = await createDocSpecCatalogOwner({
    directory: catDir,
    lockSha256: sha256(lockJson),
    permittedRoots: [dir, catDir],
    docspecBinary: DOCSPEC_BINARY,
    docspecSha256: DOCSPEC_SHA256,
    enableQuery: false,
  });
  const store = new CatalogStore([{ id: 'local', mode: 'application', directory: catDir, lockSha256: sha256(lockJson) }], 'local');
  const snap = await store.snapshot('local');
  const access = new CatalogAccess(store, new Map([['local', owner]]));
  t.after(() => owner.close?.());
  const binding = {
    datasetId: catalog.datasets[0].id,
    versionId: catalog.versions[0].id,
    representationId: catalog.representations[0].id,
  };
  const read = (filters: any[]) => access.read({
    catalogId: 'local',
    catalogSha256: snap.identity.catalogSha256,
    ...binding,
    filters,
    limit: 10,
  });

  // `in` containing null works on strings, dates, timestamps, and decimals.
  assert.deepEqual((await read([{ column: 'label', op: 'in', value: ['a', null] }])).rows.map((r: any) => r.row), ['0', '2']);
  assert.deepEqual((await read([{ column: 'label', op: 'in', value: [null] }])).rows.map((r: any) => r.row), ['2']);
  assert.deepEqual((await read([{ column: 'day', op: 'in', value: ['2024-01-01', null] }])).rows.map((r: any) => r.row), ['0', '2']);
  assert.deepEqual((await read([{ column: 'amount', op: 'in', value: ['1.50', null] }])).rows.map((r: any) => r.row), ['0', '2']);

  // `ne` keeps NULL rows (matching remote & Python); ordering ops with null yield empty cleanly.
  assert.deepEqual((await read([{ column: 'label', op: 'ne', value: 'b' }])).rows.map((r: any) => r.row), ['0', '2', '3']);
  assert.deepEqual((await read([{ column: 'day', op: 'ne', value: '2024-01-02' }])).rows.map((r: any) => r.row), ['0', '2', '3']);
  assert.deepEqual((await read([{ column: 'amount', op: 'ne', value: '2.00' }])).rows.map((r: any) => r.row), ['0', '2', '3']);
  assert.deepEqual((await read([{ column: 'label', op: 'lt', value: null }])).rows, []);
  assert.deepEqual((await read([{ column: 'day', op: 'gte', value: null }])).rows, []);

  // Both naive (`isAdjustedToUTC=false` -> None) and UTC (`Some("UTC")`) timestamps filter properly.
  assert.deepEqual((await read([{ column: 'ts_naive', op: 'eq', value: '2023-11-14T22:13:20Z' }])).rows.map((r: any) => r.row), ['0']);
  assert.deepEqual((await read([{ column: 'ts_utc', op: 'eq', value: '2023-11-14T22:13:20Z' }])).rows.map((r: any) => r.row), ['0']);

  // Out-of-bounds Date32, Timestamp Int64, and Decimal256 ticks fail cleanly with 400 invalid_parameters.
  await assert.rejects(() => read([{ column: 'day', op: 'eq', value: { type: 'date', days: String(2 ** 32) } }]), (e: any) => e?.status === 400);
  await assert.rejects(() => read([{ column: 'ts_utc', op: 'eq', value: { type: 'timestamp', unit: 'us', value: '99999999999999999999999' } }]), (e: any) => e?.status === 400);
  await assert.rejects(() => read([{ column: 'ts_utc', op: 'gt', value: { type: 'timestamp', unit: 'ns', value: '99999999999999999999999' } }]), (e: any) => e?.status === 400);
  await assert.rejects(() => read([{ column: 'amount', op: 'eq', value: '9'.repeat(80) }]), (e: any) => e?.status === 400);
});
