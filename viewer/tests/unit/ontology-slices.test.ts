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
import { discoverRecordLinks } from '../../src/server/record-links';
import { recordGraph } from '../../src/server/record-graph';
import {
  buildCrossStackOntology,
  projectSnapshotForOntology,
} from '../../src/lib/ontology';
import { MAX_SHARD_CACHE_BYTES } from '../../src/server/selected-federation';
import { MAX_ONTOLOGY_SHARDS_PER_REQUEST } from '../../src/server/shared';
import type { CatalogSnapshot } from '../../src/domain/types';

function makeSlicedFederation(options?: {
  tamperShard?: string;
  tamperIndex?: boolean;
  invalidJsonShard?: boolean;
  omitOntology?: boolean;
  derivedEdgeConcept?: unknown;
  federationEdgeConcept?: string;
  badOntologyRef?: boolean;
  badViewerLinkSha?: boolean;
  badCatalogMemberId?: boolean;
  duplicateIndexConcept?: boolean;
  wrongShardOwnership?: boolean;
  mismatchExactMatch?: boolean;
  mismatchOccurrenceCount?: boolean;
  extraShardCount?: number;
  largeShardCount?: number;
  commaUri?: boolean;
  staleUnresolvedPeer?: boolean;
  fetchHook?: (url: string, init?: RequestInit) => Promise<Response | undefined>;
}) {
  const files = new Map<string, string>();
  const fetchedUrls: string[] = [];
  const configs = Object.entries(profile.catalogs).map(([id, member]) => ({
    id,
    prefix: '',
    publicBaseUrl: new URL(member.current).origin,
    pointerKey: new URL(member.current).pathname.slice(1),
  }));

  const fetcher: typeof fetch = async (url, init) => {
    const href = String(url);
    fetchedUrls.push(href);
    if (options?.fetchHook) {
      const custom = await options.fetchHook(href, init);
      if (custom) return custom;
    }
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

  function storeRaw(text: string, location: (hash: string) => string) {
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
    const col = 'agency_code';
    const catDoc = {
      id: spec.id,
      audience: 'public',
      project: { id: name },
      releases: [{ id: releaseId, membership: 'complete', members: ['urn:ver:' + name] }],
      datasets: [{ alias, id: 'urn:ds:' + name + ':' + alias }],
      versions: [{ id: 'urn:ver:' + name, dataset: alias, retention: 'present', scope: 'all', record: { uri: 'urn:rec:' + name }, sources: [] }],
      representations: [{ id: 'urn:rep:' + name, version: 'urn:ver:' + name, kind: 'file', availability: 'available', mediaType: 'application/vnd.apache.parquet', location: 'https://data.spicygov.ai/' + name + '.parquet', record: { uri: 'urn:rec:' + name } }],
      relationships: [],
      identities: [],
      recipes: [],
      sources: [],
      selections: [],
      runs: [],
      checks: [],
      files: [],
      productions: [],
      extensions: {
        'urn:ddk:catalog:assembly': {
          datasetDefinitions: {
            [alias]: { name: alias, properties: [{ name: col, logicalType: 'string' }] },
          },
          disclosedDefinitionPaths: {
            [alias]: [[{ field: col }]],
          },
        },
      },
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
      catalogId: options?.badCatalogMemberId && name === 'spicygov' ? 'urn:wrong:catalog' : spec.id,
      title: spec.title,
      audience: 'public',
      conceptCount: name === 'spicygov' || name === 'spicyregs' ? 2 : 1,
      datasetCount: 1,
    });
  }

  const agencyUri = options?.commaUri
    ? 'urn:ddk:concept:agency,code'
    : 'urn:ddk:concept:agency-code';

  const conceptAgency = {
    concept: agencyUri,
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

  const conceptStaleRefspec = {
    concept: 'urn:ddk:concept:stale-refspec-only',
    definition: 'Stale RefSpec',
    conceptKind: 'attribute',
    exactMatch: [],
    closeMatch: [],
    canonicalUrls: [],
    catalogIds: [profile.catalogs.refspec.id],
    sharedAcrossCatalogs: false,
    occurrences: [
      {
        catalogId: profile.catalogs.refspec.id,
        canonicalCatalogId: profile.catalogs.refspec.id,
        catalogTitle: 'refspec',
        dataset: 'stale-table',
        fieldPath: '["k"]',
        path: [{ field: 'k' }],
        resolved: false,
        lockSha256: 'f'.repeat(64),
      },
    ],
  };

  const shard0 = options?.invalidJsonShard
    ? storeRaw('not-valid-json{{{', (hash) => profile.id + 'objects/' + hash + '/ontology-concepts-000.json')
    : store(
        {
          schema_version: 'ddk-federation-ontology-slice-v1',
          kind: 'concepts',
          concepts: options?.wrongShardOwnership ? [] : [conceptAgency],
        },
        (hash) => profile.id + 'objects/' + hash + '/ontology-concepts-000.json',
      );
  const shard1Concepts: any[] = [conceptBioguide, conceptNote];
  if (options?.wrongShardOwnership) shard1Concepts.push(conceptAgency);
  if (options?.staleUnresolvedPeer) shard1Concepts.push(conceptStaleRefspec);
  const shard1 = store(
    {
      schema_version: 'ddk-federation-ontology-slice-v1',
      kind: 'concepts',
      concepts: shard1Concepts,
    },
    (hash) => profile.id + 'objects/' + hash + '/ontology-concepts-001.json',
  );

  if (options?.tamperShard === 'concepts-000') {
    const orig = files.get(shard0.url)!;
    files.set(shard0.url, orig.replace('Agency Code', 'Tampered!! '));
  }

  const shardsMap: Record<string, any> = {
    'concepts-000': shard0,
    'concepts-001': shard1,
  };

  const stripOccs = (c: any, shard: string, countOverride?: number) => {
    const { occurrences, ...rest } = c;
    const registrationIds = [
      ...new Set(
        occurrences
          .filter((o: any) => o.resolved && o.registrationId)
          .map((o: any) => o.registrationId),
      ),
    ].sort();
    return {
      ...rest,
      ...(options?.mismatchExactMatch && c.concept === agencyUri ? { exactMatch: [] } : {}),
      occurrenceCount: countOverride ?? occurrences.length,
      registrationIds,
      shard,
    };
  };

  const indexConcepts: any[] = [
    stripOccs(conceptAgency, 'concepts-000', options?.mismatchOccurrenceCount ? 99 : undefined),
    stripOccs(conceptBioguide, 'concepts-001'),
    stripOccs(conceptNote, 'concepts-001'),
  ];
  if (options?.staleUnresolvedPeer) {
    indexConcepts.push(stripOccs(conceptStaleRefspec, 'concepts-001'));
  }
  if (options?.duplicateIndexConcept) {
    indexConcepts.push(stripOccs(conceptAgency, 'concepts-000'));
  }
  if (options?.extraShardCount) {
    for (let i = 0; i < options.extraShardCount; i++) {
      const shardId = `concepts-${String(i + 2).padStart(3, '0')}`;
      const c = {
        concept: `urn:ddk:concept:extra-${i}`,
        definition: `Extra ${i}`,
        conceptKind: 'attribute',
        exactMatch: [],
        closeMatch: [],
        canonicalUrls: [],
        catalogIds: [profile.catalogs.spicygov.id],
        sharedAcrossCatalogs: false,
        occurrences: [conceptNote.occurrences[0]],
      };
      shardsMap[shardId] = store(
        { schema_version: 'ddk-federation-ontology-slice-v1', kind: 'concepts', concepts: [c] },
        (hash) => profile.id + 'objects/' + hash + `/ontology-${shardId}.json`,
      );
      indexConcepts.push(stripOccs(c, shardId));
    }
  }
  if (options?.largeShardCount) {
    // Emit multiple ~1.5 MiB shards to trigger LRU eviction (> 4 MiB cache) or cumulative work byte budget.
    for (let i = 0; i < options.largeShardCount; i++) {
      const shardId = `concepts-${String(i + 2).padStart(3, '0')}`;
      const c = {
        concept: `urn:ddk:concept:large-${i}`,
        definition: 'L'.repeat(1_500_000),
        conceptKind: 'attribute',
        exactMatch: [],
        closeMatch: [],
        canonicalUrls: [],
        catalogIds: [profile.catalogs.spicygov.id],
        sharedAcrossCatalogs: false,
        occurrences: [conceptNote.occurrences[0]],
      };
      shardsMap[shardId] = store(
        { schema_version: 'ddk-federation-ontology-slice-v1', kind: 'concepts', concepts: [c] },
        (hash) => profile.id + 'objects/' + hash + `/ontology-${shardId}.json`,
      );
      indexConcepts.push(stripOccs(c, shardId));
    }
  }

  const ontIndex = store(
    {
      schema_version: 'ddk-federation-ontology-index-v1',
      catalogs: catalogSummaries,
      imports: [],
      viewerLinks: [
        {
          id: 'urn:ddk:federation:derived:0123456789abcdef',
          origin: 'derived',
          concept: agencyUri,
          source: {
            catalogId: 'spicygov',
            catalogSha256: options?.badViewerLinkSha ? '0'.repeat(64) : catalogs.spicygov.catalogSha256,
            dataset: 'agency-stats',
            title: 'Agency stats',
            fields: ['agency_code'],
          },
          target: {
            catalogId: 'spicyregs',
            catalogSha256: catalogs.spicyregs.catalogSha256,
            dataset: 'agencies',
            title: 'Agencies',
            fields: ['agency_code'],
          },
        },
      ],
      summary: {
        catalogCount: catalogSummaries.length,
        totalConcepts: indexConcepts.length,
        sharedConceptCount: 1,
        occurrenceCount: indexConcepts.reduce((acc, c) => acc + c.occurrenceCount, 0),
        importCount: 0,
      },
      shards: shardsMap,
      concepts: indexConcepts,
    },
    (hash) => profile.id + 'objects/' + hash + '/ontology-index.json',
  );

  if (options?.tamperIndex) {
    const orig = files.get(ontIndex.url)!;
    files.set(ontIndex.url, orig.replace('Agency Code', 'Tampered!! '));
  }

  const edges: Record<string, unknown>[] = [
    {
      id: 'urn:ddk:federation:derived:0123456789abcdef',
      origin: 'derived',
      nulls: 'skip',
      source: { node: nodes.findIndex((n) => n.catalogId === 'spicygov'), fields: ['agency_code'] },
      target: { node: nodes.findIndex((n) => n.catalogId === 'spicyregs'), fields: ['agency_code'] },
      ...(options?.derivedEdgeConcept !== undefined
        ? options.derivedEdgeConcept === null
          ? {}
          : { concept: options.derivedEdgeConcept }
        : { concept: agencyUri }),
    },
  ];
  if (options?.federationEdgeConcept) {
    edges.push({
      id: 'urn:ddk:federation:explicit:bad',
      origin: 'federation',
      concept: options.federationEdgeConcept,
      nulls: 'skip',
      source: { node: nodes.findIndex((n) => n.catalogId === 'spicygov'), fields: ['agency_code'] },
      target: { node: nodes.findIndex((n) => n.catalogId === 'refspec'), fields: ['agency_code'] },
    });
  }

  const graph = store(
    {
      schema_version: 'ddk-record-graph-v1',
      nodes,
      edges,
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

test('selected-federation validates derived concept iff derived, member pins, and propagates provenance to RecordLink and recordGraph', async () => {
  const { service } = makeSlicedFederation();
  const reqService = await service.forRequest();
  const snap = await reqService.snapshot('spicygov');
  assert.equal(snap.federation?.links.length, 1);
  assert.equal(snap.federation?.links[0]?.origin, 'derived');
  assert.equal(snap.federation?.links[0]?.concept, 'urn:ddk:concept:agency-code');

  // P1-8: provenance threads through discoverRecordLinks and recordGraph!
  const discovered = await discoverRecordLinks(reqService, snap, 'agency-stats');
  assert.equal(discovered.links.length, 1);
  assert.equal(discovered.links[0]?.origin, 'derived');
  assert.equal(discovered.links[0]?.concept, 'urn:ddk:concept:agency-code');

  const rg = await recordGraph(reqService, AbortSignal.timeout(5000));
  const derivedEdge = rg.edges.find((e) => e.id === 'urn:ddk:federation:derived:0123456789abcdef');
  assert.ok(derivedEdge);
  assert.equal(derivedEdge.origin, 'derived');
  assert.equal(derivedEdge.concept, 'urn:ddk:concept:agency-code');

  // Missing or empty concept on derived edge, or concept on non-derived edge, must fail closed.
  for (const opts of [
    { derivedEdgeConcept: '   ' },
    { derivedEdgeConcept: null },
    { federationEdgeConcept: 'urn:unexpected:concept' },
    { badOntologyRef: true },
  ]) {
    const bad = makeSlicedFederation(opts);
    await assert.rejects(() => bad.service.forRequest(), /federation failed verification/);
  }

  // Non-ontology federation routes remain valid if manifest.ontology is omitted,
  // while federated mode is flagged so ontology requests fail closed without fallback.
  const legacy = makeSlicedFederation({ omitOntology: true });
  assert.equal(legacy.service.isFederated(), true);
  const legacyReq = await legacy.service.forRequest();
  assert.equal(legacyReq.isFederated(), true);
  assert.equal(legacyReq.ontologySlices(), undefined);
});

test('P0-A: concurrent and aborted ontology requests use isolated caller fetches (zero shared in-flight promises) and invalid JSON returns 409', async () => {
  let indexFetches = 0;
  let releaseFirstFetch!: () => void;
  const firstFetchStarted = new Promise<void>((resolveReady) => {
    releaseFirstFetch = resolveReady;
  });
  let abortedFirstSignal = false;

  const { service } = makeSlicedFederation({
    fetchHook: async (url, init) => {
      if (!url.endsWith('/ontology-index.json')) return undefined;
      indexFetches += 1;
      const callNum = indexFetches;
      if (callNum === 1) {
        releaseFirstFetch();
        return await new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            abortedFirstSignal = true;
            rej(init.signal!.reason);
          });
        });
      }
      return undefined;
    },
  });
  const reqService = await service.forRequest();
  const loader = reqService.ontologySlices()!;

  const abortA = new AbortController();
  const reqA = loader.loadIndex(abortA.signal);
  await firstFetchStarted;

  // Concurrent request B starts its OWN isolated fetch and succeeds even while A is pending and then aborted!
  const reqB = loader.loadIndex();
  abortA.abort(new Error('request A canceled'));
  await assert.rejects(reqA, /request A canceled/);
  assert.equal(abortedFirstSignal, true);
  const idxB = await reqB;
  assert.equal(idxB.summary.totalConcepts, 3);
  assert.equal(indexFetches, 2);

  // Subsequent request hits completed plain-object cache (0 extra fetches).
  const idxC = await loader.loadIndex();
  assert.equal(idxC, idxB);
  assert.equal(indexFetches, 2);

  // Invalid JSON inside a SHA-256-verified R2 shard must return 409 invalid_federation (never 400 invalid_json).
  const badJson = makeSlicedFederation({ invalidJsonShard: true });
  const badReqService = await badJson.service.forRequest();
  setTestPlatformContainer({
    provider: 'cloudflare',
    searchHostProvider: 'local',
    searchHost: {} as any,
    catalogService: badReqService,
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
});

test('/api/ontology sliced queries, RFC 3986 comma URIs, strict bounds, stale-lock registrationIds parity, and MCP', async () => {
  const { service, fetchedUrls } = makeSlicedFederation({
    commaUri: true,
    staleUnresolvedPeer: true,
  });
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
    assert.equal(idxBody.sliced, true);
    assert.equal(idxBody.summary.totalConcepts, 4);
    assert.equal(idxBody.viewerLinks[0].origin, 'derived');
    assert.deepEqual(idxBody.viewerLinks[0].source.fields, ['agency_code']);
    assert.equal(fetchedUrls.length, 1);
    assert.ok(fetchedUrls[0]!.endsWith('/ontology-index.json'));

    // 2. P1-6: Stale unresolved import to refspec MUST NOT match catalogId=refspec (registration ID) in EITHER index or full mode,
    //    but MUST match catalogId=urn:refspec:catalog:public (canonical URI) in BOTH modes!
    const idxReg = await (await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology?view=index&catalogId=refspec'),
      locals: {},
    } as any)).json() as any;
    const fullReg = await (await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology?catalogId=refspec'),
      locals: {},
    } as any)).json() as any;
    assert.deepEqual(idxReg.concepts.map((c: any) => c.concept), []);
    assert.deepEqual(fullReg.concepts.map((c: any) => c.concept), []);

    const canonicalRefspec = profile.catalogs.refspec.id;
    const idxCanon = await (await ontologyGet({
      url: new URL(`https://viewer.example.org/api/ontology?view=index&catalogId=${encodeURIComponent(canonicalRefspec)}`),
      locals: {},
    } as any)).json() as any;
    const fullCanon = await (await ontologyGet({
      url: new URL(`https://viewer.example.org/api/ontology?catalogId=${encodeURIComponent(canonicalRefspec)}`),
      locals: {},
    } as any)).json() as any;
    assert.deepEqual(idxCanon.concepts.map((c: any) => c.concept), ['urn:ddk:concept:stale-refspec-only']);
    assert.deepEqual(fullCanon.concepts.map((c: any) => c.concept), ['urn:ddk:concept:stale-refspec-only']);

    // 3. P1-5: RFC 3986 comma inside percent-encoded concept URI (?concepts=urn%3Addk%3Aconcept%3Aagency%2Ccode) stays intact!
    fetchedUrls.length = 0;
    const commaParams = new URLSearchParams();
    commaParams.append('concepts', 'urn:ddk:concept:agency,code');
    const commaRes = await ontologyGet({
      url: new URL(`https://viewer.example.org/api/ontology?${commaParams}`),
      locals: {},
    } as any);
    assert.equal(commaRes.status, 200);
    const commaBody = (await commaRes.json()) as any;
    assert.deepEqual(commaBody.concepts.map((c: any) => c.concept), ['urn:ddk:concept:agency,code']);
    assert.equal(fetchedUrls.length, 1);
    assert.ok(fetchedUrls[0]!.endsWith('/ontology-concepts-000.json'));

    // 4. P1-5: Strict 400 validation for empty concepts, comma-only, whitespace, token-count DoS (before dedup), raw length, bad encoding, oversized concept/catalogId.
    for (const badQuery of [
      'view=full',
      'concepts=',
      'concepts=,,,',
      'concepts=%20',
      'concepts=%E0%A4%A',
      'concepts=' + Array.from({ length: 65 }, () => 'urn:dup').join(','),
      'concepts=' + ','.repeat(65),
      'concepts=' + 'a'.repeat(16_385),
      'concept=' + 'x'.repeat(2049),
      'catalogId=' + 'y'.repeat(2049),
    ]) {
      const res = await ontologyGet({
        url: new URL(`https://viewer.example.org/api/ontology?${badQuery}`),
        locals: {},
      } as any);
      assert.equal(res.status, 400, `Expected 400 for ?${badQuery.slice(0, 40)}`);
    }

    // 5. P1-9: MCP catalog_ontology supports view='index' and concepts=[...] (including exactMatch).
    const mcpIdx = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'catalog_ontology', arguments: { view: 'index' } },
      },
      { access: {} as any, store: reqService },
    )) as any;
    assert.equal(mcpIdx.result.structuredContent.sliced, true);
    assert.equal(mcpIdx.result.structuredContent.summary.totalConcepts, 4);

    const mcpConcepts = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'catalog_ontology',
          arguments: { concepts: ['https://www.wikidata.org/wiki/Property:P1157'] },
        },
      },
      { access: {} as any, store: reqService },
    )) as any;
    assert.deepEqual(
      mcpConcepts.result.structuredContent.concepts.map((c: any) => c.concept),
      ['urn:ddk:concept:bioguide-id'],
    );

    const mcpEmptyConcepts = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'catalog_ontology', arguments: { concepts: [] } },
      },
      { access: {} as any, store: reqService },
    )) as any;
    assert.equal(mcpEmptyConcepts.error.data.status, 400);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('P1-4: cross-artifact integrity, shard-count cap, byte budget, and LRU shard cache eviction', async () => {
  // Tampered index/shard, bad member/viewerLink sha, duplicate URI, wrong shard ownership, metadata mismatch -> 409.
  for (const opts of [
    { tamperIndex: true },
    { tamperShard: 'concepts-000' },
    { badCatalogMemberId: true },
    { badViewerLinkSha: true },
    { duplicateIndexConcept: true },
    { mismatchOccurrenceCount: true },
    { wrongShardOwnership: true },
    { mismatchExactMatch: true },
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
      assert.equal(res.status, 409, `Expected 409 for ${JSON.stringify(opts)}`);
      const body = (await res.json()) as any;
      assert.equal(body.error.code, 'invalid_federation');
    } finally {
      setTestPlatformContainer(undefined);
    }
  }

  // Shard count > MAX_ONTOLOGY_SHARDS_PER_REQUEST (32) fails closed with 413 result_budget.
  const tooManyShards = makeSlicedFederation({ extraShardCount: MAX_ONTOLOGY_SHARDS_PER_REQUEST });
  const tooManyReq = await tooManyShards.service.forRequest();
  setTestPlatformContainer({
    provider: 'cloudflare',
    searchHostProvider: 'local',
    searchHost: {} as any,
    catalogService: tooManyReq,
    searchEngine: { isConfigured: () => false } as any,
  });
  try {
    const res = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology'),
      locals: {},
    } as any);
    assert.equal(res.status, 413);
    assert.equal(((await res.json()) as any).error.code, 'result_budget');
  } finally {
    setTestPlatformContainer(undefined);
  }

  // Byte-bounded LRU shard cache (4 MiB) evicts oldest ~1.5 MiB shards when loading 3 of them (4.5 MiB > 4 MiB).
  assert.equal(MAX_SHARD_CACHE_BYTES, 4 * 1024 * 1024);
  const lruFed = makeSlicedFederation({ largeShardCount: 3 });
  const lruReq = await lruFed.service.forRequest();
  const loader = lruReq.ontologySlices()!;
  lruFed.fetchedUrls.length = 0;
  await loader.loadShard('concepts-002');
  await loader.loadShard('concepts-003');
  await loader.loadShard('concepts-004');
  // concepts-002 should have been evicted when concepts-004 pushed cache over 4 MiB.
  lruFed.fetchedUrls.length = 0;
  await loader.loadShard('concepts-004');
  assert.equal(lruFed.fetchedUrls.length, 0); // MRU hit
  await loader.loadShard('concepts-002');
  assert.equal(lruFed.fetchedUrls.length, 1); // Evicted, re-fetched and re-verified!

  // Cumulative shard bytes > ONTOLOGY_WORK_BYTES (4 MiB) on unfiltered request fails with 413 (and does NOT cache).
  setTestPlatformContainer({
    provider: 'cloudflare',
    searchHostProvider: 'local',
    searchHost: {} as any,
    catalogService: lruReq,
    searchEngine: { isConfigured: () => false } as any,
  });
  try {
    const res1 = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology'),
      locals: {},
    } as any);
    assert.equal(res1.status, 413);
    const res2 = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology'),
      locals: {},
    } as any);
    assert.equal(res2.status, 413);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('local/non-federated aggregation path supports view=index (with registrationIds), concepts=, and textOrder parity with Python', async () => {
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
      fields: [
        { dataset: snap.catalog.datasets[0]!.alias, path: [{ field: 'fips_10_digit' }] },
        { dataset: snap.catalog.datasets[0]!.alias, path: [{ field: 'FIPSCode' }] },
      ],
    },
  ];
  const assembly = snap.catalog.extensions!['urn:ddk:catalog:assembly'] as Record<string, unknown>;
  assembly.disclosedDefinitionPaths = {
    [snap.catalog.datasets[0]!.alias]: [[{ field: 'FIPSCode' }], [{ field: 'fips_10_digit' }]],
  };

  // P1-6: ASCII textOrder puts '["FIPSCode"]' before '["fips_10_digit"]' identically to Python.
  const built = buildCrossStackOntology([projectSnapshotForOntology(snap)]);
  assert.deepEqual(
    built.concepts[0]!.occurrences.map((o) => o.fieldPath),
    ['["FIPSCode"]', '["fips_10_digit"]'],
  );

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
    assert.deepEqual(idxBody.concepts[0].registrationIds, [snap.id]);
    assert.equal(idxBody.concepts[0].occurrenceCount, 2);
    assert.equal(idxBody.summary.occurrenceCount, 2);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('ddk-wpvl: federated Cloudflare deployments refuse full-catalog ontology fallback while local/non-federated mode still works', async () => {
  // 1. Federated deployment omitting manifest.ontology fails closed (503 ontology_unavailable)
  //    on both /api/ontology and MCP catalog_ontology with ZERO catalog.ddk.json fetches.
  const missingSlices = makeSlicedFederation({ omitOntology: true });
  const missingSlicesReq = await missingSlices.service.forRequest();
  missingSlices.fetchedUrls.length = 0;

  for (const store of [missingSlicesReq, missingSlices.service]) {
    assert.equal(store.isFederated(), true);
    setTestPlatformContainer({
      provider: 'cloudflare',
      searchHostProvider: 'local',
      searchHost: {} as any,
      catalogService: store,
      searchEngine: { isConfigured: () => false } as any,
    });
    try {
      for (const path of ['/api/ontology', '/api/ontology?view=index', '/api/ontology?concepts=urn:ddk:concept:agency-code']) {
        const res = await ontologyGet({
          url: new URL(`https://viewer.example.org${path}`),
          locals: {},
        } as any);
        assert.equal(res.status, 503, `Expected 503 for ${path}`);
        const body = (await res.json()) as any;
        assert.equal(body.error.code, 'ontology_unavailable');
      }

      for (const args of [{}, { view: 'index' }]) {
        const mcpRes = (await handleMcpRequest(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'catalog_ontology', arguments: args },
          },
          { access: {} as any, store },
        )) as any;
        assert.equal(mcpRes.result, undefined);
        assert.equal(mcpRes.error.data.viewerCode, 'ontology_unavailable');
        assert.equal(mcpRes.error.data.status, 503);
      }
      assert.deepEqual(missingSlices.fetchedUrls, []);
    } finally {
      setTestPlatformContainer(undefined);
    }
  }

  // 2. Federated deployment with missing (404) ontology-index.json or shard fails closed with zero catalog fetches.
  for (const missingPath of ['/ontology-index.json', '/ontology-concepts-000.json']) {
    const missingObj = makeSlicedFederation({
      fetchHook: async (url) =>
        url.endsWith(missingPath) ? new Response('Not found', { status: 404 }) : undefined,
    });
    const reqService = await missingObj.service.forRequest();
    missingObj.fetchedUrls.length = 0;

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
      assert.equal(res.status, 404);
      assert.equal(((await res.json()) as any).error.code, 'object_missing');
      assert.ok(
        missingObj.fetchedUrls.every((u) => !u.endsWith('/catalog.ddk.json') && !u.endsWith('/catalog.lock.json')),
        'Must never fall back to full-catalog snapshot downloads on missing federated slices',
      );
    } finally {
      setTestPlatformContainer(undefined);
    }
  }

  // 3. Explicit local-mode CloudflareEdgeCatalogService (defaultAudience='local') and non-federated registrations
  //    report isFederated() === false and still support local buildCrossStackOntology aggregation.
  const fedRegs = Object.entries(profile.catalogs).map(([id, member]) => ({
    id,
    prefix: '',
    publicBaseUrl: new URL(member.current).origin,
    pointerKey: new URL(member.current).pathname.slice(1),
  }));
  const localAudService = new CloudflareEdgeCatalogService(
    new CloudflareR2ObjectStore({ fetchImpl: async () => new Response('', { status: 404 }) }),
    fedRegs,
    'local',
  );
  assert.equal(localAudService.isFederated(), false);
  assert.equal(await localAudService.forRequest(), localAudService);

  const nonFedConfigs = [
    { id: 'watershed', prefix: '', lockSha256: 'a'.repeat(64) },
  ];
  const nonFedEmptyService = new CloudflareEdgeCatalogService(
    new CloudflareR2ObjectStore({ fetchImpl: async () => new Response('', { status: 404 }) }),
    nonFedConfigs,
    'public',
  );
  assert.equal(nonFedEmptyService.isFederated(), false);

  const pin = fixturePins.find((row) => row.id === 'watershed')!;
  const localSnap = await new CatalogStore([
    { ...pin, mode: 'fixture', directory: resolve('fixtures/watershed') },
  ]).snapshot(pin.id);
  setTestPlatformContainer({
    provider: 'cloudflare',
    searchHostProvider: 'local',
    searchHost: {} as any,
    catalogService: {
      isFederated: () => false,
      list: async () => ({ catalogs: [{ id: localSnap.id }], unavailable: [] }),
      snapshot: async () => localSnap,
    } as any,
    searchEngine: { isConfigured: () => false } as any,
  });
  try {
    const okRes = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology'),
      locals: {},
    } as any);
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as any;
    assert.equal(okBody.status, 'ok');
    assert.equal(okBody.summary.catalogCount, 1);
  } finally {
    setTestPlatformContainer(undefined);
  }
});
