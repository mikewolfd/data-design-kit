import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { exactObjectField } from '../../src/domain/exact';
import type { Catalog } from '../../src/domain/types';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { CatalogAccess, type ExtendedReadRequest, type ExtendedSqlRequest } from '../../src/server/access';
import { CatalogStore, sha256 } from '../../src/server/catalog-store';
import {
  createDocSpecCatalogOwner,
  DEFAULT_DOCSPEC_BINARY,
  DEFAULT_DOCSPEC_SHA256,
  loadOperatorOwnerConfig,
} from '../../src/server/docspec-owner';
import {
  clearParquetFooterCache,
  getParquetFooterCacheSize,
  queryRemoteParquetShards,
} from '../../src/server/hyparquet-shards';

function resolvePyarrowPython(): string {
  const candidates = [
    process.env.DDK_TEST_PYTHON,
    process.env.VIRTUAL_ENV ? join(process.env.VIRTUAL_ENV, 'bin', 'python') : undefined,
    resolve(process.cwd(), '../.venv/bin/python'),
    'python3',
    '/usr/bin/python3',
  ].filter((v): v is string => Boolean(v));
  for (const cand of candidates) {
    try {
      execFileSync(cand, ['-c', 'import pyarrow, pyarrow.parquet'], { stdio: 'ignore' });
      return cand;
    } catch {}
  }
  throw new Error('A Python interpreter with pyarrow installed (DDK_TEST_PYTHON or python3) is required.');
}

function resolveDocspecRuntime(): { binary: string; sha256Hex: string } {
  const binary = process.env.DDK_VIEWER_DOCSPEC_BINARY ?? process.env.DDK_DOCSPEC_BINARY ?? DEFAULT_DOCSPEC_BINARY;
  assert.ok(existsSync(binary), `DocSpec binary not found at ${binary}`);
  const sha256Hex = process.env.DDK_VIEWER_DOCSPEC_SHA256 ?? DEFAULT_DOCSPEC_SHA256;
  return { binary, sha256Hex };
}

function runPython(pythonBin: string, script: string, args: string[]) {
  execFileSync(pythonBin, ['-c', script, ...args], { stdio: 'pipe' });
}

async function writeFullCatalog(
  dir: string,
  catalogBody: Omit<
    Catalog,
    | 'files'
    | 'runs'
    | 'sourceInventory'
    | 'adapters'
    | 'products'
    | 'identities'
    | 'relationships'
    | 'sources'
    | 'releases'
    | 'selections'
    | 'checks'
    | 'productions'
  > &
    Partial<
      Pick<
        Catalog,
        | 'products'
        | 'identities'
        | 'relationships'
        | 'sources'
        | 'releases'
        | 'selections'
        | 'checks'
        | 'productions'
      >
    >,
  extraLockDataEntries: Array<{
    path: string;
    sha256: string;
    role: string;
    byteSize?: number;
    identity?: string;
  }> = [],
): Promise<{ lockSha256: string; catalogSha256: string }> {
  const report = {
    specVersion: '0.1',
    kind: 'report',
    id: `${catalogBody.id}:report`,
    version: catalogBody.version,
    decision: 'passed',
    scope: {
      projects: [catalogBody.project.id],
      artifacts: [],
      followedReferences: [],
      excludedConsumers: [],
    },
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
        id: 'synthetic-declaration',
        requirement: 'DDK-CATALOG-001',
        group: 'catalog.qualification',
        subject: catalogBody.project.id,
        status: 'passed',
        required: true,
        applicable: true,
        evidence: 'declared',
        reason: 'Synthetic test catalog.',
        diagnostics: [],
      },
    ],
    operationalErrors: [],
  };
  const reportBytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  const reportSha = sha256(reportBytes);
  await writeFile(join(dir, 'catalog.report.json'), reportBytes);

  const companionFiles = [{ path: 'catalog.report.json', sha256: reportSha, role: 'report' }];
  const fullCatalog: Catalog = {
    identities: [],
    relationships: [],
    sources: [],
    releases: [],
    selections: [],
    checks: [],
    productions: [],
    ...catalogBody,
    runs: [],
    sourceInventory: [{ uri: 'urn:test:project-def', sha256: '5'.repeat(64), role: 'project' }],
    adapters: [{ id: 'ddk.test', version: '0.1.0' }],
    products:
      catalogBody.products ?? [
        {
          alias: 'test-product',
          id: `${catalogBody.id}:product`,
          version: '1.0.0',
          definition: { uri: 'urn:test:product-def', sha256: '6'.repeat(64) },
          ports: catalogBody.datasets.map((d) => ({
            product: 'test-product',
            direction: 'output',
            port: d.alias,
            version: '1.0.0',
            dataset: d.alias,
          })),
        },
      ],
    files: companionFiles,
  };
  const catalogBytes = Buffer.from(JSON.stringify(fullCatalog, null, 2) + '\n');
  const catalogSha = sha256(catalogBytes);
  await writeFile(join(dir, 'catalog.ddk.json'), catalogBytes);

  const lock = {
    specVersion: '0.1',
    kind: 'lock',
    id: `${fullCatalog.id}:lock`,
    version: fullCatalog.version,
    project: fullCatalog.project.id,
    tools: { 'test-author': { version: '1.0.0' } },
    standards: { ddk: '0.1' },
    catalogOptions: { audience: fullCatalog.audience, exports: [] },
    files: [...companionFiles, ...extraLockDataEntries],
    extensions: {
      'urn:ddk:catalog:output-set': [
        { path: 'catalog.ddk.json', sha256: catalogSha, role: 'catalog' },
        ...companionFiles,
      ],
    },
  };
  const lockBytes = Buffer.from(JSON.stringify(lock, null, 2) + '\n');
  const lockSha = sha256(lockBytes);
  await writeFile(join(dir, 'catalog.lock.json'), lockBytes);
  return { lockSha256: lockSha, catalogSha256: catalogSha };
}

function startRangeServer(payload: Buffer) {
  let mode: 'ok' | 'bad-cr' | 'reset' = 'ok';
  let requests = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': String(payload.length),
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }
    requests++;
    if (mode === 'reset') {
      req.socket.destroy();
      return;
    }
    const rng = req.headers.range;
    const match = typeof rng === 'string' ? /^bytes=(\d+)-(\d+)$/.exec(rng) : null;
    if (!match) {
      res.writeHead(416);
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), payload.length - 1);
    const slice = payload.subarray(start, end + 1);
    if (mode === 'bad-cr') {
      res.writeHead(206, {
        'Content-Range': `bytes ${start + 1}-${end}/${payload.length}`,
        'Content-Length': String(slice.length),
      });
      res.end(slice);
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${payload.length}`,
      'Content-Length': String(slice.length),
    });
    res.end(slice);
  });

  return {
    setMode(next: 'ok' | 'bad-cr' | 'reset') {
      mode = next;
    },
    getRequests() {
      return requests;
    },
    async listen(): Promise<string> {
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      const addr = server.address() as { port: number };
      return `http://127.0.0.1:${addr.port}/remote.parquet`;
    },
    async close() {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

test('DocSpecNativeWorkerPool handles admitted concurrent reads, partitioned join, symlink/tamper refusals, and config SQL without localSql hijack', async () => {
  const pythonBin = resolvePyarrowPython();
  const { binary, sha256Hex } = resolveDocspecRuntime();
  const root = await mkdtemp(join(tmpdir(), 'ddk-citj-local-'));
  try {
    const catDir = join(root, 'catalog');
    const dataDir = join(catDir, 'data', 'orders');
    const p2024 = join(dataDir, 'year=2024', 'region=us');
    const p2025 = join(dataDir, 'year=2025', 'region=eu');
    await mkdir(p2024, { recursive: true });
    await mkdir(p2025, { recursive: true });
    await mkdir(catDir, { recursive: true });

    const shardA = join(p2024, 'part-0.parquet');
    const shardB = join(p2025, 'part-1.parquet');
    const ratesPath = join(catDir, 'data', 'rates.parquet');
    runPython(
      pythonBin,
      `
import sys, pyarrow as pa, pyarrow.parquet as pq
from decimal import Decimal
pq.write_table(pa.table({
    "id": [1, 2],
    "region": ["us", "us"],
    "amount": pa.array([Decimal("10.25"), Decimal("20.50")], type=pa.decimal128(10, 2)),
}), sys.argv[1])
pq.write_table(pa.table({
    "id": [3, 4],
    "region": ["eu", "eu"],
    "amount": pa.array([Decimal("10.25"), Decimal("5.00")], type=pa.decimal128(10, 2)),
}), sys.argv[2])
pq.write_table(pa.table({
    "region": ["us", "eu"],
    "multiplier": pa.array([Decimal("2.0"), Decimal("3.0")], type=pa.decimal128(6, 1)),
}), sys.argv[3])
`,
      [shardA, shardB, ratesPath],
    );

    const { readFileSync } = await import('node:fs');
    const bufA = readFileSync(shardA);
    const bufB = readFileSync(shardB);
    const bufRates = readFileSync(ratesPath);
    const shaA = sha256(bufA);
    const shaB = sha256(bufB);
    const shaRates = sha256(bufRates);
    const invBytes = JSON.stringify([
      ['year=2024/region=us/part-0.parquet', shaA, bufA.length],
      ['year=2025/region=eu/part-1.parquet', shaB, bufB.length],
    ]);
    const dirSha = sha256(Buffer.from(invBytes, 'utf8'));

    const { lockSha256, catalogSha256 } = await writeFullCatalog(
      catDir,
      {
        specVersion: '0.1',
        kind: 'catalog',
        id: 'urn:test:catalog:citj-local',
        version: '1.0.0',
        audience: 'local',
        project: { id: 'urn:test:project:citj-local', version: '1.0.0' },
        datasets: [
          {
            id: 'urn:test:dataset:orders',
            alias: 'orders',
            definition: {
              contractId: 'urn:test:contract:orders',
              object: 'orders',
              version: '1.0.0',
              source: { uri: 'urn:test:def:orders', sha256: '7'.repeat(64) },
            },
            role: 'source_record',
            rowMeaning: 'Order row',
            title: 'Orders',
          },
          {
            id: 'urn:test:dataset:rates',
            alias: 'rates',
            definition: {
              contractId: 'urn:test:contract:rates',
              object: 'rates',
              version: '1.0.0',
              source: { uri: 'urn:test:def:rates', sha256: '8'.repeat(64) },
            },
            role: 'source_record',
            rowMeaning: 'Rate row',
            title: 'Rates',
          },
        ],
        versions: [
          {
            id: 'urn:test:ver:orders',
            dataset: 'orders',
            retention: 'present',
            scope: 'Partitioned local fixture',
            record: { uri: 'urn:test:rec:orders' },
            sources: [],
            reference: {
              scheme: 'urn:ddk:version:docspec-parquet-directory-sha256',
              authority: 'urn:test:owner',
              value: { location: pathToFileURL(dataDir).href, sha256: dirSha },
            },
          },
          {
            id: 'urn:test:ver:rates',
            dataset: 'rates',
            retention: 'present',
            scope: 'Single local parquet',
            record: { uri: 'urn:test:rec:rates' },
            sources: [],
            reference: {
              scheme: 'urn:ddk:version:local-file-sha256',
              authority: 'urn:test:owner',
              value: { location: pathToFileURL(ratesPath).href, sha256: shaRates },
            },
          },
        ],
        representations: [
          {
            id: 'urn:test:rep:orders',
            version: 'urn:test:ver:orders',
            kind: 'file',
            availability: 'available',
            location: pathToFileURL(dataDir).href,
            mediaType: 'application/vnd.apache.parquet',
            byteSize: bufA.length + bufB.length,
            rowCount: 4,
            record: { uri: 'urn:test:rec:orders' },
            members: [
              { path: 'year=2024/region=us/part-0.parquet', sha256: shaA, byteSize: bufA.length },
              { path: 'year=2025/region=eu/part-1.parquet', sha256: shaB, byteSize: bufB.length },
            ],
          } as any,
          {
            id: 'urn:test:rep:rates',
            version: 'urn:test:ver:rates',
            kind: 'file',
            availability: 'available',
            location: pathToFileURL(ratesPath).href,
            mediaType: 'application/vnd.apache.parquet',
            byteSize: bufRates.length,
            rowCount: 2,
            record: { uri: 'urn:test:rec:rates' },
          },
        ],
        recipes: [],
      },
      [
        {
          path: 'data/orders/year=2024/region=us/part-0.parquet',
          sha256: shaA,
          role: 'data',
          byteSize: bufA.length,
          identity: 'urn:test:ver:orders',
        },
        {
          path: 'data/orders/year=2025/region=eu/part-1.parquet',
          sha256: shaB,
          role: 'data',
          byteSize: bufB.length,
          identity: 'urn:test:ver:orders',
        },
        {
          path: 'data/rates.parquet',
          sha256: shaRates,
          role: 'data',
          byteSize: bufRates.length,
          identity: 'urn:test:ver:rates',
        },
      ],
    );

    const cfgPath = join(root, 'owners.json');
    await writeFile(
      cfgPath,
      JSON.stringify([
        {
          id: 'citj-local',
          directory: catDir,
          lockSha256,
          docspecBinary: binary,
          docspecSha256: sha256Hex,
          permittedRoots: [root],
          maxConcurrent: 4,
          // Deliberately pass a bogus localSql python path to verify native owner.sql is NOT hijacked by localSql
          localSql: {
            python: join(root, 'nonexistent-python'),
            evidenceDirectory: join(root, 'evidence'),
          },
        },
      ]),
    );

    const loaded = await loadOperatorOwnerConfig(cfgPath, 'local');
    assert.equal(loaded.owners.size, 1);
    const store = new CatalogStore(loaded.registrations, 'local');
    const access = new CatalogAccess(store, loaded.owners, { maxConcurrent: 8 });

    // Parallel admitted reads (exercising DocSpecNativeWorkerPool concurrency & Node stat cache)
    const concurrentReads = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        access.read({
          catalogId: 'citj-local',
          catalogSha256,
          datasetId: 'urn:test:dataset:orders',
          versionId: 'urn:test:ver:orders',
          representationId: 'urn:test:rep:orders',
          limit: (i % 2) + 1,
        }),
      ),
    );
    assert.ok(concurrentReads.every((r, i) => r.status === 'ok' && r.rows.length === (i % 2) + 1));

    // Native run_sql cross-table join with EXPLAIN via access.sql
    const sqlRes = await access.sql({
      catalogId: 'citj-local',
      catalogSha256,
      bindings: {
        orders: {
          datasetId: 'urn:test:dataset:orders',
          versionId: 'urn:test:ver:orders',
          representationId: 'urn:test:rep:orders',
        },
        rates: {
          datasetId: 'urn:test:dataset:rates',
          versionId: 'urn:test:ver:rates',
          representationId: 'urn:test:rep:rates',
        },
      },
      sql: 'SELECT o.id, o.amount * r.multiplier AS total FROM orders o JOIN rates r ON o.region = r.region ORDER BY o.id',
      limit: 10,
      explain: true,
    } as ExtendedSqlRequest);
    assert.equal(sqlRes.status, 'ok');
    assert.equal(sqlRes.rows.length, 4);
    assert.ok((sqlRes as any).plan && String((sqlRes as any).plan).length > 0);
    // Exact string decimals from exact engine
    assert.deepEqual(
      sqlRes.rows.map((r) => (exactObjectField(r, 'total') as any)?.$number),
      ['20.500', '41.000', '30.750', '15.000'],
    );

    // Symlink escape inside partitioned tree refuses cleanly
    const escapeLink = join(p2024, 'escape.parquet');
    await symlink(shardB, escapeLink);
    await assert.rejects(
      () =>
        access.read({
          catalogId: 'citj-local',
          catalogSha256,
          datasetId: 'urn:test:dataset:orders',
          versionId: 'urn:test:ver:orders',
          representationId: 'urn:test:rep:orders',
          limit: 2,
        }),
      /symbolic link|symlink|escape/i,
    );
    await rm(escapeLink);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public catalog serves remote HTTP Range Parquet lookups, column disclosure, tie-break sort, bound cursors, and /api/mcp', async () => {
  const pythonBin = resolvePyarrowPython();
  const { binary, sha256Hex } = resolveDocspecRuntime();
  const root = await mkdtemp(join(tmpdir(), 'ddk-citj-public-'));
  const srv = startRangeServer(Buffer.alloc(0));
  await srv.close();

  const catDir = join(root, 'catalog');
  await mkdir(join(catDir, 'data'), { recursive: true });
  const remotePq = join(root, 'remote_src.parquet');
  const localOrdersPq = join(catDir, 'data', 'orders_local.parquet');

  runPython(
    pythonBin,
    `
import sys, pyarrow as pa, pyarrow.parquet as pq
from decimal import Decimal
w = pq.ParquetWriter(sys.argv[1], pa.schema([("pk", pa.int64()), ("grp", pa.string()), ("secret", pa.string()), ("payload", pa.struct([("label", pa.string()), ("secret", pa.string())])), ("tags", pa.list_(pa.string())), ("json_value", pa.json_())]), compression="NONE")
for rg in range(4):
    w.write_table(pa.table({
        "pk": list(range(rg * 4000, rg * 4000 + 4000)),
        "grp": ["a" if i % 2 == 0 else "b" for i in range(4000)],
        "secret": [f"topsecret-{rg}-{i}" for i in range(4000)],
        "payload": [{"label": f"val-{rg}-{i:04d}", "secret": "x" * 80} for i in range(4000)],
        "tags": [["secret"]] * 4000,
        "json_value": pa.array(['{"private":"secret"}'] * 4000, type=pa.json_()),
    }))
w.close()
from datetime import date
pq.write_table(pa.table({
    "id": [1, 2, 3, 4],
    "amount": pa.array([Decimal("10.25"), Decimal("20.50"), Decimal("10.25"), Decimal("5.00")], type=pa.decimal128(10, 2)),
    "secret": ["s1", "s2", "s3", "s4"],
    "notes": [["z"], ["secret"], ["a"], ["secret"]],
    "day": [date(1970, 1, 3)] * 4,
    "token": [bytes([1])] * 4,
    "annotation": pa.array(['{"private":"secret"}'] * 4, type=pa.json_()),
}), sys.argv[2])
`,
    [remotePq, localOrdersPq],
  );

  const { readFileSync } = await import('node:fs');
  const remoteBytes = readFileSync(remotePq);
  const localBytes = readFileSync(localOrdersPq);
  const localSha = sha256(localBytes);
  const rangeSrv = startRangeServer(remoteBytes);
  const remoteUrl = await rangeSrv.listen();

  try {
    const { lockSha256, catalogSha256 } = await writeFullCatalog(catDir, {
      specVersion: '0.1',
      kind: 'catalog',
      id: 'urn:test:catalog:citj-public',
      version: '1.0.0',
      audience: 'public',
      project: { id: 'urn:test:project:citj-public', version: '1.0.0' },
      datasets: [
        {
          id: 'urn:test:dataset:remote-events',
          alias: 'remote_events',
          definition: {
            contractId: 'urn:test:contract:remote',
            object: 'remote_events',
            version: '1.0.0',
            source: { uri: 'urn:test:def:remote', sha256: '7'.repeat(64) },
          },
          role: 'source_record',
          rowMeaning: 'Remote event',
          title: 'Remote events',
        },
        {
          id: 'urn:test:dataset:orders',
          alias: 'orders',
          definition: {
            contractId: 'urn:test:contract:orders',
            object: 'orders',
            version: '1.0.0',
            source: { uri: 'urn:test:def:orders', sha256: '8'.repeat(64) },
          },
          role: 'source_record',
          rowMeaning: 'Order',
          title: 'Orders',
        },
      ],
      versions: [
        {
          id: 'urn:test:ver:remote',
          dataset: 'remote_events',
          retention: 'present',
          scope: 'Public remote',
          record: { uri: pathToFileURL(join(root, 'private-provenance.json')).href },
          sources: [],
          reference: { scheme: 'urn:ddk:version:synthetic', authority: 'urn:test:owner', value: { uri: remoteUrl } },
        },
        {
          id: 'urn:test:ver:orders',
          dataset: 'orders',
          retention: 'present',
          scope: 'Public local shard',
          record: { uri: pathToFileURL(join(root, 'private-provenance.json')).href },
          sources: [],
          reference: {
            scheme: 'urn:ddk:version:local-file-sha256',
            authority: 'urn:test:owner',
            value: { location: pathToFileURL(localOrdersPq).href, sha256: localSha },
          },
        },
      ],
      representations: [
        {
          id: 'urn:test:rep:remote',
          version: 'urn:test:ver:remote',
          kind: 'file',
          availability: 'available',
          location: remoteUrl,
          mediaType: 'application/vnd.apache.parquet',
          byteSize: remoteBytes.length,
          rowCount: 16000,
          record: { uri: pathToFileURL(join(root, 'private-provenance.json')).href },
        },
        {
          id: 'urn:test:rep:orders',
          version: 'urn:test:ver:orders',
          kind: 'file',
          availability: 'available',
          location: pathToFileURL(localOrdersPq).href,
          mediaType: 'application/vnd.apache.parquet',
          byteSize: localBytes.length,
          rowCount: 4,
          record: { uri: pathToFileURL(join(root, 'private-provenance.json')).href },
        },
      ],
      recipes: [],
      extensions: {
        'urn:ddk:catalog:assembly': {
          disclosedDefinitionPaths: {
            remote_events: [
              ...['pk', 'grp', 'tags', 'json_value'].map((field) => [{ field }]),
              [{ field: 'payload' }, { field: 'label' }],
            ],
            orders: ['id', 'amount', 'notes', 'day', 'token', 'annotation'].map((field) => [{ field }]),
          },
          datasetDefinitions: {
            remote_events: {
              name: 'remote_events',
              withheldColumns: ['secret'],
              properties: [{ name: 'pk' }, { name: 'grp' }, { name: 'secret' }, { name: 'payload' }, { name: 'tags' }, { name: 'json_value', logicalType: 'string' }],
            },
            orders: {
              name: 'orders',
              withheldColumns: ['secret'],
              properties: [
                { name: 'id', logicalType: 'integer' }, { name: 'amount', logicalType: 'number' },
                { name: 'secret' }, { name: 'notes', logicalType: 'array', items: { name: 'item', logicalType: 'string' } },
                { name: 'day', logicalType: 'date' }, { name: 'token', logicalType: 'binary' },
                { name: 'annotation', logicalType: 'object' },
              ],
            },
          },
        },
      },
    } as any,
    [
      {
        path: 'data/orders_local.parquet',
        sha256: localSha,
        role: 'data',
        byteSize: localBytes.length,
        identity: 'urn:test:ver:orders',
      },
    ]);

    // Confirm loadOperatorOwnerConfig(..., 'public') attaches public owner for disclosed available data
    const cfgPath = join(root, 'public-owners.json');
    await writeFile(
      cfgPath,
      JSON.stringify([
        {
          id: 'citj-public',
          directory: catDir,
          lockSha256,
          docspecBinary: binary,
          docspecSha256: sha256Hex,
          permittedRoots: [root],
        },
      ]),
    );
    const loadedPublic = await loadOperatorOwnerConfig(cfgPath, 'public');
    assert.equal(loadedPublic.owners.size, 1);
    const defaultPublicOwner = loadedPublic.owners.get('citj-public')!;
    assert.ok(defaultPublicOwner.reader && defaultPublicOwner.query);
    assert.equal(defaultPublicOwner.sql, undefined, 'Public SQL needs enablePublicSql');

    // Use allowInsecureRemoteHttp ONLY for local loopback test HTTP Range server on direct owner
    const owner = await createDocSpecCatalogOwner({
      directory: catDir,
      lockSha256,
      docspecBinary: binary,
      docspecSha256: sha256Hex,
      permittedRoots: [root],
      allowInsecureRemoteHttp: true,
    });
    const store = new CatalogStore(loadedPublic.registrations);
    const access = new CatalogAccess(store, new Map([['citj-public', owner]]));

    // 1. Remote compound-key point lookup reads bounded bytes + prunes row groups
    const pointRes = await access.read({
      catalogId: 'citj-public',
      catalogSha256,
      datasetId: 'urn:test:dataset:remote-events',
      versionId: 'urn:test:ver:remote',
      representationId: 'urn:test:rep:remote',
      limit: 10,
      columns: ['pk', 'grp', 'payload'],
      filters: [{ column: 'pk', op: 'eq', value: 9500 }],
      pointLookup: true,
    } as ExtendedReadRequest);
    assert.equal(pointRes.status, 'ok');
    assert.equal((pointRes as any).outcome, 'complete');
    assert.equal(pointRes.rows.length, 1);
    assert.deepEqual(exactObjectField(pointRes.rows[0], 'pk'), { $number: '9500' });
    assert.deepEqual(exactObjectField(pointRes.rows[0], 'payload'), { label: 'val-2-1500' });
    await assert.rejects(access.read({
      catalogId: 'citj-public', catalogSha256, datasetId: 'urn:test:dataset:remote-events',
      versionId: 'urn:test:ver:remote', representationId: 'urn:test:rep:remote',
      sort: [{ column: 'tags', direction: 'asc' }],
    } as ExtendedReadRequest), { code: 'disclosure_refused', status: 403 });
    for (const predicate of [
      { sort: [{ column: 'json_value', direction: 'asc' }] },
      { filters: [{ column: 'json_value', op: 'eq', value: '{}' }] },
    ]) {
      await assert.rejects(access.read({
        catalogId: 'citj-public', catalogSha256, datasetId: 'urn:test:dataset:remote-events',
        versionId: 'urn:test:ver:remote', representationId: 'urn:test:rep:remote', ...predicate,
      } as ExtendedReadRequest), { code: 'disclosure_refused', status: 403 });
    }
    // Remote read telemetry verifies partial range fetch + RG pruning
    const detailsText = JSON.stringify(pointRes.readEvidence?.details ?? {});
    assert.ok(!detailsText.includes('file://'), 'Public audience must strip private file:// URIs');
    const rawTel = (pointRes.readEvidence?.details as any)?.telemetry;
    const telBytesFetched = Number(rawTel?.bytesFetched?.$number ?? rawTel?.bytesFetched);
    const telRgPruned = Number(rawTel?.rowGroupsPruned?.$number ?? rawTel?.rowGroupsPruned);
    assert.ok(telBytesFetched < remoteBytes.length && telRgPruned >= 3, `unexpected telemetry: ${JSON.stringify(rawTel)}`);

    // 2. Exhausted-empty & ambiguous outcomes
    const emptyRes = await access.read({
      catalogId: 'citj-public',
      catalogSha256,
      datasetId: 'urn:test:dataset:remote-events',
      versionId: 'urn:test:ver:remote',
      representationId: 'urn:test:rep:remote',
      limit: 5,
      filters: [{ column: 'pk', op: 'eq', value: 999999 }],
      pointLookup: true,
    } as ExtendedReadRequest);
    assert.equal(emptyRes.status, 'ok');
    assert.equal((emptyRes as any).outcome, 'exhausted_empty');

    const ambRes = await access.read({
      catalogId: 'citj-public',
      catalogSha256,
      datasetId: 'urn:test:dataset:remote-events',
      versionId: 'urn:test:ver:remote',
      representationId: 'urn:test:rep:remote',
      limit: 5,
      filters: [{ column: 'grp', op: 'eq', value: 'a' }],
      pointLookup: true,
    } as ExtendedReadRequest);
    assert.equal((ambRes as any).outcome, 'ambiguous');

    // 3. HTTP Range faults -> incomplete vs interrupted
    rangeSrv.setMode('bad-cr');
    const incRes = await access.read({
      catalogId: 'citj-public',
      catalogSha256,
      datasetId: 'urn:test:dataset:remote-events',
      versionId: 'urn:test:ver:remote',
      representationId: 'urn:test:rep:remote',
      limit: 5,
    });
    assert.equal((incRes as any).outcome, 'incomplete');

    rangeSrv.setMode('reset');
    const itrRes = await access.read({
      catalogId: 'citj-public',
      catalogSha256,
      datasetId: 'urn:test:dataset:remote-events',
      versionId: 'urn:test:ver:remote',
      representationId: 'urn:test:rep:remote',
      limit: 5,
    });
    assert.equal((itrRes as any).outcome, 'interrupted');
    rangeSrv.setMode('ok');

    // 4. Disclosed columns enforced BEFORE reading or SQL planning (403 disclosure_refused)
    await assert.rejects(
      () =>
        access.read({
          catalogId: 'citj-public',
          catalogSha256,
          datasetId: 'urn:test:dataset:orders',
          versionId: 'urn:test:ver:orders',
          representationId: 'urn:test:rep:orders',
          limit: 5,
          columns: ['id', 'secret'],
        } as ExtendedReadRequest),
      (err: any) => err?.code === 'disclosure_refused' && err?.status === 403,
    );
    await assert.rejects(
      () =>
        access.sql({
          catalogId: 'citj-public',
          catalogSha256,
          bindings: {
            orders: {
              datasetId: 'urn:test:dataset:orders',
              versionId: 'urn:test:ver:orders',
              representationId: 'urn:test:rep:orders',
            },
          },
          sql: 'SELECT id, secret FROM orders',
          columnsByBinding: { orders: ['id', 'secret'] },
          limit: 5,
        } as ExtendedSqlRequest),
      (err: any) => err?.code === 'disclosure_refused' && err?.status === 403,
    );

    const orderBinding = {
      datasetId: 'urn:test:dataset:orders', versionId: 'urn:test:ver:orders',
      representationId: 'urn:test:rep:orders',
    };
    await assert.rejects(access.sql({
      catalogId: 'citj-public', catalogSha256, bindings: { orders: orderBinding },
      columnsByBinding: { orders: ['notes'] }, sql: 'SELECT notes[1] AS leaked FROM orders', limit: 5,
    }), { code: 'disclosure_refused', status: 403 });

    const pagingOwner = await createDocSpecCatalogOwner({
      directory: catDir, lockSha256, docspecBinary: binary, docspecSha256: sha256Hex,
      permittedRoots: [root],
      resolveReadShards: async () => ({
        shards: [{ path: localOrdersPq, byteSize: localBytes.length, sha256: localSha }],
        extraDetails: { schema: { private: 'native schema' }, releaseId: 'test-release' },
      }),
    });
    const paging = new CatalogAccess(store, new Map([['citj-public', pagingOwner]]));
    const pagingRequest = { catalogId: 'citj-public', catalogSha256, ...orderBinding, limit: 2 };
    assert.equal(pagingOwner.reader?.supportsStructuredRead, false);
    const sorted = await paging.read({
      ...pagingRequest, sort: [{ column: 'amount', direction: 'desc' }],
    } as ExtendedReadRequest);
    assert.equal(sorted.status, 'refused');
    assert.deepEqual(sorted.rows, []);
    const sourcePage = await paging.read(pagingRequest);
    assert.equal(sourcePage.rowOrder, 'source-row');
    assert.ok(sourcePage.readEvidence?.details);
    assert.equal(Object.hasOwn(sourcePage.readEvidence.details, 'schema'), false);
    assert.equal(sourcePage.readEvidence.details.releaseId, 'test-release');
    assert.ok(sourcePage.rows.every((row) => exactObjectField(row, 'annotation') === undefined));
    const structuredPage = await access.read({ ...pagingRequest, columns: ['id', 'annotation'] });
    assert.deepEqual(structuredPage.rows, [{ id: { $number: '1' } }, { id: { $number: '2' } }]);
    assert.deepEqual(sourcePage.rows.map((row) => exactObjectField(row, 'id')), [{ $number: '1' }, { $number: '2' }]);
    assert.equal(exactObjectField(sourcePage.rows[0], 'day'), '1970-01-03');
    assert.deepEqual(exactObjectField(sourcePage.rows[0], 'token'), { type: 'binary', encoding: 'base64', value: 'AQ==' });
    pagingOwner.close?.();

    const tied = await access.read({
      ...pagingRequest, columns: ['notes', 'id'], sort: [{ column: 'amount', direction: 'desc' }], limit: 4,
    } as ExtendedReadRequest);
    assert.deepEqual(tied.rows.map((row) => exactObjectField(row, 'id')), ['2', '1', '3', '4'].map(($number) => ({ $number })));
    assert.deepEqual(tied.rows.map((row) => exactObjectField(row, 'notes')), [[], [], [], []]);

    // 5. Bound continuation cursor + cursor mismatch refusal
    const page1 = await access.read({
      catalogId: 'citj-public',
      catalogSha256,
      datasetId: 'urn:test:dataset:orders',
      versionId: 'urn:test:ver:orders',
      representationId: 'urn:test:rep:orders',
      columns: ['id', 'amount'],
      sort: [
        { column: 'amount', direction: 'desc' },
        { column: 'id', direction: 'asc' },
      ],
      limit: 2,
    } as ExtendedReadRequest);
    assert.equal((page1 as any).outcome, 'more');
    assert.deepEqual(
      page1.rows.map((r) => Number((exactObjectField(r, 'id') as any).$number)),
      [2, 1],
    );
    assert.ok(page1.nextCursor);

    const page2 = await access.read({
      catalogId: 'citj-public',
      catalogSha256,
      datasetId: 'urn:test:dataset:orders',
      versionId: 'urn:test:ver:orders',
      representationId: 'urn:test:rep:orders',
      columns: ['id', 'amount'],
      sort: [
        { column: 'amount', direction: 'desc' },
        { column: 'id', direction: 'asc' },
      ],
      cursor: page1.nextCursor,
      limit: 2,
    } as ExtendedReadRequest);
    assert.equal((page2 as any).outcome, 'complete');
    assert.deepEqual(
      page2.rows.map((r) => Number((exactObjectField(r, 'id') as any).$number)),
      [3, 4],
    );

    await assert.rejects(
      () =>
        access.read({
          catalogId: 'citj-public',
          catalogSha256,
          datasetId: 'urn:test:dataset:orders',
          versionId: 'urn:test:ver:orders',
          representationId: 'urn:test:rep:orders',
          columns: ['id', 'amount'],
          sort: [{ column: 'id', direction: 'asc' }],
          cursor: page1.nextCursor,
          limit: 2,
        } as ExtendedReadRequest),
      (err: any) => err?.code === 'cursor_mismatch' && err?.status === 409,
    );

    // 6. MCP /api/mcp handler end-to-end
    const mcpInit = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, { access, store });
    assert.equal((mcpInit as any).result.protocolVersion, '2024-11-05');

    const mcpBrowse = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'catalog_browse', arguments: { catalogId: 'citj-public' } },
      },
      { access, store },
    );
    const ordersMeta = (mcpBrowse as any).result.structuredContent.datasets.find(
      (d: any) => d.id === 'urn:test:dataset:orders',
    );
    assert.deepEqual(ordersMeta.disclosedColumns, ['id', 'amount', 'notes', 'day', 'token', 'annotation']);

    const mcpSql = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'catalog_query',
          arguments: {
            catalogId: 'citj-public',
            catalogSha256,
            bindings: {
              orders: {
                datasetId: 'urn:test:dataset:orders',
                versionId: 'urn:test:ver:orders',
                representationId: 'urn:test:rep:orders',
              },
            },
            sql: 'SELECT id, amount FROM orders ORDER BY id',
            limit: 10,
          },
        },
      },
      { access, store },
    );
    assert.equal((mcpSql as any).result.structuredContent.status, 'ok');
    assert.equal((mcpSql as any).result.structuredContent.rows.length, 4);
  } finally {
    await rangeSrv.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('remote Parquet early exit avoids scanning trailing row groups and reuses cached footer', async () => {
  const pythonBin = resolvePyarrowPython();
  const root = await mkdtemp(join(tmpdir(), 'ddk-citj-earlyexit-'));
  const remotePq = join(root, 'remote_multi_rg.parquet');

  // Create Parquet file with 4 row groups (1000 rows each)
  runPython(
    pythonBin,
    `
import sys, pyarrow as pa, pyarrow.parquet as pq
w = pq.ParquetWriter(sys.argv[1], pa.schema([("pk", pa.int64()), ("val", pa.string())]), compression="NONE")
for rg in range(4):
    w.write_table(pa.table({
        "pk": list(range(rg * 1000, rg * 1000 + 1000)),
        "val": [f"row-{rg}-{i}" for i in range(1000)],
    }))
w.close()
`,
    [remotePq],
  );

  const { readFileSync } = await import('node:fs');
  const remoteBytes = readFileSync(remotePq);
  const rangeSrv = startRangeServer(remoteBytes);
  const remoteUrl = await rangeSrv.listen();

  try {
    clearParquetFooterCache();
    assert.equal(getParquetFooterCacheSize(), 0);

    // 1. Unsorted read with limit: 5 should exit early after row group 0
    const out1 = await queryRemoteParquetShards({
      shards: [{ url: remoteUrl, byteSize: remoteBytes.length }],
      limit: 5,
      offset: 0,
      deadline: Date.now() + 10000,
      allowInsecureHttp: true,
    });
    assert.equal(out1.outcome, 'more');
    assert.equal(out1.rows.length, 5);
    assert.equal(out1.hasMore, true);
    assert.equal(out1.totalMatched, 5);
    // Verified: Only 1 row group scanned, remaining 3 trailing row groups were NOT scanned!
    assert.equal(out1.telemetry.rowGroupsScanned, 1);
    assert.equal(out1.telemetry.rowGroupsTotal, 4);
    assert.ok(getParquetFooterCacheSize() >= 1, 'Footer metadata should be cached');

    const reqsAfterFirst = rangeSrv.getRequests();
    assert.ok(
      reqsAfterFirst >= 2 && reqsAfterFirst <= 3,
      `Initial read should perform 1 tail and 1-2 coalesced column data requests (got ${reqsAfterFirst})`,
    );

    // 2. Second read (page 2) should hit footer cache without refetching tail
    const out2 = await queryRemoteParquetShards({
      shards: [{ url: remoteUrl, byteSize: remoteBytes.length }],
      limit: 5,
      offset: 5,
      deadline: Date.now() + 10000,
      allowInsecureHttp: true,
    });
    assert.equal(out2.outcome, 'more');
    assert.equal(out2.rows.length, 5);
    assert.equal(out2.hasMore, true);
    assert.equal(out2.telemetry.rowGroupsScanned, 1);

    const reqsAfterSecond = rangeSrv.getRequests();
    // Cache hit: only fetched the column data range(s), no tail range fetch!
    const deltaReqs = reqsAfterSecond - reqsAfterFirst;
    assert.ok(
      deltaReqs >= 1 && deltaReqs <= 2 && deltaReqs < reqsAfterFirst,
      `Repeated read should only fetch column data ranges without tail (got ${deltaReqs} vs initial ${reqsAfterFirst})`,
    );

    // 3. Compare with sorted query: must scan all 4 row groups to establish order
    const outSorted = await queryRemoteParquetShards({
      shards: [{ url: remoteUrl, byteSize: remoteBytes.length }],
      sort: [{ column: 'pk', direction: 'asc' }],
      limit: 5,
      offset: 0,
      deadline: Date.now() + 10000,
      allowInsecureHttp: true,
    });
    assert.equal(outSorted.rows.length, 5);
    assert.equal(outSorted.telemetry.rowGroupsScanned, 4, 'Sorted query must scan all row groups');
  } finally {
    await rangeSrv.close();
    await rm(root, { recursive: true, force: true });
    clearParquetFooterCache();
  }
});
