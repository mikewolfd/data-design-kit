import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CatalogSnapshot } from '../../src/domain/types';
import {
  CloudflareR2ObjectStore,
  EdgeViewerError,
  parseCloudflareRegistrations,
  sha256HexWeb,
} from '../../src/server/cloudflare-platform';
import { createPlatformContainer } from '../../src/server/container';
import { queryRemoteParquetShards } from '../../src/server/hyparquet-shards';
import { SereneDbSearchClient } from '../../src/server/serenedb-search';

const VIEWER_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const utf8 = new TextEncoder();

interface PointerBundleFixtures {
  files: Map<string, Uint8Array>;
  catalogSha: string;
  lockSha: string;
  manifestSha: string;
}

async function buildPointerBundleFixtures(
  relDir: string,
  title: string,
  catalogIdSuffix: string,
): Promise<PointerBundleFixtures> {
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const catalogDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf8'));
  const reportDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.report.json'), 'utf8'));
  const lockDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf8'));

  catalogDoc.id = `${catalogDoc.id}:${catalogIdSuffix}`;
  catalogDoc.project = { ...(catalogDoc.project ?? {}), id: title };
  const catalogBytes = utf8.encode(JSON.stringify(catalogDoc));
  const reportBytes = utf8.encode(JSON.stringify(reportDoc));
  const catalogSha = await sha256HexWeb(catalogBytes);
  const reportSha = await sha256HexWeb(reportBytes);

  lockDoc.extensions['urn:ddk:catalog:output-set'] = lockDoc.extensions['urn:ddk:catalog:output-set'].map(
    (entry: any) =>
      entry.path === 'catalog.ddk.json'
        ? { ...entry, sha256: catalogSha }
        : entry.path === 'catalog.report.json'
          ? { ...entry, sha256: reportSha }
          : entry,
  );
  const lockBytes = utf8.encode(JSON.stringify(lockDoc));
  const lockSha = await sha256HexWeb(lockBytes);

  const lockKey = `${relDir}/catalog/catalog.lock.json`;
  const catKey = `${relDir}/catalog/catalog.ddk.json`;
  const repKey = `${relDir}/catalog/catalog.report.json`;
  const manifestDoc = {
    release_id: catalogIdSuffix,
    catalog_artifacts: [
      { name: 'catalog.lock.json', remote_key: lockKey, sha256: lockSha, size: lockBytes.byteLength },
      { name: 'catalog.ddk.json', remote_key: catKey, sha256: catalogSha, size: catalogBytes.byteLength },
      { name: 'catalog.report.json', remote_key: repKey, sha256: reportSha, size: reportBytes.byteLength },
    ],
  };
  const manifestBytes = utf8.encode(JSON.stringify(manifestDoc));
  const manifestSha = await sha256HexWeb(manifestBytes);
  const manifestKey = `${relDir}/release.manifest.json`;
  const pointerBytes = utf8.encode(
    JSON.stringify({
      schema_version: 'ddk-remote-pointer-v1',
      release_manifest: { remote_key: manifestKey, sha256: manifestSha, size: manifestBytes.byteLength },
    }),
  );

  const files = new Map<string, Uint8Array>([
    ['current.json', pointerBytes],
    [manifestKey, manifestBytes],
    [lockKey, lockBytes],
    [catKey, catalogBytes],
    [repKey, reportBytes],
  ]);
  return { files, catalogSha, lockSha, manifestSha };
}

test('CloudflareR2ObjectStore and HttpRangeSession send explicit ddk-viewer/0.1 User-Agent on HEAD and GET', async () => {
  const seenStoreHeaders: Array<{ method: string; ua: string | null }> = [];
  const sample = utf8.encode('PAR1helloPAR1');
  const store = new CloudflareR2ObjectStore({
    publicBaseUrl: 'https://edge-r2.example.org/',
    fetchImpl: async (_input, init) => {
      const headers = new Headers(init?.headers);
      const method = String(init?.method ?? 'GET');
      seenStoreHeaders.push({ method, ua: headers.get('user-agent') });
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'content-length': String(sample.byteLength), etag: '"sample-etag"' },
        });
      }
      return new Response(sample.subarray(0, 4), {
        status: 206,
        headers: {
          'content-range': `bytes 0-3/${sample.byteLength}`,
          'content-length': '4',
          etag: '"sample-etag"',
        },
      });
    },
  });

  await store.head('bucket/obj.parquet');
  const got = await store.getBytes('bucket/obj.parquet', { offset: 0, length: 4 });
  assert.equal(new TextDecoder().decode(got), 'PAR1');
  assert.deepEqual(seenStoreHeaders, [
    { method: 'HEAD', ua: 'ddk-viewer/0.1' },
    { method: 'GET', ua: 'ddk-viewer/0.1' },
  ]);

  const parquetBytes = readFileSync(resolve(VIEWER_ROOT, 'fixtures/congress-data/members.parquet'));
  const seenRangeUas: Array<{ method: string; ua?: string }> = [];
  const server = http.createServer((req, res) => {
    seenRangeUas.push({
      method: req.method ?? '',
      ua: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
    });
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': String(parquetBytes.byteLength),
        'Accept-Ranges': 'bytes',
        ETag: '"members-etag"',
      });
      res.end();
      return;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
    if (!match) {
      res.writeHead(416);
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), parquetBytes.byteLength - 1);
    const slice = parquetBytes.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${parquetBytes.byteLength}`,
      'Content-Length': String(slice.byteLength),
      ETag: '"members-etag"',
    });
    res.end(slice);
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const addr = server.address() as { port: number };
    const out = await queryRemoteParquetShards({
      shards: [{ url: `http://127.0.0.1:${addr.port}/members.parquet` }],
      limit: 2,
      offset: 0,
      deadline: Date.now() + 10_000,
      allowInsecureHttp: true,
    });
    assert.ok(out.rows.length > 0);
    assert.ok(seenRangeUas.some((h) => h.method === 'HEAD' && h.ua === 'ddk-viewer/0.1'));
    assert.ok(seenRangeUas.some((h) => h.method === 'GET' && h.ua === 'ddk-viewer/0.1'));
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test('CloudflareEdgeCatalogService mounts multiple publicBaseUrl origins via pointerKey, rotates live pointers, and fails closed on tampering', async () => {
  const originAR1 = await buildPointerBundleFixtures('ddk/releases/r1', 'Origin A R1', 'a-r1');
  const originAR2 = await buildPointerBundleFixtures('ddk/releases/r2', 'Origin A R2', 'a-r2');
  const originB = await buildPointerBundleFixtures('ddk/releases/b1', 'Origin B', 'b-1');

  let activeOriginAFiles = originAR1.files;
  let originAKeyPrefix = 'ddk/current.json';
  const fetchLog: string[] = [];

  const container = createPlatformContainer({
    provider: 'cloudflare',
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      const key = url.pathname.replace(/^\/+/, '');
      fetchLog.push(`${url.host}/${key}`);
      let bytes: Uint8Array | undefined;
      if (url.host === 'origin-a.example.org') {
        bytes = key === originAKeyPrefix ? activeOriginAFiles.get('current.json') : activeOriginAFiles.get(key);
      } else if (url.host === 'origin-b.example.org') {
        bytes = key === 'sr/current.json' ? originB.files.get('current.json') : originB.files.get(key);
      }
      if (!bytes) {
        return new Response('missing', { status: 404 });
      }
      return new Response(bytes as unknown as BodyInit, {
        status: 200,
        headers: { 'content-type': 'application/json', etag: `"${bytes.byteLength}"` },
      });
    },
    registrations: parseCloudflareRegistrations({
      DDK_CATALOG_REGISTRATIONS: JSON.stringify([
        {
          id: 'ct-shadow',
          prefix: '',
          publicBaseUrl: 'https://origin-a.example.org',
          pointerKey: 'ddk/current.json',
          searchSourceMap: { 'archive-documents': { dataset: 'observations', allowSnippetFields: ['body'] } },
        },
        {
          id: 'sr-shadow',
          prefix: '',
          publicBaseUrl: 'https://origin-b.example.org',
          pointerKey: 'sr/current.json',
        },
      ]),
    }),
  });

  const snapA1 = await container.catalogService.snapshot('ct-shadow');
  assert.equal(snapA1.title, 'Origin A R1');
  assert.equal(snapA1.identity.lockSha256, originAR1.lockSha);
  assert.deepEqual(snapA1.searchSourceMap, {
    'archive-documents': { dataset: 'observations', allowSnippetFields: ['body'] },
  });

  // Warm hit checks current.json only and skips manifest/lock/catalog refetches
  const beforeWarmCount = fetchLog.length;
  const snapA1Warm = await container.catalogService.snapshot('ct-shadow');
  assert.equal(snapA1Warm.identity.catalogSha256, originAR1.catalogSha);
  assert.equal(fetchLog.length - beforeWarmCount, 1);
  assert.equal(fetchLog[fetchLog.length - 1], 'origin-a.example.org/ddk/current.json');

  // Second origin works independently in the same service
  const snapB = await container.catalogService.snapshot('sr-shadow');
  assert.equal(snapB.title, 'Origin B');
  assert.equal(snapB.identity.lockSha256, originB.lockSha);

  // Live pointer rotation picks up R2 automatically
  activeOriginAFiles = originAR2.files;
  const snapA2 = await container.catalogService.snapshot('ct-shadow');
  assert.equal(snapA2.title, 'Origin A R2');
  assert.equal(snapA2.identity.lockSha256, originAR2.lockSha);

  // Tampering manifest, lock, or catalog fails closed with 409 digest_mismatch
  for (const targetKey of [
    'ddk/releases/b1/release.manifest.json',
    'ddk/releases/b1/catalog/catalog.lock.json',
    'ddk/releases/b1/catalog/catalog.ddk.json',
  ]) {
    const tampered = new Map(originB.files);
    tampered.set(targetKey, utf8.encode('{"tampered":true}'));
    const failContainer = createPlatformContainer({
      provider: 'cloudflare',
      fetchImpl: async (input) => {
        const key = new URL(String(input)).pathname.replace(/^\/+/, '');
        const b = key === 'sr/current.json' ? tampered.get('current.json') : tampered.get(key);
        return b
          ? new Response(b as unknown as BodyInit, { status: 200 })
          : new Response('missing', { status: 404 });
      },
      registrations: [
        { id: 'sr-tampered', prefix: '', publicBaseUrl: 'https://origin-b.example.org', pointerKey: 'sr/current.json' },
      ],
    });
    await assert.rejects(
      () => failContainer.catalogService.snapshot('sr-tampered'),
      (err: any) => err instanceof EdgeViewerError && err.code === 'digest_mismatch' && err.status === 409,
    );
  }

  // Missing both lockSha256 and pointerKey fails closed at registration parse time
  assert.throws(
    () =>
      parseCloudflareRegistrations({
        DDK_CATALOG_REGISTRATIONS: JSON.stringify([{ id: 'broken', prefix: 'x' }]),
      }),
    (err: any) => err instanceof EdgeViewerError && err.code === 'invalid_config' && err.status === 500,
  );
});

test('SereneDbSearchClient searchSourceMap maps virtual sources and allowSnippetFields while redacting undisclosed fields', async () => {
  let capturedWire: Record<string, any> | undefined;
  const client = new SereneDbSearchClient({
    baseUrl: 'https://serenedb.example.org',
    fetchImpl: async (input, init) => {
      const url = String(input);
      assert.equal(new Headers(init?.headers).get('user-agent'), 'ddk-viewer/0.1');
      if (url.endsWith('/v1/search')) {
        capturedWire = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            configVersion: 'cv-map-1',
            hasMore: false,
            results: [
              {
                id: 'archive-documents:doc-1',
                source_id: 'archive-documents',
                member_key: 'doc-1',
                title: 'Hearing transcript',
                snippet: { field: 'body', text: 'Appropriations testimony text', spans: [{ start: 0, end: 14 }] },
                facets: { committee_keys: ['hsap00'], internal_email: 'hidden@example.org' },
                dates: { document_date: '2026-01-10', internal_review_at: '2026-01-11' },
              },
              {
                id: 'archive-documents:doc-2',
                source_id: 'archive-documents',
                member_key: 'doc-2',
                title: 'Secret notes hit',
                snippet: { field: 'secret_notes', text: 'Undisclosed reviewer note', spans: [] },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });

  const snapshot = {
    id: 'congressional-tech',
    audience: 'public',
    searchSourceMap: {
      'archive-documents': { dataset: 'detail', allowSnippetFields: ['body'] },
    },
    catalog: {
      id: 'urn:ct:catalog',
      datasets: [{ id: 'urn:ct:detail', alias: 'detail' }],
      versions: [{ id: 'urn:ddk:version:detail:v1', dataset: 'detail' }],
      releases: [{ id: 'urn:ddk:release:r1', members: ['urn:ddk:version:detail:v1'] }],
      extensions: {
        'urn:ddk:catalog:assembly': {
          disclosedDefinitionPaths: {
            detail: [[{ field: 'link_key' }], [{ field: 'committee_keys' }], [{ field: 'document_date' }]],
          },
        },
      },
    },
    definitions: {
      detail: {
        properties: [
          { name: 'link_key', logicalType: 'string' },
          { name: 'committee_keys', logicalType: 'string' },
          { name: 'document_date', logicalType: 'string' },
        ],
      },
    },
  } as unknown as CatalogSnapshot;

  await client.search(
    { query: 'appropriations', identifier: null, limit: 5 } as any,
    { snapshot, audience: 'public' },
  );
  assert.equal(Object.hasOwn(capturedWire ?? {}, 'identifier'), false);

  await client.search(
    { query: 'appropriations', identifier: '   ' },
    { snapshot, audience: 'public' },
  );
  assert.equal(Object.hasOwn(capturedWire ?? {}, 'identifier'), false);

  await client.search(
    { query: 'appropriations', identifier: 'CHRG-119hhrg1' },
    { snapshot, audience: 'public' },
  );
  assert.equal(capturedWire?.identifier, 'CHRG-119hhrg1');

  const res = (await client.search(
    { query: 'appropriations', dataset: 'detail' },
    { snapshot, audience: 'public' },
  )) as any;

  assert.deepEqual(capturedWire?.filters?.source_id, ['archive-documents']);
  assert.equal(res.results.length, 2);
  assert.equal(res.results[0].snippet.text, 'Appropriations testimony text');
  assert.equal(res.results[0].snippet.redacted, undefined);
  assert.deepEqual(res.results[0].facets, { committee_keys: ['hsap00'] });
  assert.deepEqual(res.results[0].dates, { document_date: '2026-01-10' });
  assert.deepEqual(res.results[0].locator, {
    catalogId: 'congressional-tech',
    dataset: 'detail',
    datasetId: 'urn:ct:detail',
    primaryKey: { member_key: 'doc-1' },
    versionId: 'urn:ddk:version:detail:v1',
  });
  assert.equal(res.results[1].snippet.redacted, true);
  assert.equal(res.results[1].snippet.text, '');
});

function buildWideParquetFixture(numCols = 12, numRows = 20): Uint8Array {
  const candidates = [
    process.env.DDK_TEST_PYTHON,
    process.env.VIRTUAL_ENV ? join(process.env.VIRTUAL_ENV, 'bin', 'python') : undefined,
    resolve(VIEWER_ROOT, '../.venv/bin/python'),
    'python3',
  ].filter((v): v is string => Boolean(v));
  let pythonBin: string | undefined;
  for (const cand of candidates) {
    try {
      execFileSync(cand, ['-c', 'import pyarrow, pyarrow.parquet'], { stdio: 'ignore' });
      pythonBin = cand;
      break;
    } catch {}
  }
  assert.ok(pythonBin, 'PyArrow Python required for wide Parquet coalescing test');
  const tmpDir = mkdtempSync(join(tmpdir(), 'ddk-wide-pq-'));
  try {
    const outPath = join(tmpDir, 'wide.parquet');
    execFileSync(
      pythonBin,
      [
        '-c',
        `import sys, pyarrow as pa, pyarrow.parquet as pq
cols = {f"c{i}": [f"v-{i}-{r}" if i > 0 else r for r in range(${numRows})] for i in range(${numCols})}
pq.write_table(pa.table(cols), sys.argv[1])`,
        outPath,
      ],
      { stdio: 'pipe' },
    );
    return new Uint8Array(readFileSync(outPath));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('queryRemoteParquetShards coalesces unfiltered multi-column reads and narrows row windows', async () => {
  const parquetBytes = buildWideParquetFixture(12, 20);
  let rangeGetCount = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': String(parquetBytes.byteLength),
        'Accept-Ranges': 'bytes',
        ETag: '"wide-coalesce-etag"',
      });
      res.end();
      return;
    }
    rangeGetCount++;
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
    if (!match) {
      res.writeHead(416);
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), parquetBytes.byteLength - 1);
    const slice = parquetBytes.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${parquetBytes.byteLength}`,
      'Content-Length': String(slice.byteLength),
      ETag: '"wide-coalesce-etag"',
    });
    res.end(slice);
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const addr = server.address() as { port: number };
    const out = await queryRemoteParquetShards({
      shards: [{ url: `http://127.0.0.1:${addr.port}/wide-coalesce.parquet` }],
      limit: 3,
      offset: 5,
      deadline: Date.now() + 10_000,
      allowInsecureHttp: true,
    });
    assert.equal(out.rows.length, 3);
    assert.equal(out.hasMore, true);
    assert.deepEqual(
      out.rows.map((r) => (r.c0 as any).$number),
      ['5', '6', '7'],
    );
    assert.ok(
      out.columns.length === 12 && rangeGetCount <= 6,
      `Expected coalesced Range requests <= 6 for ${out.columns.length} columns, got ${rangeGetCount}`,
    );
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});
