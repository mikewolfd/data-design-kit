import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import { datasetKeyColumns, isCurrent } from '../../src/server/index-match';
import type { ObjectByteStorePort } from '../../src/server/ports';
import { disclosedDatasetColumns } from '../../src/server/read-disclosure';
import { parseSearchRouting, prepareSearchSnapshot } from '../../src/server/search-routing';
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
  assert.equal(
    caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.lockSha256),
    false,
  );
  assert.equal(
    caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.catalogSha256),
    false,
  );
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
  assert.equal(
    caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.lockSha256),
    true,
  );
  assert.equal(
    caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.catalogSha256),
    true,
  );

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
  assert.equal(
    caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.lockSha256),
    true,
  );
  assert.equal(
    caches.matchUrls.includes('https://ddk.example/_ddk-cache/pinned-v1/' + f.catalogSha256),
    true,
  );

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
    {
      async head() {
        return {};
      },
      async getBytes() {
        return new Uint8Array();
      },
    },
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
  assert.equal(
    fedFetches,
    1,
    'selectFederation must actually fetch fedUrl before rejecting digest',
  );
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
    {
      async head() {
        return {};
      },
      async getBytes() {
        return new Uint8Array();
      },
    },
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

test('large catalog (400 datasets) with duplicate key identities and 0-version schemas projects, caches, and preserves disclosure and key parity', async (t) => {
  const caches = installFakeCaches(t);
  const datasets: Array<Record<string, unknown>> = [];
  const versions: Array<Record<string, unknown>> = [];
  const identities: Array<Record<string, unknown>> = [];
  const definitions: Record<string, unknown> = {};
  const disclosedPaths: Record<string, unknown> = {};

  for (let i = 0; i < 400; i++) {
    const alias = `ds_${i}`;
    const id = `urn:ds:${i}`;
    const hasWithheld = i === 0 || i === 1 || i === 10;
    datasets.push({
      id,
      alias,
      ...(hasWithheld ? { withheldColumns: ['secret'] } : {}),
    });
    definitions[alias] = {
      properties: [
        { name: 'pk', logicalType: 'string' },
        { name: 'alt_pk', logicalType: 'string' },
        { name: 'title', logicalType: 'string' },
        ...(hasWithheld ? [{ name: 'secret', logicalType: 'string' }] : []),
      ],
    };
    // Dataset 1's first (chosen) key identity references a withheld column -> must fail closed as withheld.
    disclosedPaths[alias] =
      i === 1
        ? [[{ field: 'alt_pk' }], [{ field: 'title' }]]
        : [[{ field: 'pk' }], [{ field: 'alt_pk' }], [{ field: 'title' }]];

    if (i < 10) {
      // Duplicate kind:'key' identities (like eavs-clc).
      if (i === 2) {
        // id-keyed entry precedes alias-keyed entry -> must pick 'alt_pk' matching datasetKeyColumns().
        identities.push(
          { dataset: id, kind: 'key', fields: [{ path: [{ field: 'alt_pk' }] }] },
          { dataset: alias, kind: 'key', fields: [{ path: [{ field: 'pk' }] }] },
        );
      } else if (i === 1) {
        identities.push(
          { dataset: alias, kind: 'key', fields: [{ path: [{ field: 'secret' }] }] },
          { dataset: alias, kind: 'key', fields: [{ path: [{ field: 'alt_pk' }] }] },
        );
      } else {
        identities.push(
          { dataset: alias, kind: 'key', fields: [{ path: [{ field: 'pk' }] }] },
          {
            dataset: alias,
            kind: 'key',
            fields: [{ path: [{ field: i === 0 ? 'secret' : 'alt_pk' }] }],
          },
        );
      }
      versions.push({ dataset: alias, id: `v_${i}`, retention: 'present' });
    } else if (i < 23) {
      // 0-version reference schemas (like spicyentities).
      identities.push({ dataset: alias, kind: 'key', fields: [{ path: [{ field: 'pk' }] }] });
    } else {
      identities.push({ dataset: alias, kind: 'key', fields: [{ path: [{ field: 'pk' }] }] });
      versions.push({ dataset: alias, id: `v_${i}`, retention: 'present' });
    }
  }

  const files = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const put = (key: string, value: unknown) => {
    const bytes = encode(value);
    files.set(key, bytes);
    return sha(bytes);
  };
  const catalogSha256 = put(catalogKey, {
    id: 'urn:large-test',
    version: '1',
    project: { id: 'LargeTest', version: '1' },
    audience: 'public',
    datasets,
    identities,
    versions,
    representations: versions.map((v) => ({
      id: `rep_${v.id}`,
      version: v.id,
      availability: 'available',
    })),
    releases: [],
    selections: [],
    relationships: [],
    recipes: [],
    extensions: {
      [ASSEMBLY]: { datasetDefinitions: definitions, disclosedDefinitionPaths: disclosedPaths },
    },
  });
  const reportSha = put(reportKey, { status: 'unknown' });
  const lockSha256 = put(lockKey, {
    catalogOptions: { audience: 'public' },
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
  const makeService = () =>
    new CloudflareEdgeCatalogService(
      store,
      [{ id: 'large', prefix: '', rowSearchUrl, pointerKey: 'current' }],
      'public',
      false,
      undefined,
      30_000,
    );

  // Cold 1 projects cleanly under 512 KiB and writes search-routing-v1.
  const fullSnap = await makeService().searchSnapshot('large');
  assert.equal('fullSnapshot' in fullSnap, false);
  const routingUrl = caches.putUrls.find((u) => u.includes('/_ddk-cache/search-routing-v1/'));
  assert.ok(routingUrl, '400-dataset catalog with dup keys and 0-version schemas must cache');
  const routingBytes = (await caches.entries.get(routingUrl)!.clone().arrayBuffer()).byteLength;
  assert.ok(routingBytes < 512 * 1024);

  // Cold 2 hits search-routing-v1 without reading lock or catalog from store or pinned-v1.
  reads.length = 0;
  caches.matchUrls.length = 0;
  const cold2 = makeService();
  const routeSnap = await cold2.searchSnapshot('large');
  assert.equal('fullSnapshot' in routeSnap, true);
  assert.deepEqual(reads, ['current']);
  assert.equal(
    caches.matchUrls.some((u) => u.includes('/_ddk-cache/pinned-v1/' + catalogSha256)),
    false,
  );
  assert.equal(
    caches.matchUrls.some((u) => u.includes('/_ddk-cache/pinned-v1/' + lockSha256)),
    false,
  );

  // Key parity matches datasetKeyColumns() across all duplicate-key datasets (including id-before-alias).
  assert.deepEqual(datasetKeyColumns(routeSnap, { id: 'urn:ds:0', alias: 'ds_0' }), ['pk']);
  assert.deepEqual(datasetKeyColumns(routeSnap, { id: 'urn:ds:2', alias: 'ds_2' }), ['alt_pk']);
  assert.deepEqual(
    datasetKeyColumns(routeSnap, { id: 'urn:ds:2', alias: 'ds_2' }),
    datasetKeyColumns(fullSnap, { id: 'urn:ds:2', alias: 'ds_2' }),
  );
  // First key identity referencing withheld column fails closed to withheld dataset.
  const ds1 = (routeSnap as { catalog: { datasets: Array<Record<string, unknown>> } }).catalog
    .datasets[1]!;
  assert.equal(ds1.disclosure, 'withheld');
  assert.deepEqual(ds1.disclosedColumns, []);
  await assert.rejects(
    prepareSearchSnapshot(cold2, 'large', undefined, {
      dataset: 'ds_1',
      filters: { title: ['x'] },
    }),
    { code: 'disclosure_refused', status: 403 },
  );

  // Withheld column on duplicate-key dataset ds_0 and 0-version dataset ds_10 still fails closed 403.
  for (const ds of ['ds_0', 'ds_10']) {
    await assert.rejects(
      prepareSearchSnapshot(cold2, 'large', undefined, { dataset: ds, filters: { secret: ['x'] } }),
      { code: 'disclosure_refused', status: 403 },
    );
  }
  // 0-version datasets report isCurrent() === false matching CatalogMetadata.
  assert.equal(isCurrent(routeSnap, { datasetId: 'urn:ds:10', versionId: 'v_10' }), false);
  assert.equal(isCurrent(fullSnap, { datasetId: 'urn:ds:10', versionId: 'v_10' }), false);
  assert.equal(isCurrent(routeSnap, { datasetId: 'urn:ds:25', versionId: 'v_25' }), true);
});

test('planted negative controls: published null versionId, invalid versionId, enclave_private cached doc, and SHA mismatch fail closed', async (t) => {
  const catalogSha256 = 'a'.repeat(64);
  const lockSha256 = 'b'.repeat(64);
  const baseDoc = {
    schema_version: 'ddk-search-routing-v1',
    audience: 'public',
    catalogSha256,
    catalogId: 'urn:harbor',
    rowSearchUrl: 'https://search.example/harbor',
    datasets: [
      {
        id: 'urn:vessels',
        alias: 'vessels',
        versionId: null,
        keyColumns: ['id'],
        disclosure: 'disclosed',
        disclosedColumns: ['id'],
        withheldColumns: [],
      },
    ],
  };
  const reg = {
    id: 'harbor',
    catalogId: 'urn:harbor',
    rowSearchUrl: 'https://search.example/harbor',
    audience: 'public',
  };
  const noop = () => assert.fail('must not load full catalog');

  // Published search-routing.json without allowUnversionedDatasets must reject versionId: null.
  assert.throws(() => parseSearchRouting(baseDoc, reg, { catalogSha256, lockSha256 }, noop), {
    code: 'invalid_manifest',
    status: 409,
  });
  // Even with allowUnversionedDatasets: true, invalid non-null versionIds still fail closed.
  for (const badVersion of ['', undefined, 123, '  ', 'v\n1']) {
    const doc = { ...baseDoc, datasets: [{ ...baseDoc.datasets[0], versionId: badVersion }] };
    assert.throws(
      () =>
        parseSearchRouting(doc, reg, { catalogSha256, lockSha256 }, noop, {
          allowUnversionedDatasets: true,
        }),
      { code: 'invalid_manifest', status: 409 },
    );
  }
  // SHA-256 mismatch still fails closed with 409 catalog_mismatch.
  assert.throws(
    () =>
      parseSearchRouting(
        { ...baseDoc, catalogSha256: 'c'.repeat(64) },
        reg,
        { catalogSha256, lockSha256 },
        noop,
        { allowUnversionedDatasets: true },
      ),
    { code: 'catalog_mismatch', status: 409 },
  );
  // Cached enclave_private search-routing-v1 entry falls through cleanly instead of hydrating
  // (isolated: the exact same cached doc with audience: 'public' hydrates cleanly).
  const caches = installFakeCaches(t);
  const f = makeFixture();
  await f.makeService().searchSnapshot('harbor');
  const routingUrl = caches.putUrls.find((u) => u.includes('/_ddk-cache/search-routing-v1/'))!;
  const validCached = JSON.parse(await caches.entries.get(routingUrl)!.clone().text()) as Record<
    string,
    unknown
  >;
  caches.entries.set(
    routingUrl,
    new Response(JSON.stringify({ ...validCached, audience: 'public' }), {
      headers: { 'content-type': 'application/json' },
    }),
  );
  const hydratedPublic = await f.makeService().searchSnapshot('harbor');
  assert.equal('fullSnapshot' in hydratedPublic, true);

  caches.entries.set(
    routingUrl,
    new Response(JSON.stringify({ ...validCached, audience: 'enclave_private' }), {
      headers: { 'content-type': 'application/json' },
    }),
  );
  const fallback = await f.makeService().searchSnapshot('harbor');
  assert.equal('fullSnapshot' in fallback, false);
});
