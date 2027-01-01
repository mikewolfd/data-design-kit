import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import type { ObjectByteStorePort } from '../../src/server/ports';
import { disclosedDatasetColumns } from '../../src/server/read-disclosure';
import { prepareSearchSnapshot } from '../../src/server/search-routing';
import { ASSEMBLY, OUTPUT_SET } from '../../src/server/shared';

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const catalogKey = 'catalog.ddk.json';
const reportKey = 'catalog.report.json';
const lockKey = 'catalog.lock.json';
const rowSearchUrl = 'https://row-search.internal/harbor';

function installFakeCaches(t: test.TestContext) {
  const entries = new Map<string, Response>();
  const matchUrls: string[] = [];
  const putUrls: string[] = [];
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async match(key: string | Request) {
          const url = typeof key === 'string' ? key : key.url;
          matchUrls.push(url);
          return entries.get(url)?.clone();
        },
        async put(key: string | Request, response: Response) {
          const url = typeof key === 'string' ? key : key.url;
          putUrls.push(url);
          entries.set(url, response.clone());
        },
      },
    },
  });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, 'caches', prev);
    else Reflect.deleteProperty(globalThis, 'caches');
  });
  return { entries, matchUrls, putUrls };
}

function makeFixture(
  overrides: {
    audience?: 'public' | 'local';
    datasets?: unknown[];
    versions?: unknown[];
    definitions?: Record<string, unknown>;
    disclosedPaths?: Record<string, unknown> | null;
    withheldOnDataset?: boolean;
    includeRoutingUrl?: boolean;
    padTitleLength?: number;
  } = {},
) {
  const files = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const put = (key: string, value: unknown) => {
    const bytes = encode(value);
    files.set(key, bytes);
    return sha(bytes);
  };
  const catalogId = 'urn:harbor';
  const extensions: Record<string, unknown> = {};
  const assembly: Record<string, unknown> = {
    datasetDefinitions: overrides.definitions ?? {
      vessels: {
        properties: [
          { name: 'id', logicalType: 'string' },
          { name: 'name', logicalType: 'string' },
        ],
      },
    },
  };
  if (overrides.disclosedPaths !== null) {
    assembly.disclosedDefinitionPaths = overrides.disclosedPaths ?? {
      vessels: [[{ field: 'id' }], [{ field: 'name' }]],
    };
  }
  extensions[ASSEMBLY] = assembly;
  const catalogSha256 = put(catalogKey, {
    id: catalogId,
    ...(overrides.padTitleLength ? { title: 't'.repeat(overrides.padTitleLength) } : {}),
    version: '1',
    project: { id: 'Harbor', version: '1' },
    audience: overrides.audience ?? 'public',
    datasets: overrides.datasets ?? [
      {
        id: 'urn:vessels',
        alias: 'vessels',
        ...(overrides.withheldOnDataset ? { withheldColumns: ['secret'] } : {}),
      },
    ],
    identities: [{ dataset: 'vessels', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
    versions: overrides.versions ?? [{ dataset: 'vessels', id: 'v1', retention: 'present' }],
    representations: [{ id: 'file', version: 'v1', availability: 'available' }],
    releases: [],
    selections: [],
    relationships: [],
    recipes: [],
    extensions,
  });
  const reportSha = put(reportKey, { status: 'unknown' });
  const lockSha256 = put(lockKey, {
    catalogOptions: { audience: overrides.audience ?? 'public' },
    extensions: {
      [OUTPUT_SET]: [
        { path: catalogKey, sha256: catalogSha256 },
        { path: reportKey, sha256: reportSha },
      ],
    },
  });
  const manifestSha = put('manifest', {
    catalog_artifacts: [catalogKey, reportKey, lockKey].map((name) => ({
      name,
      remote_key: name,
      sha256: sha(files.get(name)!),
    })),
  });
  put('current', {
    schema_version: 'ddk-remote-pointer-v1',
    release_manifest: { remote_key: 'manifest', sha256: manifestSha },
  });
  const store: ObjectByteStorePort = {
    async head() {
      assert.fail('HEAD should not be called');
    },
    async getBytes(key) {
      reads.push(key);
      const bytes = files.get(key);
      assert.ok(bytes, key);
      return bytes;
    },
  };
  const makeService = (
    opts: {
      searchConfigured?: boolean;
      defaultAudience?: 'public' | 'local';
      url?: string | null;
      pointer?: boolean;
      waitUntil?: (work: Promise<unknown>) => void;
    } = {},
  ) =>
    new CloudflareEdgeCatalogService(
      store,
      [
        {
          id: 'harbor',
          prefix: '',
          ...(opts.url === null
            ? {}
            : {
                rowSearchUrl:
                  opts.url ?? (overrides.includeRoutingUrl === false ? undefined : rowSearchUrl),
              }),
          ...(opts.pointer === false ? { lockSha256 } : { pointerKey: 'current' }),
          ...(opts.defaultAudience === 'local' ? { audience: 'local' } : {}),
        },
      ],
      opts.defaultAudience ?? 'public',
      opts.searchConfigured ?? false,
      undefined,
      30_000,
      undefined,
      undefined,
      undefined,
      opts.waitUntil,
    );
  return { reads, makeService, catalogSha256, lockSha256 };
}

test('zero-backfill search-routing-v1 caches projected public metadata and hits on 2nd cold readSearch', async (t) => {
  const caches = installFakeCaches(t);
  const f = makeFixture();
  const waited: Promise<unknown>[] = [];
  const cold1 = f.makeService({ waitUntil: (p) => waited.push(p) });
  const snap1 = await cold1.searchSnapshot('harbor');
  await Promise.all(waited);
  assert.equal('fullSnapshot' in snap1, false);
  assert.deepEqual(f.reads, ['current', 'manifest', lockKey, catalogKey]);
  const routingPut = caches.putUrls.find((u) => u.includes('/_ddk-cache/search-routing-v1/'));
  assert.ok(routingPut);
  assert.match(
    routingPut,
    new RegExp(
      `^https://ddk\\.example/_ddk-cache/search-routing-v1/${f.lockSha256}/${f.catalogSha256}/[a-f0-9]{64}$`,
    ),
  );
  assert.equal(
    caches.entries.get(routingPut)?.headers.get('cache-control'),
    'public, max-age=31536000, immutable',
  );

  // Warm isolate with release.bundle already loaded returns CatalogMetadata (never downgrades to RoutingSnapshot).
  const warmSnap = await cold1.searchSnapshot('harbor');
  assert.equal('fullSnapshot' in warmSnap, false);

  // 2nd cold service instance reads only current pointer + caches.default manifest/search-routing-v1 hit, never lock/catalog.
  f.reads.length = 0;
  caches.matchUrls.length = 0;
  const cold2 = f.makeService();
  const snap2 = await cold2.searchSnapshot('harbor');
  assert.equal('fullSnapshot' in snap2, true);
  assert.equal(snap2.catalog.id, 'urn:harbor');
  assert.deepEqual(f.reads, ['current']);
  assert.equal(caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.lockSha256), false);
  assert.equal(caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.catalogSha256), false);
  assert.deepEqual([...(disclosedDatasetColumns(snap2, 'urn:vessels', true) ?? [])].sort(), [
    'id',
    'name',
  ]);

  // Registration rowSearchUrl change rotates regHash and misses search-routing-v1 cache.
  f.reads.length = 0;
  caches.matchUrls.length = 0;
  const changedReg = f.makeService({ url: 'https://other.internal/harbor' });
  const snap3 = await changedReg.searchSnapshot('harbor');
  assert.equal('fullSnapshot' in snap3, false);
  assert.equal(caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.lockSha256), true);
  assert.equal(caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.catalogSha256), true);

  // DDK_SITE_URL overrides cache key zone origin (never .internal).
  const prevSite = process.env.DDK_SITE_URL;
  process.env.DDK_SITE_URL = 'https://custom.example.org';
  try {
    caches.putUrls.length = 0;
    await f.makeService().searchSnapshot('harbor');
    assert.ok(
      caches.putUrls.some((u) =>
        u.startsWith('https://custom.example.org/_ddk-cache/search-routing-v1/'),
      ),
    );
  } finally {
    if (prevSite === undefined) delete process.env.DDK_SITE_URL;
    else process.env.DDK_SITE_URL = prevSite;
  }
});

test('whole=true projection excludes partially disclosed nested columns and refuses them on cold cache hit', async (t) => {
  const caches = installFakeCaches(t);
  const f = makeFixture({
    definitions: {
      vessels: {
        properties: [
          { name: 'id', logicalType: 'string' },
          {
            name: 'meta',
            logicalType: 'object',
            properties: [
              { name: 'public_note', logicalType: 'string' },
              { name: 'secret', logicalType: 'string' },
            ],
          },
        ],
      },
    },
    disclosedPaths: {
      vessels: [[{ field: 'id' }], [{ field: 'meta' }, { field: 'public_note' }]],
    },
  });
  await f.makeService().searchSnapshot('harbor');
  const routingUrl = caches.putUrls.find((u) => u.includes('/_ddk-cache/search-routing-v1/'))!;
  const doc = await caches.entries.get(routingUrl)!.clone().json();
  assert.equal(doc.datasets[0].disclosure, 'partial');
  assert.deepEqual(doc.datasets[0].disclosedColumns, ['id']);
  assert.deepEqual(doc.datasets[0].withheldColumns, ['meta']);

  const cold2 = f.makeService();
  const snap2 = await cold2.searchSnapshot('harbor');
  assert.equal('fullSnapshot' in snap2, true);
  assert.deepEqual([...(disclosedDatasetColumns(snap2, 'urn:vessels', true) ?? [])], ['id']);
  await assert.rejects(
    prepareSearchSnapshot(cold2, 'harbor', undefined, {
      dataset: 'vessels',
      filters: { meta: ['x'] },
    }),
    { code: 'disclosure_refused', status: 403 },
  );
});

test('fail-closed guards skip caching for local audience, undefined disclosure, ambiguous versions, >=512 KiB, searchConfigured, and static lock mode', async (t) => {
  const cases: Array<{ label: string; run: () => Promise<object> }> = [
    {
      label: 'local audience',
      run: () =>
        makeFixture({ audience: 'local' })
          .makeService({ defaultAudience: 'local' })
          .searchSnapshot('harbor'),
    },
    {
      label: 'undefined disclosedDatasetColumns',
      run: () => makeFixture({ disclosedPaths: null }).makeService().searchSnapshot('harbor'),
    },
    {
      label: 'ambiguous versions',
      run: () =>
        makeFixture({
          versions: [
            { dataset: 'vessels', id: 'v1', retention: 'present' },
            { dataset: 'vessels', id: 'v2', retention: 'present' },
          ],
        })
          .makeService()
          .searchSnapshot('harbor'),
    },
    {
      label: '>=512 KiB projected routing document',
      run: () => makeFixture({ padTitleLength: 525_000 }).makeService().searchSnapshot('harbor'),
    },
    {
      label: 'searchConfigured without rowSearchUrl bypasses projection cache',
      run: () =>
        makeFixture({ includeRoutingUrl: false })
          .makeService({ searchConfigured: true, url: null })
          .searchSnapshot('harbor'),
    },
    {
      label: 'invalid withheldColumns entry fails closed',
      run: () =>
        makeFixture({
          datasets: [{ id: 'urn:vessels', alias: 'vessels', withheldColumns: ['bad\nname'] }],
        })
          .makeService()
          .searchSnapshot('harbor'),
    },
    {
      label: 'invalid non-shown property name fails closed',
      run: () =>
        makeFixture({
          definitions: {
            vessels: {
              properties: [
                { name: 'id', logicalType: 'string' },
                { name: ' bad ', logicalType: 'string' },
              ],
            },
          },
        })
          .makeService()
          .searchSnapshot('harbor'),
    },
    {
      label: 'static lockSha256-only mode skips synthetic routing cache',
      run: () => makeFixture().makeService({ pointer: false }).searchSnapshot('harbor'),
    },
  ];
  for (const c of cases) {
    const caches = installFakeCaches(t);
    const snap = await c.run();
    assert.equal('fullSnapshot' in snap, false, c.label);
    assert.equal(
      caches.putUrls.some((u) => u.includes('/_ddk-cache/search-routing-v1/')),
      false,
      c.label,
    );
  }
});

test('corrupt cached search-routing-v1 entry falls through cleanly and cancels rejected cache bodies', async (t) => {
  const caches = installFakeCaches(t);
  const f = makeFixture();
  await f.makeService().searchSnapshot('harbor');
  const routingUrl = caches.putUrls.find((u) => u.includes('/_ddk-cache/search-routing-v1/'))!;

  // Invalid JSON audience fails parseSearchRouting and falls through to loadCatalog.
  caches.entries.set(
    routingUrl,
    new Response(JSON.stringify({ schema_version: 'ddk-search-routing-v1', audience: 'local' }), {
      headers: { 'content-type': 'application/json' },
    }),
  );
  f.reads.length = 0;
  caches.matchUrls.length = 0;
  const fallbackLocal = await f.makeService().searchSnapshot('harbor');
  assert.equal('fullSnapshot' in fallbackLocal, false);
  assert.deepEqual(f.reads, ['current']);
  assert.equal(caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.lockSha256), true);
  assert.equal(caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.catalogSha256), true);

  // Rejected 206/content-range cached response cancels its body cleanly before falling through.
  let cancelled = false;
  const origDefault = (globalThis as any).caches.default;
  const rejected = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
    {
      status: 206,
      headers: { 'content-type': 'application/json', 'content-range': 'bytes 0-1/2' },
    },
  );
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async match(key: string | Request) {
          const url = typeof key === 'string' ? key : key.url;
          caches.matchUrls.push(url);
          return url === routingUrl ? rejected : origDefault.match(key);
        },
        put: origDefault.put.bind(origDefault),
      },
    },
  });
  f.reads.length = 0;
  caches.matchUrls.length = 0;
  const fallbackRange = await f.makeService().searchSnapshot('harbor');
  assert.equal('fullSnapshot' in fallbackRange, false);
  assert.equal(cancelled, true);
  assert.deepEqual(f.reads, ['current']);
});

test('federation-v1 edge cache rejects corrupt digest and content-range responses without poisoning caches.default', async (t) => {
  const caches = installFakeCaches(t);
  const expectedSha = 'a'.repeat(64);
  const fedUrl = `https://data.example/ddk-catalogs/federation/releases/${expectedSha}/federation.json`;
  const currentUrl = 'https://data.example/ddk-catalogs/federation/current.json';
  const currentDoc = JSON.stringify({
    schema_version: 'ddk-federation-pointer-v1',
    id: 'https://data.example/ddk-catalogs/federation/',
    release_id: expectedSha,
    federation: { url: fedUrl, sha256: expectedSha, size: 16 },
  });
  let fedFetches = 0;
  const badFetch: typeof fetch = async (input) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (u === currentUrl) return new Response(currentDoc, { status: 200 });
    if (u === fedUrl) {
      fedFetches += 1;
      return new Response(JSON.stringify({ corrupt: true }), { status: 200 });
    }
    assert.fail(`unexpected fetch: ${u}`);
  };
  const service = new CloudflareEdgeCatalogService(
    { async head() { return {}; }, async getBytes() { return new Uint8Array(); } },
    [],
    'public',
    false,
    badFetch,
    0,
    undefined,
    undefined,
    currentUrl,
  );
  await assert.rejects(() => service.forRequest());
  assert.equal(fedFetches, 1, 'selectFederation must actually fetch fedUrl before rejecting digest');
  assert.equal(
    caches.putUrls.some((u) => u.includes('/_ddk-cache/federation-v1/')),
    false,
    'corrupt federation.json must never be cached as immutable',
  );
  assert.equal(
    [...caches.entries.keys()].some((u) => u.includes('/_ddk-cache/federation-v1/')),
    false,
  );
});

test('federation-v1 edge cache rejects 200 response with content-range without caching', async (t) => {
  const caches = installFakeCaches(t);
  const validBytes = encode({ schema_version: 'ddk-federation-v1', partial: false });
  const expectedSha = sha(validBytes);
  const fedUrl = `https://data.example/ddk-catalogs/federation/releases/${expectedSha}/federation.json`;
  const currentUrl = 'https://data.example/ddk-catalogs/federation/current.json';
  const currentDoc = JSON.stringify({
    schema_version: 'ddk-federation-pointer-v1',
    id: 'https://data.example/ddk-catalogs/federation/',
    release_id: expectedSha,
    federation: { url: fedUrl, sha256: expectedSha, size: validBytes.byteLength },
  });
  let fedFetches = 0;
  const rangedFetch: typeof fetch = async (input) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (u === currentUrl) return new Response(currentDoc, { status: 200 });
    if (u === fedUrl) {
      fedFetches += 1;
      return new Response(validBytes as unknown as BodyInit, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-range': `bytes 0-${validBytes.byteLength - 1}/${validBytes.byteLength}`,
        },
      });
    }
    assert.fail(`unexpected fetch: ${u}`);
  };
  const service = new CloudflareEdgeCatalogService(
    { async head() { return {}; }, async getBytes() { return new Uint8Array(); } },
    [],
    'public',
    false,
    rangedFetch,
    0,
    undefined,
    undefined,
    currentUrl,
  );
  await assert.rejects(() => service.forRequest());
  assert.equal(fedFetches, 1, 'content-range negative control must reach cachedFetch');
  assert.equal(
    caches.putUrls.some((u) => u.includes('/_ddk-cache/federation-v1/')),
    false,
    '200 response carrying content-range must never be cached under federation-v1',
  );
  assert.equal(
    [...caches.entries.keys()].some((u) => u.includes('/_ddk-cache/federation-v1/')),
    false,
  );
});
