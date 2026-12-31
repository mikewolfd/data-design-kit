import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CatalogSnapshot } from '../../src/domain/types';
import { GET as referenceGet } from '../../src/pages/api/catalogs/[id]/reference';
import { CatalogStore } from '../../src/server/catalog-store';
import { discoverRecordLinks } from '../../src/server/record-links';
import {
  CloudflareEdgeCatalogService,
  CloudflareR2ObjectStore,
  EdgeViewerError,
  parseCloudflareRegistrations,
  sha256HexWeb,
} from '../../src/server/cloudflare-platform';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { readOffers } from '../../src/lib/offers';
import { list, pin } from './published-list';
import { createPlatformContainer, resolveRequestContainer, setTestPlatformContainer } from '../../src/server/container';
import {
  clearParquetFooterCache,
  getParquetFooterCacheSize,
  queryRemoteParquetShards,
} from '../../src/server/hyparquet-shards';
import { snappyUncompressor as snappyWorkerdUncompressor } from '../../src/server/hysnappy-workerd';
import { SereneDbSearchClient } from '../../src/server/serenedb-search';
import { configuredViewerTheme } from '../../src/server/theme';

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
  reportPadding = 0,
  configure?: (catalog: any) => void,
  catalogPadding = 0,
): Promise<PointerBundleFixtures> {
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const catalogDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf8'));
  const reportDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.report.json'), 'utf8'));
  const lockDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf8'));

  catalogDoc.id = `${catalogDoc.id}:${catalogIdSuffix}`;
  catalogDoc.project = { ...(catalogDoc.project ?? {}), id: title };
  configure?.(catalogDoc);
  const catalogBytes = utf8.encode(JSON.stringify(catalogDoc) + ' '.repeat(catalogPadding));
  const reportBytes = utf8.encode(JSON.stringify(reportDoc) + ' '.repeat(reportPadding));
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

test('the edge cache keeps six small snapshots and admits an oversized snapshot by itself', async () => {
  const ids = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'oversized'];
  const files = new Map<string, Uint8Array>();
  const registrations = [];
  for (const id of ids) {
    // Six 3 MiB releases fit the new budget. The last one spans two legal 12 MiB files.
    const padBytes = (id === 'oversized' ? 12 : 3) * 1024 * 1024;
    const fixture = await buildPointerBundleFixtures(id, id, id, padBytes, undefined, id === 'oversized' ? padBytes : 0);
    for (const [path, bytes] of fixture.files) files.set(path, bytes);
    registrations.push({ id, prefix: `${id}/catalog`, lockSha256: fixture.lockSha });
  }
  const service = new CloudflareEdgeCatalogService(new CloudflareR2ObjectStore({
    publicBaseUrl: 'https://edge-r2.example.org',
    fetchImpl: async (input) => {
      const bytes = files.get(new URL(String(input)).pathname.slice(1));
      return bytes ? new Response(bytes as unknown as BodyInit) : new Response(null, { status: 404 });
    },
  }), registrations);

  const first = await service.snapshot('first');
  for (const id of ['second', 'third', 'fourth', 'fifth', 'sixth']) {
    await service.snapshot(id);
  }
  assert.equal(await service.snapshot('first'), first);

  const oversized = await service.snapshot('oversized');
  assert.equal(await service.snapshot('oversized'), oversized);
  assert.notEqual(await service.snapshot('first'), first);
  assert.notEqual(await service.snapshot('oversized'), oversized);
});

test('public object-store GET and HEAD refuse redirects without making a second request', async () => {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === '/object') res.writeHead(307, { Location: '/redirected' }).end();
    else res.writeHead(200).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address() as { port: number };
    const store = new CloudflareR2ObjectStore({ publicBaseUrl: `http://127.0.0.1:${port}` });
    for (const request of [() => store.getBytes('object'), () => store.head('object')])
      await assert.rejects(request, { code: 'storage_error', status: 502 });
    assert.deepEqual(requests, ['GET /object', 'HEAD /object']);
  } finally {
    server.close();
  }
});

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
      if (url.endsWith('/v1/catalogs')) {
        return Response.json({
          configVersion: 'a'.repeat(64), preparedFields: {
            key: 'member_key', title: 'title', url: 'source_url', text: ['body'],
            identifiers: 'identifiers', date_default: 'document_date', page_offsets: { body: 'page_offsets' },
          },
          filterFields: [{ name: 'committee_keys', column: 'committee_keys' }],
          dateFields: [{ name: 'document_date', column: 'document_date' }],
        });
      }
      if (url.endsWith('/v1/search')) {
        capturedWire = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            configVersion: 'a'.repeat(64),
            hasMore: false,
            request: capturedWire,
            results: [
              {
                id: 'archive-documents:0001020304050607',
                source_id: 'archive-documents',
                member_key: '0001020304050607',
                title: 'Hearing transcript',
                passage: { id: 'native-passage', field: 'body', start: 0, end: 14 },
                snippet: { field: 'body', text: 'Appropriations testimony text', spans: [{ start: 0, end: 14 }] },
                facets: { committee_keys: ['hsap00'], internal_email: 'hidden@example.org' },
                dates: { document_date: '2026-01-10', internal_review_at: '2026-01-11' },
              },
              {
                id: 'archive-documents:08090a0b0c0d0e0f',
                source_id: 'archive-documents',
                member_key: '08090a0b0c0d0e0f',
                title: 'Secret notes hit',
                snippet: { field: 'secret_notes', text: 'Undisclosed reviewer note', spans: [] },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/facets')) {
        assert.equal(JSON.parse(String(init?.body)).field, 'committee_keys');
        return Response.json({ field: 'committee_keys', request: JSON.parse(String(init?.body)).request, configVersion: 'a'.repeat(64), values: [{ value: 'hsap00' }] });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const snapshot = {
    id: 'congressional-tech',
    audience: 'public',
    searchSourceMap: {
      'archive-documents': {
        dataset: 'detail', keyFields: ['link_key'], keyEncoding: 'hex', allowSnippetFields: ['body'],
        snippetSourceFields: { title: [
          'archive_title', 'meeting_ref_title', 'usable_link_text', 'filename', 'link_text', 'package_id', 'link_key',
        ] },
      },
    },
    catalog: {
      id: 'urn:ct:catalog',
      datasets: [{ id: 'urn:ct:detail', alias: 'detail' }],
      identities: [{
        dataset: 'detail', kind: 'key', fields: [{ path: [{ field: 'link_key' }], virtual: false }],
      }],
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
          { name: 'link_key', logicalType: 'string', physicalType: 'fixed[8]' },
          { name: 'committee_keys', logicalType: 'array', items: { name: 'item', logicalType: 'string' } },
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

  await assert.rejects(client.search(
    { query: 'appropriations', identifier: 'CHRG-119hhrg1' }, { snapshot, audience: 'public' },
  ), { code: 'invalid_search_request', status: 400 });

  const res = (await client.search(
    { query: 'appropriations', dataset: 'detail' },
    { snapshot, audience: 'public' },
  )) as any;

  assert.equal(capturedWire?.source_id, 'archive-documents');
  assert.equal(res.results.length, 2);
  assert.deepEqual(res.results[0].snippet, { redacted: true, text: '', highlights: [] });
  const withTitle = structuredClone(snapshot);
  const titleMapping = withTitle.searchSourceMap?.['archive-documents'];
  assert.ok(titleMapping && typeof titleMapping !== 'string' && titleMapping.snippetSourceFields?.title);
  const withTitleGrants = (withTitle.catalog.extensions!['urn:ddk:catalog:assembly'] as any).disclosedDefinitionPaths.detail;
  for (const name of titleMapping.snippetSourceFields.title) {
    if (name === 'link_key') continue;
    withTitle.definitions.detail!.properties!.push({ name, logicalType: 'string' });
    withTitleGrants.push([{ field: name }]);
  }
  const { results: [bodyHit] } = await client.search({ dataset: 'detail' }, { snapshot: withTitle }) as any;
  assert.equal(bodyHit.snippet.text, 'Appropriations testimony text');
  assert.equal(bodyHit.snippet.redacted, undefined);
  assert.equal(Object.hasOwn(res.results[0], 'passage'), false);
  assert.equal(Object.hasOwn(res.results[0], 'title'), false);
  assert.deepEqual(res.results[0].facets, {});
  await assert.rejects(client.facets({ dataset: 'detail', field: 'committee_keys' }, { snapshot }),
    { code: 'invalid_search_request', status: 400 });
  const withItems = structuredClone(snapshot);
  (withItems.catalog.extensions!['urn:ddk:catalog:assembly'] as any).disclosedDefinitionPaths.detail
    .push([{ field: 'committee_keys' }, { each: true }]);
  const { results: [fullyGranted] } = await client.search({ dataset: 'detail' }, { snapshot: withItems }) as any;
  assert.deepEqual(fullyGranted.facets, { committee_keys: ['hsap00'] });
  assert.deepEqual((await client.facets({ dataset: 'detail', field: 'committee_keys' }, { snapshot: withItems })).facets,
    { committee_keys: [{ value: 'hsap00' }] });
  assert.deepEqual(res.results[0].dates, { document_date: '2026-01-10' });
  assert.deepEqual(res.results[0].locator, {
    catalogId: 'congressional-tech',
    dataset: 'detail',
    datasetId: 'urn:ct:detail',
    primaryKey: { link_key: '0001020304050607' },
    versionId: null,
  });
  assert.equal(res.results[1].snippet.redacted, true);
  assert.equal(res.results[1].snippet.text, '');
});

function findPyArrowPython(): string {
  const candidates = [
    process.env.DDK_TEST_PYTHON,
    process.env.VIRTUAL_ENV ? join(process.env.VIRTUAL_ENV, 'bin', 'python') : undefined,
    resolve(VIEWER_ROOT, '../.venv/bin/python'),
    'python3',
  ].filter((v): v is string => Boolean(v));
  for (const cand of candidates) {
    try {
      execFileSync(cand, ['-c', 'import pyarrow, pyarrow.parquet'], { stdio: 'ignore' });
      return cand;
    } catch {}
  }
  assert.fail('PyArrow Python required for Parquet tests');
}

function buildParquetFromColumns(
  columns: Record<string, (string | number)[]>,
  opts?: { compression?: 'NONE' | 'SNAPPY' },
): Uint8Array {
  const pythonBin = findPyArrowPython();
  const tmpDir = mkdtempSync(join(tmpdir(), 'ddk-pq-'));
  try {
    const outPath = join(tmpDir, 'part.parquet');
    const jsonPath = join(tmpDir, 'cols.json');
    writeFileSync(jsonPath, JSON.stringify(columns));
    execFileSync(
      pythonBin,
      [
        '-c',
        `import json, sys, pyarrow as pa, pyarrow.parquet as pq
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    cols = json.load(f)
pq.write_table(pa.table(cols), sys.argv[2], compression=sys.argv[3])`,
        jsonPath,
        outPath,
        opts?.compression ?? 'SNAPPY',
      ],
      { stdio: 'pipe' },
    );
    return new Uint8Array(readFileSync(outPath));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function buildWideParquetFixture(numCols = 12, numRows = 20): Uint8Array {
  const cols: Record<string, (string | number)[]> = {};
  for (let i = 0; i < numCols; i++) {
    cols[`c${i}`] = Array.from({ length: numRows }, (_, r) => (i > 0 ? `v-${i}-${r}` : r));
  }
  return buildParquetFromColumns(cols);
}

const referenceOrigin = 'https://spicygov.ai';
const referenceQuery = 'datasetId=urn%3Addk%3Adataset%3Aagency-stats';

async function referenceRequest(query: string, origin = referenceOrigin, signal?: AbortSignal) {
  const url = new URL('https://ddk.example/api/catalogs/spicyregs/reference?' + query);
  const request = new Request(url, { headers: origin ? { origin } : {}, signal });
  const response = await referenceGet({ params: { id: 'spicyregs' }, url, request } as unknown as Parameters<typeof referenceGet>[0]);
  assert.equal(response.headers.get('vary'), 'Origin');
  assert.equal(response.headers.get('access-control-allow-origin'), origin === referenceOrigin ? origin : null);
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
  return { status: response.status, body: await response.json() };
}

test('a reference feed rejects other origins, extra inputs and incomplete page pins before reading', async (t) => {
  const container = createPlatformContainer({
    registrations: [{ id: 'spicyregs', prefix: 'test/catalog', lockSha256: 'a'.repeat(64) }],
    objectStore: {
      head: async () => assert.fail('Unexpected object lookup'),
      getBytes: async () => assert.fail('Unexpected read'),
    },
  });
  setTestPlatformContainer(container);
  t.after(() => setTestPlatformContainer(undefined));
  const closed = await referenceRequest(referenceQuery, '');
  assert.equal(closed.status, 404, 'a list without feeds opens none');
  container.catalogService.offers = () => readOffers(profile);
  const pins = '&catalogSha256=' + 'a'.repeat(64) + '&fileVersion=' + 'b'.repeat(64);
  for (const origin of ['https://spicygov.ai.example', 'http://spicygov.ai', 'null'])
    assert.equal((await referenceRequest(referenceQuery, origin)).status, 403);
  for (const query of [
    '',
    referenceQuery + '&' + referenceQuery, referenceQuery + '&limit=1',
    referenceQuery + '&url=https://other.example', referenceQuery + '&catalogId=spicygov',
    referenceQuery + '&cursor=abc', referenceQuery + '&catalogSha256=' + 'a'.repeat(64),
    referenceQuery + '&cursor=abc&catalogSha256=bad',
    referenceQuery + '&cursor=abc&catalogSha256=' + 'a'.repeat(64),
    referenceQuery + '&fileVersion=' + 'a'.repeat(64),
    referenceQuery + '&cursor=abc&cursor=abc' + pins,
    referenceQuery + pins + '&fileVersion=' + 'b'.repeat(64),
    referenceQuery + pins.slice(0, -1), referenceQuery + pins + '&cursor=',
  ]) assert.equal((await referenceRequest(query)).status, 400, query);
});

test('a reference feed reads only the reviewed public file in the selected release and pins each page', async (t) => {
  const datasetId = 'urn:ddk:dataset:agency-stats';
  const location = 'https://data.spicy-regs.dev/agency_stats.parquet';
  const fixture = await buildPointerBundleFixtures('test', 'SpicyRegs', 'reference', 0, (catalog) => {
    catalog.id = 'urn:ddk:catalog:civictechdc-spicy-regs';
    catalog.datasets[0].id = datasetId;
    catalog.datasets[1].id = 'urn:ddk:dataset:discovery-signals';
    const assembly = catalog.extensions['urn:ddk:catalog:assembly'];
    assembly.datasetDefinitions.observations.properties = [{ name: 'c0', logicalType: 'integer' }];
    assembly.disclosedDefinitionPaths.observations = [[{ field: 'c0' }]];
    // The earlier release retains its original, unreadable representation.
    Object.assign(catalog.representations[1], {
      location, sourceMode: 'live_external', mediaType: 'application/vnd.apache.parquet',
      byteSize: 42, rowCount: 1, // The publisher has already refreshed the file.
    });
    Object.assign(catalog.representations[3], {
      location: 'https://data.spicy-regs.dev/discovery_signals.parquet',
      sourceMode: 'live_external', mediaType: 'application/vnd.apache.parquet',
    });
  });
  const container = createPlatformContainer({
    registrations: [{ id: 'spicyregs', prefix: 'test/catalog', lockSha256: fixture.lockSha }],
    objectStore: {
      head: async () => assert.fail('Unexpected object lookup'),
      getBytes: async (key) => fixture.files.get(key)!,
    },
  });
  const published = await container.catalogService.snapshot('spicyregs');
  const [stats, signals] = published.catalog.datasets;
  container.catalogService.offers = () => readOffers({
    feeds: [{
      catalog: 'spicyregs', origin: referenceOrigin,
      tables: [
        { dataset: stats!.alias, location },
        { dataset: signals!.alias, location: 'https://data.spicy-regs.dev/discovery_signals.parquet' },
      ],
    }],
  });
  published.federation = {
    digest: 'a'.repeat(64), list, links: [],
    pin: { ...pin('spicyregs'), lockSha256: published.identity.lockSha256 },
  };
  setTestPlatformContainer(container);
  t.after(() => setTestPlatformContainer(undefined));
  const bytes = buildWideParquetFixture(2, 12);
  const tag = '"test"';
  const head = (etag: string | null = tag, size = bytes.length) =>
    new Response(null, {
      headers: { 'content-length': String(size), ...(etag ? { etag } : {}) },
    });
  let rangeTag: string | null = tag;
  let rangeSize = bytes.length;
  const remote = t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    assert.equal(String(input), location);
    if (init.method === 'HEAD') return head();
    assert.equal(new Headers(init.headers).get('range'), `bytes=0-${bytes.length - 1}`);
    return new Response(new Uint8Array(bytes), {
      status: 206,
      headers: {
        ...(rangeTag ? { etag: rangeTag } : {}),
        'content-range': `bytes 0-${bytes.length - 1}/${rangeSize}`,
      },
    });
  });
  for (const other of ['datasetId=agency-stats', 'datasetId=urn:ddk:dataset:comments'])
    assert.equal((await referenceRequest(other)).status, 400, other);
  const { body: first } = await referenceRequest(referenceQuery);
  assert.equal(first.status, 'ok');
  assert.equal(first.catalogId, 'spicyregs');
  assert.equal(first.catalogSha256, fixture.catalogSha);
  assert.equal(first.binding.datasetId, datasetId);
  assert.equal(first.binding.releaseId, 'urn:ddk-viewer:fixture:watershed:release:2');
  assert.equal(first.sourceMode, 'live_external');
  assert.equal(first.returned, 10);
  assert.deepEqual(first.columns, ['c0']);
  assert.match(first.fileVersion, /^[a-f0-9]{64}$/);
  const pinned = referenceQuery + '&fileVersion=' + first.fileVersion;
  const next = pinned + '&cursor=' + first.nextCursor + '&catalogSha256=';
  const { body: second } = await referenceRequest(next + fixture.catalogSha, '');
  assert.deepEqual(second.binding, first.binding);
  assert.equal(second.fileVersion, first.fileVersion);
  assert.deepEqual(second.rows, [{ c0: { $number: '10' } }, { c0: { $number: '11' } }]);
  assert.equal(second.hasMore, false);
  const back = await referenceRequest(pinned + '&catalogSha256=' + fixture.catalogSha);
  assert.deepEqual(back.body.rows, first.rows);
  assert.equal(back.body.nextCursor, first.nextCursor);
  assert.deepEqual(
    remote.mock.calls.map(({ arguments: [, init] }) =>
      [init?.method, new Headers(init?.headers).get('if-match')]),
    [['HEAD', null], ['GET', tag], ['HEAD', null], ['GET', tag], ['HEAD', null], ['GET', tag]],
  );

  // A new validator or size between pages must stop the read before the next range GET.
  for (const replaced of [head('"changed"'), head(tag, bytes.length + 1)]) {
    const before = remote.mock.callCount();
    remote.mock.mockImplementationOnce(async () => replaced);
    const changed = await referenceRequest(next + fixture.catalogSha);
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error.code, 'file_version_mismatch');
    assert.equal(remote.mock.callCount(), before + 1);
  }
  for (const weak of [null, 'W/"test"']) {
    remote.mock.mockImplementationOnce(async () => head(weak));
    assert.equal((await referenceRequest(referenceQuery)).body.error.code, 'file_version_unavailable');
    rangeTag = weak;
    assert.equal((await referenceRequest(referenceQuery)).body.error.code, 'file_version_unavailable');
  }
  rangeTag = '"changed"';
  assert.equal((await referenceRequest(referenceQuery)).body.error.code, 'file_version_mismatch');
  rangeTag = tag;
  rangeSize++;
  assert.equal((await referenceRequest(referenceQuery)).body.error.code, 'file_version_mismatch');
  rangeSize--;

  const stop = new AbortController();
  const beforeAbort = remote.mock.callCount();
  remote.mock.mockImplementationOnce(async () => {
    stop.abort();
    return head();
  });
  const aborted = await referenceRequest(referenceQuery, referenceOrigin, stop.signal);
  assert.equal(aborted.body.outcome, 'interrupted');
  assert.deepEqual(aborted.body.rows, []);
  assert.equal(remote.mock.callCount(), beforeAbort + 1);
  assert.equal(remote.mock.calls[beforeAbort]?.arguments[1]?.signal?.aborted, true);

  // Options are internal. A generic /api/read body cannot opt in or reuse a scoped cursor.
  const ordinary = {
    catalogId: 'spicyregs', catalogSha256: fixture.catalogSha, ...first.binding, limit: 10,
    liveFile: { expectedVersion: '0'.repeat(64) }, fileVersion: first.fileVersion,
  };
  const plain = await container.catalogService.read(ordinary) as Record<string, unknown>;
  assert.equal(plain.status, 'ok');
  assert.equal(plain.fileVersion, undefined);
  assert.notEqual(plain.nextCursor, first.nextCursor);
  assert.equal(new Headers(remote.mock.calls.at(-1)?.arguments[1]?.headers).has('if-match'), false);
  await assert.rejects(container.catalogService.read({ ...ordinary, cursor: first.nextCursor }),
    { code: 'cursor_mismatch' });
  const reads = remote.mock.callCount();
  assert.equal((await referenceRequest(next + '0'.repeat(64))).body.error.code, 'catalog_mismatch');
  const changedPin = await referenceRequest(next.replace(first.fileVersion, '0'.repeat(64)) + fixture.catalogSha);
  assert.equal(changedPin.body.error.code, 'cursor_mismatch');
  const invalid = await referenceRequest(next.replace(first.nextCursor, 'abc') + fixture.catalogSha);
  assert.equal(invalid.body.error.code, 'invalid_cursor');
  const swapped = await referenceRequest(next.replace('agency-stats', 'discovery-signals') + fixture.catalogSha);
  assert.equal(swapped.body.error.code, 'cursor_mismatch');

  const snapshot = await container.catalogService.snapshot('spicyregs');
  const selected = snapshot.catalog.representations[1]!;
  for (const [target, change] of [
    [snapshot, { mode: 'fixture' }], [snapshot, { audience: 'local' }],
    [snapshot.catalog, { audience: 'local' }], [snapshot.catalog, { id: 'urn:other' }],
    [snapshot, { federation: undefined }], [snapshot.catalog, { currentSelection: undefined }], [selected, { sourceMode: 'pinned' }],
    [selected, { location: 'file:///private' }], [selected, { members: [{ path: 'private' }] }],
  ] as const) {
    const original = { ...target };
    Object.assign(target, change);
    assert.ok((await referenceRequest(referenceQuery)).status >= 400);
    Object.assign(target, original);
  }
  setTestPlatformContainer({ ...container, provider: 'node-local' });
  assert.equal((await referenceRequest(referenceQuery)).status, 404);
  assert.equal(remote.mock.callCount(), reads);
});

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

async function mountPartitionedParquetCatalog(opts: {
  catalogId: string;
  members: Array<{
    path: string;
    bytes: Uint8Array;
    partitionValues?: Record<string, string>;
  }>;
  withheldColumns?: string[];
  disclosedColumns?: string[];
  /** How long each data file request takes. */
  slow?: { ms: number };
}) {
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const catalogDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf8'));
  const reportDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.report.json'), 'utf8'));
  const lockDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf8'));

  catalogDoc.id = `${catalogDoc.id}:${opts.catalogId}`;
  catalogDoc.datasets[0].withheldColumns = opts.withheldColumns;
  if (!opts.withheldColumns) delete catalogDoc.datasets[0].withheldColumns;
  catalogDoc.extensions['urn:ddk:catalog:assembly'].datasetDefinitions.observations.properties = [
    { name: 'comment_id', logicalType: 'string', physicalType: 'string' },
    { name: 'title', logicalType: 'string', physicalType: 'string' },
    { name: 'agency_code', logicalType: 'string', physicalType: 'string' },
  ];
  const columns = opts.disclosedColumns ?? ['comment_id', 'title', 'agency_code'];
  catalogDoc.extensions['urn:ddk:catalog:assembly'].disclosedDefinitionPaths.observations =
    columns.map((field) => [{ field }]);

  const files = new Map<string, Uint8Array>();
  const repMembers: Array<Record<string, unknown>> = [];
  for (const m of opts.members) {
    const sha = await sha256HexWeb(m.bytes);
    const key = `ddk/releases/${opts.catalogId}/${m.path}`;
    files.set(key, m.bytes);
    repMembers.push({
      path: m.path,
      sha256: sha,
      byteSize: m.bytes.byteLength,
      ...(m.partitionValues !== undefined ? { partitionValues: m.partitionValues } : {}),
    });
  }

  catalogDoc.representations[0].mediaType = 'application/vnd.apache.parquet';
  delete catalogDoc.representations[0].location;
  catalogDoc.representations[0].members = repMembers;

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

  const relDir = `ddk/releases/${opts.catalogId}`;
  const lockKey = `${relDir}/catalog.lock.json`;
  const catKey = `${relDir}/catalog.ddk.json`;
  const repKey = `${relDir}/catalog.report.json`;
  const manifestDoc = {
    release_id: opts.catalogId,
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

  files.set('ddk/current.json', pointerBytes);
  files.set(manifestKey, manifestBytes);
  files.set(lockKey, lockBytes);
  files.set(catKey, catalogBytes);
  files.set(repKey, reportBytes);

  const httpLog: Array<{ method: string; key: string; range: string | null }> = [];
  const container = createPlatformContainer({
    provider: 'cloudflare',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const key = url.pathname.replace(/^\/+/, '');
      const headers = new Headers(init?.headers);
      const method = String(init?.method ?? 'GET').toUpperCase();
      const rangeHeader = headers.get('range');
      httpLog.push({ method, key, range: rangeHeader });
      const bytes = files.get(key);
      if (!bytes) return new Response('missing', { status: 404 });
      if (opts.slow?.ms && key.endsWith('.parquet')) await new Promise((done) => setTimeout(done, opts.slow!.ms));
      const etag = `"sha-${bytes.byteLength}-${key.length}"`;
      const ifMatch = headers.get('if-match');
      if (ifMatch && ifMatch !== etag) {
        return new Response('etag mismatch', { status: 412 });
      }
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'content-length': String(bytes.byteLength), etag },
        });
      }
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (!m) return new Response('bad range', { status: 416 });
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), bytes.byteLength - 1);
        const slice = bytes.subarray(start, end + 1);
        return new Response(slice as unknown as BodyInit, {
          status: 206,
          headers: {
            'content-range': `bytes ${start}-${end}/${bytes.byteLength}`,
            'content-length': String(slice.byteLength),
            etag,
          },
        });
      }
      return new Response(bytes as unknown as BodyInit, {
        status: 200,
        headers: { 'content-length': String(bytes.byteLength), etag },
      });
    },
    registrations: parseCloudflareRegistrations({
      DDK_CATALOG_REGISTRATIONS: JSON.stringify([
        {
          id: opts.catalogId,
          prefix: '',
          publicBaseUrl: 'https://r2-hive.example.org',
          pointerKey: 'ddk/current.json',
        },
      ]),
    }),
  });

  const snapshot = await container.catalogService.snapshot(opts.catalogId);
  const binding = {
    catalogId: opts.catalogId,
    catalogSha256: snapshot.identity.catalogSha256,
    datasetId: snapshot.catalog.datasets[0]!.id,
    versionId: snapshot.catalog.versions[0]!.id,
    representationId: snapshot.catalog.representations[0]!.id,
  };
  return { container, snapshot, binding, httpLog };
}

test('CloudflareEdgeCatalogService checks Hive partition footers before pruning row groups', async () => {
  const epaBytes = buildParquetFromColumns({
    comment_id: ['epa-1', 'epa-2'],
    title: ['Clean Water Comment', 'Clean Air Rule'],
  });
  const fdaBytes = buildParquetFromColumns({
    comment_id: ['fda-1', 'fda-2'],
    title: ['Label Guidance', 'Device Review'],
  });
  const fillerBytes = buildParquetFromColumns({
    comment_id: ['other-1'],
    title: ['Other Agency Comment'],
  });

  const members = Array.from({ length: 8 }, (_, idx) => {
    if (idx === 6) {
      return {
        path: 'comments/agency/agency_code=EPA/part-0.parquet',
        bytes: epaBytes,
        partitionValues: { agency_code: 'EPA' },
      };
    }
    if (idx === 2) {
      return {
        path: 'comments/agency/agency_code=FDA/part-0.parquet',
        bytes: fdaBytes,
        partitionValues: { agency_code: 'FDA' },
      };
    }
    const code = `AG_${String(idx).padStart(3, '0')}`;
    return {
      path: `comments/agency/agency_code=${code}/part-0.parquet`,
      bytes: fillerBytes,
      partitionValues: { agency_code: code },
    };
  });

  const { container, binding, httpLog } = await mountPartitionedParquetCatalog({
    catalogId: 'hive-8',
    members,
    disclosedColumns: ['comment_id', 'title', 'agency_code'],
  });

  // Check every footer. Scan data only for the matching partition.
  clearParquetFooterCache();
  httpLog.length = 0;
  const epaRes = (await container.catalogService.read({
    ...binding,
    filters: [{ column: 'agency_code', op: 'eq', value: 'EPA' }],
    limit: 10,
  })) as any;

  assert.equal(epaRes.status, 'ok');
  assert.deepEqual(epaRes.columns, ['comment_id', 'title', 'agency_code']);
  assert.deepEqual(epaRes.rows, [
    { comment_id: 'epa-1', title: 'Clean Water Comment', agency_code: 'EPA' },
    { comment_id: 'epa-2', title: 'Clean Air Rule', agency_code: 'EPA' },
  ]);
  assert.equal(epaRes.readEvidence.details.shardsRead, members.length);
  assert.equal(epaRes.readEvidence.details.rowGroupsScanned, 1);
  assert.equal(epaRes.readEvidence.details.rowGroupsPruned, members.length - 1);

  // Two matching partitions synthesize agency_code before sorting.
  clearParquetFooterCache();
  httpLog.length = 0;
  const inRes = (await container.catalogService.read({
    ...binding,
    filters: [{ column: 'agency_code', op: 'in', value: ['EPA', 'FDA'] }],
    sort: [
      { column: 'agency_code', direction: 'desc' },
      { column: 'comment_id', direction: 'asc' },
    ],
    limit: 10,
  })) as any;

  assert.equal(inRes.status, 'ok');
  assert.equal(inRes.readEvidence.details.rowGroupsScanned, 2);
  assert.deepEqual(
    inRes.rows.map((r: any) => `${r.agency_code}:${r.comment_id}`),
    ['FDA:fda-1', 'FDA:fda-2', 'EPA:epa-1', 'EPA:epa-2'],
  );
  // A disjoint filter on a warm catalog uses cached footers and skips all data.
  httpLog.length = 0;
  const emptyRes = (await container.catalogService.read({
    ...binding,
    filters: [{ column: 'agency_code', op: 'eq', value: 'NOPE' }],
    limit: 10,
  })) as any;

  assert.equal(emptyRes.status, 'ok');
  assert.deepEqual(emptyRes.rows, []);
  assert.equal(emptyRes.returned, 0);
  assert.equal(emptyRes.total, 0);
  assert.equal(emptyRes.hasMore, false);
  assert.equal(emptyRes.continuation, 'complete');
  assert.equal(emptyRes.readEvidence.details.rangeRequests, 0);
  assert.equal(emptyRes.readEvidence.details.bytesFetched, 0);
  assert.equal(httpLog.length, 0);

  // Non-partition filter read over 3-shard catalog fails safe and finds matching row with synthesized agency_code
  const smallMounted = await mountPartitionedParquetCatalog({
    catalogId: 'hive-3-failsafe',
    members: [
      { path: 'comments/agency/agency_code=FDA/part-0.parquet', bytes: fdaBytes, partitionValues: { agency_code: 'FDA' } },
      { path: 'comments/agency/agency_code=EPA/part-0.parquet', bytes: epaBytes, partitionValues: { agency_code: 'EPA' } },
      { path: 'comments/agency/agency_code=DOE/part-0.parquet', bytes: fillerBytes, partitionValues: { agency_code: 'DOE' } },
    ],
    disclosedColumns: ['comment_id', 'title', 'agency_code'],
  });
  const failSafeRes = (await smallMounted.container.catalogService.read({
    ...smallMounted.binding,
    filters: [{ column: 'comment_id', op: 'eq', value: 'epa-2' }],
    limit: 5,
  })) as any;
  assert.equal(failSafeRes.status, 'ok');
  assert.deepEqual(failSafeRes.rows, [
    { comment_id: 'epa-2', title: 'Clean Air Rule', agency_code: 'EPA' },
  ]);

  // (e) Withheld partition column refuses 403 disclosure_refused before any R2/Range reads
  for (const withheldOpts of [
    { catalogId: 'hive-withheld-list', withheldColumns: ['agency_code'], disclosedColumns: ['comment_id', 'title'] },
    { catalogId: 'hive-withheld-only', withheldColumns: ['agency_code'] },
    { catalogId: 'hive-omitted-disclosed', disclosedColumns: ['comment_id', 'title'] },
  ]) {
    const withheld = await mountPartitionedParquetCatalog({
      ...withheldOpts,
      members: [
        { path: 'comments/agency/agency_code=EPA/part-0.parquet', bytes: epaBytes, partitionValues: { agency_code: 'EPA' } },
      ],
    });
    withheld.httpLog.length = 0;

    for (const badReq of [
      { ...withheld.binding, columns: ['comment_id', 'agency_code'] },
      { ...withheld.binding, filters: [{ column: 'agency_code', op: 'eq', value: 'EPA' }] },
      { ...withheld.binding, pointLookup: { agency_code: 'EPA' } },
      { ...withheld.binding, sort: [{ column: 'agency_code', direction: 'asc' }] },
    ]) {
      await assert.rejects(
        () => withheld.container.catalogService.read(badReq),
        (err: any) => err?.code === 'disclosure_refused' && err?.status === 403,
      );
      assert.equal(withheld.httpLog.length, 0, 'Withheld partition query must not perform R2/HTTP reads');
    }

    // Unfiltered read without columns omits withheld/undisclosed partition column from rows and columns
    const allowedRes = (await withheld.container.catalogService.read({
      ...withheld.binding,
      limit: 5,
    })) as any;
    assert.equal(allowedRes.status, 'ok');
    assert.deepEqual(allowedRes.columns, ['comment_id', 'title']);
    assert.deepEqual(allowedRes.rows, [
      { comment_id: 'epa-1', title: 'Clean Water Comment' },
      { comment_id: 'epa-2', title: 'Clean Air Rule' },
    ]);
  }
});

test('a lookup across many files reads the likely file first and never calls an unfinished look complete', async () => {
  const wanted = 'ACF-2007-0125-0012';
  const members = Array.from({ length: 40 }, (_, at) => {
    const agency = at === 33 ? 'ACF' : `AG${at}`;
    return {
      path: `comments/agency_code=${agency}/part-0.parquet`,
      bytes: buildParquetFromColumns({
        comment_id: at === 33 ? ['ACF-2007-0125-0011', wanted] : [`${agency}-2007-0001-0001`],
        title: at === 33 ? ['First', 'Second'] : ['Other'],
        // One file holds an ACF row although its label says otherwise.
        ...(at === 5 ? { agency_code: ['ACF'] } : {}),
      }),
      partitionValues: { agency_code: agency },
    };
  });
  const slow = { ms: 0 };
  const { container, binding } = await mountPartitionedParquetCatalog({ catalogId: 'hive-find', members, slow });
  const read = (body: object, options?: object) => {
    clearParquetFooterCache();
    return container.catalogService.read({ ...binding, limit: 10, ...body }, options) as Promise<any>;
  };
  const byId = (value: string) => ({ filters: [{ column: 'comment_id', op: 'eq', value }] });
  const byAgency = { filters: [{ column: 'agency_code', op: 'eq', value: 'ACF' }] };
  const found = { comment_id: wanted, title: 'Second', agency_code: 'ACF' };

  // With time enough every file is checked, so the answer has an end and a total.
  const whole = await read(byId(wanted));
  assert.deepEqual([whole.outcome, whole.total, whole.continuation], ['complete', 1, 'complete']);
  assert.deepEqual(whole.rows, [found]);
  assert.equal(whole.readEvidence.details.shardsRead, members.length);
  // The column inside a file wins over its label, and pages neither repeat nor skip a row.
  const agency = await read(byAgency);
  assert.deepEqual(agency.rows.map((row: any) => row.comment_id), ['ACF-2007-0125-0011', wanted, 'AG5-2007-0001-0001']);
  assert.deepEqual([agency.total, agency.rowOrder], [3, 'query-result']);
  const paged = [];
  for (let cursor: string | undefined, page = 0; page === 0 || cursor; page++) {
    const next = await read({ ...byAgency, limit: 1, ...(cursor ? { cursor } : {}) });
    paged.push(...next.rows);
    cursor = next.nextCursor;
  }
  assert.deepEqual(paged, agency.rows);
  // Without a hint the files keep their order.
  assert.equal((await read(byId('nothing'))).rowOrder, 'source-row');

  const limit = process.env.DDK_EDGE_READ_DEADLINE_MS;
  process.env.DDK_EDGE_READ_DEADLINE_MS = '1500';
  slow.ms = 150;
  try {
    for (const body of [byId(wanted), byAgency]) {
      const started = Date.now();
      const some = await read(body);
      assert.ok(Date.now() - started < 1400, 'the rows arrive before the time limit');
      assert.deepEqual([some.status, some.outcome, some.continuation], ['ok', 'incomplete', 'unknown']);
      assert.ok(some.rows.some((row: any) => row.comment_id === wanted));
      for (const claim of ['total', 'hasMore', 'nextCursor']) assert.ok(!(claim in some), claim);
      assert.ok(some.readEvidence.details.shardsRead < members.length);
    }
    // When the files left fit in the time, all of them are read.
    process.env.DDK_EDGE_READ_DEADLINE_MS = '6000';
    slow.ms = 180;
    const started = Date.now();
    const all = await read(byAgency);
    assert.ok(Date.now() - started > 2000, 'the look goes on past a third of the time');
    assert.deepEqual([all.outcome, all.total, all.rows.length], ['complete', 3, 3]);
    process.env.DDK_EDGE_READ_DEADLINE_MS = '1500';
    slow.ms = 150;
    // Nothing found in an unfinished look is not "no match", and a followed link needs every file.
    for (const [body, options] of [[byId('ACF-2007-0125-9999')], [byId(wanted), { link: ['any'] }]] as const) {
      const none = await read(body, options);
      assert.deepEqual([none.status, none.outcome, none.rows], ['unknown', 'interrupted', []]);
    }
  } finally {
    if (limit === undefined) delete process.env.DDK_EDGE_READ_DEADLINE_MS;
    else process.env.DDK_EDGE_READ_DEADLINE_MS = limit;
  }
});

test('queryRemoteParquetShards supports partition-only projection and physical column precedence without leaking undisclosed partition columns', async () => {
  const omittedColBytes = buildParquetFromColumns({
    comment_id: ['epa-1', 'epa-2'],
    title: ['Rule A', 'Rule B'],
  });
  const physicalColBytes = buildParquetFromColumns({
    comment_id: ['phys-1'],
    title: ['Rule C'],
    agency_code: ['PHYSICAL_DOE'],
  });

  const server = http.createServer((req, res) => {
    const bytes = req.url?.includes('physical') ? physicalColBytes : omittedColBytes;
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': String(bytes.byteLength),
        'Accept-Ranges': 'bytes',
        ETag: `"etag-${bytes.byteLength}"`,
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
    const end = Math.min(Number(match[2]), bytes.byteLength - 1);
    const slice = bytes.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
      'Content-Length': String(slice.byteLength),
      ETag: `"etag-${bytes.byteLength}"`,
    });
    res.end(slice);
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    // Partition-only projection (agency_code is NOT in the physical Parquet file)
    const partOnly = await queryRemoteParquetShards({
      shards: [{ url: `${base}/omitted.parquet`, partitionValues: { agency_code: 'EPA' } }],
      columns: ['agency_code'],
      filters: [{ column: 'agency_code', op: 'eq', value: 'EPA' }],
      limit: 5,
      offset: 0,
      deadline: Date.now() + 10_000,
      allowInsecureHttp: true,
    });
    assert.deepEqual(partOnly.columns, ['agency_code']);
    assert.deepEqual(partOnly.rows, [{ agency_code: 'EPA' }, { agency_code: 'EPA' }]);

    // Physical Parquet column value takes precedence over partitionValues
    const physicalWins = await queryRemoteParquetShards({
      shards: [{ url: `${base}/physical.parquet`, partitionValues: { agency_code: 'EPA' } }],
      columns: ['comment_id', 'agency_code'],
      filters: [{ column: 'agency_code', op: 'eq', value: 'PHYSICAL_DOE' }],
      limit: 5,
      offset: 0,
      deadline: Date.now() + 10_000,
      allowInsecureHttp: true,
    });
    assert.deepEqual(physicalWins.rows, [{ comment_id: 'phys-1', agency_code: 'PHYSICAL_DOE' }]);

    // Disclosed columns check blocks undisclosed partition column
    await assert.rejects(
      () =>
        queryRemoteParquetShards({
          shards: [{ url: `${base}/omitted.parquet`, partitionValues: { agency_code: 'EPA' } }],
          disclosedColumns: ['comment_id'],
          columns: ['agency_code'],
          limit: 5,
          offset: 0,
          deadline: Date.now() + 10_000,
          allowInsecureHttp: true,
        }),
      (err: any) => err?.code === 'disclosure_withheld' && err?.status === 403,
    );
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test('CatalogStore validates optional member.partitionValues as string maps while preserving backwards compatibility', async () => {
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');

  const writeTempCatalog = async (
    mutate: (catalog: any) => void,
    expectedError = false,
  ) => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ddk-cat-pv-'));
    try {
      cpSync(wsDir, tmpDir, { recursive: true });
      const catalogDoc = JSON.parse(readFileSync(join(tmpDir, 'catalog.ddk.json'), 'utf8'));
      const lockDoc = JSON.parse(readFileSync(join(tmpDir, 'catalog.lock.json'), 'utf8'));
      mutate(catalogDoc);
      const catBytes = utf8.encode(JSON.stringify(catalogDoc));
      const catSha = await sha256HexWeb(catBytes);
      writeFileSync(join(tmpDir, 'catalog.ddk.json'), catBytes);
      lockDoc.extensions['urn:ddk:catalog:output-set'] = lockDoc.extensions['urn:ddk:catalog:output-set'].map(
        (entry: any) => (entry.path === 'catalog.ddk.json' ? { ...entry, sha256: catSha } : entry),
      );
      const lockBytes = utf8.encode(JSON.stringify(lockDoc));
      const lockSha = await sha256HexWeb(lockBytes);
      writeFileSync(join(tmpDir, 'catalog.lock.json'), lockBytes);

      const store = new CatalogStore([
        { id: 'pv-test', directory: tmpDir, lockSha256: lockSha, mode: 'application' },
      ]);
      if (expectedError) {
        await assert.rejects(
          () => store.snapshot('pv-test'),
          (err: any) => err?.code === 'invalid_references' && err?.status === 409,
        );
        return undefined;
      }
      return await store.snapshot('pv-test');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  const validSnap = await writeTempCatalog((cat) => {
    cat.representations[0].members = [
      {
        path: 'data/agency_code=EPA/part-0.parquet',
        sha256: 'a'.repeat(64),
        partitionValues: { agency_code: 'EPA' },
      },
      {
        path: 'data/part-1.parquet',
        sha256: 'b'.repeat(64),
      },
    ];
  });
  assert.deepEqual(
    { ...validSnap!.catalog.representations[0]!.members![0]!.partitionValues },
    { agency_code: 'EPA' },
  );
  assert.equal(validSnap!.catalog.representations[0]!.members![1]!.partitionValues, undefined);

  for (const badPv of [null, ['EPA'], 'EPA', { agency_code: 123 }, { agency_code: null }]) {
    await writeTempCatalog((cat) => {
      cat.representations[0].members = [
        {
          path: 'data/bad.parquet',
          sha256: 'c'.repeat(64),
          partitionValues: badPv,
        },
      ];
    }, true);
  }
});

test('CatalogStore enforces member.sha256 for omitted/pinned sourceMode while allowing omitted sha256 only for live_external', async () => {
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');

  const loadWithMutation = async (mutate: (catalog: any) => void, expectReject: boolean) => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ddk-cat-sm-'));
    try {
      cpSync(wsDir, tmpDir, { recursive: true });
      const catalogDoc = JSON.parse(readFileSync(join(tmpDir, 'catalog.ddk.json'), 'utf8'));
      const lockDoc = JSON.parse(readFileSync(join(tmpDir, 'catalog.lock.json'), 'utf8'));
      mutate(catalogDoc);
      const catBytes = utf8.encode(JSON.stringify(catalogDoc));
      const catSha = await sha256HexWeb(catBytes);
      writeFileSync(join(tmpDir, 'catalog.ddk.json'), catBytes);
      lockDoc.extensions['urn:ddk:catalog:output-set'] = lockDoc.extensions['urn:ddk:catalog:output-set'].map(
        (entry: any) => (entry.path === 'catalog.ddk.json' ? { ...entry, sha256: catSha } : entry),
      );
      const lockBytes = utf8.encode(JSON.stringify(lockDoc));
      const lockSha = await sha256HexWeb(lockBytes);
      writeFileSync(join(tmpDir, 'catalog.lock.json'), lockBytes);

      const store = new CatalogStore([
        { id: 'sm-test', directory: tmpDir, lockSha256: lockSha, mode: 'application' },
      ]);
      if (expectReject) {
        await assert.rejects(
          () => store.snapshot('sm-test'),
          (err: any) => err?.code === 'invalid_references' && err?.status === 409,
        );
        return undefined;
      }
      return await store.snapshot('sm-test');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  // Omitted sourceMode + omitted member.sha256 -> rejected
  await loadWithMutation((cat) => {
    cat.representations[0].members = [{ path: 'data/part-0.parquet' }];
  }, true);

  // Explicit sourceMode: 'pinned' + omitted member.sha256 -> rejected
  await loadWithMutation((cat) => {
    cat.representations[0].sourceMode = 'pinned';
    cat.representations[0].members = [{ path: 'data/part-0.parquet' }];
  }, true);

  // Unsupported sourceMode values -> rejected
  for (const badMode of ['live', 'external', '', null, 123]) {
    await loadWithMutation((cat) => {
      cat.representations[0].sourceMode = badMode;
    }, true);
  }

  // sourceMode: 'live_external' with malformed non-digest member.sha256 -> still rejected
  for (const badSha of ['not-a-sha', '', null, 'z'.repeat(64)]) {
    await loadWithMutation((cat) => {
      cat.representations[0].sourceMode = 'live_external';
      cat.representations[0].members = [{ path: 'https://example.org/part-0.parquet', sha256: badSha }];
    }, true);
  }

  // sourceMode: 'live_external' with omitted member.sha256 -> accepted
  const liveSnap = await loadWithMutation((cat) => {
    cat.representations[0].sourceMode = 'live_external';
    cat.representations[0].members = [
      {
        path: 'https://example.org/agency_code=EPA/part-0.parquet',
        partitionValues: { agency_code: 'EPA' },
      },
    ];
  }, false);
  assert.equal(liveSnap!.catalog.representations[0]!.sourceMode, 'live_external');
  assert.equal(liveSnap!.catalog.representations[0]!.members![0]!.sha256, undefined);

  // sourceMode: 'live_external' with valid optional member.sha256 -> accepted
  const liveWithSha = await loadWithMutation((cat) => {
    cat.representations[0].sourceMode = 'live_external';
    cat.representations[0].members = [
      { path: 'https://example.org/part-0.parquet', sha256: 'd'.repeat(64) },
    ];
  }, false);
  assert.equal(liveWithSha!.catalog.representations[0]!.members![0]!.sha256, 'd'.repeat(64));

  // sourceMode: 'pinned' with valid member.sha256 -> accepted
  const pinnedSnap = await loadWithMutation((cat) => {
    cat.representations[0].sourceMode = 'pinned';
    cat.representations[0].members = [{ path: 'data/part-0.parquet', sha256: 'e'.repeat(64) }];
  }, false);
  assert.equal(pinnedSnap!.catalog.representations[0]!.sourceMode, 'pinned');
});

test('CloudflareEdgeCatalogService.read() supports live_external fresh HEAD cache invalidation, fails closed 412 on mid-read ETag flip, and preserves pinned 409 byteSize drift checks', async () => {
  const v1Bytes = buildParquetFromColumns({
    comment_id: ['v1-1', 'v1-2'],
    title: ['V1 Alpha', 'V1 Beta'],
  });
  const v2Bytes = buildParquetFromColumns({
    comment_id: ['v2-1', 'v2-2', 'v2-3', 'v2-4'],
    title: ['V2 Gamma', 'V2 Delta', 'V2 Epsilon', 'V2 Zeta'],
  });
  assert.notEqual(v1Bytes.byteLength, v2Bytes.byteLength);

  // Large >80 KiB uncompressed Parquet so row-group Range reads occur after initial 64 KiB tail fetch
  const largeV1Bytes = buildParquetFromColumns(
    {
      c0: Array.from({ length: 800 }, (_, i) => i),
      c1: Array.from({ length: 800 }, (_, i) => `row-${String(i).padStart(4, '0')}-${'x'.repeat(100)}`),
    },
    { compression: 'NONE' },
  );
  assert.ok(largeV1Bytes.byteLength > 80_000);

  let activeBytes = v1Bytes;
  let activeEtag = '"live-etag-v1"';
  let flipNextRangeEtag: string | null = null;
  let flipLargeRangeAfterTail: string | null = null;
  let largeTailServed = false;
  let headRequests = 0;
  let rangeRequests = 0;

  const rangeServer = http.createServer((req, res) => {
    const isLarge = req.url?.startsWith('/large.parquet');
    const payload = isLarge ? largeV1Bytes : activeBytes;
    const etag = isLarge ? '"large-etag-1"' : activeEtag;

    if (req.method === 'HEAD') {
      headRequests++;
      if (isLarge) largeTailServed = false;
      res.writeHead(200, {
        'Content-Length': String(payload.byteLength),
        'Accept-Ranges': 'bytes',
        ETag: etag,
      });
      res.end();
      return;
    }

    rangeRequests++;
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
    if (!match) {
      res.writeHead(416);
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), payload.byteLength - 1);
    const slice = payload.subarray(start, end + 1);

    let responseEtag = etag;
    if (!isLarge && flipNextRangeEtag) {
      responseEtag = flipNextRangeEtag;
      flipNextRangeEtag = null;
    } else if (isLarge && flipLargeRangeAfterTail) {
      if (!largeTailServed && end === payload.byteLength - 1) {
        largeTailServed = true;
      } else {
        responseEtag = flipLargeRangeAfterTail;
      }
    }

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${payload.byteLength}`,
      'Content-Length': String(slice.byteLength),
      ETag: responseEtag,
    });
    res.end(slice);
  });

  await new Promise<void>((resolveListen) => rangeServer.listen(0, '127.0.0.1', resolveListen));
  try {
    const addr = rangeServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const mountCatalog = async (opts: {
      catalogId: string;
      sourceMode?: 'pinned' | 'live_external';
      location?: string;
      byteSize?: number;
      members?: Array<Record<string, unknown>>;
      disclosedColumns?: string[];
    }) => {
      const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
      const catalogDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf8'));
      const reportDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.report.json'), 'utf8'));
      const lockDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf8'));

      catalogDoc.id = `${catalogDoc.id}:${opts.catalogId}`;
      const cols = opts.disclosedColumns ?? ['comment_id', 'title'];
      delete catalogDoc.datasets[0].withheldColumns;
      catalogDoc.extensions['urn:ddk:catalog:assembly'].datasetDefinitions.observations.properties = cols.map(
        (name) => ({ name, logicalType: 'string', physicalType: 'string' }),
      );
      catalogDoc.extensions['urn:ddk:catalog:assembly'].disclosedDefinitionPaths ??= {};
      catalogDoc.extensions['urn:ddk:catalog:assembly'].disclosedDefinitionPaths.observations =
        cols.map((col) => [{ field: col }]);

      const rep = catalogDoc.representations[0];
      rep.mediaType = 'application/vnd.apache.parquet';
      if (opts.sourceMode !== undefined) {
        rep.sourceMode = opts.sourceMode;
      } else {
        delete rep.sourceMode;
      }
      if (opts.members) {
        delete rep.location;
        delete rep.byteSize;
        rep.members = opts.members;
      } else {
        rep.location = opts.location;
        if (opts.byteSize !== undefined) {
          rep.byteSize = opts.byteSize;
        } else {
          delete rep.byteSize;
        }
        delete rep.members;
      }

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

      const relDir = `ddk/releases/${opts.catalogId}`;
      const lockKey = `${relDir}/catalog.lock.json`;
      const catKey = `${relDir}/catalog.ddk.json`;
      const repKey = `${relDir}/catalog.report.json`;
      const manifestDoc = {
        release_id: opts.catalogId,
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

      const metaFiles = new Map<string, Uint8Array>([
        ['ddk/current.json', pointerBytes],
        [manifestKey, manifestBytes],
        [lockKey, lockBytes],
        [catKey, catalogBytes],
        [repKey, reportBytes],
      ]);

      const container = createPlatformContainer({
        provider: 'cloudflare',
        fetchImpl: async (input) => {
          const key = new URL(String(input)).pathname.replace(/^\/+/, '');
          const b = metaFiles.get(key);
          return b ? new Response(b as unknown as BodyInit, { status: 200 }) : new Response('missing', { status: 404 });
        },
        registrations: [
          {
            id: opts.catalogId,
            prefix: '',
            publicBaseUrl: 'https://r2-meta.example.org',
            pointerKey: 'ddk/current.json',
            allowInsecureRemoteHttp: true,
          },
        ],
      });
      const snapshot = await container.catalogService.snapshot(opts.catalogId);
      return {
        container,
        binding: {
          catalogId: opts.catalogId,
          catalogSha256: snapshot.identity.catalogSha256,
          datasetId: snapshot.catalog.datasets[0]!.id,
          versionId: snapshot.catalog.versions[0]!.id,
          representationId: snapshot.catalog.representations[0]!.id,
        },
      };
    };

    // 1. live_external single-file location (even with stale catalog byteSize): v1 -> warm v1 -> in-place v2 overwrite
    clearParquetFooterCache();
    headRequests = 0;
    rangeRequests = 0;
    const liveSingle = await mountCatalog({
      catalogId: 'live-ext-single',
      sourceMode: 'live_external',
      location: `${baseUrl}/live.parquet`,
      byteSize: v1Bytes.byteLength,
    });

    const readV1 = (await liveSingle.container.catalogService.read({
      ...liveSingle.binding,
      limit: 10,
    })) as any;
    assert.equal(readV1.status, 'ok');
    assert.equal(readV1.sourceMode, 'live_external');
    assert.deepEqual(readV1.rows, [
      { comment_id: 'v1-1', title: 'V1 Alpha' },
      { comment_id: 'v1-2', title: 'V1 Beta' },
    ]);
    assert.equal(headRequests, 1);
    assert.ok(getParquetFooterCacheSize() >= 1);

    // Second read while server is unchanged still runs fresh HEAD and returns v1
    const readV1Warm = (await liveSingle.container.catalogService.read({
      ...liveSingle.binding,
      limit: 10,
    })) as any;
    assert.equal(readV1Warm.status, 'ok');
    assert.equal(readV1Warm.sourceMode, 'live_external');
    assert.deepEqual(readV1Warm.rows, readV1.rows);
    assert.equal(headRequests, 2);

    // Overwrite file on server IN PLACE with v2.parquet WITHOUT updating pointer or catalog
    activeBytes = v2Bytes;
    activeEtag = '"live-etag-v2"';
    const readV2 = (await liveSingle.container.catalogService.read({
      ...liveSingle.binding,
      limit: 10,
    })) as any;
    assert.equal(readV2.status, 'ok');
    assert.equal(readV2.sourceMode, 'live_external');
    assert.equal(headRequests, 3);
    assert.deepEqual(readV2.rows, [
      { comment_id: 'v2-1', title: 'V2 Gamma' },
      { comment_id: 'v2-2', title: 'V2 Delta' },
      { comment_id: 'v2-3', title: 'V2 Epsilon' },
      { comment_id: 'v2-4', title: 'V2 Zeta' },
    ]);

    // 2. live_external with rep.members (omitted sha256) preserves partitionValues
    const liveMembers = await mountCatalog({
      catalogId: 'live-ext-members',
      sourceMode: 'live_external',
      members: [
        {
          path: `${baseUrl}/live-member.parquet`,
          partitionValues: { agency_code: 'EPA' },
        },
      ],
      disclosedColumns: ['comment_id', 'title', 'agency_code'],
    });
    const readMember = (await liveMembers.container.catalogService.read({
      ...liveMembers.binding,
      filters: [{ column: 'agency_code', op: 'eq', value: 'EPA' }],
      limit: 10,
    })) as any;
    assert.equal(readMember.status, 'ok');
    assert.equal(readMember.sourceMode, 'live_external');
    assert.equal(readMember.rows.length, 4);
    assert.equal(readMember.rows[0].comment_id, 'v2-1');
    assert.equal(readMember.rows[0].agency_code, 'EPA');

    // 3. Mid-read ETag flip between HEAD and Range on live_external fails closed with 412 upstream_mutated
    activeEtag = '"live-etag-v3-flip"';
    flipNextRangeEtag = '"live-etag-mutated"';
    await assert.rejects(
      () =>
        liveSingle.container.catalogService.read({
          ...liveSingle.binding,
          limit: 10,
        }),
      (err: any) => err?.code === 'upstream_mutated' && err?.status === 412,
    );

    // Also verify post-tail row-group Range ETag flip on a warm-cached large (>16 KiB) live_external file fails 412
    const liveLarge = await mountCatalog({
      catalogId: 'live-ext-large',
      sourceMode: 'live_external',
      location: `${baseUrl}/large.parquet`,
      disclosedColumns: ['c0', 'c1'],
    });
    const largeFirst = (await liveLarge.container.catalogService.read({
      ...liveLarge.binding,
      limit: 2,
    })) as any;
    assert.equal(largeFirst.status, 'ok');
    assert.equal(largeFirst.rows.length, 2);

    flipLargeRangeAfterTail = '"large-etag-flipped-mid-read"';
    await assert.rejects(
      () =>
        liveLarge.container.catalogService.read({
          ...liveLarge.binding,
          limit: 2,
        }),
      (err: any) => err?.code === 'upstream_mutated' && err?.status === 412,
    );
    flipLargeRangeAfterTail = null;

    // 4. Pinned representations (sourceMode omitted and explicit 'pinned') still fail closed (409) on upstream byteSize drift
    activeBytes = v1Bytes;
    activeEtag = '"pinned-etag-v1"';
    for (const mode of [undefined, 'pinned'] as const) {
      clearParquetFooterCache();
      activeBytes = v1Bytes;
      activeEtag = '"pinned-etag-v1"';
      const pinned = await mountCatalog({
        catalogId: mode ? `pinned-${mode}` : 'pinned-omitted',
        sourceMode: mode,
        location: `${baseUrl}/pinned-${mode ?? 'omitted'}.parquet`,
        byteSize: v1Bytes.byteLength,
      });

      const okPinned = (await pinned.container.catalogService.read({
        ...pinned.binding,
        limit: 10,
      })) as any;
      assert.equal(okPinned.status, 'ok');
      assert.equal(okPinned.sourceMode, 'pinned');
      assert.equal(okPinned.rows.length, 2);

      // Drift upstream byteSize on server -> warm cache fails closed (409 on pure byteSize drift, 412 if ETag also mutated) and cold cache fails closed 409
      activeBytes = v2Bytes;
      await assert.rejects(
        () =>
          pinned.container.catalogService.read({
            ...pinned.binding,
            limit: 10,
          }),
        (err: any) => err?.code === 'integrity_mismatch' && err?.status === 409,
      );

      activeEtag = '"pinned-etag-v2"';
      await assert.rejects(
        () =>
          pinned.container.catalogService.read({
            ...pinned.binding,
            limit: 10,
          }),
        (err: any) => err?.code === 'upstream_mutated' && err?.status === 412,
      );

      clearParquetFooterCache();
      await assert.rejects(
        () =>
          pinned.container.catalogService.read({
            ...pinned.binding,
            limit: 10,
          }),
        (err: any) => err?.code === 'integrity_mismatch' && err?.status === 409,
      );
    }

    // Shrunk upstream byteSize on pinned representation also fails closed 409 integrity_mismatch
    clearParquetFooterCache();
    activeBytes = v1Bytes;
    activeEtag = '"pinned-shrunk"';
    const pinnedLarger = await mountCatalog({
      catalogId: 'pinned-shrunk-check',
      sourceMode: 'pinned',
      location: `${baseUrl}/pinned-shrunk.parquet`,
      byteSize: v2Bytes.byteLength,
    });
    await assert.rejects(
      () =>
        pinnedLarger.container.catalogService.read({
          ...pinnedLarger.binding,
          limit: 10,
        }),
      (err: any) => err?.code === 'integrity_mismatch' && err?.status === 409,
    );
  } finally {
    clearParquetFooterCache();
    await new Promise<void>((resolveClose) => rangeServer.close(() => resolveClose()));
  }
});

test('workerd Snappy shim and throwing Astro v7 locals.runtime.env getter work safely', async () => {
  const decompress = snappyWorkerdUncompressor();
  const compressed = new Uint8Array([0x0a, 0x24, 0x68, 0x79, 0x70, 0x65, 0x72, 0x70, 0x61, 0x72, 0x61, 0x6d]);
  const out = decompress(compressed, 10);
  assert.equal(new TextDecoder().decode(out), 'hyperparam');

  const throwingLocals = {
    runtime: {
      get env() {
        throw new Error('Astro.locals.runtime.env has been removed in Astro v6.');
      },
    },
  };

  const prevPlatform = process.env.DDK_PLATFORM;
  const prevRegs = process.env.DDK_CATALOG_REGISTRATIONS;
  const prevTheme = process.env.DDK_VIEWER_THEME_JSON;
  process.env.DDK_PLATFORM = 'cloudflare';
  process.env.DDK_CATALOG_REGISTRATIONS = '[]';
  delete process.env.DDK_VIEWER_THEME_JSON;
  try {
    const container = await resolveRequestContainer(throwingLocals);
    assert.equal(container.provider, 'cloudflare');
    const catalogs = await container.catalogService.list();
    assert.deepEqual(catalogs, { catalogs: [], unavailable: [] });

    const theme = await configuredViewerTheme(throwingLocals);
    assert.equal(theme.brand.name, 'DDK Data Warehouse');
  } finally {
    if (prevPlatform === undefined) delete process.env.DDK_PLATFORM;
    else process.env.DDK_PLATFORM = prevPlatform;
    if (prevRegs === undefined) delete process.env.DDK_CATALOG_REGISTRATIONS;
    else process.env.DDK_CATALOG_REGISTRATIONS = prevRegs;
    if (prevTheme === undefined) delete process.env.DDK_VIEWER_THEME_JSON;
    else process.env.DDK_VIEWER_THEME_JSON = prevTheme;
  }
});

test('edge follows only the registered public peer with the exact imported lock and identity', async () => {
  const peer = await buildPointerBundleFixtures('peer', 'Reference data', 'peer');
  for (const mismatch of ['none', 'lockSha256', 'id', 'audience']) {
    const source = await buildPointerBundleFixtures('source', 'Observations', 'source', 0, (catalog) => {
      catalog.imports = {
        reference: {
          id: 'urn:ddk-viewer:fixture:watershed:catalog:peer',
          audience: 'public',
          lockSha256: peer.lockSha,
          ...(mismatch === 'none' ? {} : { [mismatch]: mismatch === 'audience' ? 'local' : '0'.repeat(64) }),
        },
      };
      catalog.relationships[0].scope = 'version_pair';
      catalog.relationships[0].target.catalog = 'reference';
    });
    const files = new Map([...source.files, ...peer.files]);
    const store = new CloudflareR2ObjectStore({
      publicBaseUrl: 'https://edge-r2.example.org',
      fetchImpl: async (input) => {
        const bytes = files.get(new URL(String(input)).pathname.slice(1));
        return bytes ? new Response(bytes as unknown as BodyInit) : new Response(null, { status: 404 });
      },
    });
    const service = new CloudflareEdgeCatalogService(store, [
      { id: 'source', prefix: 'source/catalog', lockSha256: source.lockSha },
      { id: 'reference', prefix: 'peer/catalog', lockSha256: peer.lockSha },
    ]);
    const calls: any[] = [];
    service.read = async (req) => {
      calls.push(req);
      return { status: 'ok', rows: [{ code: 'S1' }], columns: ['code'], returned: 1 } as any;
    };
    const context = {
      datasetId: 'urn:ddk-viewer:fixture:watershed:dataset:observations',
      versionId: 'urn:ddk-viewer:fixture:watershed:observations:v1',
      representationId: 'urn:ddk-viewer:fixture:watershed:observations:v1:json',
    };
    const result = await service.rowAction({
      catalogId: 'source',
      catalogSha256: source.catalogSha,
      action: {
        id: 'find-station', label: 'Find station', kind: 'follow_relationship', context,
        relationshipId: 'urn:ddk-viewer:fixture:watershed:relationship:lookup',
      },
      row: { station_code: 'S1' },
    });
    // Both fixtures declare the same ID. Select the intended destination explicitly.
    const station = await service.snapshot('reference');
    const datasetId = 'urn:ddk-viewer:fixture:watershed:dataset:stations';
    const relationshipId = 'urn:ddk-viewer:fixture:watershed:relationship:lookup';
    const discovered = await discoverRecordLinks(service, station, datasetId);
    const incoming = discovered.links.find(link => link.targetCatalogId === 'source');
    const reverse = (sha: string) => service.rowAction({
      catalogId: 'reference', catalogSha256: peer.catalogSha, direction: 'reverse',
      targetCatalogId: 'source', targetCatalogSha256: sha,
      action: {
        id: 'find-observations', label: 'Find observations', kind: 'follow_relationship',
        relationshipId, context: {
          datasetId,
          versionId: 'urn:ddk-viewer:fixture:watershed:stations:v1',
          representationId: 'urn:ddk-viewer:fixture:watershed:stations:v1:json',
        },
      },
      row: { code: 'S1' },
    });
    const back = await reverse(source.catalogSha);
    if (mismatch === 'none') {
      assert.equal(result.status, 'singular', result.refusalReason ?? 'Expected a single result');
      assert.equal(calls[0].catalogId, 'reference');
      assert.equal(calls[0].catalogSha256, peer.catalogSha);
      assert.deepEqual(calls[0].filters, [{ column: 'code', op: 'eq', value: 'S1' }]);
      assert.equal(incoming?.direction, 'reverse');
      assert.deepEqual(incoming?.sourceFields, ['code']);
      assert.equal(back.status, 'singular', back.refusalReason ?? 'Expected reverse match');
      assert.equal(calls[1].catalogId, 'source');
      assert.equal(calls[1].catalogSha256, source.catalogSha);
      assert.deepEqual(calls[1].filters, [{ column: 'station_code', op: 'eq', value: 'S1' }]);
      assert.equal((await reverse('0'.repeat(64))).status, 'refused');
      const hidden = structuredClone(station);
      hidden.catalog.extensions = {};
      const masked = await discoverRecordLinks(service, hidden, datasetId);
      assert.deepEqual(masked.links, []);
      assert.equal((await discoverRecordLinks(service, station, datasetId)).links.length, discovered.links.length);
      assert.equal(calls.length, 2);
    } else {
      assert.equal(incoming, undefined);
      assert.equal(back.status, 'refused');
      assert.equal(result.refusalCode, 'ACTION-RELATIONSHIP-UNAVAILABLE', mismatch);
      assert.equal(calls.length, 0);
    }
  }
});
