import assert from 'node:assert/strict';
import test from 'node:test';
import type { CatalogSnapshot } from '../../src/domain/types';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { GET as searchGet, POST as searchPost } from '../../src/pages/api/search';
import { createPlatformContainer, setTestPlatformContainer } from '../../src/server/container';
import {
  COLLECTION_NAME_RE,
  evaluateCatalogForFederation,
  sanitizeSearchHit,
  sanitizeSearchRecord,
  validateCatalogMetadata,
  validateCollectionName,
} from '../../src/server/serenedb-policy';
import { SearchServiceError, SereneDbSearchClient } from '../../src/server/serenedb-search';

function makeMeta(
  collection: string,
  configVersion: string,
  overrides: Record<string, any> = {},
) {
  return {
    collection,
    configVersion,
    filterFields: [],
    dateFields: [],
    facetLabels: {},
    ...overrides,
    preparedFields: {
      key: 'member_key',
      title: 'title',
      url: null,
      identifiers: null,
      text: ['body'],
      date_default: null,
      ...overrides.preparedFields,
    },
  };
}

function makeSnapshot(config: {
  id: string;
  title: string;
  searchCollection?: string;
  searchEnabled?: boolean;
  datasets: Array<{
    alias: string;
    id: string;
    props: Array<{ name: string; logicalType?: string; physicalType?: string }>;
    disclosed: string[];
    keyFields: string[];
  }>;
  searchSourceMap: Record<string, any>;
}): CatalogSnapshot {
  const datasetDefinitions: Record<string, any> = {};
  const disclosedDefinitionPaths: Record<string, any[]> = {};
  const identities: any[] = [];
  for (const ds of config.datasets) {
    datasetDefinitions[ds.alias] = {
      name: ds.alias,
      properties: ds.props.map((p) => ({
        name: p.name,
        logicalType: p.logicalType ?? 'string',
        physicalType: p.physicalType ?? 'VARCHAR',
      })),
    };
    const propTypes = new Map(ds.props.map((p) => [p.name, p.logicalType ?? 'string']));
    disclosedDefinitionPaths[ds.alias] = ds.disclosed.flatMap((field) =>
      propTypes.get(field) === 'array' ? [[{ field }], [{ field }, { each: true }]] : [[{ field }]],
    );
    identities.push({
      dataset: ds.alias,
      kind: 'key',
      scope: 'all',
      meaning: `${ds.alias} key`,
      fields: ds.keyFields.map((field) => ({ path: [{ field }], virtual: false, physicalType: 'VARCHAR' })),
    });
  }
  return {
    id: config.id,
    catalogId: `urn:test:${config.id}`,
    title: config.title,
    description: `${config.title} test snapshot`,
    mode: 'application',
    audience: 'public',
    ...(config.searchCollection ? { searchCollection: config.searchCollection } : {}),
    searchSourceMap: config.searchSourceMap,
    catalog: {
      specVersion: '0.1',
      kind: 'catalog',
      id: `urn:test:${config.id}`,
      version: '1.0.0',
      audience: 'public',
      project: { id: config.id, version: '1.0.0' },
      sourceInventory: [],
      adapters: [],
      products: [],
      datasets: config.datasets.map((ds) => ({
        alias: ds.alias,
        id: ds.id,
        title: ds.alias,
        definition: {
          contractId: `c:${ds.alias}`,
          version: '1',
          object: ds.alias,
          source: { uri: `file://${ds.alias}`, sha256: 'a'.repeat(64) },
        },
      })),
      identities,
      relationships: [],
      recipes: [],
      versions: [],
      sources: [],
      representations: [],
      releases: [],
      selections: [],
      runs: [],
      checks: [],
      files: [],
      productions: [],
      extensions: {
        'urn:ddk:catalog:assembly': {
          datasetDefinitions,
          disclosedDefinitionPaths,
        },
      },
    },
    report: {
      specVersion: '0.1',
      kind: 'report',
      id: `urn:test:${config.id}:report`,
      version: '1.0.0',
      decision: 'passed',
      checks: [],
      scope: {},
      coverage: {},
      lock: { verified: true },
      tools: {},
      operationalErrors: [],
      limits: {},
    },
    lock: {
      specVersion: '0.1',
      kind: 'lock',
      id: `urn:test:${config.id}:lock`,
      version: '1.0.0',
      project: config.id,
      files: [],
      tools: {},
      standards: {},
    },
    identity: {
      catalogSha256: 'a'.repeat(64),
      reportSha256: 'b'.repeat(64),
      lockSha256: 'c'.repeat(64),
    },
    capabilities: {
      read: true,
      structuredRead: true,
      query: false,
      search: config.searchEnabled ?? true,
      rowAction: true,
    },
    definitions: datasetDefinitions,
  };
}

function buildThreeCatalogFixtures() {
  const ctSnap = makeSnapshot({
    id: 'congressional-tech',
    title: 'Congressional Tech',
    searchCollection: 'ct',
    datasets: [
      {
        alias: 'detail',
        id: 'urn:ct:ds:detail',
        props: [
          { name: 'link_key' },
          { name: 'title' },
          { name: 'body' },
          { name: 'cited_reference', logicalType: 'array', physicalType: 'VARCHAR[]' },
          { name: 'committee', logicalType: 'array', physicalType: 'VARCHAR[]' },
          { name: 'internal_notes' },
        ],
        disclosed: ['link_key', 'title', 'body', 'cited_reference', 'committee'],
        keyFields: ['link_key'],
      },
    ],
    searchSourceMap: {
      'archive-documents': {
        dataset: 'detail',
        keyFields: ['link_key'],
        keyEncoding: 'raw',
        allowSnippetFields: ['body'],
        directTextFields: ['body'],
      },
    },
  });
  // Array grants for cited_reference and committee so VARCHAR[] filter checks succeed
  (ctSnap.catalog.extensions as any)['urn:ddk:catalog:assembly'].disclosedDefinitionPaths.detail.push(
    [{ field: 'cited_reference' }, { each: true }],
    [{ field: 'committee' }, { each: true }],
  );

  const frSnap = makeSnapshot({
    id: 'spicy-regs',
    title: 'SpicyGov',
    searchCollection: 'federal_register',
    datasets: [
      {
        alias: 'federal_register_document_bodies',
        id: 'urn:sr:ds:fr-bodies',
        props: [
          { name: 'document_number' },
          { name: 'publication_date', logicalType: 'date', physicalType: 'DATE' },
          { name: 'title' },
          { name: 'body_text' },
          { name: 'body_url' },
          { name: 'cited_reference', logicalType: 'array', physicalType: 'VARCHAR[]' },
          { name: 'agency_code', logicalType: 'array', physicalType: 'VARCHAR[]' },
          { name: 'secret_memo' },
        ],
        disclosed: ['document_number', 'publication_date', 'title', 'body_text', 'body_url', 'cited_reference', 'agency_code'],
        keyFields: ['document_number', 'publication_date'],
      },
    ],
    searchSourceMap: {
      federal_register_bodies: {
        dataset: 'federal_register_document_bodies',
        keyFields: ['document_number', 'publication_date'],
        keyEncoding: 'at',
        sourceUrlField: 'body_url',
        directTextFields: ['body_text'],
      },
    },
  });
  (frSnap.catalog.extensions as any)['urn:ddk:catalog:assembly'].disclosedDefinitionPaths.federal_register_document_bodies.push(
    [{ field: 'cited_reference' }, { each: true }],
    [{ field: 'agency_code' }, { each: true }],
  );

  const seSnap = makeSnapshot({
    id: 'spicyentities',
    title: 'SpicyEntities',
    searchCollection: 'spicy_entities',
    datasets: [
      {
        alias: 'organizations',
        id: 'urn:se:ds:organizations',
        props: [
          { name: 'org_id' },
          { name: 'canonical_name' },
          { name: 'ein_private' },
        ],
        disclosed: ['org_id', 'canonical_name'],
        keyFields: ['org_id'],
      },
      {
        alias: 'entity-labels',
        id: 'urn:se:ds:entity-labels',
        props: [
          { name: 'entity_id' },
          { name: 'label_kind' },
          { name: 'label' },
          { name: 'tenure' },
        ],
        disclosed: ['entity_id', 'label_kind', 'label', 'tenure'],
        keyFields: ['entity_id', 'label_kind', 'label', 'tenure'],
      },
      {
        alias: 'people',
        id: 'urn:se:ds:people',
        props: [
          { name: 'person_id' },
          { name: 'canonical_name' },
        ],
        disclosed: ['person_id', 'canonical_name'],
        keyFields: ['person_id'],
      },
    ],
    searchSourceMap: {
      organizations: {
        dataset: 'organizations',
        keyFields: ['org_id'],
        keyEncoding: 'raw',
        directTextFields: ['canonical_name'],
        snippetSourceFields: { title: ['canonical_name'] },
      },
      entity_labels: {
        dataset: 'entity-labels',
        keyFields: ['entity_id', 'label_kind', 'label', 'tenure'],
        keyEncoding: 'at',
        directTextFields: ['label'],
        snippetSourceFields: { title: ['label'] },
      },
      people: {
        dataset: 'people',
        keyFields: ['person_id'],
        keyEncoding: 'raw',
        directTextFields: ['canonical_name'],
        snippetSourceFields: { title: ['canonical_name'] },
      },
    },
  });

  return { ctSnap, frSnap, seSnap };
}

test('COLLECTION_NAME_RE and validateCollectionName enforce strict syntax', () => {
  assert.equal(COLLECTION_NAME_RE.test('ct'), true);
  assert.equal(COLLECTION_NAME_RE.test('federal_register'), true);
  assert.equal(COLLECTION_NAME_RE.test('spicy-entities_01'), true);
  assert.equal(COLLECTION_NAME_RE.test('a'.repeat(44)), true);
  assert.equal(COLLECTION_NAME_RE.test('a'.repeat(45)), false);
  assert.equal(COLLECTION_NAME_RE.test('CT'), false);
  assert.equal(COLLECTION_NAME_RE.test('ct\n'), false);
  assert.equal(validateCollectionName(undefined), undefined);
  assert.equal(validateCollectionName('spicy_entities'), 'spicy_entities');
  assert.throws(
    () => validateCollectionName('ct; DROP TABLE x'),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );
  // Reserved 'all' collection name rejected unconditionally
  assert.throws(
    () => validateCollectionName('all'),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );
  assert.throws(
    () => validateCatalogMetadata(200, makeMeta('all', 'a'.repeat(64))),
    (err: any) => err instanceof SearchServiceError && err.code === 'search_unavailable' && err.status === 502,
  );
});

test('per-collection configVersion caching isolates 409 evictions across collections sharing ONE DDK_SERENEDB_URL', async () => {
  const { ctSnap, frSnap } = buildThreeCatalogFixtures();
  const cvCt = '1'.repeat(64);
  const cvFrV1 = '2'.repeat(64);
  const cvFrV2 = '3'.repeat(64);
  let frRev = cvFrV1;
  let triggerFr409Once = true;
  const catalogCalls: string[] = [];
  const searchWires: any[] = [];

  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        const col = url.searchParams.get('collection') ?? '__default__';
        catalogCalls.push(col);
        if (col === 'ct') {
          return Response.json(makeMeta('ct', cvCt, {
            filterFields: [{ name: 'committee', column: 'committee' }],
            preparedFields: { title: 'title', text: ['body'] },
          }));
        }
        if (col === 'federal_register') {
          return Response.json(makeMeta('federal_register', frRev, {
            filterFields: [{ name: 'agency_code', column: 'agency_code' }],
            preparedFields: { title: 'title', url: 'source_url', text: ['body_text'] },
          }));
        }
        return Response.json({ error: `Unknown collection: ${col}` }, { status: 404 });
      }
      if (url.pathname === '/v1/search') {
        const wire = JSON.parse(String(init?.body ?? '{}'));
        searchWires.push(wire);
        if (wire.collection === 'federal_register' && triggerFr409Once) {
          triggerFr409Once = false;
          frRev = cvFrV2;
          return Response.json({ error: 'config changed', code: 'configuration_changed' }, { status: 409 });
        }
        return Response.json({
          collection: wire.collection,
          configVersion: wire.configVersion,
          request: wire,
          results: [],
          hasMore: false,
        });
      }
      throw new Error(`Unexpected path ${url.pathname}`);
    },
  });

  // Prime both collections on ONE client
  await client.search({ query: 'clean air' }, { snapshot: ctSnap });
  await client.search({ query: 'clean air' }, { snapshot: frSnap });

  // FR hit 409 once -> refreshed ONLY federal_register (never evicted ct!)
  assert.deepEqual(catalogCalls, ['ct', 'federal_register', 'federal_register']);
  assert.equal(searchWires[0].collection, 'ct');
  assert.equal(searchWires[0].configVersion, cvCt);
  assert.equal(searchWires[1].collection, 'federal_register');
  assert.equal(searchWires[1].configVersion, cvFrV1);
  assert.equal(searchWires[2].collection, 'federal_register');
  assert.equal(searchWires[2].configVersion, cvFrV2);

  // Subsequent ct search uses cached cvCt with ZERO extra /v1/catalogs calls!
  await client.search({ query: 'oversight' }, { snapshot: ctSnap });
  assert.deepEqual(catalogCalls, ['ct', 'federal_register', 'federal_register']);

  // Conflicting explicit request.collection vs snapshot.searchCollection fails closed with 400
  await assert.rejects(
    () => client.search({ collection: 'federal_register', query: 'x' }, { snapshot: ctSnap }),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );
});

test('per-collection metadata cache enforces LRU bound of 32 collections via real cache hits and evictions', async () => {
  const catalogFetches: string[] = [];
  const cv = 'a'.repeat(64);
  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        const col = url.searchParams.get('collection')!;
        catalogFetches.push(col);
        return Response.json(makeMeta(col, cv));
      }
      if (url.pathname === '/v1/search') {
        const wire = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({
          collection: wire.collection,
          configVersion: cv,
          request: wire,
          results: [],
          hasMore: false,
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  // Populate col_0..col_31 (32 entries, exact cache capacity)
  for (let i = 0; i < 32; i++) {
    await client.catalogs(undefined, `col_${i}`);
  }
  assert.equal(catalogFetches.length, 32);

  // Touch col_0 via search so it is promoted to MRU (0 extra /v1/catalogs fetches)
  const beforeTouch = catalogFetches.length;
  await client.search({ collection: 'col_0', query: 'touch' });
  assert.equal(catalogFetches.length, beforeTouch);

  // Insert col_32 -> evicts LRU col_1 (NOT recently touched col_0!)
  await client.catalogs(undefined, 'col_32');
  assert.equal(catalogFetches.length, 33);

  // Verify col_0 is STILL cached (0 extra /v1/catalogs) while col_1 was evicted (1 extra /v1/catalogs)
  const snapFor = (col: string) =>
    makeSnapshot({
      id: `cat-${col}`,
      title: col,
      searchCollection: col,
      datasets: [
        {
          alias: 'docs',
          id: `urn:test:${col}:docs`,
          props: [{ name: 'id' }, { name: 'title' }, { name: 'body' }],
          disclosed: ['id', 'title', 'body'],
          keyFields: ['id'],
        },
      ],
      searchSourceMap: { docs: { dataset: 'docs', keyFields: ['id'], directTextFields: ['body'] } },
    });

  const beforeCol0 = catalogFetches.length;
  await client.search({ query: 'cached' }, { snapshot: snapFor('col_0') });
  assert.equal(catalogFetches.length, beforeCol0, 'touched col_0 must remain cached');

  await client.search({ query: 'cached' }, { snapshot: snapFor('col_2') });
  assert.equal(catalogFetches.length, beforeCol0, 'col_2 must remain cached');

  await client.search({ query: 'evicted' }, { snapshot: snapFor('col_1') });
  assert.equal(catalogFetches.length, beforeCol0 + 1, 'evicted col_1 must trigger /v1/catalogs refetch');
  assert.equal(catalogFetches[catalogFetches.length - 1], 'col_1');
});

test('batch POST /v1/facets cuts subrequests to 1 and falls back to single-field loop on 400', async () => {
  const { frSnap } = buildThreeCatalogFixtures();
  const cv = '4'.repeat(64);
  let rejectBatchWith400 = false;
  let returnMalformed200 = false;
  const facetWires: any[] = [];

  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        assert.equal(url.searchParams.get('collection'), 'federal_register');
        return Response.json(makeMeta('federal_register', cv, {
          filterFields: [
            { name: 'agency_code', column: 'agency_code', requiresPrefix: false },
            { name: 'cited_reference', column: 'cited_reference', requiresPrefix: false },
          ],
          preparedFields: { title: 'title', url: 'source_url', text: ['body_text'] },
          facetLabels: { agency_code: { EPA: 'Environmental Protection Agency' } },
        }));
      }
      if (url.pathname === '/v1/facets') {
        const wire = JSON.parse(String(init?.body ?? '{}'));
        facetWires.push(wire);
        if (Array.isArray(wire.fields)) {
          if (returnMalformed200) {
            return Response.json({ collection: wire.collection, configVersion: cv, malformed: true }, { status: 200 });
          }
          if (rejectBatchWith400) {
            return Response.json({ error: 'field is required' }, { status: 400 });
          }
          return Response.json({
            collection: wire.collection,
            configVersion: cv,
            facets: {
              agency_code: { values: [{ value: 'EPA', count: 12 }], missingCount: 1, hasMore: false, after: null },
              cited_reference: { values: [{ value: 'usc_section:42:1395', count: 5 }], missingCount: 0, hasMore: false, after: null },
              unadmitted_extra: { values: [{ value: 'LEAK', count: 99 }], missingCount: 0 },
            },
          });
        }
        return Response.json({
          collection: wire.collection,
          field: wire.field,
          configVersion: cv,
          values: wire.field === 'agency_code' ? [{ value: 'EPA', count: 12 }] : [{ value: 'usc_section:42:1395', count: 5 }],
          missingCount: wire.field === 'agency_code' ? 1 : 0,
          hasMore: false,
          after: null,
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  // 1) Happy path: single batch POST /v1/facets with collection + fields array
  const batchRes = (await client.facets({ query: 'clean air' }, { snapshot: frSnap })) as any;
  assert.equal(facetWires.length, 1);
  assert.equal(facetWires[0].collection, 'federal_register');
  assert.deepEqual(facetWires[0].fields, ['agency_code', 'cited_reference']);
  assert.deepEqual(batchRes.facets.agency_code, [{ value: 'EPA', count: 12 }]);
  assert.equal(batchRes.missingCounts.agency_code, 1);
  assert.equal(batchRes.facets.unadmitted_extra, undefined);
  assert.deepEqual(batchRes.facetLabels.agency_code, { EPA: 'Environmental Protection Agency' });

  // 2) Malformed 200 without `facets` object throws 502 search_error (never amplifies to single-field loop!)
  facetWires.length = 0;
  returnMalformed200 = true;
  await assert.rejects(
    () => client.facets({ query: 'clean air' }, { snapshot: frSnap }),
    (err: any) => err instanceof SearchServiceError && err.code === 'search_error' && err.status === 502,
  );
  assert.equal(facetWires.length, 1);
  returnMalformed200 = false;

  // 3) Fallback path: legacy server returns 400 on fields -> automatic single-field loop with collection
  facetWires.length = 0;
  rejectBatchWith400 = true;
  const fallbackRes = (await client.facets({ query: 'clean air' }, { snapshot: frSnap })) as any;
  assert.equal(facetWires.length, 3); // 1 rejected batch + 2 single-field retries
  assert.deepEqual(facetWires[0].fields, ['agency_code', 'cited_reference']);
  assert.equal(facetWires[1].collection, 'federal_register');
  assert.equal(facetWires[1].field, 'agency_code');
  assert.equal(facetWires[2].collection, 'federal_register');
  assert.equal(facetWires[2].field, 'cited_reference');
  assert.deepEqual(fallbackRes.facets.agency_code, [{ value: 'EPA', count: 12 }]);
});

test('searchAll fuses CT + FR + SpicyEntities in ONE POST /v1/search with fail-closed disclosure, selective 409 refresh, and record routing', async () => {
  const { ctSnap, frSnap, seSnap } = buildThreeCatalogFixtures();
  const cvCt = 'a'.repeat(64);
  const cvFrV1 = 'b'.repeat(64);
  const cvFrV2 = 'e'.repeat(64);
  const cvSe = 'c'.repeat(64);
  let frRev = cvFrV1;
  let triggerStaleFrOnce = true;

  const catalogRequests: string[] = [];
  const searchPayloads: any[] = [];
  const recordUrls: string[] = [];

  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        const col = url.searchParams.get('collection') ?? '__default__';
        catalogRequests.push(col);
        if (col === 'ct') {
          return Response.json(makeMeta('ct', cvCt, {
            filterFields: [
              { name: 'cited_reference', column: 'cited_reference' },
              { name: 'committee', column: 'committee' },
            ],
            citedReferenceCoverage: ['usc_section:*', 'cfr_section:*'],
            citationRoles: ['defining', 'value', 'amending', 'guard'],
            preparedFields: { title: 'title', text: ['body'] },
          }));
        }
        if (col === 'federal_register') {
          return Response.json(makeMeta('federal_register', frRev, {
            filterFields: [
              { name: 'cited_reference', column: 'cited_reference' },
              { name: 'agency_code', column: 'agency_code' },
            ],
            dateFields: [{ name: 'publication_date', column: 'publication_date' }],
            citedReferenceCoverage: ['usc_section:*', 'cfr_section:*'],
            citationRoles: ['defining', 'value', 'amending', 'guard'],
            preparedFields: { title: 'title', url: 'source_url', text: ['body_text'], date_default: 'publication_date' },
          }));
        }
        if (col === 'spicy_entities') {
          return Response.json(makeMeta('spicy_entities', cvSe, {
            filterFields: [],
            dateFields: [],
            preparedFields: { title: 'title', text: ['canonical_name', 'label', 'ein_private'] },
          }));
        }
      }
      if (url.pathname === '/v1/search') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        searchPayloads.push(body);
        if (Array.isArray(body.collections) && triggerStaleFrOnce) {
          triggerStaleFrOnce = false;
          frRev = cvFrV2;
          return Response.json(
            { error: 'Search settings changed', code: 'configuration_changed', staleCollections: ['federal_register'] },
            { status: 409 },
          );
        }
        return Response.json({
          collections: body.collections,
          skippedCollections: [],
          fusion: { method: 'rrf', k: 60, branchLimit: 100 },
          request: body,
          configVersion: 'f'.repeat(64),
          configVersions: body.configVersions,
          hasMore: false,
          pageLimitReached: false,
          results: [
            {
              collection: 'ct',
              id: 'archive-documents:doc-1',
              source_id: 'archive-documents',
              member_key: 'doc-1',
              title: 'Clean Air Oversight Hearing',
              score: '14.2',
              rrf_score: '0.016393',
              branch_rank: 1,
              citation_rank: 0,
              citation_tier: 'defining',
              snippet: { text: 'Clean air compliance testimony', field: 'body', source_column: 'body', spans: [[0, 9]] },
              facets: { committee: ['hsif00'], secret_tag: ['DO_NOT_LEAK'] },
            },
            {
              collection: 'federal_register',
              id: 'federal_register_bodies:2026-00100@2026-04-01',
              source_id: 'federal_register_bodies',
              member_key: '2026-00100@2026-04-01',
              title: 'Final Rule on Emissions',
              source_url: 'https://www.federalregister.gov/d/2026-00100',
              publication_date: '2026-04-01',
              score: '11.4',
              rrf_score: '0.016129',
              branch_rank: 1,
              citation_rank: 2,
              citation_tier: 'amending',
              snippet: { text: 'compliance rule body', field: 'body_text', source_column: 'body_text', spans: [[0, 10]] },
            },
            {
              collection: 'spicy_entities',
              id: 'organizations:org:epa',
              source_id: 'organizations',
              member_key: 'org:epa',
              title: 'Environmental Protection Agency',
              score: '9.8',
              rrf_score: '0.015873',
              branch_rank: 1,
              // citation_rank/tier MUST be stripped on spicy_entities because cited_reference is not disclosed there
              citation_rank: 0,
              citation_tier: 'defining',
              snippet: { text: 'Environmental Protection Agency', field: 'canonical_name', source_column: 'canonical_name', spans: [[0, 13]] },
            },
            {
              // Unmapped source inside an admitted collection MUST be dropped fail-closed!
              collection: 'spicy_entities',
              id: 'unmapped_secret_table:row-9',
              source_id: 'unmapped_secret_table',
              member_key: 'row-9',
              title: 'SHOULD BE DROPPED',
            },
            {
              // Foreign collection MUST be dropped fail-closed!
              collection: 'internal_admin',
              id: 'archive-documents:doc-99',
              source_id: 'archive-documents',
              member_key: 'doc-99',
              title: 'SHOULD BE DROPPED',
            },
          ],
        });
      }
      if (url.pathname === '/v1/record') {
        recordUrls.push(`${url.pathname}${url.search}`);
        const col = url.searchParams.get('collection');
        const id = url.searchParams.get('id');
        if (col === 'spicy_entities' && id === 'organizations:org:epa') {
          return Response.json({
            configVersion: cvSe,
            id,
            source_id: 'organizations',
            member_key: 'org:epa',
            record: {
              org_id: 'org:epa',
              canonical_name: 'Environmental Protection Agency',
              ein_private: '99-9999999',
            },
          });
        }
        if (col === 'federal_register' && id === 'federal_register_bodies:2026-00100@2026-04-01') {
          return Response.json({
            configVersion: frRev,
            id,
            source_id: 'federal_register_bodies',
            member_key: '2026-00100@2026-04-01',
            source_url: 'https://www.federalregister.gov/d/2026-00100',
            record: {
              document_number: '2026-00100',
              publication_date: '2026-04-01',
              body_url: 'https://www.federalregister.gov/d/2026-00100',
              secret_memo: 'HIDDEN',
            },
          });
        }
        return Response.json({ error: 'not found' }, { status: 404 });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  const res = (await client.searchAll(
    { query: 'clean air', limit: 25, page: 1 },
    { snapshots: [ctSnap, frSnap, seSnap], explicitCatalogIds: false },
  )) as any;

  // Verify selective 409 refresh: initial fetch of all 3, then ONLY federal_register refetched on 409!
  assert.deepEqual(catalogRequests.sort(), ['ct', 'federal_register', 'federal_register', 'spicy_entities']);
  assert.equal(searchPayloads.length, 2);
  const finalWire = searchPayloads[1];
  assert.deepEqual(finalWire.collections, ['ct', 'federal_register', 'spicy_entities']);
  assert.deepEqual(finalWire.configVersions, { ct: cvCt, federal_register: cvFrV2, spicy_entities: cvSe });
  assert.equal(finalWire.collection_scopes.ct.source_id, 'archive-documents');
  assert.equal(finalWire.collection_scopes.federal_register.source_id, 'federal_register_bodies');
  // Multi-source spicy_entities omits single source_id and enforces strict fail-closed intersection:
  // `title` is explicitly authorized on all 3 sources via snippetSourceFields, while source-specific
  // or withheld columns (`canonical_name`, `label`, `ein_private`) are excluded from collection text scope!
  assert.equal(finalWire.collection_scopes.spicy_entities.source_id, undefined);
  assert.deepEqual(finalWire.collection_scopes.spicy_entities.search_fields, {
    text: [],
    include_title: true,
    include_identifiers: false,
  });

  // Verify fail-closed hit sanitization: 5 raw hits -> 3 admitted hits (2 unmapped/foreign dropped)
  assert.equal(res.status, 'succeeded');
  assert.equal(res.mode, 'cross_catalog');
  assert.deepEqual(res.catalogIds, ['congressional-tech', 'spicy-regs', 'spicyentities']);
  assert.equal(res.results.length, 3);

  const [ctHit, frHit, seHit] = res.results;
  assert.equal(ctHit.collection, 'ct');
  assert.equal(ctHit.rrf_score, '0.016393');
  assert.equal(ctHit.branch_rank, 1);
  assert.equal(ctHit.citation_rank, 0);
  assert.equal(ctHit.citation_tier, 'defining');
  assert.deepEqual(ctHit.facets, { committee: ['hsif00'] });
  assert.equal(ctHit.locator.catalogId, 'congressional-tech');
  assert.equal(ctHit.locator.catalogTitle, 'Congressional Tech');

  assert.equal(frHit.collection, 'federal_register');
  assert.equal(frHit.source_url, 'https://www.federalregister.gov/d/2026-00100');
  assert.deepEqual(frHit.locator.primaryKey, { document_number: '2026-00100', publication_date: '2026-04-01' });

  assert.equal(seHit.collection, 'spicy_entities');
  assert.equal(seHit.rrf_score, '0.015873');
  assert.equal(seHit.citation_rank, undefined);
  assert.equal(seHit.citation_tier, undefined);
  assert.equal(seHit.locator.catalogId, 'spicyentities');
  assert.equal(seHit.locator.catalogTitle, 'SpicyEntities');
  assert.deepEqual(seHit.locator.primaryKey, { org_id: 'org:epa' });

  // Reverse-citation cross-catalog search auto-skips spicyentities when catalogIds === 'all',
  // and refuses 400 when spicyentities is explicitly requested!
  const citRes = (await client.searchAll(
    {
      query: '',
      filters: { cited_reference: ['usc_section:42:1395'] },
      citation_roles: ['defining', 'amending'],
    },
    { snapshots: [ctSnap, frSnap, seSnap], explicitCatalogIds: false },
  )) as any;
  assert.deepEqual(citRes.catalogIds, ['congressional-tech', 'spicy-regs']);
  assert.deepEqual(citRes.skippedCatalogs, [
    { catalogId: 'spicyentities', collection: 'spicy_entities', reason: 'cited_reference_not_covered' },
  ]);
  assert.deepEqual(searchPayloads[2].citation_roles, ['defining', 'amending']);

  await assert.rejects(
    () =>
      client.searchAll(
        {
          query: '',
          filters: { cited_reference: ['usc_section:42:1395'] },
          citation_roles: ['defining'],
        },
        { snapshots: [ctSnap, seSnap], explicitCatalogIds: true },
      ),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );

  // GET /v1/record routes to exact collection and redacts withheld columns per catalog
  const seRec = (await client.record('organizations:org:epa', { snapshot: seSnap })) as any;
  assert.ok(recordUrls[0]!.includes('collection=spicy_entities'));
  assert.equal(seRec.record.canonical_name, 'Environmental Protection Agency');
  assert.equal(seRec.record.ein_private, undefined);

  const frRec = (await client.record('federal_register_bodies:2026-00100@2026-04-01', { snapshot: frSnap })) as any;
  assert.ok(recordUrls[1]!.includes('collection=federal_register'));
  assert.equal(frRec.record.body_url, 'https://www.federalregister.gov/d/2026-00100');
  assert.equal(frRec.record.secret_memo, undefined);
});

test('filters_all and citation_roles fail closed on withheld columns, and sanitizeSearchRecord preserves sourceUrlField', async () => {
  const { ctSnap, seSnap } = buildThreeCatalogFixtures();
  const cv = '9'.repeat(64);
  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async () =>
      Response.json(makeMeta('spicy_entities', cv, {
        filterFields: [{ name: 'cited_reference', column: 'ein_private' }],
        preparedFields: { title: 'canonical_name', text: ['canonical_name'] },
      })),
  });

  // Withheld backing column on filters_all -> 400 BEFORE calling /v1/search
  await assert.rejects(
    () =>
      client.search(
        { dataset: 'organizations', filters_all: { cited_reference: ['usc_section:42:1395'] } },
        { snapshot: seSnap },
      ),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );

  // filters_all.source_id is always rejected
  await assert.rejects(
    () => client.search({ dataset: 'organizations', filters_all: { source_id: ['organizations'] } }, { snapshot: seSnap }),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );

  // citation_roles requires disclosed cited_reference
  await assert.rejects(
    () => client.search({ dataset: 'organizations', citation_roles: ['defining'] }, { snapshot: seSnap }),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );

  // Invalid citation_roles value and explicit null values rejected
  await assert.rejects(
    () => client.search({ citation_roles: ['bogus'] }, { snapshot: ctSnap }),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );
  await assert.rejects(
    () => client.search({ filters_all: null as any }, { snapshot: ctSnap }),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );
  await assert.rejects(
    () => client.search({ citation_roles: null as any }, { snapshot: ctSnap }),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );

  // Direct sanitizeSearchHit & sanitizeSearchRecord checks (including Wave 1C sourceUrlField!)
  const meta = validateCatalogMetadata(200, makeMeta('federal_register', cv, {
    filterFields: [{ name: 'cited_reference', column: 'cited_reference' }],
    preparedFields: { title: 'title', url: 'source_url', text: ['body_text'] },
  }));
  const rawHit = {
    collection: 'federal_register',
    source_id: 'federal_register_bodies',
    score: '8.1',
    rrf_score: '0.0161',
    branch_rank: 2,
    citation_rank: 0,
    citation_tier: 'defining',
  };
  // Without scoreVerified: rrf_score, branch_rank, citation_rank, citation_tier withheld
  const unverified = sanitizeSearchHit(rawHit, new Set(['cited_reference']), undefined, true, undefined, meta, false);
  assert.equal(unverified.collection, 'federal_register');
  assert.equal(unverified.rrf_score, undefined);
  assert.equal(unverified.citation_rank, undefined);

  // With scoreVerified but WITHOUT cited_reference disclosed: rrf_score kept, citation_rank stripped
  const noCit = sanitizeSearchHit(rawHit, new Set(['title']), undefined, true, undefined, meta, true);
  assert.equal(noCit.rrf_score, '0.0161');
  assert.equal(noCit.branch_rank, 2);
  assert.equal(noCit.citation_rank, undefined);
  assert.equal(noCit.citation_tier, undefined);

  // With scoreVerified AND cited_reference disclosed: citation_rank & citation_tier preserved
  const verified = sanitizeSearchHit(rawHit, new Set(['cited_reference']), undefined, true, undefined, meta, true);
  assert.equal(verified.citation_rank, 0);
  assert.equal(verified.citation_tier, 'defining');

  // Wave 1C sourceUrlField preserved in sanitizeSearchRecord
  const recWithheldUrl = sanitizeSearchRecord(
    { id: 'fr:1', source_id: 'fr', source_url: 'https://example.org/doc', record: { source_url: 'https://example.org/doc', title: 'T' } },
    'fr',
    '1',
    new Set(['source_url', 'title']),
    [[{ field: 'source_url' }], [{ field: 'title' }]],
    { dataset: 'fr', sourceUrlField: 'body_url' },
    true,
    [],
    undefined,
    meta,
  ) as any;
  assert.equal(recWithheldUrl.source_url, undefined);
  assert.equal(recWithheldUrl.record.source_url, undefined);
  assert.equal(recWithheldUrl.record.title, 'T');
});

test('/api/search (GET & POST) and Edge MCP catalog_search support catalogIds="all", explicit list, filters_all, and citation_roles', async () => {
  const { ctSnap, frSnap, seSnap } = buildThreeCatalogFixtures();
  const byId = new Map<string, CatalogSnapshot>([
    [ctSnap.id, ctSnap],
    [frSnap.id, frSnap],
    [seSnap.id, seSnap],
  ]);
  const cvByCol: Record<string, string> = {
    ct: '1'.repeat(64),
    federal_register: '2'.repeat(64),
    spicy_entities: '3'.repeat(64),
  };
  let lastWire: any;
  const searchEngine = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        const col = url.searchParams.get('collection') ?? 'ct';
        return Response.json(makeMeta(col, cvByCol[col]!, {
          filterFields: col === 'spicy_entities' ? [] : [{ name: 'cited_reference', column: 'cited_reference' }],
          preparedFields:
            col === 'spicy_entities'
              ? { title: 'title', text: ['canonical_name', 'label'] }
              : col === 'federal_register'
                ? { title: 'title', url: 'source_url', text: ['body_text'] }
                : { title: 'title', text: ['body'] },
        }));
      }
      if (url.pathname === '/v1/search') {
        lastWire = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({
          collections: lastWire.collections,
          skippedCollections: [],
          fusion: { method: 'rrf', k: 60, branchLimit: 100 },
          request: lastWire,
          configVersion: 'a'.repeat(64),
          configVersions: lastWire.configVersions,
          hasMore: false,
          results: [
            {
              collection: 'spicy_entities',
              id: 'organizations:org:1',
              source_id: 'organizations',
              member_key: 'org:1',
              title: 'Clean Grid Org',
              rrf_score: '0.0163',
              branch_rank: 1,
            },
          ],
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  const mockCatalogService = {
    async list() {
      return {
        catalogs: [...byId.values()].map((s) => ({
          id: s.id,
          catalogId: s.catalog.id,
          title: s.title,
          description: s.description,
          mode: 'application' as const,
          exampleData: undefined,
          audience: s.audience,
          admission: 'admitted' as const,
          capabilities: s.capabilities,
        })),
        unavailable: [],
      };
    },
    async snapshot(id: string) {
      const found = byId.get(id);
      if (!found) throw Object.assign(new Error(`Unknown catalog ${id}`), { code: 'unknown_catalog', status: 404 });
      return found;
    },
    async companion() { return new Uint8Array(); },
    async read() { return {}; },
    async query() { return {}; },
    async sql() { return {}; },
    async evidence() { return {}; },
    async impact() { return {}; },
  };

  const container = createPlatformContainer({
    provider: 'node-local',
    catalogService: mockCatalogService,
    searchEngine,
  });

  setTestPlatformContainer(container);
  try {
    // POST /api/search with catalogIds: "all"
    const postRes = await searchPost({
      request: new Request('https://viewer.example.org/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogIds: 'all', query: 'clean grid' }),
      }),
      locals: {},
    } as any);
    assert.equal(postRes.status, 200);
    const postBody = await postRes.json();
    assert.equal(postBody.mode, 'cross_catalog');
    assert.deepEqual(postBody.catalogIds, ['congressional-tech', 'spicy-regs', 'spicyentities']);
    assert.equal(postBody.results[0].locator.catalogId, 'spicyentities');

    // GET /api/search?catalogIds=congressional-tech,spicyentities&q=grid
    const getRes = await searchGet({
      url: new URL('https://viewer.example.org/api/search?catalogIds=congressional-tech,spicyentities&q=grid'),
      request: new Request('https://viewer.example.org/api/search?catalogIds=congressional-tech,spicyentities&q=grid'),
      locals: {},
    } as any);
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.deepEqual(getBody.catalogIds, ['congressional-tech', 'spicyentities']);

    // Supplying BOTH catalogId and catalogIds fails 400
    const bothRes = await searchPost({
      request: new Request('https://viewer.example.org/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogId: 'congressional-tech', catalogIds: 'all', query: 'grid' }),
      }),
      locals: {},
    } as any);
    assert.equal(bothRes.status, 400);

    // Edge MCP catalog_search accepts catalogIds: "all" + filters_all + citation_roles
    const mcpAll = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'catalog_search',
          arguments: {
            catalogIds: 'all',
            query: 'grid',
            filters_all: { cited_reference: ['usc_section:42:1395'] },
            citation_roles: ['defining', 'guard'],
          },
        },
      },
      { access: mockCatalogService as any, store: mockCatalogService, searchEngine },
    )) as any;
    assert.equal(mcpAll.result.structuredContent.mode, 'cross_catalog');
    assert.deepEqual(mcpAll.result.structuredContent.catalogIds, ['congressional-tech', 'spicy-regs']);
    assert.deepEqual(lastWire.filters_all, { cited_reference: ['usc_section:42:1395'] });
    assert.deepEqual(lastWire.citation_roles, ['defining', 'guard']);

    // Edge MCP catalog_search rejects supplying both catalogId and catalogIds
    const mcpBoth = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'catalog_search',
          arguments: { catalogId: 'congressional-tech', catalogIds: 'all', query: 'grid' },
        },
      },
      { access: mockCatalogService as any, store: mockCatalogService, searchEngine },
    )) as any;
    assert.equal(mcpBoth.error.data.viewerCode, 'invalid_search_request');
    assert.equal(mcpBoth.error.data.status, 400);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('searchAll handles server-side skippedCollections omitted from configVersions and drops leaked hits fail-closed', async () => {
  const { ctSnap, frSnap, seSnap } = buildThreeCatalogFixtures();
  const cvByCol: Record<string, string> = {
    ct: '1'.repeat(64),
    federal_register: '2'.repeat(64),
    spicy_entities: '3'.repeat(64),
  };
  let searchCalls = 0;
  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        const col = url.searchParams.get('collection') ?? 'ct';
        return Response.json(
          makeMeta(col, cvByCol[col]!, {
            preparedFields:
              col === 'spicy_entities'
                ? { title: 'title', text: ['canonical_name', 'label'] }
                : col === 'federal_register'
                  ? { title: 'title', url: 'source_url', text: ['body_text'] }
                  : { title: 'title', text: ['body'] },
          }),
        );
      }
      if (url.pathname === '/v1/search') {
        searchCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({
          collections: ['ct', 'federal_register'],
          skippedCollections: [{ collection: 'spicy_entities', reason: 'no_searchable_text' }],
          fusion: { method: 'rrf', k: 60, branchLimit: 100 },
          request: body,
          configVersion: 'f'.repeat(64),
          // Server omits skipped collection from configVersions — must NOT cause a spurious 409 loop
          configVersions: { ct: cvByCol.ct, federal_register: cvByCol.federal_register },
          hasMore: false,
          results: [
            {
              collection: 'ct',
              id: 'archive-documents:6162',
              source_id: 'archive-documents',
              member_key: '6162',
              title: 'Admitted CT Hit',
              rrf_score: '0.0163',
              branch_rank: 1,
            },
            // Buggy/malicious server leaks a hit from a skipped collection -> MUST be dropped fail-closed
            {
              collection: 'spicy_entities',
              id: 'organizations:org:leaked',
              source_id: 'organizations',
              member_key: 'org:leaked',
              title: 'Should Be Dropped',
              rrf_score: '0.0158',
              branch_rank: 1,
            },
          ],
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  const res = (await client.searchAll(
    { query: 'clean air', limit: 25, page: 1 },
    { snapshots: [ctSnap, frSnap, seSnap], explicitCatalogIds: false },
  )) as any;

  assert.equal(searchCalls, 1);
  assert.deepEqual(res.catalogIds, ['congressional-tech', 'spicy-regs']);
  assert.deepEqual(res.skippedCatalogs, [
    { catalogId: 'spicyentities', collection: 'spicy_entities', reason: 'no_searchable_text' },
  ]);
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].collection, 'ct');
  assert.equal(res.results[0].locator.catalogId, 'congressional-tech');
});

test('P0 adversarial: multi-source federation enforces strict fail-closed intersection on catalog_output-pruned schemas and single-source allowSnippetFields', () => {
  // Realistic catalog_output.py-pruned public catalog:
  // Source A discloses col_x and filter_col; Source B withheld col_x and filter_col so
  // catalog_output.py stripped them from datasetDefinitions.source_b.properties AND emitted NO withheldColumns!
  const prunedSnap = makeSnapshot({
    id: 'multi-pruned',
    title: 'Pruned Multi-Source',
    searchCollection: 'multi_col',
    datasets: [
      {
        alias: 'source_a',
        id: 'urn:test:ds:a',
        props: [
          { name: 'id' },
          { name: 'col_x' },
          { name: 'filter_col' },
          { name: 'pub_date' },
          { name: 'identifiers', logicalType: 'array' },
        ],
        disclosed: ['id', 'col_x', 'filter_col', 'pub_date', 'identifiers'],
        keyFields: ['id'],
      },
      {
        alias: 'source_b',
        id: 'urn:test:ds:b',
        // Withheld columns col_x, filter_col, pub_date were stripped by catalog_output.py!
        props: [{ name: 'id' }, { name: 'public_label' }, { name: 'identifiers', logicalType: 'array' }],
        disclosed: ['id', 'public_label', 'identifiers'],
        keyFields: ['id'],
      },
    ],
    searchSourceMap: {
      src_a: {
        dataset: 'source_a',
        keyFields: ['id'],
        directTextFields: ['col_x'],
        // Also test synthesized allowSnippetFields on Source A ONLY
        allowSnippetFields: ['body'],
      },
      src_b: {
        dataset: 'source_b',
        keyFields: ['id'],
        directTextFields: ['public_label'],
      },
    },
  });

  const meta = validateCatalogMetadata(200, makeMeta('multi_col', '7'.repeat(64), {
    filterFields: [{ name: 'filter_col', column: 'filter_col' }],
    dateFields: [{ name: 'pub_date', column: 'pub_date' }],
    preparedFields: {
      title: 'title',
      text: ['col_x', 'body'],
      identifiers: 'identifiers',
      date_default: 'pub_date',
    },
  }));

  // Neither col_x (pruned from Source B), nor body (allowSnippetFields on Source A only), nor title is
  // disclosed across both sources; even though identifiers ('id') IS disclosed on both, text query MUST
  // be rejected fail-closed as no_searchable_text (matching spicyengine text_columns = [title, *text])!
  const textEval = evaluateCatalogForFederation(
    prunedSnap,
    'public',
    { query: 'secret probe' },
    meta,
    'multi_col',
  );
  assert.equal(textEval.eligible, false);
  if (!textEval.eligible) {
    assert.equal(textEval.reason, 'no_searchable_text');
  }

  // Empty query (pure metadata check): search_fields MUST exclude col_x AND body AND title fail-closed!
  const emptyEval = evaluateCatalogForFederation(prunedSnap, 'public', { query: '' }, meta, 'multi_col');
  assert.equal(emptyEval.eligible, true);
  if (emptyEval.eligible) {
    assert.deepEqual(emptyEval.scope.search_fields, {
      text: [],
      include_title: false,
      include_identifiers: true,
    });
  }

  // Filter on filter_col (pruned from Source B) MUST fail closed!
  const filterEval = evaluateCatalogForFederation(
    prunedSnap,
    'public',
    { query: '', filters: { filter_col: ['v'] } },
    meta,
    'multi_col',
  );
  assert.equal(filterEval.eligible, false);
  if (!filterEval.eligible) {
    assert.equal(filterEval.reason, 'unsupported_filter');
  }

  // Date predicate on pub_date (pruned from Source B) MUST fail closed!
  const dateEval = evaluateCatalogForFederation(
    prunedSnap,
    'public',
    { query: '', date_from: '2025-01-01' },
    meta,
    'multi_col',
  );
  assert.equal(dateEval.eligible, false);
  if (!dateEval.eligible) {
    assert.equal(dateEval.reason, 'unsupported_date_field');
  }
});

test('P1 cold-fetch clearCatalogMeta race: failed cold catalogs() does not evict a concurrently cached entry', async () => {
  const cv = 'd'.repeat(64);
  let releaseSlowFail!: () => void;
  const slowGate = new Promise<void>((r) => {
    releaseSlowFail = r;
  });
  let callIndex = 0;
  let catalogRequests = 0;

  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        catalogRequests += 1;
        const idx = callIndex++;
        if (idx === 0) {
          // Request A starts on a cold cache and fails AFTER Request B populates cache
          await slowGate;
          return new Response('upstream failure', { status: 503 });
        }
        return Response.json(makeMeta('ct', cv));
      }
      if (url.pathname === '/v1/search') {
        const wire = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({ collection: 'ct', configVersion: cv, request: wire, results: [], hasMore: false });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  const { ctSnap } = buildThreeCatalogFixtures();
  const coldFailPromise = client.catalogs(undefined, 'ct');
  const concurrentOk = await client.catalogs(undefined, 'ct');
  assert.equal(concurrentOk.configVersion, cv);

  releaseSlowFail();
  await assert.rejects(
    () => coldFailPromise,
    (err: any) => err instanceof SearchServiceError && err.code === 'search_unavailable',
  );

  // Subsequent search MUST hit the entry cached by Request B with ZERO extra /v1/catalogs calls!
  const countBeforeSearch = catalogRequests;
  await client.search({ query: 'cached' }, { snapshot: ctSnap });
  assert.equal(catalogRequests, countBeforeSearch);
});

test('P1 searchAll resolves "default" to canonical meta.collection and evicts/refreshes ALL raw keys sharing one collection on 409', async () => {
  const cvV1 = '1'.repeat(64);
  const cvV2 = '2'.repeat(64);
  let activeRev = cvV1;
  let trigger409Once = true;
  const catalogFetchPaths: string[] = [];
  const searchWires: any[] = [];

  // Catalog A omits searchCollection (cache key __default__ -> meta.collection 'ct'),
  // Catalog B explicitly sets searchCollection: 'ct' (cache key 'ct'),
  // Catalog C sets searchCollection: 'default' (cache key 'default' -> resolves to canonical 'ct').
  const makeCtSlice = (id: string, sourceId: string, searchCollection?: string) =>
    makeSnapshot({
      id,
      title: id,
      searchCollection,
      datasets: [
        {
          alias: 'docs',
          id: `urn:test:${id}:docs`,
          props: [{ name: 'id' }, { name: 'title' }, { name: 'body' }],
          disclosed: ['id', 'title', 'body'],
          keyFields: ['id'],
        },
      ],
      searchSourceMap: { [sourceId]: { dataset: 'docs', keyFields: ['id'], directTextFields: ['body'] } },
    });

  const snapImplicit = makeCtSlice('cat-implicit', 'src_a', undefined);
  const snapExplicit = makeCtSlice('cat-explicit', 'src_b', 'ct');
  const snapDefaultAlias = makeCtSlice('cat-default-alias', 'src_c', 'default');

  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        catalogFetchPaths.push(`${url.pathname}${url.search}`);
        return Response.json(makeMeta('ct', activeRev, { preparedFields: { title: 'title', text: ['body'] } }));
      }
      if (url.pathname === '/v1/search') {
        const wire = JSON.parse(String(init?.body ?? '{}'));
        searchWires.push(wire);
        if (trigger409Once) {
          trigger409Once = false;
          activeRev = cvV2;
          return Response.json(
            { error: 'changed', code: 'configuration_changed', staleCollections: ['ct'] },
            { status: 409 },
          );
        }
        if (!Array.isArray(wire.collections)) {
          return Response.json({
            collection: wire.collection ?? 'ct',
            configVersion: wire.configVersion ?? activeRev,
            request: wire,
            hasMore: false,
            results: [],
          });
        }
        return Response.json({
          collections: wire.collections,
          skippedCollections: [],
          fusion: { method: 'rrf', k: 60, branchLimit: 100 },
          request: wire,
          configVersion: 'f'.repeat(64),
          configVersions: wire.configVersions,
          hasMore: false,
          results: [
            {
              collection: 'ct',
              id: 'src_c:row1',
              source_id: 'src_c',
              member_key: 'row1',
              title: 'Canonical Default Hit',
              rrf_score: '0.0163',
              branch_rank: 1,
            },
          ],
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  const res = (await client.searchAll(
    { query: 'oversight' },
    { snapshots: [snapImplicit, snapExplicit, snapDefaultAlias], explicitCatalogIds: true },
  )) as any;

  assert.equal(searchWires.length, 2);
  // Canonical collection name 'ct' used (never 'default')
  assert.deepEqual(searchWires[0].collections, ['ct']);
  assert.deepEqual(searchWires[0].configVersions, { ct: cvV1 });
  assert.deepEqual(searchWires[1].configVersions, { ct: cvV2 });
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].locator.catalogId, 'cat-default-alias');

  // Verify ALL THREE raw keys ('/v1/catalogs', '?collection=ct', '?collection=default') were fetched initially
  // AND ALL THREE were evicted & refreshed on the 409 for canonical 'ct'!
  const initialThree = catalogFetchPaths.slice(0, 3).sort();
  const refreshThree = catalogFetchPaths.slice(3).sort();
  assert.deepEqual(initialThree, ['/v1/catalogs', '/v1/catalogs?collection=ct', '/v1/catalogs?collection=default']);
  assert.deepEqual(refreshThree, ['/v1/catalogs', '/v1/catalogs?collection=ct', '/v1/catalogs?collection=default']);

  // Confirm subsequent single-catalog searches on each raw key now hold fresh cvV2 (0 extra /v1/catalogs!)
  const beforeFollowups = catalogFetchPaths.length;
  await client.search({ query: 'check' }, { snapshot: snapImplicit });
  await client.search({ query: 'check' }, { snapshot: snapExplicit });
  assert.equal(catalogFetchPaths.length, beforeFollowups);
  assert.equal(searchWires[2].configVersion, cvV2);
  assert.equal(searchWires[3].configVersion, cvV2);
});

test('P2 /api/search and Edge MCP filter non-searchable catalogs BEFORE slicing to 16 in catalogIds="all"', async () => {
  const { ctSnap } = buildThreeCatalogFixtures();
  const cvCt = 'a'.repeat(64);
  const snapshotCalls: string[] = [];

  const nonSearchableEntries = Array.from({ length: 16 }, (_, i) => ({
    id: `non-searchable-${i}`,
    catalogId: `urn:test:ns:${i}`,
    title: `Non-searchable ${i}`,
    description: '',
    mode: 'application' as const,
    exampleData: undefined,
    audience: 'public' as const,
    admission: 'admitted' as const,
    capabilities: { search: false },
  }));
  const ctEntry = {
    id: ctSnap.id,
    catalogId: ctSnap.catalog.id,
    title: ctSnap.title,
    description: ctSnap.description,
    mode: 'application' as const,
    exampleData: undefined,
    audience: ctSnap.audience,
    admission: 'admitted' as const,
    capabilities: { search: true },
  };

  const searchEngine = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        return Response.json(makeMeta('ct', cvCt, { preparedFields: { title: 'title', text: ['body'] } }));
      }
      const wire = JSON.parse(String(init?.body ?? '{}'));
      return Response.json({
        collections: wire.collections,
        skippedCollections: [],
        fusion: { method: 'rrf', k: 60, branchLimit: 100 },
        request: wire,
        configVersion: 'f'.repeat(64),
        configVersions: wire.configVersions,
        hasMore: false,
        results: [],
      });
    },
  });

  const mockCatalogService = {
    async list() {
      // Put 16 non-searchable catalogs BEFORE the 1 searchable catalog!
      return { catalogs: [...nonSearchableEntries, ctEntry], unavailable: [] };
    },
    async snapshot(id: string) {
      snapshotCalls.push(id);
      if (id === ctSnap.id) return ctSnap;
      throw Object.assign(new Error(`Should never load non-searchable catalog ${id}`), { status: 500 });
    },
    async companion() { return new Uint8Array(); },
    async read() { return {}; },
    async query() { return {}; },
    async sql() { return {}; },
    async evidence() { return {}; },
    async impact() { return {}; },
  };

  const container = createPlatformContainer({
    provider: 'node-local',
    catalogService: mockCatalogService,
    searchEngine,
  });
  setTestPlatformContainer(container);
  try {
    const httpRes = await searchPost({
      request: new Request('https://viewer.example.org/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogIds: 'all', query: 'hearing' }),
      }),
      locals: {},
    } as any);
    assert.equal(httpRes.status, 200);
    const httpBody = await httpRes.json();
    assert.deepEqual(httpBody.catalogIds, ['congressional-tech']);
    assert.equal(httpBody.skippedCatalogs.length, 16);
    assert.deepEqual(snapshotCalls, ['congressional-tech']);

    snapshotCalls.length = 0;
    const mcpRes = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'catalog_search', arguments: { catalogIds: 'all', query: 'hearing' } },
      },
      { access: mockCatalogService as any, store: mockCatalogService, searchEngine },
    )) as any;
    assert.deepEqual(mcpRes.result.structuredContent.catalogIds, ['congressional-tech']);
    assert.equal(mcpRes.result.structuredContent.skippedCatalogs.length, 16);
    assert.deepEqual(snapshotCalls, ['congressional-tech']);
  } finally {
    setTestPlatformContainer(undefined);
  }
});
