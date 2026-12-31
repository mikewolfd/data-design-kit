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
      size: 65536,
    },
  ]) {
    makeFed(bad);
    await assert.rejects(() => selectFederation(store, `${fedBase}current.json`), {
      code: 'invalid_federation',
      status: 409,
    });
  }
});
