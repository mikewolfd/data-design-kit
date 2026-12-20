import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { resolve } from 'node:path';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import {
  CloudflareEdgeCatalogService,
  CloudflareR2ObjectStore,
} from '../../src/server/cloudflare-platform';
import { setTestPlatformContainer } from '../../src/server/container';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import { GET as ontologyGet } from '../../src/pages/api/ontology';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { filterCrossStackOntology } from '../../src/lib/ontology';
import type { CatalogSnapshot } from '../../src/domain/types';

function makeSlicedFederation(options?: {
  tamperShard?: string;
  tamperIndex?: boolean;
  omitOntology?: boolean;
  derivedEdgeConcept?: unknown;
  badOntologyRef?: boolean;
  mismatchOccurrenceCount?: boolean;
}) {
  const files = new Map<string, string>();
  const fetchedUrls: string[] = [];
  const configs = Object.entries(profile.catalogs).map(([id, member]) => ({
    id,
    prefix: '',
    publicBaseUrl: new URL(member.current).origin,
    pointerKey: new URL(member.current).pathname.slice(1),
  }));

  const fetcher: typeof fetch = async (url) => {
    const href = String(url);
    fetchedUrls.push(href);
    const text = files.get(href);
    assert.ok(text !== undefined, 'Unexpected fetch for ' + href);
    return new Response(text);
  };

  function store(doc: unknown, location: (hash: string) => string) {
    const text = JSON.stringify(doc) + '\n';
    const sha256 = createHash('sha256').update(text).digest('hex');
    const url = location(sha256);
    files.set(url, text);
    return { url, sha256, size: Buffer.byteLength(text) };
  }

  const catalogs: Record<string, any> = {};
  const nodes: any[] = [];
  const catalogSummaries: any[] = [];

  for (const [name, spec] of Object.entries(profile.catalogs)) {
    const releaseId = 'urn:release:' + name;
    const prefix = new URL(
      'releases/' + createHash('sha256').update(releaseId).digest('hex') + '/catalog/',
      spec.current,
    ).href;
    const alias = name === 'spicygov' ? 'agency-stats' : 'agencies';
    const catDoc = {
      id: spec.id,
      audience: 'public',
      project: { id: name },
      releases: [{ id: releaseId, membership: 'complete' }],
      datasets: [{ alias, id: 'urn:ds:' + name + ':' + alias }],
      relationships: [],
    };
    const cat = store(catDoc, () => prefix + 'catalog.ddk.json');
    const report = store({ decision: 'passed' }, () => prefix + 'catalog.report.json');
    const lock = store(
      {
        extensions: {
          'urn:ddk:catalog:output-set': [
            { path: 'catalog.ddk.json', sha256: cat.sha256 },
            { path: 'catalog.report.json', sha256: report.sha256 },
          ],
        },
      },
      () => prefix + 'catalog.lock.json',
    );
    catalogs[name] = {
      id: spec.id,
      title: spec.title,
      current: spec.current,
      url: cat.url,
      lockUrl: lock.url,
      releaseId,
      lockSha256: lock.sha256,
      catalogSha256: cat.sha256,
    };
    nodes.push({ catalogId: name, catalogSha256: cat.sha256, alias, binding: { releaseId } });
    catalogSummaries.push({
      id: name,
      catalogId: spec.id,
      title: spec.title,
      audience: 'public',
      conceptCount: name === 'spicygov' || name === 'spicyregs' ? 2 : 1,
      datasetCount: 1,
    });
  }

  const conceptAgency = {
    concept: 'urn:ddk:concept:agency-code',
    definition: 'Agency Code',
    conceptKind: 'identifier',
    description: 'Federal agency code',
    exactMatch: ['https://www.wikidata.org/wiki/Property:P9999'],
    closeMatch: [],
    canonicalUrls: [],
    catalogIds: [profile.catalogs.spicygov.id, profile.catalogs.spicyregs.id].sort(),
    sharedAcrossCatalogs: true,
    occurrences: [
      {
        catalogId: 'spicygov',
        canonicalCatalogId: profile.catalogs.spicygov.id,
        registrationId: 'spicygov',
        catalogTitle: 'SpicyGov',
        dataset: 'agency-stats',
        datasetId: 'urn:ds:spicygov:agency-stats',
        datasetTitle: 'Agency stats',
        fieldPath: '["agency_code"]',
        path: [{ field: 'agency_code' }],
        layer: 'answers',
        resolved: true,
        lockSha256: catalogs.spicygov.lockSha256,
        catalogSha256: catalogs.spicygov.catalogSha256,
      },
      {
        catalogId: 'spicyregs',
        canonicalCatalogId: profile.catalogs.spicyregs.id,
        registrationId: 'spicyregs',
        catalogTitle: 'SpicyRegs',
        dataset: 'agencies',
        datasetId: 'urn:ds:spicyregs:agencies',
        datasetTitle: 'Agencies',
        fieldPath: '["agency_code"]',
        path: [{ field: 'agency_code' }],
        layer: 'source',
        resolved: true,
        lockSha256: catalogs.spicyregs.lockSha256,
        catalogSha256: catalogs.spicyregs.catalogSha256,
      },
    ],
  };

  const conceptBioguide = {
    concept: 'urn:ddk:concept:bioguide-id',
    definition: 'Bioguide ID',
    conceptKind: 'identifier',
    exactMatch: ['https://www.wikidata.org/wiki/Property:P1157'],
    closeMatch: [],
    canonicalUrls: [],
    catalogIds: [profile.catalogs['congressional-tech'].id],
    sharedAcrossCatalogs: false,
    occurrences: [
      {
        catalogId: 'congressional-tech',
        canonicalCatalogId: profile.catalogs['congressional-tech'].id,
        registrationId: 'congressional-tech',
        catalogTitle: 'Congressional Tech',
        dataset: 'agencies',
        datasetId: 'urn:ds:congressional-tech:agencies',
        datasetTitle: 'Agencies',
        fieldPath: '["bioguide_id"]',
        path: [{ field: 'bioguide_id' }],
        layer: 'source',
        resolved: true,
        lockSha256: catalogs['congressional-tech'].lockSha256,
        catalogSha256: catalogs['congressional-tech'].catalogSha256,
      },
    ],
  };

  const conceptNote = {
    concept: 'urn:ddk:concept:filing-note',
    definition: 'Filing Note',
    conceptKind: 'attribute',
    exactMatch: [],
    closeMatch: [],
    canonicalUrls: [],
    catalogIds: [profile.catalogs.spicygov.id],
    sharedAcrossCatalogs: false,
    occurrences: [
      {
        catalogId: 'spicygov',
        canonicalCatalogId: profile.catalogs.spicygov.id,
        registrationId: 'spicygov',
        catalogTitle: 'SpicyGov',
        dataset: 'agency-stats',
        datasetId: 'urn:ds:spicygov:agency-stats',
        datasetTitle: 'Agency stats',
        fieldPath: '["note"]',
        path: [{ field: 'note' }],
        layer: 'answers',
        resolved: true,
        lockSha256: catalogs.spicygov.lockSha256,
        catalogSha256: catalogs.spicygov.catalogSha256,
      },
    ],
  };

  const shard0 = store(
    {
      schema_version: 'ddk-federation-ontology-slice-v1',
      kind: 'concepts',
      concepts: [conceptAgency],
    },
    (hash) => profile.id + 'objects/' + hash + '/ontology-concepts-000.json',
  );
  const shard1 = store(
    {
      schema_version: 'ddk-federation-ontology-slice-v1',
      kind: 'concepts',
      concepts: [conceptBioguide, conceptNote],
    },
    (hash) => profile.id + 'objects/' + hash + '/ontology-concepts-001.json',
  );

  if (options?.tamperShard === 'concepts-000') {
    const orig = files.get(shard0.url)!;
    files.set(shard0.url, orig.replace('Agency Code', 'Tampered!! '));
  }
  if (options?.tamperShard === 'concepts-001') {
    const orig = files.get(shard1.url)!;
    files.set(shard1.url, orig.replace('Bioguide ID', 'Tampered!! '));
  }

  const catalogsWithSlices = catalogSummaries.map((cat) => {
    if (cat.id === 'spicygov') {
      const catSlice = store(
        {
          schema_version: 'ddk-federation-ontology-slice-v1',
          kind: 'catalog',
          catalogId: 'spicygov',
          concepts: [
            { ...conceptAgency, occurrences: [conceptAgency.occurrences[0]] },
            conceptNote,
          ],
        },
        (hash) => profile.id + 'objects/' + hash + '/ontology-catalog-spicygov-000.json',
      );
      return { ...cat, slices: [catSlice] };
    }
    return { ...cat, slices: [] };
  });

  const stripOccs = (c: any, shard: string, countOverride?: number) => {
    const { occurrences, ...rest } = c;
    return { ...rest, occurrenceCount: countOverride ?? occurrences.length, shard };
  };

  const ontIndex = store(
    {
      schema_version: 'ddk-federation-ontology-index-v1',
      catalogs: catalogsWithSlices,
      imports: [],
      viewerLinks: [
        {
          id: 'urn:ddk:federation:derived:0123456789abcdef',
          source: {
            catalogId: 'spicygov',
            catalogSha256: catalogs.spicygov.catalogSha256,
            dataset: 'agency-stats',
            title: 'Agency stats',
          },
          target: {
            catalogId: 'spicyregs',
            catalogSha256: catalogs.spicyregs.catalogSha256,
            dataset: 'agencies',
            title: 'Agencies',
          },
        },
      ],
      summary: {
        catalogCount: catalogsWithSlices.length,
        totalConcepts: 3,
        sharedConceptCount: 1,
        occurrenceCount: 4,
        importCount: 0,
      },
      shards: {
        'concepts-000': shard0,
        'concepts-001': shard1,
      },
      concepts: [
        stripOccs(conceptAgency, 'concepts-000', options?.mismatchOccurrenceCount ? 99 : undefined),
        stripOccs(conceptBioguide, 'concepts-001'),
        stripOccs(conceptNote, 'concepts-001'),
      ],
    },
    (hash) => profile.id + 'objects/' + hash + '/ontology-index.json',
  );

  if (options?.tamperIndex) {
    const orig = files.get(ontIndex.url)!;
    files.set(ontIndex.url, orig.replace('Agency Code', 'Tampered!! '));
  }

  const derivedEdge: Record<string, unknown> = {
    id: 'urn:ddk:federation:derived:0123456789abcdef',
    origin: 'derived',
    nulls: 'skip',
    source: { node: nodes.findIndex((n) => n.catalogId === 'spicygov'), fields: ['agency_code'] },
    target: { node: nodes.findIndex((n) => n.catalogId === 'spicyregs'), fields: ['agency_code'] },
    ...(options?.derivedEdgeConcept !== undefined
      ? { concept: options.derivedEdgeConcept }
      : { concept: 'urn:ddk:concept:agency-code' }),
  };

  const graph = store(
    {
      schema_version: 'ddk-record-graph-v1',
      nodes,
      edges: [derivedEdge],
    },
    (hash) => profile.id + 'objects/' + hash + '/record-graph.json',
  );

  const manifestDoc: Record<string, unknown> = {
    schema_version: 'ddk-federation-v1',
    '@id': profile.id,
    catalogs,
    graph,
    ...(!options?.omitOntology
      ? {
          ontology: options?.badOntologyRef
            ? { ...ontIndex, url: 'https://evil.example.org/ontology-index.json' }
            : ontIndex,
        }
      : {}),
  };
  const federationManifest = store(
    manifestDoc,
    (hash) => profile.id + 'releases/' + hash + '/federation.json',
  );
  store(
    {
      schema_version: 'ddk-federation-pointer-v1',
      id: profile.id,
      release_id: federationManifest.sha256,
      federation: federationManifest,
    },
    () => profile.id + 'current.json',
  );

  const service = new CloudflareEdgeCatalogService(
    new CloudflareR2ObjectStore({ fetchImpl: fetcher }),
    configs,
    'public',
    false,
    fetcher,
  );
  return { service, fetchedUrls, shard0, shard1, ontIndex };
}

test('selected-federation accepts derived edges with concept metadata and rejects invalid concept values', async () => {
  const { service } = makeSlicedFederation();
  const reqService = await service.forRequest();
  const snap = await reqService.snapshot('spicygov');
  assert.equal(snap.federation?.links.length, 1);
  assert.equal(snap.federation?.links[0]?.origin, 'derived');
  assert.equal(snap.federation?.links[0]?.concept, 'urn:ddk:concept:agency-code');

  // Empty concept string on a derived edge must fail closed.
  const badConcept = makeSlicedFederation({ derivedEdgeConcept: '   ' });
  await assert.rejects(() => badConcept.service.forRequest(), /federation failed verification/);

  // Tampered ontology ref URL on manifest must fail closed.
  const badRef = makeSlicedFederation({ badOntologyRef: true });
  await assert.rejects(() => badRef.service.forRequest(), /federation failed verification/);

  // Older federations omitting manifest.ontology remain valid.
  const legacy = makeSlicedFederation({ omitOntology: true });
  const legacyReq = await legacy.service.forRequest();
  assert.equal(legacyReq.ontologySlices(), undefined);
});

test('/api/ontology serves view=index, concepts= (including exactMatch), and unfiltered queries from verified slices without reading catalog.ddk.json', async () => {
  const { service, fetchedUrls } = makeSlicedFederation();
  const reqService = await service.forRequest();
  fetchedUrls.length = 0;

  setTestPlatformContainer({
    provider: 'cloudflare',
    searchHostProvider: 'local',
    searchHost: {} as any,
    catalogService: reqService,
    searchEngine: { isConfigured: () => false } as any,
  });

  try {
    // 1. view=index reads ONLY ontology-index.json (0 shards, 0 catalog.ddk.json).
    const idxRes = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology?view=index'),
      locals: {},
    } as any);
    assert.equal(idxRes.status, 200);
    const idxBody = (await idxRes.json()) as any;
    assert.equal(idxBody.status, 'ok');
    assert.equal(idxBody.sliced, true);
    assert.equal(idxBody.summary.totalConcepts, 3);
    assert.equal(idxBody.summary.occurrenceCount, 4);
    assert.equal(idxBody.concepts.length, 3);
    assert.ok(idxBody.concepts.every((c: any) => Array.isArray(c.occurrences) && c.occurrences.length === 0));
    assert.deepEqual(
      idxBody.concepts.map((c: any) => c.occurrenceCount),
      [2, 1, 1],
    );
    // Neither internal `shard` nor `slices` leaks onto API shape.
    assert.ok(idxBody.concepts.every((c: any) => !('shard' in c)));
    assert.ok(idxBody.catalogs.every((c: any) => !('slices' in c)));
    assert.equal(fetchedUrls.length, 1);
    assert.ok(fetchedUrls[0]!.endsWith('/ontology-index.json'));
    assert.ok(!fetchedUrls.some((u) => u.includes('catalog.ddk.json')));

    // 2. view=index + catalogId filter works in client/server without occurrences loaded.
    const idxFiltered = filterCrossStackOntology(idxBody, { catalogId: 'spicygov' });
    assert.deepEqual(
      idxFiltered.concepts.map((c) => c.concept),
      ['urn:ddk:concept:agency-code', 'urn:ddk:concept:filing-note'],
    );
    assert.equal(idxFiltered.summary.occurrenceCount, 3);

    // 3. concepts= matching exactMatch URI fetches ONLY shard 000 (not shard 001, not catalog.ddk.json).
    fetchedUrls.length = 0;
    const exactRes = await ontologyGet({
      url: new URL(
        'https://viewer.example.org/api/ontology?concepts=' +
          encodeURIComponent('https://www.wikidata.org/wiki/Property:P9999'),
      ),
      locals: {},
    } as any);
    assert.equal(exactRes.status, 200);
    const exactBody = (await exactRes.json()) as any;
    assert.equal(exactBody.sliced, undefined);
    assert.equal(exactBody.concepts.length, 1);
    assert.equal(exactBody.concepts[0].concept, 'urn:ddk:concept:agency-code');
    assert.equal(exactBody.concepts[0].occurrences.length, 2);
    assert.equal(fetchedUrls.length, 1);
    assert.ok(fetchedUrls[0]!.endsWith('/ontology-concepts-000.json'));

    // 4. Comma-separated and repeated concepts= fetches only the missing shard 001 (shard 000 is cached!).
    fetchedUrls.length = 0;
    const multiRes = await ontologyGet({
      url: new URL(
        'https://viewer.example.org/api/ontology?concepts=urn:ddk:concept:agency-code,urn:ddk:concept:bioguide-id&concepts=urn:ddk:concept:agency-code',
      ),
      locals: {},
    } as any);
    assert.equal(multiRes.status, 200);
    const multiBody = (await multiRes.json()) as any;
    assert.deepEqual(
      multiBody.concepts.map((c: any) => c.concept),
      ['urn:ddk:concept:agency-code', 'urn:ddk:concept:bioguide-id'],
    );
    assert.equal(fetchedUrls.length, 1);
    assert.ok(fetchedUrls[0]!.endsWith('/ontology-concepts-001.json'));

    // 5. Unfiltered GET /api/ontology uses cached verified shards -> 0 additional fetches!
    fetchedUrls.length = 0;
    const fullRes = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology'),
      locals: {},
    } as any);
    assert.equal(fullRes.status, 200);
    const fullBody = (await fullRes.json()) as any;
    assert.equal(fullBody.sliced, undefined);
    assert.equal(fullBody.summary.totalConcepts, 3);
    assert.equal(fullBody.summary.occurrenceCount, 4);
    assert.equal(fetchedUrls.length, 0);

    // 6. Per-catalog slice loader verifies and returns only spicygov occurrences.
    const catSlice = await reqService.ontologySlices()!.loadCatalogSlice('spicygov', 0);
    assert.equal(catSlice.kind, 'catalog');
    assert.equal(catSlice.catalogId, 'spicygov');
    assert.equal(catSlice.concepts.length, 2);
    assert.ok(catSlice.concepts.every((c) => c.occurrences.every((o) => o.catalogId === 'spicygov')));

    // 7. Invalid query parameters fail closed with HTTP 400.
    const badView = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology?view=full'),
      locals: {},
    } as any);
    assert.equal(badView.status, 400);

    const tooMany = Array.from({ length: 65 }, (_, i) => `urn:c:${i}`).join(',');
    const badCount = await ontologyGet({
      url: new URL(`https://viewer.example.org/api/ontology?concepts=${tooMany}`),
      locals: {},
    } as any);
    assert.equal(badCount.status, 400);

    // 8. MCP catalog_ontology uses verified slices seamlessly without touching catalog.ddk.json.
    fetchedUrls.length = 0;
    const mcpShared = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'catalog_ontology', arguments: { sharedOnly: true } },
      },
      { access: {} as any, store: reqService },
    )) as any;
    assert.deepEqual(
      mcpShared.result.structuredContent.concepts.map((c: any) => c.concept),
      ['urn:ddk:concept:agency-code'],
    );
    assert.equal(fetchedUrls.length, 0);

    const mcpConcept = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'catalog_ontology',
          arguments: { concept: 'P1157' },
        },
      },
      { access: {} as any, store: reqService },
    )) as any;
    assert.deepEqual(
      mcpConcept.result.structuredContent.concepts.map((c: any) => c.concept),
      ['urn:ddk:concept:bioguide-id'],
    );
    assert.equal(fetchedUrls.length, 0);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('tampered ontology index, tampered shard, or index/shard mismatch fails closed with 409', async () => {
  for (const opts of [
    { tamperIndex: true },
    { tamperShard: 'concepts-000' },
    { mismatchOccurrenceCount: true },
  ]) {
    const { service } = makeSlicedFederation(opts);
    const reqService = await service.forRequest();
    setTestPlatformContainer({
      provider: 'cloudflare',
      searchHostProvider: 'local',
      searchHost: {} as any,
      catalogService: reqService,
      searchEngine: { isConfigured: () => false } as any,
    });
    try {
      const res = await ontologyGet({
        url: new URL('https://viewer.example.org/api/ontology?concepts=urn:ddk:concept:agency-code'),
        locals: {},
      } as any);
      assert.equal(res.status, 409);
      const body = (await res.json()) as any;
      assert.equal(body.error.code, 'invalid_federation');
    } finally {
      setTestPlatformContainer(undefined);
    }
  }
});

test('fallback buildCrossStackOntology path supports view=index and concepts= with exactMatch parity', async () => {
  const pin = fixturePins.find((row) => row.id === 'watershed')!;
  const snap: CatalogSnapshot = structuredClone(
    await new CatalogStore([
      { ...pin, mode: 'fixture', directory: resolve('fixtures/watershed') },
    ]).snapshot(pin.id),
  );
  snap.catalog.concepts = [
    {
      concept: 'urn:test:c1',
      definition: 'C1',
      conceptKind: 'identifier',
      exactMatch: ['https://example.org/ext/c1'],
      fields: [{ dataset: snap.catalog.datasets[0]!.alias, path: [{ field: 'note' }] }],
    },
    {
      concept: 'urn:test:c2',
      definition: 'C2',
      conceptKind: 'attribute',
      fields: [{ dataset: snap.catalog.datasets[0]!.alias, path: [{ field: 'note' }] }],
    },
  ];
  const assembly = snap.catalog.extensions!['urn:ddk:catalog:assembly'] as Record<string, unknown>;
  assembly.disclosedDefinitionPaths = {
    [snap.catalog.datasets[0]!.alias]: [[{ field: 'note' }]],
  };

  setTestPlatformContainer({
    provider: 'node-local',
    searchHostProvider: 'local',
    searchHost: {} as any,
    catalogService: {
      list: async () => ({ catalogs: [{ id: snap.id }], unavailable: [] }),
      snapshot: async () => snap,
    } as any,
    searchEngine: { isConfigured: () => false } as any,
  });

  try {
    const idxRes = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology?view=index'),
      locals: {},
    } as any);
    assert.equal(idxRes.status, 200);
    const idxBody = (await idxRes.json()) as any;
    assert.equal(idxBody.sliced, true);
    assert.equal(idxBody.concepts.length, 2);
    assert.ok(idxBody.concepts.every((c: any) => c.occurrences.length === 0 && c.occurrenceCount === 1));
    assert.equal(idxBody.summary.occurrenceCount, 2);

    const exactRes = await ontologyGet({
      url: new URL(
        'https://viewer.example.org/api/ontology?concepts=' +
          encodeURIComponent('https://example.org/ext/c1'),
      ),
      locals: {},
    } as any);
    assert.equal(exactRes.status, 200);
    const exactBody = (await exactRes.json()) as any;
    assert.equal(exactBody.sliced, undefined);
    assert.deepEqual(
      exactBody.concepts.map((c: any) => c.concept),
      ['urn:test:c1'],
    );
    assert.equal(exactBody.concepts[0].occurrences.length, 1);
  } finally {
    setTestPlatformContainer(undefined);
  }
});
