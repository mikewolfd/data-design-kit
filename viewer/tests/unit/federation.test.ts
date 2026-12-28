import { createHash } from 'node:crypto';
import {
  CloudflareEdgeCatalogService,
  CloudflareR2ObjectStore,
} from '../../src/server/cloudflare-platform';
import { recordRoutes } from '../../src/server/record-links';
import assert from 'node:assert/strict';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { publishedList } from '../../src/lib/catalog-pin';
import { GET as catalogsGet } from '../../src/pages/api/catalogs';
import { createPlatformContainer, setTestPlatformContainer } from '../../src/server/container';

type Spec = { id: string; current: string; title?: string };
type Settings = ConstructorParameters<typeof CloudflareEdgeCatalogService>[1];

/** A made-up host with a published list on it. The site is told the list's address, and `settings` if given. */
function remoteFederation(settings: Settings = []) {
  const files = new Map<string, string>();
  const fetcher: typeof fetch = async (url) => {
    const text = files.get(String(url));
    assert.ok(text, 'Unregistered request or mutable member pointer ' + url);
    return new Response(text);
  };
  function store(doc: unknown, location: (hash: string) => string) {
    const text = JSON.stringify(doc);
    const sha256 = createHash('sha256').update(text).digest('hex');
    const url = location(sha256);
    files.set(url, text);
    return { url, sha256, size: Buffer.byteLength(text) };
  }
  const iri = 'urn:reviewed:agency';
  function release(
    revision: number,
    invalid?: 'origin' | 'graph',
    listed: Record<string, Spec> = profile.catalogs,
    offers: object = {},
  ) {
    const catalogs: Record<string, any> = {};
    const nodes = [];
    for (const [name, spec] of Object.entries(listed)) {
      const releaseId = 'urn:release:' + (name === 'spicygov' ? revision : 1);
      const prefix = new URL(
        'releases/' + createHash('sha256').update(releaseId).digest('hex') + '/catalog/',
        spec.current,
      ).href;
      const alias = name === 'spicygov' ? 'totals' : 'agency';
      const catalog = store(
        {
          id: spec.id,
          audience: 'public',
          project: { id: name },
          releases: [{ id: releaseId, membership: 'complete' }],
          datasets: [{ alias, id: 'urn:' + alias }],
          imports: {
            gov: {
              id: profile.catalogs.spicygov.id,
              audience: 'public',
              lockSha256: '0'.repeat(64),
            },
          },
          relationships:
            name === 'refspec'
              ? [
                  {
                    id: iri,
                    match: 'equal',
                    nulls: 'skip',
                    scope: 'version_pair',
                    source: { dataset: 'agency', paths: [[{ field: 'code' }]] },
                    target: { catalog: 'gov', dataset: 'totals', paths: [[{ field: 'key' }]] },
                  },
                ]
              : [],
        },
        () => prefix + 'catalog.ddk.json',
      );
      const report = store({ decision: 'passed' }, () => prefix + 'catalog.report.json');
      const lock = store(
        {
          extensions: {
            'urn:ddk:catalog:output-set': [
              { path: 'catalog.ddk.json', sha256: catalog.sha256 },
              { path: 'catalog.report.json', sha256: report.sha256 },
            ],
          },
        },
        () => prefix + 'catalog.lock.json',
      );
      catalogs[name] = {
        id: spec.id,
        ...(spec.title && { title: spec.title }),
        current: spec.current,
        url: catalog.url,
        lockUrl: lock.url,
        releaseId,
        lockSha256: lock.sha256,
        catalogSha256: catalog.sha256,
      };
      nodes.push({ catalogId: name, catalogSha256: catalog.sha256, alias, binding: { releaseId } });
    }
    if (invalid === 'origin') catalogs.spicygov.url = 'https://other.example/catalog.ddk.json';
    const graph = store(
      {
        schema_version: 'ddk-record-graph-v1',
        nodes,
        edges: !(listed.refspec && listed.spicygov)
          ? []
          : [
              {
                id: iri,
                origin: 'federation',
                nulls: 'skip',
                source: {
                  node: nodes.findIndex((n) => n.catalogId === 'refspec'),
                  fields: ['code'],
                },
                target: {
                  node: nodes.findIndex((n) => n.catalogId === 'spicygov'),
                  fields: ['key'],
                  when: { field: 'kind', equals: 'agency' },
                  select: ['title'],
                },
              },
            ],
      },
      (hash) => profile.id + 'objects/' + hash + '/record-graph.json',
    );
    if (invalid === 'graph') files.set(graph.url, '{}');
    const federation = store(
      {
        schema_version: 'ddk-federation-v1',
        '@id': profile.id,
        'dct:title': profile.title,
        picks: profile.picks,
        ...offers,
        websites: { ...profile.websites, refspec: { url: 'javascript:alert(1)', title: 'x' } },
        catalogs,
        graph,
      },
      (hash) => profile.id + 'releases/' + hash + '/federation.json',
    );
    store(
      {
        schema_version: 'ddk-federation-pointer-v1',
        id: profile.id,
        release_id: federation.sha256,
        federation,
      },
      () => profile.id + 'current.json',
    );
  }
  const service = new CloudflareEdgeCatalogService(
    new CloudflareR2ObjectStore({ fetchImpl: fetcher }),
    settings,
    'public',
    true,
    fetcher,
    0,
    undefined,
    undefined,
    profile.id + 'current.json',
  );
  return { service, release, iri };
}

test('requests share one federation while a peer rolls and a reviewed link works in both directions', async () => {
  const { service, release, iri } = remoteFederation();
  release(1);
  const first = await service.forRequest();
  const original = await first.snapshot('refspec');
  release(2);
  const second = await service.forRequest();
  const ref = await second.snapshot('refspec');
  const gov = await second.snapshot('spicygov');
  assert.equal(original.identity.lockSha256, ref.identity.lockSha256);
  assert.notEqual((await first.snapshot('spicygov')).identity.lockSha256, gov.identity.lockSha256);
  assert.equal(publishedList(gov)?.url, profile.id + 'current.json');
  for (const [current, alias, peer, direction] of [
    [ref, 'agency', gov, 'forward'],
    [gov, 'totals', ref, 'reverse'],
  ] as const) {
    const { routes } = await recordRoutes(second, current, alias, {
      relationshipId: iri,
      direction,
    });
    assert.equal(routes.length, 1);
    assert.equal(routes[0].target.identity.lockSha256, peer.identity.lockSha256);
    const endpoint = direction === 'forward' ? routes[0].to : routes[0].from;
    assert.equal(JSON.stringify(endpoint.when), '{"field":"kind","equals":"agency"}');
    assert.deepEqual(endpoint.select, ['title']);
  }
  release(3, 'graph');
  assert.equal(await service.forRequest(), second);
});

test('an unverified graph or relocated catalog cannot seed a new viewer', async () => {
  const { service, release } = remoteFederation();
  for (const fault of ['origin', 'graph'] as const) {
    release(1, fault);
    await assert.rejects(service.forRequest(), /federation failed verification/);
  }
});

const seventh: Spec = {
  id: 'urn:example:catalog:tides',
  title: 'Tide tables',
  current: 'https://tides.example/ddk-catalogs/tides/current.json',
};

test('the published list decides which catalogs there are and what they are called', async () => {
  const { service, release } = remoteFederation();
  const { spicygov, refspec } = profile.catalogs;
  release(1, undefined, { spicygov, refspec });
  const two = await (await service.forRequest()).list();
  assert.deepEqual(
    two.catalogs.map(({ id, title }) => [id, title]),
    [
      ['spicygov', 'SpicyGov'],
      ['refspec', 'RefSpec'],
    ],
  );
  // A seventh catalog, on a host this viewer never heard of, opens without any change to the viewer.
  release(1, undefined, { ...profile.catalogs, tides: seventh });
  const all = await service.forRequest();
  assert.equal((await all.list()).catalogs.length, 7);
  assert.equal(all.picks()?.tables[0]?.id, 'spicygov/cms-part-d-drug-spending');
  const tides = await all.snapshot('tides');
  assert.equal(tides.title, 'Tide tables');
  assert.equal(tides.catalog.id, seventh.id);
  assert.deepEqual(publishedList(tides), {
    title: profile.title,
    url: profile.id + 'current.json',
  });
  tides.identity.lockSha256 = '0'.repeat(64);
  assert.equal(publishedList(tides), undefined);
  // A catalog taken off the list is gone with the next look, and a new server starts just as well.
  release(1, undefined, { spicygov, refspec });
  await assert.rejects((await service.forRequest()).snapshot('tides'), { code: 'unknown_catalog' });
});

test('a listed catalog is searched at the address the list gives, and only while it is listed', async () => {
  const { service, release } = remoteFederation();
  release(1);
  assert.equal((await service.forRequest()).hasRowSearch(), false);
  const url = 'https://rows.example/refspec';
  release(2, undefined, undefined, { rowSearch: [{ catalog: 'refspec', url, tables: [] }] });
  const on = await service.forRequest();
  assert.equal(on.hasRowSearch(), true);
  const [refspec, spicygov] = [await on.snapshot('refspec'), await on.snapshot('spicygov')];
  assert.deepEqual([refspec.rowSearchUrl, refspec.capabilities.search], [url, true]);
  assert.deepEqual([spicygov.rowSearchUrl, spicygov.capabilities.search], [undefined, false]);
  const { catalogs } = await on.list();
  assert.equal(catalogs.find(({ id }) => id === 'refspec')?.capabilities.search, true);
});

test('a catalog comes with the website the list states, and opens without one that can’t be trusted', async () => {
  const { service, release } = remoteFederation();
  release(1);
  const selected = await service.forRequest();
  const stated = profile.websites.spicygov;
  const { catalogs } = await selected.list();
  assert.deepEqual(catalogs.find(({ id }) => id === 'spicygov').website, stated);
  assert.deepEqual((await selected.snapshot('spicygov')).website, stated);
  assert.equal((await selected.snapshot('refspec')).website, undefined);
});

test('the catalog list names the published list it came from', async () => {
  const { service, release } = remoteFederation();
  release(1);
  setTestPlatformContainer({ catalogService: await service.forRequest() } as never);
  try {
    const response = await catalogsGet({ locals: {} } as never);
    const body = (await response.json()) as any;
    assert.equal(body.federation.url, profile.id + 'current.json');
    assert.equal(body.catalogs.length, Object.keys(profile.catalogs).length);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('settings add row search to a listed catalog and never move or rename it', async () => {
  const other = {
    prefix: 'elsewhere',
    lockSha256: '0'.repeat(64),
    publicBaseUrl: 'https://other.example',
    navigationLabel: 'Another name',
    searchCollection: 'rows',
  };
  const { service, release } = remoteFederation([
    { ...other, id: 'spicygov', catalogId: profile.catalogs.spicygov.id },
    { ...other, id: 'refspec', catalogId: 'urn:example:another-catalog' },
    { ...other, id: 'own' },
  ]);
  release(1);
  const listed = await service.forRequest();
  const { catalogs } = await listed.list();
  const named = (id: string) => catalogs.find((catalog) => catalog.id === id);
  assert.equal(named('spicygov').title, 'SpicyGov');
  assert.equal(named('spicygov').searchCollection, 'rows');
  assert.equal((await listed.snapshot('spicygov')).title, 'SpicyGov');
  assert.equal(named('refspec').searchCollection, undefined, 'the setting is for another catalog');
  assert.equal(named('own').title, 'Another name', 'a catalog of this site alone is kept');
});

test('a list with a broken, repeated or insecure entry is refused as a whole', async () => {
  const { service, release } = remoteFederation();
  const { spicygov } = profile.catalogs;
  const many = Object.fromEntries(
    Array.from({ length: 33 }, (_, at) => [
      'c' + at,
      { id: 'urn:c:' + at, current: `https://tides.example/c${at}/current.json` },
    ]),
  );
  for (const listed of [
    {},
    many,
    { spicygov, again: { ...seventh, id: spicygov.id } },
    { '..': seventh },
    { 'a/b': seventh },
    { tides: { ...seventh, current: 'http://tides.example/current.json' } },
    { tides: { ...seventh, current: 'https://tides.example/latest.json' } },
    { tides: { ...seventh, current: 'https://user@tides.example/current.json' } },
    { tides: { ...seventh, current: 'https://tides.example/current.json?a=/current.json' } },
  ]) {
    release(1, undefined, listed as Record<string, Spec>);
    await assert.rejects(service.forRequest(), { code: 'invalid_federation' });
  }
});

test('the address of the list is checked when the site starts', () => {
  const start = (address: string) =>
    new CloudflareEdgeCatalogService(
      new CloudflareR2ObjectStore({}),
      [],
      'public',
      false,
      undefined,
      0,
      undefined,
      undefined,
      address,
    );
  for (const address of ['current.json', 'http://a.example/current.json', 'https://a.example/list'])
    assert.throws(() => start(address), { code: 'invalid_config' });
  assert.equal(start('https://a.example/current.json').isFederated(), true);
  assert.equal(start('').isFederated(), false);
});

test('prepared indexes come from the host of the list, unless the site has storage of its own', async () => {
  const asked = async (env: Record<string, string>) => {
    const urls: string[] = [];
    const { objectStore } = createPlatformContainer({
      env: { DDK_FEDERATION_URL: 'https://data.example/lists/current.json', ...env },
      registrations: [],
      fetchImpl: async (url) => {
        urls.push(String(url));
        return new Response('{}');
      },
    });
    await objectStore!.getBytes('ddk-indexes/filings/current.json');
    return urls;
  };
  assert.deepEqual(await asked({}), ['https://data.example/ddk-indexes/filings/current.json']);
  assert.deepEqual(await asked({ DDK_R2_PUBLIC_URL: 'https://own.example' }), [
    'https://own.example/ddk-indexes/filings/current.json',
  ]);
});

test('catalog self-advertised index offers are discovered natively and overridden by registrations', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { sha256HexWeb } = await import('../../src/server/cloudflare-platform');
  const { ExactResolveClient } = await import('../../src/server/graph-query');
  const { CATALOG_INDEX_OFFERS_EXT } = await import('../../src/lib/offers');

  const wsDir = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'fixtures/watershed');
  const cat = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf8'));
  const repBytes = readFileSync(resolve(wsDir, 'catalog.report.json'));
  const lock = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf8'));
  cat.extensions[CATALOG_INDEX_OFFERS_EXT] = {
    rowSearch: {
      url: 'https://catalog-offer.example/ws',
      schemaVersion: 'ddk-search-graph-v2',
      capabilities: ['sparse', 'facets'],
    },
    exactKeyIndex: {
      url: 'https://catalog-offer.example/ws',
      tables: [
        {
          dataset: cat.datasets[0].alias,
          lookupIndexes: [
            { name: 'by_id', fields: ['id'], keyEncoding: 'raw', cardinality: 'one-to-one' },
          ],
        },
      ],
    },
  };
  const catBytes = new TextEncoder().encode(JSON.stringify(cat));
  const catSha = await sha256HexWeb(catBytes);
  const repSha = await sha256HexWeb(repBytes);
  lock.extensions['urn:ddk:catalog:output-set'] = lock.extensions['urn:ddk:catalog:output-set'].map(
    (entry: any) =>
      entry.path === 'catalog.ddk.json'
        ? { ...entry, sha256: catSha }
        : entry.path === 'catalog.report.json'
          ? { ...entry, sha256: repSha }
          : entry,
  );
  const lockBytes = new TextEncoder().encode(JSON.stringify(lock));
  const lockSha = await sha256HexWeb(lockBytes);
  const files = new Map<string, Uint8Array>([
    ['ws/catalog.lock.json', lockBytes],
    ['ws/catalog.ddk.json', catBytes],
    ['ws/catalog.report.json', repBytes],
  ]);
  const store = {
    head: async (key: string) => ({ size: files.get(key)?.byteLength }),
    getBytes: async (key: string) => files.get(key)!,
  };

  // Without any DDK_CATALOG_REGISTRATIONS URL override, catalog.ddk.json offers are discovered.
  const discovered = new CloudflareEdgeCatalogService(store, [
    { id: 'ws', prefix: 'ws', lockSha256: lockSha, audience: 'public' },
  ]);
  assert.equal(discovered.hasRowSearch(), false);
  const snap = await discovered.snapshot('ws');
  assert.equal(snap.rowSearchUrl, 'https://catalog-offer.example/ws');
  assert.equal(snap.exactKeyUrl, 'https://catalog-offer.example/ws');
  assert.equal(snap.graphIndexUrl, undefined);
  assert.equal(snap.capabilities.search, true);
  assert.equal(snap.capabilities.exactResolve, true);
  assert.equal(snap.capabilities.graph, undefined);
  assert.equal(discovered.hasRowSearch(), true);
  assert.equal(discovered.hasExactKeyIndex(), true);
  assert.equal(discovered.hasGraphIndex(), false);

  // ExactResolveClient.supportsCatalog inspects exactKeyUrl, not graphIndexUrl.
  const resolver = new ExactResolveClient({ fetchImpl: fetch });
  assert.equal(resolver.supportsCatalog(snap), true);
  assert.equal(resolver.supportsCatalog({ ...snap, exactKeyUrl: undefined, graphIndexUrl: 'https://g.example/ws' }), false);

  // Explicit registration URL overrides catalog self-advertisement.
  const overridden = new CloudflareEdgeCatalogService(store, [
    {
      id: 'ws',
      prefix: 'ws',
      lockSha256: lockSha,
      audience: 'public',
      rowSearchUrl: 'https://override.example/ws',
    },
  ]);
  const ovSnap = await overridden.snapshot('ws');
  assert.equal(ovSnap.rowSearchUrl, 'https://override.example/ws');
  assert.equal(ovSnap.exactKeyUrl, 'https://catalog-offer.example/ws');
});
