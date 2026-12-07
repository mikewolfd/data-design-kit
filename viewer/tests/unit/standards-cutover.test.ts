import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  bindRowActionParameters,
  matchesWhenDiscriminator,
  RowActionContext,
  RowActionDefinition,
  RowActionError,
} from '../../src/domain/row-actions';
import type { Catalog, CatalogRelationship } from '../../src/domain/types';
import { publisherMetadata, PUBLISHER_DISCOVERY } from '../../src/features/publisher-metadata';
import { resolveRowAction } from '../../src/features/publisher-metadata/row-actions';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { CatalogAccess, type OwnerSql } from '../../src/server/access';
import { CatalogStore, sha256, ViewerError } from '../../src/server/catalog-store';
import { commerceRegistration } from '../../src/server/commerce-native';
import {
  createDocSpecCatalogOwner,
  decodeArrowIpcQueryResult,
  decodeArrowIpcRows,
  DEFAULT_DOCSPEC_BINARY,
  DEFAULT_DOCSPEC_SHA256,
  MAX_LOCAL_SQL_INPUT_BYTES,
  readLocalParquetFooterSha256,
} from '../../src/server/docspec-owner';
import { fixturePins } from '../../src/server/fixture-pins';
import {
  clearParquetFooterCache,
  queryRemoteParquetShards,
  validateRemoteParquetUrl,
} from '../../src/server/hyparquet-shards';

const VIEWER_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function resolvePyarrowPython(): string {
  const candidates = [
    process.env.DDK_TEST_PYTHON,
    process.env.VIRTUAL_ENV ? join(process.env.VIRTUAL_ENV, 'bin', 'python') : undefined,
    resolve(VIEWER_ROOT, '../.venv/bin/python'),
    'python3',
    '/usr/bin/python3',
  ].filter((v): v is string => Boolean(v));
  for (const cand of candidates) {
    try {
      execFileSync(cand, ['-c', 'import pyarrow, pyarrow.parquet, pyarrow.ipc'], { stdio: 'ignore' });
      return cand;
    } catch {}
  }
  throw new Error('A Python interpreter with pyarrow installed is required.');
}

function startConfigurableRangeServer(
  bytes: Buffer,
  opts: {
    etag?: string;
    mutateEtagAfterRequests?: number;
    redirectTo?: string;
  } = {},
) {
  let requests = 0;
  const seenIfMatch: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    requests += 1;
    if (opts.redirectTo) {
      res.statusCode = 302;
      res.setHeader('Location', opts.redirectTo);
      res.end();
      return;
    }
    const currentEtag =
      opts.etag && opts.mutateEtagAfterRequests && requests > opts.mutateEtagAfterRequests
        ? '"mutated-etag-v2"'
        : opts.etag;
    const ifMatch = typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : undefined;
    seenIfMatch.push(ifMatch);

    if (ifMatch && currentEtag && ifMatch !== currentEtag) {
      res.statusCode = 412;
      res.end('Precondition Failed');
      return;
    }
    if (currentEtag) {
      res.setHeader('ETag', currentEtag);
    }
    res.setHeader('Accept-Ranges', 'bytes');

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!m) {
        res.statusCode = 416;
        res.end();
        return;
      }
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), bytes.length - 1);
      if (start >= bytes.length || start > end) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${bytes.length}`);
        res.end();
        return;
      }
      const chunk = bytes.subarray(start, end + 1);
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
      res.setHeader('Content-Length', String(chunk.length));
      res.end(chunk);
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Length', String(bytes.length));
    res.end(bytes);
  });

  return {
    async listen(): Promise<string> {
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      const addr = server.address() as { port: number };
      return `http://127.0.0.1:${addr.port}/shard.parquet`;
    },
    getSeenIfMatch: () => seenIfMatch,
    async close(): Promise<void> {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

test('deleted hand-rolled remote-parquet.ts and local-sql.ts are absent', () => {
  assert.equal(existsSync(resolve(VIEWER_ROOT, 'src/server/remote-parquet.ts')), false);
  assert.equal(existsSync(resolve(VIEWER_ROOT, 'src/server/local-sql.ts')), false);
  assert.equal(existsSync(resolve(VIEWER_ROOT, 'src/server/hyparquet-shards.ts')), true);
});

test('hyparquet-shards reads nested LIST/STRUCT/MAP columns and ZSTD/LZ4_RAW/DELTA_* Parquet without HTTP 422', async () => {
  const pythonBin = resolvePyarrowPython();
  const root = await mkdtemp(join(tmpdir(), 'ddk-hyparquet-nested-'));
  const zstdDeltaPath = join(root, 'zstd-delta.parquet');
  const lz4Path = join(root, 'lz4.parquet');

  execFileSync(
    pythonBin,
    [
      '-c',
      `
import sys, datetime
from decimal import Decimal
import pyarrow as pa, pyarrow.parquet as pq

zstd_path, lz4_path = sys.argv[1], sys.argv[2]

schema = pa.schema([
    pa.field("id", pa.int64()),
    pa.field("code", pa.string()),
    pa.field("amount", pa.decimal128(22, 4)),
    pa.field("neg_zero", pa.float64()),
    pa.field("tags", pa.list_(pa.string())),
    pa.field("detail", pa.struct([
        pa.field("label", pa.string()),
        pa.field("$number", pa.int64()),
    ])),
    pa.field("attrs", pa.map_(pa.string(), pa.int64())),
    pa.field("event_date", pa.date32()),
])

t1 = pa.table({
    "id": pa.array([9007199254740993, 10], type=pa.int64()),
    "code": pa.array(["DELTA-ALPHA", "DELTA-BETA"], type=pa.string()),
    "amount": pa.array([Decimal("1234567890123456.7891"), Decimal("-42.5000")], type=pa.decimal128(22, 4)),
    "neg_zero": pa.array([-0.0, 1.5], type=pa.float64()),
    "tags": pa.array([["hearing", "markup"], []], type=pa.list_(pa.string())),
    "detail": pa.array([
        {"label": "primary", "$number": 9007199254740995},
        {"label": "secondary", "$number": 7},
    ], type=schema.field("detail").type),
    "attrs": pa.array([
        [("pages", 12), ("exhibits", 9007199254740999)],
        [("pages", 1)],
    ], type=pa.map_(pa.string(), pa.int64())),
    "event_date": pa.array([datetime.date(2026, 11, 22), datetime.date(2026, 11, 23)], type=pa.date32()),
}, schema=schema)

pq.write_table(
    t1,
    zstd_path,
    compression="zstd",
    use_dictionary=False,
    column_encoding={"id": "DELTA_BINARY_PACKED", "code": "DELTA_BYTE_ARRAY"},
)

t2 = pa.table({
    "id": pa.array([5], type=pa.int64()),
    "code": pa.array(["LZ4-GAMMA"], type=pa.string()),
    "amount": pa.array([Decimal("0.0001")], type=pa.decimal128(22, 4)),
    "neg_zero": pa.array([2.25], type=pa.float64()),
    "tags": pa.array([["floor"]], type=pa.list_(pa.string())),
    "detail": pa.array([{"label": "lz4", "$number": 3}], type=schema.field("detail").type),
    "attrs": pa.array([[("pages", 4)]], type=pa.map_(pa.string(), pa.int64())),
    "event_date": pa.array([datetime.date(2026, 11, 20)], type=pa.date32()),
}, schema=schema)

pq.write_table(t2, lz4_path, compression="lz4", use_dictionary=True)
`,
      zstdDeltaPath,
      lz4Path,
    ],
    { stdio: 'pipe' },
  );

  const zstdBytes = readFileSync(zstdDeltaPath);
  const lz4Bytes = readFileSync(lz4Path);
  const footerInfo = await readLocalParquetFooterSha256(zstdDeltaPath);
  const lz4FooterInfo = await readLocalParquetFooterSha256(lz4Path);

  const srv1 = startConfigurableRangeServer(zstdBytes, { etag: '"v1-zstd"' });
  const srv2 = startConfigurableRangeServer(lz4Bytes, { etag: '"v1-lz4"' });
  const url1 = await srv1.listen();
  const url2 = await srv2.listen();

  try {
    clearParquetFooterCache();
    // Verify both pure footer digest ([len - 8 - footerLen .. len - 8]) AND footer+trailer digest ([len - 8 - footerLen .. len])
    const out = await queryRemoteParquetShards({
      shards: [
        {
          url: url1,
          byteSize: zstdBytes.length,
          footerSha256: footerInfo.footerSha256,
          etag: '"v1-zstd"',
        },
        {
          url: url2,
          byteSize: lz4Bytes.length,
          footerSha256: lz4FooterInfo.footerTrailerSha256,
          etag: '"v1-lz4"',
        },
      ],
      sort: [{ column: 'id', direction: 'asc' }],
      limit: 10,
      deadline: Date.now() + 10_000,
      allowInsecureHttp: true,
    });

    assert.equal(out.outcome, 'complete');
    assert.equal(out.rows.length, 3);
    assert.ok(srv1.getSeenIfMatch().every((hdr) => hdr === '"v1-zstd"'));

    // Sorted by id asc: 5 (lz4), 10 (zstd+delta), 9007199254740993 (zstd+delta)
    assert.deepEqual(out.rows[0]?.id, { $number: '5' });
    assert.equal(out.rows[0]?.code, 'LZ4-GAMMA');
    assert.deepEqual(out.rows[0]?.tags, ['floor']);

    const bigRow = out.rows[2]!;
    assert.deepEqual(bigRow.id, { $number: '9007199254740993' });
    assert.equal(bigRow.code, 'DELTA-ALPHA');
    assert.deepEqual(bigRow.amount, { $number: '1234567890123456.7891' });
    assert.deepEqual(bigRow.neg_zero, { $number: '-0' });
    assert.deepEqual(bigRow.tags, ['hearing', 'markup']);
    assert.deepEqual(bigRow.detail, {
      $object: [
        ['label', 'primary'],
        ['$number', { $number: '9007199254740995' }],
      ],
    });
    assert.deepEqual(bigRow.attrs, {
      pages: { $number: '12' },
      exhibits: { $number: '9007199254740999' },
    });
    assert.deepEqual(bigRow.event_date, { type: 'date', days: { $number: '20779' } });

    // Verify footerSha256 mismatch throws integrity_mismatch
    clearParquetFooterCache();
    await assert.rejects(
      queryRemoteParquetShards({
        shards: [{ url: url1, byteSize: zstdBytes.length, footerSha256: '0'.repeat(64) }],
        limit: 5,
        deadline: Date.now() + 10_000,
        allowInsecureHttp: true,
      }),
      (err: unknown) => err instanceof ViewerError && err.code === 'integrity_mismatch',
    );
  } finally {
    await srv1.close();
    await srv2.close();
    await rm(root, { recursive: true, force: true });
    clearParquetFooterCache();
  }
});

test('hyparquet-shards enforces SSRF URL/redirect guards and maps HTTP 412 / ETag drift to upstream_mutated', async () => {
  for (const forbidden of [
    'https://10.0.0.1/data.parquet',
    'https://172.16.5.4/data.parquet',
    'https://192.168.1.2/data.parquet',
    'https://169.254.169.254/latest/meta-data',
    'https://[fd00::1]/data.parquet',
    'https://metadata.google.internal/data.parquet',
    'http://127.0.0.1:8080/data.parquet',
    'file:///etc/passwd',
  ]) {
    assert.throws(() => validateRemoteParquetUrl(forbidden, false), (err: unknown) => err instanceof ViewerError);
  }
  assert.doesNotThrow(() => validateRemoteParquetUrl('http://127.0.0.1:8080/data.parquet', true));
  assert.throws(
    () => validateRemoteParquetUrl('http://10.0.0.1/data.parquet', true),
    (err: unknown) => err instanceof ViewerError && err.code === 'remote_url',
  );

  const pythonBin = resolvePyarrowPython();
  const root = await mkdtemp(join(tmpdir(), 'ddk-hyparquet-guards-'));
  const pqPath = join(root, 'multi-range.parquet');
  // Write >96 KiB uncompressed payload so initial 64 KiB tail fetch does not cover row group 0
  execFileSync(
    pythonBin,
    [
      '-c',
      `
import sys, pyarrow as pa, pyarrow.parquet as pq
pq.write_table(
    pa.table({"k": list(range(500)), "payload": [f"item-{i:04d}-" + ("x" * 240) for i in range(500)]}),
    sys.argv[1],
    compression="NONE",
    use_dictionary=False,
)
`,
      pqPath,
    ],
    { stdio: 'pipe' },
  );
  const bytes = readFileSync(pqPath);
  assert.ok(bytes.length > 96 * 1024);

  const etagSrv = startConfigurableRangeServer(bytes, { etag: '"actual-etag"' });
  const mutateSrv = startConfigurableRangeServer(bytes, { etag: '"initial-etag"', mutateEtagAfterRequests: 1 });
  const redirSrv = startConfigurableRangeServer(bytes, { redirectTo: 'http://169.254.169.254/secret.parquet' });

  const etagUrl = await etagSrv.listen();
  const mutateUrl = await mutateSrv.listen();
  const redirUrl = await redirSrv.listen();

  try {
    clearParquetFooterCache();
    await assert.rejects(
      queryRemoteParquetShards({
        shards: [{ url: etagUrl, byteSize: bytes.length, etag: '"stale-etag"' }],
        limit: 5,
        deadline: Date.now() + 10_000,
        allowInsecureHttp: true,
      }),
      (err: unknown) =>
        err instanceof ViewerError && err.code === 'upstream_mutated' && err.status === 412,
    );

    clearParquetFooterCache();
    await assert.rejects(
      queryRemoteParquetShards({
        shards: [{ url: mutateUrl, byteSize: bytes.length }],
        limit: 5,
        deadline: Date.now() + 10_000,
        allowInsecureHttp: true,
      }),
      (err: unknown) =>
        err instanceof ViewerError && err.code === 'upstream_mutated' && err.status === 412,
    );

    clearParquetFooterCache();
    await assert.rejects(
      queryRemoteParquetShards({
        shards: [{ url: redirUrl, byteSize: bytes.length }],
        limit: 5,
        deadline: Date.now() + 10_000,
        allowInsecureHttp: true,
      }),
      (err: unknown) => err instanceof ViewerError && err.code === 'remote_url',
    );
  } finally {
    await etagSrv.close();
    await mutateSrv.close();
    await redirSrv.close();
    await rm(root, { recursive: true, force: true });
    clearParquetFooterCache();
  }
});

test('decodeArrowIpcQueryResult decodes Int64, Decimal128, -0.0, nanosecond Timestamp, List, and Struct batches + 4 GiB ceiling', async () => {
  assert.equal(MAX_LOCAL_SQL_INPUT_BYTES, 4 * 1024 * 1024 * 1024);

  const pythonBin = resolvePyarrowPython();
  const ipcBytes = execFileSync(
    pythonBin,
    [
      '-c',
      `
import sys, datetime
from decimal import Decimal
import pyarrow as pa, pyarrow.ipc as ipc

schema = pa.schema([
    pa.field("big_id", pa.int64()),
    pa.field("amount", pa.decimal128(22, 4)),
    pa.field("neg_zero", pa.float64()),
    pa.field("ts_ns", pa.timestamp("ns", tz="UTC")),
    pa.field("day", pa.date32()),
    pa.field("tags", pa.list_(pa.int64())),
    pa.field("meta", pa.struct([pa.field("k", pa.string()), pa.field("$number", pa.int64())])),
])

b1 = pa.record_batch([
    pa.array([9007199254740993], type=pa.int64()),
    pa.array([Decimal("-987654321098.7650")], type=pa.decimal128(22, 4)),
    pa.array([-0.0], type=pa.float64()),
    pa.array([1794406516123456789], type=pa.timestamp("ns", tz="UTC")),
    pa.array([datetime.date(2026, 11, 22)], type=pa.date32()),
    pa.array([[1, 9007199254740997]], type=pa.list_(pa.int64())),
    pa.array([{"k": "alpha", "$number": 42}], type=schema.field("meta").type),
], schema=schema)

b2 = pa.record_batch([
    pa.array([2], type=pa.int64()),
    pa.array([Decimal("12.0000")], type=pa.decimal128(22, 4)),
    pa.array([0.0], type=pa.float64()),
    pa.array([None], type=pa.timestamp("ns", tz="UTC")),
    pa.array([None], type=pa.date32()),
    pa.array([[]], type=pa.list_(pa.int64())),
    pa.array([None], type=schema.field("meta").type),
], schema=schema)

sink = pa.BufferOutputStream()
with ipc.new_stream(sink, schema) as writer:
    writer.write_batch(b1)
    writer.write_batch(b2)
sys.stdout.buffer.write(sink.getvalue().to_pybytes())
`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const decoded = decodeArrowIpcRows(ipcBytes);
  assert.deepEqual(decoded.columns, ['big_id', 'amount', 'neg_zero', 'ts_ns', 'day', 'tags', 'meta']);
  assert.equal(decoded.rows.length, 2);

  const bindings = {
    records: {
      datasetId: 'urn:test:dataset',
      versionId: 'urn:test:version',
      representationId: 'urn:test:rep',
    },
  };
  const qr = decodeArrowIpcQueryResult(ipcBytes, {
    bindings,
    recipeId: 'urn:ddk:ad-hoc-sql',
    sqlSha256: sha256('SELECT * FROM records'),
    inputs: ['records'],
  });
  assert.equal(qr.status, 'ok');
  assert.equal(qr.returned, 2);
  assert.deepEqual(qr.rowPositions, [0, 1]);
  assert.deepEqual(qr.rows[0], {
    big_id: { $number: '9007199254740993' },
    amount: { $number: '-987654321098.7650' },
    neg_zero: { $number: '-0' },
    ts_ns: '2026-11-11T14:15:16.123456789Z',
    day: { type: 'date', days: { $number: '20779' } },
    tags: [{ $number: '1' }, { $number: '9007199254740997' }],
    meta: {
      $object: [
        ['k', 'alpha'],
        ['$number', { $number: '42' }],
      ],
    },
  });
  assert.deepEqual(qr.rows[1], {
    big_id: { $number: '2' },
    amount: { $number: '12.0000' },
    neg_zero: { $number: '0' },
    ts_ns: null,
    day: null,
    tags: [],
    meta: null,
  });
});

test('DocSpecCatalogOwner verifies local Parquet footerSha256 pin without full-file sha256 and runs native SQL', async () => {
  const binary = process.env.DDK_VIEWER_DOCSPEC_BINARY ?? process.env.DDK_DOCSPEC_BINARY ?? DEFAULT_DOCSPEC_BINARY;
  assert.ok(existsSync(binary), `DocSpec binary required at ${binary}`);
  const pythonBin = resolvePyarrowPython();

  const root = await realpath(await mkdtemp(join(tmpdir(), 'ddk-footer-pin-')));
  try {
    const pqPath = join(root, 'items.parquet');
    execFileSync(
      pythonBin,
      [
        '-c',
        `import sys, pyarrow as pa, pyarrow.parquet as pq; pq.write_table(pa.table({"id": pa.array([10, 20], type=pa.int64()), "name": ["a", "b"]}), sys.argv[1])`,
        pqPath,
      ],
      { stdio: 'pipe' },
    );
    const bytes = readFileSync(pqPath);
    const footerInfo = await readLocalParquetFooterSha256(pqPath);

    const reportBytes = Buffer.from(
      JSON.stringify({
        specVersion: '0.1',
        kind: 'report',
        id: 'urn:test:footer:report',
        version: '1.0.0',
        decision: 'passed',
        scope: { projects: ['urn:test:footer:project'], artifacts: [], followedReferences: [], excludedConsumers: [] },
        coverage: {
          requestedGroups: ['catalog.qualification'],
          completedProfiles: [],
          availableCapabilities: [],
          missingCapabilities: [],
          mappingLimits: [],
        },
        lock: { verified: true, path: 'catalog.lock.json' },
        tools: { 'test-author': { version: '1.0.0' } },
        checks: [
          {
            id: 'c1',
            requirement: 'DDK-CATALOG-001',
            group: 'catalog.qualification',
            subject: 'urn:test:footer:project',
            status: 'passed',
            required: true,
            applicable: true,
            evidence: 'declared',
            reason: 'ok',
            diagnostics: [],
          },
        ],
        operationalErrors: [],
      }) + '\n',
    );
    const reportSha = sha256(reportBytes);
    await writeFile(join(root, 'catalog.report.json'), reportBytes);
    const companionFiles = [{ path: 'catalog.report.json', sha256: reportSha, role: 'report' }];

    const catalogObj: Catalog = {
      specVersion: '0.1',
      kind: 'catalog',
      id: 'urn:test:footer:catalog',
      version: '1.0.0',
      audience: 'local',
      project: { id: 'urn:test:footer:project', version: '1.0.0' },
      files: companionFiles,
      runs: [],
      sourceInventory: [{ uri: 'urn:test:src', sha256: '1'.repeat(64), role: 'project' }],
      adapters: [{ id: 'ddk.test', version: '0.1.0' }],
      datasets: [
        {
          alias: 'items',
          id: 'urn:test:footer:dataset:items',
          role: 'source_record',
          title: 'Items',
          rowMeaning: 'One item.',
          definition: {
            contractId: 'urn:test:contract',
            version: '1.0.0',
            object: 'Item',
            source: { uri: 'urn:test:src', sha256: '1'.repeat(64) },
          },
        },
      ],
      products: [
        {
          alias: 'test-product',
          id: 'urn:test:footer:product',
          version: '1.0.0',
          definition: { uri: 'urn:test:product-def', sha256: '2'.repeat(64) },
          ports: [
            {
              product: 'test-product',
              direction: 'output',
              port: 'items',
              version: '1.0.0',
              dataset: 'items',
            },
          ],
        },
      ],
      identities: [
        {
          dataset: 'items',
          kind: 'key',
          scope: 'dataset_version',
          meaning: 'Primary key',
          fields: [{ path: [{ field: 'id' }], virtual: false, physicalType: 'int64' }],
        },
      ],
      relationships: [],
      sources: [],
      versions: [
        {
          id: 'urn:test:footer:items:v1',
          dataset: 'items',
          retention: 'present',
          scope: 'Synthetic footer test',
          record: { uri: 'urn:test:rec:items' },
          sources: [],
          reference: {
            scheme: 'urn:ddk:version:local-file-sha256',
            authority: 'urn:test:owner',
            value: {
              location: pathToFileURL(pqPath).href,
              sha256: sha256(bytes),
              footerSha256: footerInfo.footerSha256,
            },
          },
        },
      ],
      representations: [
        {
          id: 'urn:test:footer:items:v1:pq',
          version: 'urn:test:footer:items:v1',
          format: { family: 'parquet' },
          availability: 'available',
          location: pathToFileURL(pqPath).href,
          byteSize: bytes.length,
          footerSha256: footerInfo.footerSha256,
        } as any,
      ],
      releases: [],
      selections: [],
      recipes: [],
      checks: [],
      productions: [],
    };
    const catBytes = Buffer.from(JSON.stringify(catalogObj, null, 2) + '\n');
    const catalogSha = sha256(catBytes);
    await writeFile(join(root, 'catalog.ddk.json'), catBytes);

    const fileSha = sha256(bytes);
    const lockBytes = Buffer.from(
      JSON.stringify(
        {
          specVersion: '0.1',
          kind: 'lock',
          id: 'urn:test:footer:lock',
          version: '1.0.0',
          project: catalogObj.project.id,
          tools: { 'test-author': { version: '1.0.0' } },
          standards: { ddk: '0.1' },
          catalogOptions: { audience: 'local', exports: [] },
          files: [
            ...companionFiles,
            {
              path: 'items.parquet',
              sha256: fileSha,
              role: 'data',
              byteSize: bytes.length,
              identity: 'urn:test:footer:items:v1',
            },
          ],
          extensions: {
            'urn:ddk:catalog:output-set': [
              { path: 'catalog.ddk.json', sha256: catalogSha, role: 'catalog' },
              ...companionFiles,
            ],
          },
        },
        null,
        2,
      ) + '\n',
    );
    await writeFile(join(root, 'catalog.lock.json'), lockBytes);

    const store = new CatalogStore(
      [
        {
          id: 'footer-cat',
          catalogId: catalogObj.id,
          navigationLabel: 'Footer test',
          directory: root,
          lockSha256: sha256(lockBytes),
          mode: 'application',
        },
      ],
      'local',
    );
    const snap = await store.snapshot('footer-cat');

    const owner = await createDocSpecCatalogOwner({
      directory: root,
      lockSha256: sha256(lockBytes),
      permittedRoots: [root],
      docspecBinary: binary,
      docspecSha256: process.env.DDK_VIEWER_DOCSPEC_SHA256 ?? DEFAULT_DOCSPEC_SHA256,
    });
    try {
      const access = new CatalogAccess(store, new Map([['footer-cat', owner]]));
      const readRes = await access.read({
        catalogId: 'footer-cat',
        catalogSha256: snap.identity.catalogSha256,
        datasetId: 'urn:test:footer:dataset:items',
        versionId: 'urn:test:footer:items:v1',
        representationId: 'urn:test:footer:items:v1:pq',
        limit: 5,
      });
      assert.equal(readRes.status, 'ok');
      assert.equal(readRes.rows.length, 2);

      const sqlRes = await access.sql({
        catalogId: 'footer-cat',
        catalogSha256: snap.identity.catalogSha256,
        bindings: {
          items: {
            datasetId: 'urn:test:footer:dataset:items',
            versionId: 'urn:test:footer:items:v1',
            representationId: 'urn:test:footer:items:v1:pq',
          },
        },
        sql: 'SELECT id, name FROM items WHERE id = 20',
        limit: 5,
      });
      assert.equal(sqlRes.status, 'ok');
      assert.deepEqual(sqlRes.rows, [{ id: { $number: '20' }, name: 'b' }]);
    } finally {
      await owner.close();
    }

    // Also verify tampered footerSha256 pin is rejected by tail check
    const badOwner = await createDocSpecCatalogOwner({
      directory: root,
      lockSha256: sha256(lockBytes),
      permittedRoots: [root],
      docspecBinary: binary,
      docspecSha256: process.env.DDK_VIEWER_DOCSPEC_SHA256 ?? DEFAULT_DOCSPEC_SHA256,
      resolveReadShards: async () => ({
        shards: [
          {
            path: pqPath,
            sha256: fileSha,
            byteSize: bytes.length,
            footerSha256: '0'.repeat(64),
          },
        ],
      }),
    });
    try {
      const badAccess = new CatalogAccess(store, new Map([['footer-cat', badOwner]]));
      await assert.rejects(
        badAccess.read({
          catalogId: 'footer-cat',
          catalogSha256: snap.identity.catalogSha256,
          datasetId: 'urn:test:footer:dataset:items',
          versionId: 'urn:test:footer:items:v1',
          representationId: 'urn:test:footer:items:v1:pq',
          limit: 5,
        }),
        (err: unknown) => err instanceof ViewerError && err.code === 'integrity_mismatch',
      );
    } finally {
      await badOwner.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('registry.ts omits demo/legacy catalogs when DDK_VIEWER_INCLUDE_EXAMPLES=0 unless named in DDK_VIEWER_APPLICATIONS', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ddk-clean-registry-'));
  try {
    const configPath = join(tmp, 'operator-owners.json');
    await writeFile(
      configPath,
      JSON.stringify({
        catalogs: [
          {
            id: 'operator-only-commerce',
            navigationLabel: 'Operator Commerce',
            directory: commerceRegistration.directory,
            lockSha256: commerceRegistration.lockSha256,
            permittedRoots: [commerceRegistration.directory],
          },
        ],
      }),
      'utf8',
    );

    const tsxCli = resolve(VIEWER_ROOT, 'node_modules/tsx/dist/cli.mjs');
    const probeScript = `
      const { store } = await import('./src/server/registry.ts');
      const listed = await store.list();
      process.stdout.write(JSON.stringify(listed.catalogs.map((r) => r.id)));
      process.exit(0);
    `;

    // 1. Clean production mode: DDK_VIEWER_INCLUDE_EXAMPLES=0 + DDK_VIEWER_OWNER_CONFIG -> ONLY operator catalog
    const cleanRun = spawnSync(process.execPath, [tsxCli, '--input-type=module', '-e', probeScript], {
      cwd: VIEWER_ROOT,
      env: {
        ...process.env,
        DDK_VIEWER_AUDIENCE: 'public',
        DDK_VIEWER_INCLUDE_EXAMPLES: '0',
        DDK_VIEWER_APPLICATIONS: '',
        DDK_VIEWER_OWNER_CONFIG: configPath,
      },
      encoding: 'utf8',
    });
    assert.equal(cleanRun.status, 0, cleanRun.stderr);
    assert.deepEqual(JSON.parse(cleanRun.stdout), ['operator-only-commerce']);

    // 2. Explicit DDK_VIEWER_APPLICATIONS=commerce-native still works even with DDK_VIEWER_INCLUDE_EXAMPLES=0
    const explicitRun = spawnSync(process.execPath, [tsxCli, '--input-type=module', '-e', probeScript], {
      cwd: VIEWER_ROOT,
      env: {
        ...process.env,
        DDK_VIEWER_AUDIENCE: 'public',
        DDK_VIEWER_INCLUDE_EXAMPLES: '0',
        DDK_VIEWER_APPLICATIONS: 'commerce-native',
        DDK_VIEWER_OWNER_CONFIG: '',
      },
      encoding: 'utf8',
    });
    assert.equal(explicitRun.status, 0, explicitRun.stderr);
    assert.deepEqual(JSON.parse(explicitRun.stdout), ['commerce-native']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('when discriminators work across relationship types, RowActionDefinition, and publisher rowActions', async () => {
  const rel: CatalogRelationship = {
    id: 'urn:test:rel:polymorphic',
    cardinality: 'many_to_one',
    match: 'exact',
    scope: 'same_release',
    resolution: 'resolved',
    meaning: 'Committee appearance target',
    nulls: 'not_matched',
    when: { field: 'entity_kind', equals: 'committee' },
    source: {
      dataset: 'appearances',
      paths: [[{ field: 'entity_id' }]],
      when: { field: 'entity_kind', equals: 'committee' },
    },
    target: {
      dataset: 'committees',
      paths: [[{ field: 'committee_id' }]],
      when: { field: 'active', equals: true },
    },
  };
  assert.equal(rel.source.when && 'equals' in rel.source.when ? rel.source.when.equals : undefined, 'committee');
  assert.equal(rel.target.when && 'equals' in rel.target.when ? rel.target.when.equals : undefined, true);
  assert.equal(
    matchesWhenDiscriminator(
      { entity_kind: 'person', source_system: 'bioguide' },
      { all: [{ field: 'entity_kind', equals: 'person' }, { field: 'source_system', equals: 'bioguide' }] },
    ),
    true,
  );
  assert.equal(
    matchesWhenDiscriminator(
      { entity_kind: 'organization', source_system: 'bioguide' },
      { all: [{ field: 'entity_kind', equals: 'person' }, { field: 'source_system', equals: 'bioguide' }] },
    ),
    false,
  );

  assert.equal(
    matchesWhenDiscriminator({ chamber: 'House', roll: { $number: '99' } }, { field: 'chamber', equals: 'House' }),
    true,
  );
  assert.equal(
    matchesWhenDiscriminator({ chamber: 'Senate', roll: { $number: '99' } }, { field: 'chamber', equals: 'House' }),
    false,
  );
  assert.equal(
    matchesWhenDiscriminator({ chamber: 'House', roll: { $number: '99' } }, { field: 'roll', equals: 99 }),
    true,
  );

  const ctx = new RowActionContext({
    datasetId: 'urn:test:ds',
    versionId: 'urn:test:v1',
    representationId: 'urn:test:rep1',
  });
  const action = new RowActionDefinition({
    id: 'house-only-lookup',
    label: 'Inspect House roll call',
    kind: 'inspect_row',
    context: ctx,
    when: { field: 'chamber', equals: 'House' },
    parameters: [{ name: 'roll', type: 'integer', required: true }],
  });

  const bound = bindRowActionParameters(action, { chamber: 'House', roll: { $number: '99' } }, ctx);
  assert.deepEqual(bound, { roll: 99 });

  const boundUnsafe = bindRowActionParameters(
    action,
    { chamber: 'House', roll: { $number: '9007199254740993' } },
    ctx,
  );
  assert.deepEqual(boundUnsafe, { roll: { $number: '9007199254740993' } });

  assert.throws(
    () => bindRowActionParameters(action, { chamber: 'Senate', roll: { $number: '99' } }, ctx),
    (err: unknown) => err instanceof RowActionError && err.code === 'ACTION-WHEN-MISMATCH',
  );

  // Publisher metadata schema & resolveRowAction validation with `when`
  const pin = fixturePins.find((p) => p.id === 'grants')!;
  const store = new CatalogStore([{ ...pin, directory: resolve(VIEWER_ROOT, 'fixtures/grants'), mode: 'fixture' }]);
  const snap = await store.snapshot('grants');
  const clonedCatalog = JSON.parse(JSON.stringify(snap.catalog));
  const assembly = clonedCatalog.extensions['urn:ddk:catalog:assembly'];
  const ds = clonedCatalog.datasets[0]!;
  const ver = clonedCatalog.versions.find((v: any) => v.dataset === ds.alias)!;
  const rep = clonedCatalog.representations.find((r: any) => r.version === ver.id)!;

  assembly.datasetDefinitions[ds.alias].properties = [
    { name: 'analyte', logicalType: 'string' },
    { name: 'concentration', logicalType: 'string' },
  ];
  clonedCatalog.recipes.push({
    id: 'urn:test:nitrate-lookup',
    inputs: { records: ds.alias },
    relationships: [],
    parameters: {
      type: 'object',
      properties: { concentration: { type: 'string' } },
      required: ['concentration'],
      additionalProperties: false,
    },
    sql: 'lookup.sql',
    dialect: 'datafusion',
    resultDataset: ds.alias,
  });
  assembly.projectExtensions[0].extensions[PUBLISHER_DISCOVERY] = {
    schemaVersion: 1,
    workflows: [
      {
        id: 'wf-min',
        title: 'Minimum lookup',
        summary: 'Lookup by minimum concentration',
        recipeId: 'urn:test:nitrate-lookup',
        bindings: {
          records: {
            datasetId: ds.id,
            versionId: ver.id,
            representationId: rep.id,
          },
        },
      },
    ],
    records: [
      {
        target: { kind: 'version', datasetId: ds.id, versionId: ver.id },
        rowActions: [
          {
            id: 'act-nitrate-only',
            label: 'Related nitrate readings',
            kind: 'recipe',
            workflowId: 'wf-min',
            when: { field: 'analyte', equals: 'nitrate' },
            parameters: { concentration: 'concentration' },
          },
        ],
      },
    ],
  };

  const enrichedSnap = {
    ...snap,
    catalog: clonedCatalog,
    definitions: assembly.datasetDefinitions,
  };

  const parsedMeta = publisherMetadata(enrichedSnap);
  const verMeta = parsedMeta.versions.get(ver.id);
  assert.equal(verMeta?.rowActions?.length, 1);
  assert.deepEqual(verMeta?.rowActions?.[0]?.when, { field: 'analyte', equals: 'nitrate' });

  const actionDef = verMeta!.rowActions![0]!;
  const skipped = resolveRowAction(enrichedSnap, { analyte: 'phosphate', concentration: '2.5' }, actionDef);
  assert.equal(skipped.kind, 'unavailable');
  assert.match(skipped.reason, /analyte = "nitrate"/);

  const matched = resolveRowAction(enrichedSnap, { analyte: 'nitrate', concentration: '2.5' }, actionDef);
  assert.equal(matched.kind, 'recipe');
});

test('/api/mcp (@modelcontextprotocol/sdk) resolves dataset aliases and recipe IDs automatically while preserving backwards compatibility', async () => {
  const pin = fixturePins.find((p) => p.id === 'watershed')!;
  const store = new CatalogStore([{ ...pin, directory: resolve(VIEWER_ROOT, 'fixtures/watershed'), mode: 'fixture' }]);

  const sqlOwner: OwnerSql = {
    query: async (input) => ({
      status: 'ok',
      bindings: input.bindings,
      rows: [{ count: { $number: '3' } }],
      columns: ['count'],
      returned: 1,
      rowPositions: [0],
      rowOrder: 'query-result',
      transport: 'ddk-exact-json-v1',
      execution: {
        kind: 'owner',
        recipeId: 'urn:ddk:ad-hoc-sql',
        sqlSha256: sha256(input.sql),
        inputs: Object.keys(input.bindings),
        contextualRelationships: [],
      },
    }),
  };
  const access = new CatalogAccess(store, new Map([['watershed', { sql: sqlOwner }]]));
  const deps = { store, access };

  // 1. Bare initialize (backwards-compatible without clientInfo/capabilities)
  const initResp = (await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, deps)) as any;
  assert.equal(initResp.result.serverInfo.name, 'ddk-catalog-mcp');

  // 2. tools/list via @modelcontextprotocol/sdk Server
  const listResp = (await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, deps)) as any;
  assert.deepEqual(
    listResp.result.tools.map((t: any) => t.name),
    ['catalog_browse', 'catalog_read', 'catalog_query', 'catalog_row_action', 'catalog_ontology'],
  );

  // 3. catalog_read by human-readable dataset alias ("observations") without catalogSha256, versionId, or representationId
  const readResp = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'catalog_read',
        arguments: {
          catalogId: 'watershed',
          dataset: 'observations',
          limit: 2,
        },
      },
    },
    deps,
  )) as any;
  assert.equal(readResp.error, undefined);
  const readPayload = JSON.parse(readResp.result.content[0].text);
  assert.equal(readPayload.status, 'ok');
  assert.equal(readPayload.rows.length, 2);
  assert.equal(readPayload.binding.datasetId, 'urn:ddk-viewer:fixture:watershed:dataset:observations');

  // 4. catalog_query by short recipe name ("minimum") without catalogSha256 or raw bindings
  const recipeResp = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'catalog_query',
        arguments: {
          catalogId: 'watershed',
          recipe: 'minimum',
          parameters: { minimum_concentration: '1.0' },
          limit: 5,
        },
      },
    },
    deps,
  )) as any;
  assert.equal(recipeResp.error, undefined);
  const recipePayload = JSON.parse(recipeResp.result.content[0].text);
  assert.equal(recipePayload.status, 'ok');
  assert.ok(recipePayload.rows.length > 0);

  // 5. catalog_query with SQL referencing dataset alias directly in FROM without raw bindings
  const sqlResp = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'catalog_query',
        arguments: {
          catalogId: 'watershed',
          sql: 'SELECT COUNT(*) AS count FROM observations',
          limit: 5,
        },
      },
    },
    deps,
  )) as any;
  assert.equal(sqlResp.error, undefined);
  const sqlPayload = JSON.parse(sqlResp.result.content[0].text);
  assert.equal(sqlPayload.status, 'ok');
  assert.deepEqual(sqlPayload.rows, [{ count: { $number: '3' } }]);
  assert.ok(sqlPayload.bindings.observations);

  // 6. catalog_row_action with dataset alias ("observations") without catalogSha256 or action.context
  const firstRow = readPayload.rows[0] as Record<string, any>;
  const rowActionResp = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'catalog_row_action',
        arguments: {
          catalogId: 'watershed',
          dataset: 'observations',
          action: {
            id: 'inspect-obs',
            label: 'Inspect observation',
            kind: 'inspect_row',
            parameters: [{ name: 'id', type: 'integer', required: true }],
          },
          row: firstRow,
        },
      },
    },
    deps,
  )) as any;
  assert.equal(rowActionResp.error, undefined);
  const rowActionPayload = JSON.parse(rowActionResp.result.content[0].text);
  assert.equal(rowActionPayload.status, 'singular');
  assert.equal(rowActionPayload.records.length, 1);

  // 7. catalog_row_action when discriminator mismatch returns structured refused outcome
  const mismatchResp = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'catalog_row_action',
        arguments: {
          catalogId: 'watershed',
          dataset: 'observations',
          action: {
            id: 'inspect-obs-mismatch',
            label: 'Inspect observation mismatch',
            kind: 'inspect_row',
            when: { field: 'id', equals: -999999 },
            parameters: [{ name: 'id', type: 'integer', required: true }],
          },
          row: firstRow,
        },
      },
    },
    deps,
  )) as any;
  assert.equal(mismatchResp.error, undefined);
  const mismatchPayload = JSON.parse(mismatchResp.result.content[0].text);
  assert.equal(mismatchPayload.status, 'refused');
  assert.equal(mismatchPayload.refusalCode, 'ACTION-WHEN-MISMATCH');
});
