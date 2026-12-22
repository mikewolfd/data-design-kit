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
import { CloudflareR2ObjectStore } from '../../src/server/cloudflare-platform';
import { DEFAULT_DOCSPEC_BINARY, DEFAULT_DOCSPEC_SHA256 } from '../../src/server/commerce-native';
import { createDocSpecCatalogOwner } from '../../src/server/docspec-owner';
import {
  clearParquetFooterCache,
  getCachedParquetFooter,
  parseFilterComparable,
  queryRemoteParquetShards,
  setCachedParquetFooter,
} from '../../src/server/hyparquet-shards';
import { datasetKeyIndexes, KEY_INDEX_EXT, queryRemoteRows } from '../../src/server/key-index';
import { chunkLayout, readRowsAt } from '../../src/server/parquet-positions';
import { walkPages } from '../../src/server/parquet-window';
import type { ObjectByteStorePort } from '../../src/server/ports';
import { ViewerError } from '../../src/server/shared';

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

test('DocSpecCatalogOwner handles null in `in`, null orderings, `ne` null semantics, naive vs UTC timestamps, and numeric bounds', { skip: !existsSync(DOCSPEC_BINARY) && 'The DocSpec program is not available.' }, async (t) => {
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

test('objectKeyForUrl requires bucket + publicBaseUrl, validates base/path, rejects //, and preserves percent encoding', async () => {
  const dummyBucket = { head: async () => null, get: async () => null };
  const httpOnly = new CloudflareR2ObjectStore({ publicBaseUrl: 'https://cdn.example.org/pub' });
  assert.equal(httpOnly.objectKeyForUrl('https://cdn.example.org/pub/idx/by-id.parquet'), undefined);

  const noBase = new CloudflareR2ObjectStore({ bucket: dummyBucket });
  assert.equal(noBase.objectKeyForUrl('https://cdn.example.org/pub/idx/by-id.parquet'), undefined);

  for (const badBase of ['https://cdn.example.org/pub?v=1', 'https://cdn.example.org/pub#frag']) {
    const storeBadBase = new CloudflareR2ObjectStore({ bucket: dummyBucket, publicBaseUrl: badBase });
    assert.equal(storeBadBase.objectKeyForUrl('https://cdn.example.org/pub/idx.parquet'), undefined);
  }

  const r2 = new CloudflareR2ObjectStore({ bucket: dummyBucket, publicBaseUrl: 'https://cdn.example.org/pub' });
  assert.equal(r2.objectKeyForUrl('https://cdn.example.org/pub-other/idx.parquet'), undefined);
  assert.equal(r2.objectKeyForUrl('https://cdn.example.org/pub//idx.parquet'), undefined);
  assert.equal(r2.objectKeyForUrl('https://cdn.example.org/pub/a//idx.parquet'), undefined);
  assert.equal(r2.objectKeyForUrl('https://cdn.example.org/pub/%2e%2e/secret.parquet'), undefined);
  assert.equal(r2.objectKeyForUrl('https://cdn.example.org/pub/idx.parquet?q=1'), undefined);
  assert.equal(r2.objectKeyForUrl('https://cdn.example.org/pub/idx.parquet#h'), undefined);
  assert.equal(
    r2.objectKeyForUrl('https://cdn.example.org/pub/dir/my%20file%23v1%3Fk=1.parquet'),
    'dir/my%20file%23v1%3Fk=1.parquet',
  );

  // HTTP fallback preserves %20 without double-encoding and escapes # / ? cleanly.
  const seenUrls: string[] = [];
  const httpEnc = new CloudflareR2ObjectStore({
    publicBaseUrl: 'https://cdn.example.org/pub',
    fetchImpl: async (input) => {
      seenUrls.push(String(input));
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { etag: '"e1"', 'content-length': '3' } });
    },
  });
  await httpEnc.head('dir/a%20b');
  await httpEnc.getBytes('dir/a#1?k=2');
  assert.deepEqual(seenUrls, [
    'https://cdn.example.org/pub/dir/a%20b',
    'https://cdn.example.org/pub/dir/a%231%3Fk=2',
  ]);
});

test('warm parquetFooterCache preserves If-Match on HTTP and ObjectStore, and re-verifies on unpinned pin mismatch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ddk-warm-ifmatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(PYTHON_BIN, [
    '-c',
    `import os, sys
import pyarrow as pa, pyarrow.parquet as pq
out = sys.argv[1]
pq.write_table(pa.table({'id': ['a', 'b'], 'v': [1, 2]}), os.path.join(out, 'a.parquet'))
pq.write_table(pa.table({'id': ['x', 'y'], 'v': [3, 4]}), os.path.join(out, 'b.parquet'))
pq.write_table(pa.table({'id': ['p', 'q'], 'pad': ['z' * 80000, 'w' * 80000]}), os.path.join(out, 'big_a.parquet'))
pq.write_table(pa.table({'id': ['p', 'r'], 'pad': ['u' * 80000, 'v' * 80000]}), os.path.join(out, 'big_b.parquet'))
`,
    dir,
  ]);
  const a = readFileSync(join(dir, 'a.parquet'));
  const b = readFileSync(join(dir, 'b.parquet'));
  const bigA = readFileSync(join(dir, 'big_a.parquet'));
  const bigB = readFileSync(join(dir, 'big_b.parquet'));

  // 1. Warm ObjectStoreRangeSession must still send ifMatch from cached ETag on data reads.
  clearParquetFooterCache();
  const seenR2IfMatch: Array<string | undefined> = [];
  let headCount = 0;
  const r2Store: ObjectByteStorePort = {
    head: async () => {
      headCount++;
      return { etag: '"r2-v1"', size: bigA.length };
    },
    getBytes: async (_key, opts) => {
      seenR2IfMatch.push(opts?.ifMatch);
      const start = opts?.offset ?? 0;
      const len = opts?.length ?? bigA.length - start;
      return bigA.subarray(start, start + len);
    },
  };
  await queryRemoteParquetShards({
    shards: [{ url: 'r2://big_a', objectKey: 'big_a', byteSize: bigA.length }],
    objectStore: r2Store,
    columns: ['id'],
    limit: 2,
    deadline: Date.now() + 5_000,
  });
  const warmGetStart = seenR2IfMatch.length;
  await queryRemoteParquetShards({
    shards: [{ url: 'r2://big_a', objectKey: 'big_a', byteSize: bigA.length }],
    objectStore: r2Store,
    columns: ['id'],
    limit: 2,
    deadline: Date.now() + 5_000,
  });
  assert.equal(headCount, 1);
  assert.ok(seenR2IfMatch.length > warmGetStart);
  assert.ok(seenR2IfMatch.slice(warmGetStart).every((v) => v === '"r2-v1"'));

  // 2. Warm strongEtag HttpRangeSession (e.g. liveExternal/key-index) must send If-Match from cached ETag on data reads,
  // while ordinary pinned HTTP reads without strongEtag do not send If-Match.
  clearParquetFooterCache();
  const seenHttpIfMatch: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL, init: RequestInit = {}) => {
    const h = new Headers(init.headers);
    if (init.method === 'HEAD') return new Response(null, { headers: { etag: '"http-v1"', 'content-length': String(bigA.length) } });
    seenHttpIfMatch.push(h.get('if-match'));
    const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(h.get('range')!)!.map(Number);
    return new Response(bigA.subarray(s, e! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"http-v1"', 'content-range': `bytes ${s}-${e}/${bigA.length}` },
    });
  });
  await queryRemoteParquetShards({
    shards: [{ url: 'https://warm.example.org/big.parquet', byteSize: bigA.length, strongEtag: true }],
    columns: ['id'],
    limit: 2,
    deadline: Date.now() + 5_000,
  });
  const httpWarmStart = seenHttpIfMatch.length;
  await queryRemoteParquetShards({
    shards: [{ url: 'https://warm.example.org/big.parquet', byteSize: bigA.length, strongEtag: true }],
    columns: ['id'],
    limit: 2,
    deadline: Date.now() + 5_000,
  });
  assert.ok(seenHttpIfMatch.length > httpWarmStart);
  assert.ok(seenHttpIfMatch.slice(httpWarmStart).every((v) => v === '"http-v1"'));

  // 3. Unpinned (!shard.etag) warm cache hit whose sha256/footerSha256 differs re-verifies against origin instead of poisoning.
  clearParquetFooterCache();
  let currentBuf = a;
  let currentEtag = '"ea"';
  t.mock.method(globalThis, 'fetch', async (_url: string | URL, init: RequestInit = {}) => {
    const h = new Headers(init.headers);
    if (init.method === 'HEAD') return new Response(null, { headers: { etag: currentEtag, 'content-length': String(currentBuf.length) } });
    const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(h.get('range')!)!.map(Number);
    return new Response(currentBuf.subarray(s, e! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: currentEtag, 'content-range': `bytes ${s}-${e}/${currentBuf.length}` },
    });
  });
  const r1 = await queryRemoteParquetShards({
    shards: [{ url: 'https://poison.example.org/small.parquet', sha256: sha256(a), byteSize: a.length }],
    limit: 5,
    deadline: Date.now() + 5_000,
  });
  assert.deepEqual(r1.rows.map((r) => r.id), ['a', 'b']);

  // Server now serves B (same byteSize), caller pins B's sha256 without etag. Must recover instead of crashing on cached A!
  assert.equal(a.length, b.length);
  currentBuf = b;
  currentEtag = '"eb"';
  const r2 = await queryRemoteParquetShards({
    shards: [{ url: 'https://poison.example.org/small.parquet', sha256: sha256(b), byteSize: b.length }],
    limit: 5,
    deadline: Date.now() + 5_000,
  });
  assert.deepEqual(r2.rows.map((r) => r.id), ['x', 'y']);

  // Same check for > 64 KiB shard pinned by footerSha256 (cached bigA poisoned, origin now serves bigB with matching footerSha256).
  clearParquetFooterCache();
  const footerSha = (buf: Buffer) => {
    const flen = buf.readUInt32LE(buf.length - 8);
    return sha256(buf.subarray(buf.length - 8 - flen, buf.length - 8));
  };
  let bigBuf = bigA;
  let bigTag = '"ba"';
  t.mock.method(globalThis, 'fetch', async (_url: string | URL, init: RequestInit = {}) => {
    const h = new Headers(init.headers);
    if (init.method === 'HEAD') return new Response(null, { headers: { etag: bigTag, 'content-length': String(bigBuf.length) } });
    const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(h.get('range')!)!.map(Number);
    return new Response(bigBuf.subarray(s, e! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: bigTag, 'content-range': `bytes ${s}-${e}/${bigBuf.length}` },
    });
  });
  await queryRemoteParquetShards({
    shards: [{ url: 'https://poison.example.org/big.parquet', byteSize: bigA.length, footerSha256: footerSha(bigA) }],
    columns: ['id'],
    limit: 5,
    deadline: Date.now() + 5_000,
  });
  bigBuf = bigB;
  bigTag = '"bb"';
  const rBig = await queryRemoteParquetShards({
    shards: [{ url: 'https://poison.example.org/big.parquet', byteSize: bigB.length, footerSha256: footerSha(bigB) }],
    columns: ['id'],
    limit: 5,
    deadline: Date.now() + 5_000,
  });
  assert.deepEqual(rBig.rows.map((r) => r.id), ['p', 'r']);
});

test('key-index requires ddk.key_index.v1 and footerSha256 above 64 KiB, isolates duplicates, and rejects legacy fallback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ddk-p0-keyidx-seal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(PYTHON_BIN, [
    '-c',
    `import hashlib, json, os, sys
import pyarrow as pa, pyarrow.parquet as pq
out = sys.argv[1]
tbl = pa.table({'id': [f'k{i:04d}' for i in range(400)], 'v': [f'val-{i}' for i in range(400)]})
data_path = os.path.join(out, 'data.parquet')
pq.write_table(tbl, data_path)
raw = open(data_path, 'rb').read()
members = [{'sha256': hashlib.sha256(raw).hexdigest(), 'rows': 400, 'byteSize': len(raw)}]
legacy_members = [{'sha256': 'sha256:' + hashlib.sha256(raw).hexdigest(), 'rows': 400, 'byteSize': len(raw)}]

# Large > 64 KiB key index (low row_group_size=1 makes file + footer > 64 KiB).
idx_tbl = pa.table({'id': pa.array([f'k{i:04d}' for i in range(400)], pa.string()), '__row_pos': pa.array(list(range(400)), pa.int64())})
ddk_facts = json.dumps({'version': 1, 'columns': ['id'], 'rows': 400, 'members': members})
legacy_facts = json.dumps({'version': 1, 'table': 'd', 'identity': ['id'], 'rows': 400, 'members': legacy_members})
pq.write_table(idx_tbl.replace_schema_metadata({'ddk.key_index.v1': ddk_facts}), os.path.join(out, 'ddk_large.parquet'), row_group_size=1)
pq.write_table(idx_tbl.replace_schema_metadata({'spicy_regs.key_index.v1': legacy_facts}), os.path.join(out, 'legacy_large.parquet'), row_group_size=1)
# Both metadata keys present where ddk.key_index.v1 has malformed/empty JSON, plus valid legacy: must NOT fall back to legacy!
pq.write_table(idx_tbl.replace_schema_metadata({'ddk.key_index.v1': '{}', 'spicy_regs.key_index.v1': legacy_facts}), os.path.join(out, 'mixed_bad_ddk.parquet'))
`,
    dir,
  ]);
  const data = readFileSync(join(dir, 'data.parquet'));
  const ddkLarge = readFileSync(join(dir, 'ddk_large.parquet'));
  const legacyLarge = readFileSync(join(dir, 'legacy_large.parquet'));
  const mixedBadDdk = readFileSync(join(dir, 'mixed_bad_ddk.parquet'));
  assert.ok(ddkLarge.length > 65536 && legacyLarge.length > 65536);
  const byName = new Map([
    ['data.parquet', data],
    ['ddk_large.parquet', ddkLarge],
    ['legacy_large.parquet', legacyLarge],
    ['mixed_bad_ddk.parquet', mixedBadDdk],
  ]);
  const fetched: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    fetched.push(name);
    const buf = byName.get(name)!;
    if (init.method === 'HEAD') return new Response(null, { headers: { etag: '"v1"', 'content-length': String(buf.length) } });
    const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range')!)!.map(Number);
    return new Response(buf.subarray(s, e! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${s}-${e}/${buf.length}` },
    });
  });

  const shards = [{ url: 'https://seal.example.org/data.parquet', sha256: sha256(data), byteSize: data.length, rowCount: 400 }];
  t.mock.method(console, 'warn', () => {});

  // 1. Unsealed > 64 KiB ddk.key_index.v1 index without footerSha256 fails closed pre-fetch and falls back to scan cleanly.
  clearParquetFooterCache();
  fetched.length = 0;
  const unsealedDdk = await queryRemoteRows({
    shards,
    keyIndexes: [{ dataset: 'd', columns: ['id'], url: 'https://seal.example.org/ddk_large.parquet', sha256: sha256(ddkLarge), byteSize: ddkLarge.length, rows: 400 }],
    filters: [{ column: 'id', op: 'eq', value: 'k0042' }],
    limit: 5,
    timeoutMs: 3_000,
  });
  assert.equal(fetched.includes('ddk_large.parquet'), false);
  assert.equal(unsealedDdk.telemetry.accessPath, 'scan');
  assert.equal(unsealedDdk.telemetry.keyIndex!.rangeRequests, 0);
  assert.match(unsealedDdk.telemetry.keyIndex!.notUsed!, /footerSha256/);
  assert.equal(unsealedDdk.rows.length, 1);

  // 2. Sealed > 64 KiB ddk.key_index.v1 index WITH footerSha256 uses key-index.
  clearParquetFooterCache();
  const flen = ddkLarge.readUInt32LE(ddkLarge.length - 8);
  const ddkFooterSha = sha256(ddkLarge.subarray(ddkLarge.length - 8 - flen, ddkLarge.length - 8));
  const sealedDdk = await queryRemoteRows({
    shards,
    keyIndexes: [{ dataset: 'd', columns: ['id'], url: 'https://seal.example.org/ddk_large.parquet', sha256: sha256(ddkLarge), footerSha256: ddkFooterSha, byteSize: ddkLarge.length, rows: 400 }],
    filters: [{ column: 'id', op: 'eq', value: 'k0042' }],
    limit: 5,
    timeoutMs: 3_000,
  });
  assert.equal(sealedDdk.telemetry.accessPath, 'key-index');
  assert.equal(sealedDdk.rows[0]!.id, 'k0042');

  // 3. Sealed > 64 KiB legacy spicy_regs.key_index.v1 is rejected by footer inspection and falls back to scan cleanly.
  clearParquetFooterCache();
  const legacyFlen = legacyLarge.readUInt32LE(legacyLarge.length - 8);
  const legacyFooterSha = sha256(legacyLarge.subarray(legacyLarge.length - 8 - legacyFlen, legacyLarge.length - 8));
  const legacyRes = await queryRemoteRows({
    shards,
    keyIndexes: [{ dataset: 'd', columns: ['id'], url: 'https://seal.example.org/legacy_large.parquet', sha256: sha256(legacyLarge), footerSha256: legacyFooterSha, byteSize: legacyLarge.length, rows: 400 }],
    filters: [{ column: 'id', op: 'eq', value: 'k0042' }],
    limit: 5,
    timeoutMs: 3_000,
  });
  assert.equal(legacyRes.telemetry.accessPath, 'scan');
  assert.match(legacyRes.telemetry.keyIndex!.notUsed!, /other files/);
  assert.equal(legacyRes.rows.length, 1);

  // 4. Invalid/empty ddk.key_index.v1 present alongside valid spicy_regs.key_index.v1 must NOT fall back to legacy!
  clearParquetFooterCache();
  const mixedRes = await queryRemoteRows({
    shards,
    keyIndexes: [{ dataset: 'd', columns: ['id'], url: 'https://seal.example.org/mixed_bad_ddk.parquet', sha256: sha256(mixedBadDdk), byteSize: mixedBadDdk.length, rows: 400 }],
    filters: [{ column: 'id', op: 'eq', value: 'k0042' }],
    limit: 5,
    timeoutMs: 3_000,
  });
  assert.equal(mixedRes.telemetry.accessPath, 'scan');
  assert.match(mixedRes.telemetry.keyIndex!.notUsed!, /other files/);

  // 5. Negative shard rowCount refuses key-index and datasetKeyIndexes rejects weak/padded etags.
  const negRowRes = await queryRemoteRows({
    shards: [{ ...shards[0]!, rowCount: -1 }],
    keyIndexes: [{ dataset: 'd', columns: ['id'], url: 'https://seal.example.org/ddk_large.parquet', sha256: sha256(ddkLarge), footerSha256: ddkFooterSha, byteSize: ddkLarge.length, rows: 400 }],
    filters: [{ column: 'id', op: 'eq', value: 'k0042' }],
    limit: 5,
    timeoutMs: 3_000,
  });
  assert.equal(negRowRes.telemetry.accessPath, 'scan');
  const parsedIdx = datasetKeyIndexes({
    datasets: [{ id: 'd1', alias: 'obs' }],
    extensions: {
      [KEY_INDEX_EXT]: {
        schemaVersion: 1,
        indexes: [
          { dataset: 'obs', columns: ['id'], url: 'https://x/a', sha256: 'a'.repeat(64), byteSize: 100, rows: 10, etag: 'W/"weak"' },
          { dataset: 'obs', columns: ['id'], url: 'https://x/b', sha256: 'a'.repeat(64), byteSize: 100, rows: 10, etag: ' "padded" ' },
          { dataset: 'obs', columns: ['id'], url: 'https://x/c', sha256: 'a'.repeat(64), byteSize: 100, rows: 10, etag: '"strong"' },
        ],
      },
    },
  } as any, 'd1');
  assert.equal(parsedIdx.length, 1);
  assert.equal(parsedIdx[0]!.url, 'https://x/c');
});

test('non-abortable hanging R2 bucket promises abort cleanly at deadline without unhandledRejection and temporal parity holds', async () => {
  const unhandled: unknown[] = [];
  const capture = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', capture);
  try {
    // 1. Hanging bucket.head() and late-rejecting bucket.head() never leak DOMException or unhandledRejection.
    const hangingHeadBucket = {
      head: () => new Promise<any>((_resolve, reject) => setTimeout(() => reject(new Error('late head error')), 80)),
      get: async () => null,
    };
    const r2HeadStore = new CloudflareR2ObjectStore({ bucket: hangingHeadBucket });
    const headTimeout = await queryRemoteParquetShards({
      shards: [{ url: 'r2://hang_head', objectKey: 'hang_head' }],
      objectStore: r2HeadStore,
      limit: 1,
      deadline: Date.now() + 50,
    });
    assert.deepEqual([headTimeout.outcome, headTimeout.errorCode], ['interrupted', 'read_interrupted']);

    // 2. Hanging bucket.get() and hanging obj.arrayBuffer() with late rejection.
    const hangingGetBucket = {
      head: async () => ({ etag: '"v1"', size: 1024 }),
      get: () => new Promise<any>((_resolve, reject) => setTimeout(() => reject(new Error('late get error')), 80)),
    };
    const getTimeout = await queryRemoteParquetShards({
      shards: [{ url: 'r2://hang_get', objectKey: 'hang_get', byteSize: 1024 }],
      objectStore: new CloudflareR2ObjectStore({ bucket: hangingGetBucket }),
      limit: 1,
      deadline: Date.now() + 50,
    });
    assert.deepEqual([getTimeout.outcome, getTimeout.errorCode], ['interrupted', 'read_interrupted']);

    const hangingBodyBucket = {
      head: async () => ({ etag: '"v1"', size: 1024 }),
      get: async () => ({
        etag: '"v1"',
        size: 1024,
        arrayBuffer: () => new Promise<ArrayBuffer>((_resolve, reject) => setTimeout(() => reject(new Error('late ab error')), 80)),
      }),
    };
    const abTimeout = await queryRemoteParquetShards({
      shards: [{ url: 'r2://hang_ab', objectKey: 'hang_ab', byteSize: 1024 }],
      objectStore: new CloudflareR2ObjectStore({ bucket: hangingBodyBucket }),
      limit: 1,
      deadline: Date.now() + 50,
    });
    assert.deepEqual([abTimeout.outcome, abTimeout.errorCode], ['interrupted', 'read_interrupted']);

    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', capture);
  }

  // 3. Temporal parity: offsetless tight [Zone] and non-ISO Date.parse strings are strictly rejected.
  assert.equal(timestampTick('2026-03-09T17:00:00[America/New_York]', 'ms'), undefined);
  assert.ok(timestampTick('2026-03-09T17:00:00 [America/New_York]', 's'));
  assert.ok(timestampTick('2026-03-09T17:00:00-04:00[America/New_York]', 's'));
  const tsNode = {
    element: { name: 't', logical_type: { type: 'TIMESTAMP', isAdjustedToUTC: true, unit: 'MICROS' } },
    children: [],
  } as unknown as SchemaTree;
  for (const bad of ['2024/02/30', '2024-2-30', 'Feb 30, 2024', 'Tue, 30 Feb 2024 22:13:20 GMT', '2026-03-09T17:00:00[America/New_York]']) {
    assert.throws(() => parseFilterComparable(tsNode, bad), /Invalid timestamp filter/);
  }
  assert.equal(parseFilterComparable(tsNode, 'Tue, 14 Nov 2023 22:13:20 GMT'), 1700000000000000n);
});

test('readRowsAt handles empty offset index cleanly, cancels sibling fetches on wave failure, and key-index includes reading telemetry on abort', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ddk-p2-positions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(PYTHON_BIN, [
    '-c',
    `import hashlib, json, os, random, sys
import pyarrow as pa, pyarrow.parquet as pq
out, rng = sys.argv[1], random.Random(9)
for i in range(3):
    pq.write_table(pa.table({'id': ['k1', 'k2'], 'pad': [rng.randbytes(600_000).hex(), 'v']}), os.path.join(out, f's{i}.parquet'), write_page_index=True)
t_idx = pa.table({'id': pa.array(['k1'], pa.string()), '__row_pos': pa.array([0], pa.int64())})
raw0 = open(os.path.join(out, 's0.parquet'), 'rb').read()
raw1 = open(os.path.join(out, 's1.parquet'), 'rb').read()
facts = {'version': 1, 'columns': ['id'], 'rows': 2, 'members': [{'sha256': hashlib.sha256(raw0).hexdigest(), 'rows': 2, 'byteSize': len(raw0)}]}
pq.write_table(t_idx.replace_schema_metadata({'ddk.key_index.v1': json.dumps(facts)}), os.path.join(out, 'idx.parquet'))
t_idx2 = pa.table({'id': pa.array(['k1', 'k1', 'k2', 'k2'], pa.string()), '__row_pos': pa.array([0, 2, 1, 3], pa.int64())})
facts2 = {'version': 1, 'columns': ['id'], 'rows': 4, 'members': [
    {'sha256': hashlib.sha256(raw0).hexdigest(), 'rows': 2, 'byteSize': len(raw0)},
    {'sha256': hashlib.sha256(raw1).hexdigest(), 'rows': 2, 'byteSize': len(raw1)},
]}
pq.write_table(t_idx2.replace_schema_metadata({'ddk.key_index.v1': json.dumps(facts2)}), os.path.join(out, 'idx2.parquet'))
`,
    dir,
  ]);
  const s0 = readFileSync(join(dir, 's0.parquet'));
  const s1 = readFileSync(join(dir, 's1.parquet'));
  const s2 = readFileSync(join(dir, 's2.parquet'));
  const idx = readFileSync(join(dir, 'idx.parquet'));
  const idx2 = readFileSync(join(dir, 'idx2.parquet'));
  const idxMeta = parquetMetadata(new Uint8Array(idx).buffer);

  // 1. Concurrent sibling open failure aborts other still-pending sibling fetches immediately.
  clearParquetFooterCache();
  let siblingAborted = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    if (name === 's1.parquet') return new Response(null, { status: 404 });
    if (name === 's2.parquet') {
      return await new Promise<Response>((_, reject) => {
        init.signal!.addEventListener('abort', () => {
          siblingAborted = true;
          reject(init.signal!.reason);
        });
      });
    }
    const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range')!)!.map(Number);
    return new Response(s0.subarray(s, e! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${s}-${e}/${s0.length}` },
    });
  });
  const waveRes = await readRowsAt({
    shards: [s0, s1, s2].map((b, i) => ({ url: `https://sib.example.org/s${i}.parquet`, sha256: sha256(b), byteSize: b.length, rowCount: 2 })),
    positions: [0, 2, 4],
    answered: [],
    keySchema: idxMeta.schema,
    limit: 5,
    deadline: Date.now() + 2_000,
    pageUntil: Date.now() + 2_000,
  });
  assert.ok(waveRes && waveRes.outcome === 'incomplete');
  assert.equal(siblingAborted, true);

  // 2. Empty offset_index returns remote_incomplete rather than crashing with TypeError.
  clearParquetFooterCache();
  const s0Meta = parquetMetadata(new Uint8Array(s0).buffer);
  const oiOff = Number(s0Meta.row_groups[0]!.columns[1]!.offset_index_offset);
  const s0EmptyOi = Buffer.from(s0);
  // Patch offset_index bytes directly in s0 copy with empty Thrift OffsetIndex (field 1 empty list + stop).
  s0EmptyOi.set([0x19, 0x09, 0x00], oiOff);
  t.mock.method(globalThis, 'fetch', async (_input: string | URL, init: RequestInit = {}) => {
    const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range')!)!.map(Number);
    return new Response(s0EmptyOi.subarray(s, e! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${s}-${e}/${s0EmptyOi.length}` },
    });
  });
  const emptyOiRes = await readRowsAt({
    shards: [{ url: 'https://oi.example.org/s0.parquet', sha256: sha256(s0EmptyOi), byteSize: s0EmptyOi.length, rowCount: 2 }],
    positions: [0],
    answered: [],
    keySchema: idxMeta.schema,
    limit: 5,
    deadline: Date.now() + 2_000,
    pageUntil: Date.now() + 2_000,
  });
  assert.ok(emptyOiRes);
  assert.equal(emptyOiRes.outcome, 'incomplete');
  assert.equal(emptyOiRes.errorCode, 'remote_incomplete');

  // 3. Caller abort during readRowsAt (after locate + at least one shard read) includes reading telemetry counts.
  clearParquetFooterCache();
  const abortCtrl = new AbortController();
  let s1Triggered = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    const buf = name === 'idx2.parquet' ? idx2 : name === 's1.parquet' ? s1 : s0;
    if (name === 's1.parquet') {
      s1Triggered = true;
      abortCtrl.abort(new ViewerError('read_interrupted', 'caller gone', 408));
    }
    init.signal?.throwIfAborted();
    const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range')!)!.map(Number);
    return new Response(buf.subarray(s, e! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${s}-${e}/${buf.length}` },
    });
  });
  const abortRes = await queryRemoteRows({
    shards: [
      { url: 'https://ab.example.org/s0.parquet', sha256: sha256(s0), byteSize: s0.length, rowCount: 2 },
      { url: 'https://ab.example.org/s1.parquet', sha256: sha256(s1), byteSize: s1.length, rowCount: 2 },
    ],
    keyIndexes: [{ dataset: 'd', columns: ['id'], url: 'https://ab.example.org/idx2.parquet', sha256: sha256(idx2), byteSize: idx2.length, rows: 4 }],
    filters: [{ column: 'id', op: 'eq', value: 'k1' }],
    limit: 5,
    timeoutMs: 2_000,
    signal: abortCtrl.signal,
  });
  assert.equal(s1Triggered, true);
  assert.equal(abortRes.outcome, 'interrupted');
  assert.equal(abortRes.telemetry.keyIndex?.notUsed, undefined);
  // At least 1 request for idx2 plus >= 1 request during readRowsAt on s0.parquet.
  assert.ok(abortRes.telemetry.rangeRequests >= 2, `got rangeRequests=${abortRes.telemetry.rangeRequests}`);
});
