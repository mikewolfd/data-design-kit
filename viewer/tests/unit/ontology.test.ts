import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CatalogSnapshot } from '../../src/domain/types';
import {
  buildCrossStackOntology,
  projectSnapshotForOntology,
  filterCrossStackOntology,
  otherStackOccurrencesForConcept,
} from '../../src/lib/ontology';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { LIMITS, loadCrossStackOntologyData } from '../../src/server/shared';
import { GET as ontologyGet } from '../../src/pages/api/ontology';
import { CatalogStore } from '../../src/server/catalog-store';
import { setTestPlatformContainer } from '../../src/server/container';
import { fixturePins } from '../../src/server/fixture-pins';

async function loadFixtureSnapshot(): Promise<CatalogSnapshot> {
  const pin = fixturePins.find((row) => row.id === 'watershed')!;
  return structuredClone(
    await new CatalogStore([
      { ...pin, mode: 'fixture', directory: resolve('fixtures/watershed') },
    ]).snapshot(pin.id),
  );
}

test('buildCrossStackOntology merges shared concepts, imports, and filters across catalogs', async () => {
  const s1 = await loadFixtureSnapshot();
  s1.id = 'congressional-tech';
  s1.title = 'Congressional Tech';
  s1.catalogId = 'urn:ddk:catalog:congressional-tech';
  s1.catalog.id = 'urn:ddk:catalog:congressional-tech';
  s1.identity.catalogSha256 = 'a'.repeat(64);
  s1.catalog.concepts = [
    {
      concept: 'urn:ddk:concept:bioguide-id',
      definition: 'Bioguide Member ID',
      conceptKind: 'identifier',
      description: 'Canonical Bioguide identifier for members of Congress.',
      iriTemplate: 'https://bioguide.congress.gov/search/bio/{value}',
      exactMatch: ['https://www.wikidata.org/wiki/Property:P1157'],
      fields: [
        { dataset: s1.catalog.datasets[0].alias, path: [{ field: 'bioguide_id' }] },
      ],
    },
  ];

  const s2 = await loadFixtureSnapshot();
  s2.id = 'spicygov';
  s2.title = 'SpicyGov';
  s2.catalogId = 'urn:ddk:catalog:spicygov';
  s2.catalog.id = 'urn:ddk:catalog:spicygov';
  s2.identity.catalogSha256 = 'b'.repeat(64);
  s2.catalog.imports = {
    ct: {
      id: 'urn:ddk:catalog:congressional-tech',
      audience: 'public',
      lockSha256: s1.identity.lockSha256,
    },
  };
  s2.catalog.concepts = [
    {
      concept: 'urn:ddk:concept:bioguide-id',
      definition: 'Bioguide Member ID',
      conceptKind: 'identifier',
      fields: [
        { dataset: s2.catalog.datasets[0].alias, path: [{ field: 'member_bioguide' }] },
        { catalog: 'ct', dataset: s1.catalog.datasets[0].alias, path: [{ field: 'bioguide_id' }] },
      ],
    },
    {
      concept: 'urn:ddk:regulatory:concept:federal-register-document-number',
      definition: 'Federal Register Doc Number',
      conceptKind: 'attribute',
      fields: [
        { dataset: s2.catalog.datasets[0].alias, path: [{ field: 'fr_doc_num' }] },
      ],
    },
  ];

  for (const snap of [s1, s2]) {
    const assembly = snap.catalog.extensions!['urn:ddk:catalog:assembly'] as Record<string, unknown>;
    assembly.disclosedDefinitionPaths = {
      [snap.catalog.datasets[0].alias]: [[{ field: 'bioguide_id' }], [{ field: 'member_bioguide' }], [{ field: 'fr_doc_num' }]],
    };
  }

  const peerOnlyConcepts = { ...s1, catalog: { ...s1.catalog, concepts: [] } };
  const peerFirst = buildCrossStackOntology([s2, peerOnlyConcepts].map((snapshot) => projectSnapshotForOntology(snapshot)));
  assert.equal(peerFirst.catalogs.find((entry) => entry.id === s1.id)?.conceptCount, 1);

  const ont = buildCrossStackOntology([s1, s2].map((snapshot) => projectSnapshotForOntology(snapshot)));
  assert.equal(ont.summary.catalogCount, 2);
  assert.equal(ont.summary.totalConcepts, 2);
  assert.equal(ont.summary.sharedConceptCount, 1);
  assert.equal(ont.summary.importCount, 1);
  assert.equal(ont.imports[0].toCatalogId, 'congressional-tech');
  assert.equal(ont.imports[0].resolved, true);

  const bioguide = ont.concepts.find((c) => c.concept === 'urn:ddk:concept:bioguide-id')!;
  assert.equal(bioguide.sharedAcrossCatalogs, true);
  assert.deepEqual(bioguide.catalogIds, ['urn:ddk:catalog:congressional-tech', 'urn:ddk:catalog:spicygov']);
  // Deduplicated local + peer declaration
  assert.equal(bioguide.occurrences.length, 2);
  assert.ok(bioguide.occurrences.every((o) => o.resolved === true && Array.isArray(o.path) && o.path.length === 1));
  assert.deepEqual(bioguide.exactMatch, ['https://www.wikidata.org/wiki/Property:P1157']);

  // Canonical catalogId filter resolves identically to registration id
  const filteredByCanonical = filterCrossStackOntology(ont, {
    catalogId: 'urn:ddk:catalog:congressional-tech',
  });
  assert.equal(filteredByCanonical.concepts.length, 1);
  assert.equal(filteredByCanonical.concepts[0].concept, 'urn:ddk:concept:bioguide-id');

  // Mismatched lockSha256 leaves import & occurrence unresolved without local dataset fallback
  const mismatchedPeer = structuredClone(s2);
  mismatchedPeer.catalog.imports = {
    ct: {
      id: 'urn:ddk:catalog:congressional-tech',
      audience: 'public',
      lockSha256: 'c'.repeat(64),
    },
  };
  mismatchedPeer.catalog.concepts = [
    {
      concept: 'urn:ddk:concept:bioguide-id',
      definition: 'Bioguide Member ID',
      conceptKind: 'identifier',
      fields: [
        { catalog: 'ct', dataset: s1.catalog.datasets[0].alias, path: [{ field: 'bioguide_id' }] },
      ],
    },
  ];
  const anotherPin = structuredClone(mismatchedPeer);
  anotherPin.id = 'second-importer';
  anotherPin.catalog.imports!.ct.lockSha256 = 'd'.repeat(64);
  const unresolved = buildCrossStackOntology(
    [s1, mismatchedPeer, anotherPin].map((snapshot) => projectSnapshotForOntology(snapshot)),
  ).concepts.find((entry) => entry.concept === 'urn:ddk:concept:bioguide-id')!;
  assert.deepEqual(unresolved.occurrences.filter((item) => !item.resolved).map((item) => item.lockSha256).sort(), [
    'c'.repeat(64), 'd'.repeat(64),
  ]);
  const mismatchedOnt = buildCrossStackOntology([s1, mismatchedPeer].map((snapshot) => projectSnapshotForOntology(snapshot)));
  assert.equal(mismatchedOnt.imports[0].resolved, false);
  const unresolvedOcc = mismatchedOnt.concepts[0].occurrences.find((o) => !o.resolved)!;
  assert.ok(unresolvedOcc);
  assert.equal(unresolvedOcc.resolved, false);
  assert.equal(unresolvedOcc.datasetId, undefined);
  assert.equal(unresolvedOcc.datasetTitle, undefined);

  // Public disclosedDefinitionPaths suppresses undisclosed paths and prevents ghost concepts
  const restrictedPub = structuredClone(s1);
  restrictedPub.audience = 'public';
  (restrictedPub.catalog.extensions as any)['urn:ddk:catalog:assembly'] = {
    disclosedDefinitionPaths: {
      [s1.catalog.datasets[0].alias]: [[{ field: 'bioguide_id' }]],
    },
  };
  restrictedPub.catalog.concepts = [
    {
      concept: 'urn:ddk:concept:secret-col',
      definition: 'Secret Column',
      conceptKind: 'attribute',
      fields: [{ dataset: s1.catalog.datasets[0].alias, path: [{ field: 'secret_internal' }] }],
    },
    {
      concept: 'urn:ddk:concept:bioguide-id',
      definition: 'Bioguide ID',
      conceptKind: 'identifier',
      fields: [{ dataset: s1.catalog.datasets[0].alias, path: [{ field: 'bioguide_id' }] }],
    },
  ];
  const disclosedOnt = buildCrossStackOntology([restrictedPub].map((snapshot) => projectSnapshotForOntology(snapshot)));
  assert.deepEqual(
    disclosedOnt.concepts.map((c) => c.concept),
    ['urn:ddk:concept:bioguide-id'],
  );

  const peerOnly = otherStackOccurrencesForConcept(
    ont,
    'urn:ddk:concept:bioguide-id',
    'spicygov',
  );
  assert.equal(peerOnly.length, 1);
  assert.equal(peerOnly[0].catalogId, 'congressional-tech');

  const filteredShared = filterCrossStackOntology(ont, { sharedOnly: true });
  assert.equal(filteredShared.concepts.length, 1);

  const filteredAttr = filterCrossStackOntology(ont, { kind: 'attribute' });
  assert.equal(filteredAttr.concepts.length, 1);
  assert.equal(
    filteredAttr.concepts[0].concept,
    'urn:ddk:regulatory:concept:federal-register-document-number',
  );

  // Test GET /api/ontology endpoint + graceful unavailable handling + query filters
  setTestPlatformContainer({
    provider: 'cloudflare',
    searchHostProvider: 'local',
    searchHost: {} as any,
    catalogService: {
      list: async () => ({
        catalogs: [
          { id: 'congressional-tech', title: 'Congressional Tech' },
          { id: 'spicygov', title: 'SpicyGov' },
          { id: 'broken-cat', title: 'Broken' },
        ],
        unavailable: [],
      }),
      snapshot: async (id: string) => {
        if (id === 'congressional-tech') return s1;
        if (id === 'spicygov') return s2;
        throw new Error('upstream timeout');
      },
    } as any,
    searchEngine: { isConfigured: () => false } as any,
  });

  try {
    const res = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology?sharedOnly=1&concept=P1157'),
      locals: {},
    } as any);
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.status, 'ok');
    assert.equal(body.concepts.length, 1);
    assert.equal(body.concepts[0].concept, 'urn:ddk:concept:bioguide-id');
    assert.equal(body.unavailable.length, 1);
    assert.equal(body.unavailable[0].id, 'broken-cat');

    const badKind = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology?kind=bogus'),
      locals: {},
    } as any);
    assert.equal(badKind.status, 400);

    const badShared = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology?sharedOnly=maybe'),
      locals: {},
    } as any);
    assert.equal(badShared.status, 400);

    // Total failure across all registered catalogs returns 503 ontology_unavailable
    setTestPlatformContainer({
      provider: 'cloudflare',
      searchHostProvider: 'local',
      searchHost: {} as any,
      catalogService: {
        list: async () => ({
          catalogs: [{ id: 'broken-only', title: 'Broken' }],
          unavailable: [],
        }),
        snapshot: async () => {
          throw new Error('upstream down');
        },
      } as any,
      searchEngine: { isConfigured: () => false } as any,
    });
    const allFailRes = await ontologyGet({
      url: new URL('https://viewer.example.org/api/ontology'),
      locals: {},
    } as any);
    assert.equal(allFailRes.status, 503);
    const allFailJson = (await allFailRes.json()) as any;
    assert.equal(allFailJson.error.code, 'ontology_unavailable');
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('ontology uses the same deadline for registration discovery and snapshot loads', async () => {
  const stalled = new Promise<never>(() => {});
  await assert.rejects(
    () => loadCrossStackOntologyData({ list: () => stalled, snapshot: () => stalled }, {}, { deadlineMs: 10 }),
    { code: 'ontology_deadline', status: 504 },
  );

  const snap = await loadFixtureSnapshot();
  const attempted: string[] = [];
  let aborted = false;
  const data = await loadCrossStackOntologyData({
    list: async () => ({ catalogs: [{ id: snap.id }, { id: 'hung' }, { id: 'skipped' }] }),
    snapshot: async (id, signal) => {
      attempted.push(id);
      if (id === snap.id) return snap;
      signal?.addEventListener('abort', () => { aborted = true; });
      return stalled;
    },
  }, {}, { deadlineMs: 150 });
  assert.equal(data.allFailed, false);
  assert.equal(data.result.summary.catalogCount, 1);
  assert.deepEqual(attempted, [snap.id, 'hung']);
  assert.equal(aborted, true);
  assert.deepEqual(data.unavailable.map(({ id }) => id), ['hung', 'skipped']);
  assert.ok(data.unavailable.every(({ reason }) => /timeout deadline/.test(reason)));

  const projected = projectSnapshotForOntology(snap);
  assert.equal('lock' in projected, false);
  assert.equal('definitions' in projected, false);
  assert.equal('representations' in projected.catalog, false);
});

test('MCP ontology keeps both formats when they fit and links to GET when only one fits', async () => {
  const snap = await loadFixtureSnapshot();
  const concept = {
    concept: 'urn:test:heavy/concept',
    conceptKind: 'identifier' as const,
    definition: 'A meeting identifier',
    fields: [{ dataset: snap.catalog.datasets[0]!.alias, path: [{ field: 'note' }] }],
  };
  snap.catalog.concepts = [
    concept,
    { ...concept, concept: 'urn:test:attribute', conceptKind: 'attribute' },
  ];

  const peer = structuredClone(snap);
  peer.id = 'peer';
  peer.catalogId = peer.catalog.id = 'urn:test:peer';
  peer.identity.catalogSha256 = 'b'.repeat(64);
  const snapshots = [snap, peer];
  const registrations = [...snapshots, { ...snap, id: 'broken' }];
  const store = {
    list: async () => ({
      catalogs: registrations.map((snapshot) => ({ ...snapshot, exampleData: snapshot.exampleData, admission: 'admitted' as const })),
      unavailable: [],
    }),
    snapshot: async (id: string) => {
      const snapshot = snapshots.find((entry) => entry.id === id);
      if (!snapshot) throw new Error('fixture unavailable');
      return snapshot;
    },
  };
  const requestUrl = 'https://example.com/api/mcp';
  const getUrl = new URL('/api/ontology', requestUrl);
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const get = async (url: URL) => ontologyGet({ url, locals: {} } as any);
  const call = async (args: Record<string, string | boolean> = {}) => await handleMcpRequest({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_ontology', arguments: args },
  }, { access: {} as any, store, requestUrl }) as any;
  const expectedUrl = (args: Record<string, string | boolean>) => {
    const url = new URL(getUrl);
    for (const [key, value] of Object.entries(args)) url.searchParams.set(key, String(value));
    return url;
  };
  const setDefinition = (definition: string, revision: string) => {
    concept.definition = definition;
    snap.identity.catalogSha256 = revision.repeat(64);
  };
  setTestPlatformContainer({
    provider: 'cloudflare',
    catalogService: store as any,
    searchHostProvider: 'local',
    searchHost: {} as any,
    searchEngine: { isConfigured: () => false } as any,
  });
  try {
    const fittingFilters: Record<string, string | boolean>[] = [
      { kind: 'identifier' }, { kind: 'attribute' }, { sharedOnly: true },
    ];
    for (const args of fittingFilters) {
      const rpc = await call(args);
      const response = await get(expectedUrl(args));
      assert.equal(response.status, 200);
      const expected = await response.json();
      assert.ok(expected.concepts.length > 0);
      assert.deepEqual(rpc.result.structuredContent, expected);
      assert.deepEqual(JSON.parse(rpc.result.content[0].text), expected);
    }

    setDefinition('A'.repeat(300 * 1024), 'c');
    for (const args of [{}, { concept: concept.concept, catalogId: snap.id, kind: 'identifier', sharedOnly: true }]) {
      const rpc = await call(args as Record<string, string | boolean>);
      assert.equal(rpc.error, undefined);
      const { content, structuredContent } = rpc.result;
      const link = new URL(content[0].text.split('\n').at(-1));
      assert.equal(link.href, expectedUrl(args as Record<string, string | boolean>).href);
      const response = await get(link);
      assert.equal(response.status, 200);
      assert.deepEqual(structuredContent, await response.json());
      assert.equal(structuredContent.unavailable[0].id, 'broken');
      assert.ok(structuredContent.concepts[0].occurrences.length > 0);
      assert.ok(bytes({ ...rpc.result, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] }) > LIMITS.resultBytes);
      assert.ok(bytes(rpc.result) <= LIMITS.resultBytes);
    }

    // The single GET object still fits. The MCP wrapper and link tip it over.
    const getBytes = bytes(await (await get(getUrl)).json());
    setDefinition(concept.definition + 'A'.repeat(LIMITS.resultBytes - getBytes), 'd');
    assert.equal((await get(getUrl)).status, 200);
    const rpc = await call();
    assert.equal(rpc.error.data.viewerCode, 'result_budget');
    assert.equal(rpc.error.data.status, 413);
    assert.equal(rpc.result, undefined);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('unresolved imports do not count toward a registration with the same identifier', async () => {
  const source = await loadFixtureSnapshot();
  const unrelated = structuredClone(source);
  unrelated.id = 'urn:test:missing-peer';
  unrelated.catalog.id = 'urn:test:other-catalog';
  unrelated.catalog.concepts = [];
  source.catalog.imports = {
    missing: { id: unrelated.id, audience: 'public', lockSha256: 'a'.repeat(64) },
  };
  source.catalog.concepts = [{
    concept: 'urn:test:declared-only',
    definition: 'Declared only',
    fields: [{ catalog: 'missing', dataset: 'observations', path: [{ field: 'note' }] }],
  }];
  const ontology = buildCrossStackOntology([source, unrelated].map((snap) => projectSnapshotForOntology(snap)));
  assert.equal(ontology.concepts[0]?.occurrences[0]?.resolved, false);
  assert.equal(ontology.catalogs.find(({ id }) => id === unrelated.id)?.conceptCount, 0);
});

test('Node snapshot waiters cancel independently while reading a pinned companion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ddk-ontology-waiters-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixtureDir = resolve('fixtures/watershed');
  const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const catalog = JSON.parse(await readFile(join(fixtureDir, 'catalog.ddk.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(fixtureDir, 'catalog.lock.json'), 'utf8'));
  const gaps = Buffer.from(JSON.stringify([{ source: 'sample' }]));
  const inventory = { path: 'catalog.gaps.json', sha256: digest(gaps), role: 'metadata' };
  catalog.files.push(inventory);
  const catalogBytes = Buffer.from(JSON.stringify(catalog));
  const rows = lock.extensions['urn:ddk:catalog:output-set'];
  rows.find(({ path }: { path: string }) => path === 'catalog.ddk.json').sha256 = digest(catalogBytes);
  rows.push(inventory);
  const lockBytes = Buffer.from(JSON.stringify(lock));
  await Promise.all([
    writeFile(join(dir, 'catalog.ddk.json'), catalogBytes),
    writeFile(join(dir, 'catalog.lock.json'), lockBytes),
    writeFile(join(dir, inventory.path), gaps),
    copyFile(join(fixtureDir, 'catalog.report.json'), join(dir, 'catalog.report.json')),
  ]);

  for (const cancelAll of [false, true]) {
    const store = new CatalogStore([{ id: 'fixture', directory: dir, mode: 'fixture', lockSha256: digest(lockBytes) }]);
    const read = store.readPinned.bind(store);
    const started = Promise.withResolvers<AbortSignal>();
    const resume = Promise.withResolvers<void>();
    t.mock.method(store, 'readPinned', async (...args: Parameters<CatalogStore['readPinned']>) => {
      if (args[1] === inventory.path) {
        const signal = args[5]!;
        assert.ok(signal);
        started.resolve(signal);
        await resume.promise;
        signal.throwIfAborted();
      }
      return read(...args);
    });

    const ontology = new AbortController();
    const browse = new AbortController();
    const first = store.snapshot('fixture', ontology.signal);
    const underlying = await started.promise;
    const second = store.snapshot('fixture', browse.signal);
    ontology.abort(new Error('ontology canceled'));
    await assert.rejects(first, /ontology canceled/);
    assert.equal(underlying.aborted, false);
    if (cancelAll) {
      browse.abort(new Error('browse canceled'));
      await assert.rejects(second, /browse canceled/);
      assert.equal(underlying.aborted, true);
      resume.resolve();
    } else {
      resume.resolve();
      assert.equal(JSON.stringify((await second).sourceGaps), gaps.toString());
      assert.equal(underlying.aborted, false);
    }
  }
});

test('MCP keeps the normal tool response limits for catalog_read', async () => {
  const snap = await loadFixtureSnapshot();
  const result = { status: 'ok', rows: [{ note: 'x'.repeat(300 * 1024) }] };
  const rpc = await handleMcpRequest({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'catalog_read', arguments: { catalogId: snap.id, dataset: 'observations' } },
  }, {
    access: { read: async () => result } as any, store: { snapshot: async () => snap, list: async () => ({ catalogs: [], unavailable: [] }) },
  }) as any;
  assert.deepEqual(rpc.result.structuredContent, result);
});
