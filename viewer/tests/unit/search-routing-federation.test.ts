import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { isInternalHostname, isInternalRowSearchUrl, isRowSearchUrl } from '../../src/lib/offers';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import type { ObjectByteStorePort } from '../../src/server/ports';
import { parseSearchRouting } from '../../src/server/search-routing';
import { selectFederation } from '../../src/server/selected-federation';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const baseRoutingDoc = (
  catalogSha256: string,
  rowSearchUrl = 'https://search.example/spicygov',
) => ({
  schema_version: 'ddk-search-routing-v1',
  audience: 'public',
  catalogSha256,
  catalogId: 'urn:spicy-regs:catalog:public',
  title: 'SpicyGov',
  rowSearchUrl,
  datasets: [
    {
      id: 'urn:spicy-regs:dockets',
      alias: 'dockets',
      versionId: 'v1',
      keyColumns: ['docket_id'],
      disclosure: 'disclosed',
      disclosedColumns: ['docket_id', 'title'],
      withheldColumns: [],
    },
  ],
});

test('isInternalHostname and isInternalRowSearchUrl normalize case and trailing dots while keeping isRowSearchUrl intact', () => {
  assert.equal(isInternalHostname('row-search.internal'), true);
  assert.equal(isInternalHostname('ROW-SEARCH.INTERNAL'), true);
  assert.equal(isInternalHostname('row-search.internal.'), true);
  assert.equal(isInternalHostname('search.example.org'), false);
  assert.equal(isInternalHostname('internal.example.org'), false);

  assert.equal(isRowSearchUrl('https://row-search.internal/spicygov'), true);
  assert.equal(isInternalRowSearchUrl('https://row-search.internal/spicygov'), true);
  assert.equal(isInternalRowSearchUrl('https://row-search.INTERNAL/spicygov'), true);
  assert.equal(isInternalRowSearchUrl('https://search.example/spicygov'), false);
  assert.equal(isInternalRowSearchUrl('https://row-search.internal./spicygov'), false);
});

test('public search-routing.json allows trusted .internal registration override without 409 and sets effective rowSearchUrl', async () => {
  const catalogSha256 = 'a'.repeat(64);
  const lockSha256 = 'b'.repeat(64);
  const doc = baseRoutingDoc(catalogSha256, 'https://search.example/spicygov');
  const snapshot = parseSearchRouting(
    doc,
    {
      id: 'spicygov',
      catalogId: doc.catalogId,
      rowSearchUrl: 'https://row-search.internal/spicygov',
      audience: 'public',
    },
    { catalogSha256, lockSha256 },
    async () =>
      ({
        id: 'spicygov',
        title: 'SpicyGov',
        description: 'test',
        mode: 'application',
        audience: 'public',
        catalog: { id: doc.catalogId },
        identity: { catalogSha256, lockSha256, reportSha256: 'c'.repeat(64) },
        rowSearchUrl: 'https://row-search.internal/spicygov',
      }) as any,
  );
  assert.equal(snapshot.rowSearchUrl, 'https://row-search.internal/spicygov');
  const full = await snapshot.fullSnapshot();
  assert.equal(full.rowSearchUrl, 'https://row-search.internal/spicygov');

  // Non-internal mismatched registration.rowSearchUrl still fails closed with 409 catalog_mismatch.
  assert.throws(
    () =>
      parseSearchRouting(
        doc,
        {
          id: 'spicygov',
          catalogId: doc.catalogId,
          rowSearchUrl: 'https://other.example/spicygov',
          audience: 'public',
        },
        { catalogSha256, lockSha256 },
        () => assert.fail('must not load full catalog'),
      ),
    { code: 'catalog_mismatch', status: 409 },
  );
});

test('published search-routing.json spoofing .internal in any case or trailing dot is rejected with 409 invalid_manifest', () => {
  const catalogSha256 = 'a'.repeat(64);
  const lockSha256 = 'b'.repeat(64);
  for (const spoofed of [
    'https://row-search.internal/spicygov',
    'https://row-search.INTERNAL/spicygov',
    'https://row-search.internal./spicygov',
    'https://ROW-SEARCH.INTERNAL./spicygov',
  ]) {
    const doc = baseRoutingDoc(catalogSha256, spoofed);
    assert.throws(
      () =>
        parseSearchRouting(
          doc,
          {
            id: 'spicygov',
            catalogId: doc.catalogId,
            // Even when registration also uses .internal, a public artifact must never spoof it.
            rowSearchUrl: 'https://row-search.internal/spicygov',
            audience: 'public',
          },
          { catalogSha256, lockSha256 },
          () => assert.fail('must not load full catalog'),
        ),
      { code: 'invalid_manifest', status: 409 },
      spoofed,
    );
  }
});

test('federated member.routing populates release.routing in DDK_FEDERATION_URL mode and skips catalog.ddk.json', async () => {
  const fedBase = 'https://data.example.org/federation/';
  const catBase = 'https://data.example.org/spicygov/';
  const releaseHex = '1'.repeat(64);
  const catPrefix = `spicygov/releases/${releaseHex}/catalog/`;
  const catalogSha256 = '2'.repeat(64);
  const lockSha256 = '3'.repeat(64);
  const routingBytes = encode(baseRoutingDoc(catalogSha256, 'https://search.example/spicygov'));
  const routingSha = sha(routingBytes);

  const objects = new Map<string, Uint8Array>();
  objects.set(catPrefix + 'search-routing.json', routingBytes);
  const graphBytes = encode({ schema_version: 'ddk-record-graph-v1', nodes: [], edges: [] });
  const graphSha = sha(graphBytes);
  objects.set(`federation/objects/${graphSha}/record-graph.json`, graphBytes);

  const makeFed = (routingOverride?: unknown) => {
    const fedBytes = encode({
      schema_version: 'ddk-federation-v1',
      '@id': fedBase,
      'dct:title': 'Test Federation',
      catalogs: {
        spicygov: {
          id: 'urn:spicy-regs:catalog:public',
          title: 'SpicyGov',
          current: `${catBase}current.json`,
          url: `${catBase}releases/${releaseHex}/catalog/catalog.ddk.json`,
          lockUrl: `${catBase}releases/${releaseHex}/catalog/catalog.lock.json`,
          releaseId: releaseHex,
          lockSha256,
          catalogSha256,
          searchRouting: routingOverride ?? {
            url: `${catBase}releases/${releaseHex}/catalog/search-routing.json`,
            sha256: routingSha,
            size: routingBytes.byteLength,
          },
        },
      },
      graph: {
        url: `${fedBase}objects/${graphSha}/record-graph.json`,
        sha256: graphSha,
        size: graphBytes.byteLength,
      },
    });
    const fedSha = sha(fedBytes);
    objects.set(`federation/releases/${fedSha}/federation.json`, fedBytes);
    objects.set(
      'federation/current.json',
      encode({
        schema_version: 'ddk-federation-pointer-v1',
        id: fedBase,
        release_id: fedSha,
        federation: {
          url: `${fedBase}releases/${fedSha}/federation.json`,
          sha256: fedSha,
          size: fedBytes.byteLength,
        },
      }),
    );
  };

  const fetchedKeys: string[] = [];
  const store: ObjectByteStorePort = {
    async head() {
      assert.fail('HEAD should not be called');
    },
    async getBytes(key) {
      fetchedKeys.push(key);
      const data = objects.get(key);
      assert.ok(data, `unexpected key: ${key}`);
      return data;
    },
  };

  makeFed();
  const selection = await selectFederation(store, `${fedBase}current.json`);
  const member = selection.members.get('spicygov')!;
  assert.deepEqual(member.routing, {
    remoteKey: catPrefix + 'search-routing.json',
    sha256: routingSha,
    size: routingBytes.byteLength,
  });

  // CloudflareEdgeCatalogService in DDK_FEDERATION_URL mode reads search-routing.json directly
  // and never touches catalog.ddk.json or catalog.lock.json.
  fetchedKeys.length = 0;
  const baseService = new CloudflareEdgeCatalogService(
    store,
    [
      {
        id: 'spicygov',
        catalogId: 'urn:spicy-regs:catalog:public',
        prefix: '',
        pointerKey: 'spicygov/current.json',
        rowSearchUrl: 'https://row-search.internal/spicygov',
      },
    ],
    'public',
    false,
    async (url) => {
      const key = new URL(String(url)).pathname.slice(1);
      fetchedKeys.push(key);
      const data = objects.get(key);
      if (!data) return new Response('missing', { status: 404 });
      return new Response(data as unknown as BodyInit);
    },
    0,
    undefined,
    undefined,
    `${fedBase}current.json`,
  );
  const service = await baseService.forRequest();
  fetchedKeys.length = 0;
  const snap = await service.searchSnapshot('spicygov');
  assert.equal('fullSnapshot' in snap, true);
  assert.equal(snap.rowSearchUrl, 'https://row-search.internal/spicygov');
  assert.deepEqual(fetchedKeys, [catPrefix + 'search-routing.json']);

  // Accept search-routing.json above old 256 KiB cap (e.g. 270 KiB mirroring spicygov).
  makeFed({
    url: `${catBase}releases/${releaseHex}/catalog/search-routing.json`,
    sha256: routingSha,
    size: 270 * 1024,
  });
  const accepted270k = await selectFederation(store, `${fedBase}current.json`);
  assert.equal(accepted270k.members.get('spicygov')?.routing?.size, 270 * 1024);

  // Invalid searchRouting pins fail closed during selectFederation().
  for (const bad of [
    {
      url: `${catBase}releases/${'9'.repeat(64)}/catalog/search-routing.json`,
      sha256: routingSha,
      size: routingBytes.byteLength,
    },
    {
      url: `${catBase}releases/${releaseHex}/catalog/search-routing.json`,
      sha256: 'bad',
      size: routingBytes.byteLength,
    },
    {
      url: `${catBase}releases/${releaseHex}/catalog/search-routing.json`,
      sha256: routingSha,
      size: 524288,
    },
  ]) {
    makeFed(bad);
    await assert.rejects(() => selectFederation(store, `${fedBase}current.json`), {
      code: 'invalid_federation',
      status: 409,
    });
  }
});

test('federated refresh caches verified federation.json and record-graph.json with x-ddk-json-fast and fails closed on corrupt or ranged graphs', async (t) => {
  const entries = new Map<string, Response>();
  const putUrls: string[] = [];
  const matchUrls: string[] = [];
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

  const fedBase = 'https://data.example.org/federation/';
  const catBase = 'https://data.example.org/spicygov/';
  const releaseHex = '4'.repeat(64);
  const catPrefix = `spicygov/releases/${releaseHex}/catalog/`;
  const catalogDoc = {
    id: 'urn:spicy-regs:catalog:public',
    version: '1',
    project: { id: 'SpicyGov', version: '1' },
    audience: 'public',
    datasets: [{ id: 'urn:spicy-regs:dockets', alias: 'dockets' }],
    identities: [{ dataset: 'dockets', kind: 'key', fields: [{ path: [{ field: 'docket_id' }] }] }],
    versions: [{ dataset: 'dockets', id: 'v1', retention: 'present' }],
    representations: [{ id: 'rep1', version: 'v1', availability: 'available' }],
    releases: [{ id: releaseHex, membership: 'complete', members: ['v1'] }],
    selections: [{ authority: 'a', purpose: 'p', release: releaseHex }],
    currentSelection: { authority: 'a', purpose: 'p' },
    relationships: [],
    recipes: [],
    extensions: {
      'urn:ddk:catalog:assembly': {
        datasetDefinitions: {
          dockets: { properties: [{ name: 'docket_id', logicalType: 'string' }] },
        },
        disclosedDefinitionPaths: { dockets: [[{ field: 'docket_id' }]] },
      },
    },
  };
  const catalogBytes = encode(catalogDoc);
  const catalogSha256 = sha(catalogBytes);
  const reportBytes = encode({ status: 'unknown' });
  const reportSha = sha(reportBytes);
  const lockBytes = encode({
    catalogOptions: { audience: 'public' },
    extensions: {
      'urn:ddk:catalog:output-set': [
        { path: 'catalog.ddk.json', sha256: catalogSha256 },
        { path: 'catalog.report.json', sha256: reportSha },
      ],
    },
  });
  const lockSha256 = sha(lockBytes);
  const routingBytes = encode(baseRoutingDoc(catalogSha256, 'https://search.example/spicygov'));
  const routingSha = sha(routingBytes);
  const graphBytes = encode({ schema_version: 'ddk-record-graph-v1', nodes: [], edges: [] });
  const graphSha = sha(graphBytes);
  const graphKey = `federation/objects/${graphSha}/record-graph.json`;
  const fedBytes = encode({
    schema_version: 'ddk-federation-v1',
    '@id': fedBase,
    'dct:title': 'Verified Fast-JSON Test',
    catalogs: {
      spicygov: {
        id: catalogDoc.id,
        title: 'SpicyGov',
        current: `${catBase}current.json`,
        url: `${catBase}releases/${releaseHex}/catalog/catalog.ddk.json`,
        lockUrl: `${catBase}releases/${releaseHex}/catalog/catalog.lock.json`,
        releaseId: releaseHex,
        lockSha256,
        catalogSha256,
        searchRouting: {
          url: `${catBase}releases/${releaseHex}/catalog/search-routing.json`,
          sha256: routingSha,
          size: routingBytes.byteLength,
        },
      },
    },
    graph: {
      url: `${fedBase}objects/${graphSha}/record-graph.json`,
      sha256: graphSha,
      size: graphBytes.byteLength,
    },
  });
  const fedSha = sha(fedBytes);
  const objects = new Map<string, Uint8Array>([
    [catPrefix + 'catalog.ddk.json', catalogBytes],
    [catPrefix + 'catalog.report.json', reportBytes],
    [catPrefix + 'catalog.lock.json', lockBytes],
    [catPrefix + 'search-routing.json', routingBytes],
    [graphKey, graphBytes],
    [`federation/releases/${fedSha}/federation.json`, fedBytes],
    [
      'federation/current.json',
      encode({
        schema_version: 'ddk-federation-pointer-v1',
        id: fedBase,
        release_id: fedSha,
        federation: {
          url: `${fedBase}releases/${fedSha}/federation.json`,
          sha256: fedSha,
          size: fedBytes.byteLength,
        },
      }),
    ],
  ]);

  const fetchedKeys: string[] = [];
  const makeService = () =>
    new CloudflareEdgeCatalogService(
      {
        async head() {
          assert.fail('HEAD should not be called');
        },
        async getBytes(key) {
          fetchedKeys.push(key);
          const data = objects.get(key);
          assert.ok(data, `unexpected store key: ${key}`);
          return data;
        },
      },
      [
        {
          id: 'spicygov',
          catalogId: catalogDoc.id,
          prefix: '',
          pointerKey: 'spicygov/current.json',
          rowSearchUrl: 'https://row-search.internal/spicygov',
        },
      ],
      'public',
      false,
      async (url) => {
        const key = new URL(String(url)).pathname.slice(1);
        fetchedKeys.push(key);
        const data = objects.get(key);
        if (!data) return new Response('missing', { status: 404 });
        return new Response(data as unknown as BodyInit, { status: 200 });
      },
      0,
      undefined,
      undefined,
      `${fedBase}current.json`,
    );

  // Cold 1 eagerly validates both federation.json and record-graph.json and caches both with x-ddk-json-fast: 1.
  const fedCacheUrl = `https://ddk.example/_ddk-cache/federation-v1/${fedSha}`;
  const graphCacheUrl = `https://ddk.example/_ddk-cache/federation-object-v1/${graphSha}`;
  const svc1 = await makeService().forRequest();
  assert.equal(
    fetchedKeys.includes(graphKey),
    true,
    'refresh must eagerly verify record-graph.json',
  );
  assert.ok(putUrls.includes(fedCacheUrl));
  assert.ok(putUrls.includes(graphCacheUrl));
  assert.equal(entries.get(fedCacheUrl)?.headers.get('x-ddk-json-fast'), '1');
  assert.equal(entries.get(graphCacheUrl)?.headers.get('x-ddk-json-fast'), '1');
  const snap1 = await svc1.snapshot('spicygov');
  assert.deepEqual(snap1.federation?.links, []);

  // Cold 2 hits both federation-v1 and federation-object-v1 without origin fetches.
  fetchedKeys.length = 0;
  matchUrls.length = 0;
  const svc2 = await makeService().forRequest();
  assert.equal(matchUrls.includes(fedCacheUrl), true);
  assert.equal(matchUrls.includes(graphCacheUrl), true);
  assert.equal(fetchedKeys.includes(`federation/releases/${fedSha}/federation.json`), false);
  assert.equal(fetchedKeys.includes(graphKey), false);
  await svc2.snapshot('spicygov');

  // Legacy cached entry without x-ddk-json-fast is verified via parseMetadata and upgraded in place.
  entries.set(
    graphCacheUrl,
    new Response(graphBytes as unknown as BodyInit, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  putUrls.length = 0;
  await makeService().forRequest();
  assert.ok(putUrls.includes(graphCacheUrl), 'legacy entry must upgrade with x-ddk-json-fast');
  assert.equal(entries.get(graphCacheUrl)?.headers.get('x-ddk-json-fast'), '1');

  // Negative control: same-byte-length valid-JSON tampered cache entry with x-ddk-json-fast: 1
  // must fail closed specifically on SHA-256 mismatch (not byteLength).
  const tamperedGraphBytes = encode({
    schema_version: 'ddk-record-graph-v2',
    nodes: [],
    edges: [],
  });
  assert.equal(tamperedGraphBytes.byteLength, graphBytes.byteLength);
  entries.set(
    graphCacheUrl,
    new Response(tamperedGraphBytes as unknown as BodyInit, {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-ddk-json-fast': '1' },
    }),
  );
  await assert.rejects(() => makeService().forRequest(), {
    code: 'invalid_federation',
    status: 409,
  });

  // Negative controls: isFastJsonSafe must omit x-ddk-json-fast for Unicode-escaped prototype keys,
  // lossless $number/$object tags, and decimal numbers (which parseMetadata decodes as $number).
  const nodeJson = JSON.stringify({
    catalogId: 'spicygov',
    catalogSha256,
    binding: { releaseId: releaseHex },
    alias: 'dockets',
  });
  const makeGraphRaw = (whenRaw: string) =>
    `{"schema_version":"ddk-record-graph-v1","nodes":[${nodeJson}],"edges":[{"id":"e1","origin":"federation","nulls":"skip","source":{"node":0,"fields":["docket_id"],"when":${whenRaw}},"target":{"node":0,"fields":["docket_id"]}}]}`;
  const unsafePayloads: Array<{ label: string; rawText: string }> = [
    {
      label: 'unicode-escaped __proto__',
      rawText: makeGraphRaw(
        '{"field":"status","equals":"open","\\u005f\\u005fproto\\u005f\\u005f":{"polluted":true}}',
      ),
    },
    {
      label: 'decimal number',
      rawText: makeGraphRaw('{"field":"score","equals":1.5}'),
    },
    {
      label: 'explicit $object tag',
      rawText: makeGraphRaw('{"field":"meta","equals":{"$object":{"k":"v"}}}'),
    },
  ];
  for (const { label, rawText } of unsafePayloads) {
    const unsafeGraphBytes = new TextEncoder().encode(rawText);
    const unsafeGraphSha = sha(unsafeGraphBytes);
    const unsafeGraphKey = `federation/objects/${unsafeGraphSha}/record-graph.json`;
    const unsafeFedBytes = encode({
      schema_version: 'ddk-federation-v1',
      '@id': fedBase,
      'dct:title': 'Verified Fast-JSON Test',
      catalogs: {
        spicygov: {
          id: catalogDoc.id,
          title: 'SpicyGov',
          current: `${catBase}current.json`,
          url: `${catBase}releases/${releaseHex}/catalog/catalog.ddk.json`,
          lockUrl: `${catBase}releases/${releaseHex}/catalog/catalog.lock.json`,
          releaseId: releaseHex,
          lockSha256,
          catalogSha256,
          searchRouting: {
            url: `${catBase}releases/${releaseHex}/catalog/search-routing.json`,
            sha256: routingSha,
            size: routingBytes.byteLength,
          },
        },
      },
      graph: {
        url: `${fedBase}objects/${unsafeGraphSha}/record-graph.json`,
        sha256: unsafeGraphSha,
        size: unsafeGraphBytes.byteLength,
      },
    });
    const unsafeFedSha = sha(unsafeFedBytes);
    const unsafeObjects = new Map(objects);
    unsafeObjects.set(unsafeGraphKey, unsafeGraphBytes);
    unsafeObjects.set(`federation/releases/${unsafeFedSha}/federation.json`, unsafeFedBytes);
    unsafeObjects.set(
      'federation/current.json',
      encode({
        schema_version: 'ddk-federation-pointer-v1',
        id: fedBase,
        release_id: unsafeFedSha,
        federation: {
          url: `${fedBase}releases/${unsafeFedSha}/federation.json`,
          sha256: unsafeFedSha,
          size: unsafeFedBytes.byteLength,
        },
      }),
    );
    const unsafeSvc = new CloudflareEdgeCatalogService(
      {
        async head() {
          assert.fail('HEAD should not be called');
        },
        async getBytes(key) {
          return unsafeObjects.get(key)!;
        },
      },
      [
        {
          id: 'spicygov',
          catalogId: catalogDoc.id,
          prefix: '',
          pointerKey: 'spicygov/current.json',
          rowSearchUrl: 'https://row-search.internal/spicygov',
        },
      ],
      'public',
      false,
      async (url) => {
        const key = new URL(String(url)).pathname.slice(1);
        const data = unsafeObjects.get(key);
        return data
          ? new Response(data as unknown as BodyInit, { status: 200 })
          : new Response('missing', { status: 404 });
      },
      0,
      undefined,
      undefined,
      `${fedBase}current.json`,
    );
    await unsafeSvc.forRequest();
    const unsafeGraphCacheUrl = `https://ddk.example/_ddk-cache/federation-object-v1/${unsafeGraphSha}`;
    assert.ok(entries.has(unsafeGraphCacheUrl), `${label}: verified graph should still cache`);
    assert.equal(
      entries.get(unsafeGraphCacheUrl)?.headers.get('x-ddk-json-fast'),
      null,
      `${label}: must NEVER tag x-ddk-json-fast`,
    );
  }

  // Negative control: corrupt record-graph.json from origin fails closed eagerly and never caches.
  entries.delete(fedCacheUrl);
  entries.delete(graphCacheUrl);
  putUrls.length = 0;
  objects.set(graphKey, encode({ corrupt: true }));
  await assert.rejects(() => makeService().forRequest(), {
    code: 'invalid_federation',
    status: 409,
  });
  assert.equal(putUrls.includes(fedCacheUrl), false, 'must not cache federation when graph fails');
  assert.equal(putUrls.includes(graphCacheUrl), false, 'corrupt graph must never enter cache');

  // Negative control: 200 response with content-range on record-graph.json never caches.
  objects.set(graphKey, graphBytes);
  const rangedSvc = new CloudflareEdgeCatalogService(
    {
      async head() {
        assert.fail('HEAD should not be called');
      },
      async getBytes(key) {
        return objects.get(key)!;
      },
    },
    [
      {
        id: 'spicygov',
        catalogId: catalogDoc.id,
        prefix: '',
        pointerKey: 'spicygov/current.json',
        rowSearchUrl: 'https://row-search.internal/spicygov',
      },
    ],
    'public',
    false,
    async (url) => {
      const key = new URL(String(url)).pathname.slice(1);
      const data = objects.get(key)!;
      return new Response(data as unknown as BodyInit, {
        status: 200,
        headers:
          key === graphKey
            ? { 'content-range': `bytes 0-${data.byteLength - 1}/${data.byteLength}` }
            : {},
      });
    },
    0,
    undefined,
    undefined,
    `${fedBase}current.json`,
  );
  await rangedSvc.forRequest();
  assert.equal(
    putUrls.includes(graphCacheUrl),
    false,
    'ranged graph response must never enter cache',
  );
});
