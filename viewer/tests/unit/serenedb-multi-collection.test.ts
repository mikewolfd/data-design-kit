import assert from 'node:assert/strict';
import test from 'node:test';
import type { CatalogSnapshot } from '../../src/domain/types';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { POST as facetsPost } from '../../src/pages/api/facets';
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
            request: wire.request,
            facets: {
              agency_code: { values: [{ value: 'EPA', count: 12 }], missingCount: 1, hasMore: false, after: null },
              cited_reference: { values: [{ value: 'usc_section:42:1395', count: 5 }], missingCount: 0, hasMore: false, after: null },
              unadmitted_extra: { values: [{ value: 'LEAK', count: 99 }], missingCount: 0 },
            },
          });
        }
        return Response.json({
          collection: wire.collection,
          request: wire.request,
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
            ...(body.collections.includes('spicy_entities')
              ? [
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
                ]
              : []),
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
  // ALL 3 collections (ct + federal_register + heterogeneous spicy_entities via search_fields.by_source)
  // share ONE single federated POST /v1/search (retried once after 409) — ZERO extra per-source subrequests!
  assert.equal(searchPayloads.length, 2);
  const finalWire = searchPayloads[1];
  assert.deepEqual(finalWire.collections, ['ct', 'federal_register', 'spicy_entities']);
  assert.deepEqual(finalWire.configVersions, { ct: cvCt, federal_register: cvFrV2, spicy_entities: cvSe });
  assert.equal(finalWire.collection_scopes.ct.source_id, 'archive-documents');
  assert.equal(finalWire.collection_scopes.ct.search_fields.include_cited_reference, true);
  assert.equal(finalWire.collection_scopes.federal_register.source_id, 'federal_register_bodies');
  assert.equal(finalWire.collection_scopes.federal_register.search_fields.include_cited_reference, true);
  assert.deepEqual(finalWire.collection_scopes.spicy_entities.search_fields, {
    by_source: {
      entity_labels: { text: ['label'], include_title: true, include_identifiers: false },
      organizations: { text: ['canonical_name'], include_title: true, include_identifiers: false },
      people: { text: ['canonical_name'], include_title: true, include_identifiers: false },
    },
  });

  // Verify fail-closed hit sanitization: unmapped/foreign hits dropped, 3 admitted hits fused via RRF
  assert.equal(res.status, 'succeeded');
  assert.equal(res.mode, 'cross_catalog');
  assert.deepEqual(res.catalogIds, ['congressional-tech', 'spicy-regs', 'spicyentities']);
  assert.equal(res.results.length, 3);

  const ctHit = res.results.find((h: any) => h.collection === 'ct');
  const frHit = res.results.find((h: any) => h.collection === 'federal_register');
  const seHit = res.results.find((h: any) => h.collection === 'spicy_entities');
  assert.ok(ctHit && frHit && seHit);
  assert.equal(ctHit.collection, 'ct');
  assert.equal(ctHit.citation_rank, 0);
  assert.equal(ctHit.citation_tier, 'defining');
  assert.deepEqual(ctHit.facets, { committee: ['hsif00'] });
  assert.equal(ctHit.locator.catalogId, 'congressional-tech');
  assert.equal(ctHit.locator.catalogTitle, 'Congressional Tech');

  assert.equal(frHit.collection, 'federal_register');
  assert.equal(frHit.source_url, 'https://www.federalregister.gov/d/2026-00100');
  assert.deepEqual(frHit.locator.primaryKey, { document_number: '2026-00100', publication_date: '2026-04-01' });

  assert.equal(seHit.collection, 'spicy_entities');
  assert.equal(seHit.citation_rank, undefined);
  assert.equal(seHit.citation_tier, undefined);
  assert.equal(seHit.locator.catalogId, 'spicyentities');
  assert.equal(seHit.locator.catalogTitle, 'SpicyEntities');
  assert.deepEqual(seHit.locator.primaryKey, { org_id: 'org:epa' });

  // Reverse-citation cross-catalog search auto-skips spicyentities when catalogIds === 'all',
  // and refuses 400 when spicyentities is explicitly requested!
  const beforeCitCount = searchPayloads.length;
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
  assert.deepEqual(searchPayloads[beforeCitCount].citation_roles, ['defining', 'amending']);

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
          results: Array.isArray(lastWire.collections) && lastWire.collections.includes('spicy_entities')
            ? [
                {
                  collection: 'spicy_entities',
                  id: 'organizations:org:1',
                  source_id: 'organizations',
                  member_key: 'org:1',
                  title: 'Clean Grid Org',
                  score: '9.5',
                },
              ]
            : [],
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
    assert.equal(mcpBoth.result.structuredContent.error.code, 'invalid_search_request');
    assert.equal(mcpBoth.result.structuredContent.error.status, 400);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('searchAll handles server-side skippedCollections omitted from configVersions and drops leaked hits fail-closed', async () => {
  const { ctSnap, frSnap } = buildThreeCatalogFixtures();
  // Use a homogeneous 3rd collection so all 3 ride on ONE federated POST /v1/search
  // and server-side skippedCollections + leaked-hit dropping are exercised directly.
  const thirdSnap = makeSnapshot({
    id: 'spicyentities',
    title: 'SpicyEntities',
    searchCollection: 'spicy_entities',
    datasets: [
      {
        alias: 'organizations',
        id: 'urn:se:ds:organizations',
        props: [{ name: 'org_id' }, { name: 'canonical_name' }],
        disclosed: ['org_id', 'canonical_name'],
        keyFields: ['org_id'],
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
    },
  });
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
                ? { title: 'title', text: ['canonical_name'] }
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
    { snapshots: [ctSnap, frSnap, thirdSnap], explicitCatalogIds: false },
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

test('P2 /api/search and Edge MCP filter non-searchable catalogs BEFORE slicing to 32 in catalogIds="all"', async () => {
  const { ctSnap } = buildThreeCatalogFixtures();
  const cvCt = 'a'.repeat(64);
  const snapshotCalls: string[] = [];

  const nonSearchableEntries = Array.from({ length: 32 }, (_, i) => ({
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
      // Put 32 non-searchable catalogs BEFORE the 1 searchable catalog!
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
    assert.equal(httpBody.skippedCatalogs.length, 32);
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
    assert.equal(mcpRes.result.structuredContent.skippedCatalogs.length, 32);
    assert.deepEqual(snapshotCalls, ['congressional-tech']);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

function buildMixedSpicyRegsSnapshot(options: { catalogSearchCollection?: string; withholdFccText?: boolean } = {}) {
  const fccDisclosed = options.withholdFccText
    ? ['filing_id', 'proceeding_code', 'filed_date', 'docket_id']
    : ['filing_id', 'title', 'filing_text', 'proceeding_code', 'filed_date', 'docket_id', 'filing_url'];
  return makeSnapshot({
    id: 'spicyregs',
    title: 'SpicyRegs',
    ...(options.catalogSearchCollection ? { searchCollection: options.catalogSearchCollection } : {}),
    datasets: [
      {
        alias: 'state-comments',
        id: 'urn:sr:ds:state-comments',
        props: [
          { name: 'comment_id' },
          { name: 'title' },
          { name: 'comment_body' },
          { name: 'state', logicalType: 'array', physicalType: 'VARCHAR[]' },
          { name: 'comment_date', logicalType: 'date', physicalType: 'DATE' },
          { name: 'private_email' },
        ],
        disclosed: ['comment_id', 'title', 'comment_body', 'state', 'comment_date'],
        keyFields: ['comment_id'],
      },
      {
        alias: 'fcc-filings',
        id: 'urn:sr:ds:fcc-filings',
        props: [
          { name: 'filing_id' },
          { name: 'title' },
          { name: 'filing_text' },
          { name: 'proceeding_code', logicalType: 'array', physicalType: 'VARCHAR[]' },
          { name: 'filed_date', logicalType: 'date', physicalType: 'DATE' },
          { name: 'docket_id' },
          { name: 'filing_url' },
          { name: 'filer_private_phone' },
        ],
        disclosed: fccDisclosed,
        keyFields: ['filing_id'],
      },
    ],
    searchSourceMap: {
      state_comments: {
        dataset: 'state-comments',
        ...(options.catalogSearchCollection ? {} : { searchCollection: 'state_comments' }),
        keyFields: ['comment_id'],
        keyEncoding: 'raw',
        directTextFields: ['comment_body'],
      },
      fcc_filings: {
        dataset: 'fcc-filings',
        searchCollection: 'fcc_filings',
        keyFields: ['filing_id'],
        keyEncoding: 'raw',
        sourceUrlField: 'filing_url',
        directTextFields: ['filing_text'],
      },
    },
  });
}

test('ddk-x17g: mixed-collection catalog routes single-catalog search, facets, record, and scopedCatalogMeta per source with selective 409 refresh', async () => {
  const spicyRegs = buildMixedSpicyRegsSnapshot({ catalogSearchCollection: 'state_comments' });
  const cvSc = '1'.repeat(64);
  const cvFccV1 = '2'.repeat(64);
  const cvFccV2 = '3'.repeat(64);
  let fccRev = cvFccV1;
  let triggerFcc409 = true;

  const catalogCalls: string[] = [];
  const searchWires: any[] = [];
  const facetWires: any[] = [];
  const recordQueries: Array<{ col: string | null; id: string | null; cv: string | null }> = [];
  const seenOrigins = new Set<string>();

  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      seenOrigins.add(url.origin);
      if (url.pathname === '/v1/catalogs') {
        const col = url.searchParams.get('collection') ?? '__default__';
        catalogCalls.push(col);
        if (col === 'state_comments') {
          return Response.json(
            makeMeta('state_comments', cvSc, {
              filterFields: [{ name: 'state', column: 'state', label: 'State' }],
              dateFields: [{ name: 'comment_date', column: 'comment_date', label: 'Comment date' }],
              facetLabels: { state: { CA: 'California' } },
              preparedFields: {
                title: 'title',
                text: ['comment_body'],
                date_default: 'comment_date',
              },
            }),
          );
        }
        if (col === 'fcc_filings') {
          return Response.json(
            makeMeta('fcc_filings', fccRev, {
              filterFields: [{ name: 'proceeding_code', column: 'proceeding_code', label: 'Proceeding' }],
              dateFields: [{ name: 'filed_date', column: 'filed_date', label: 'Filed date' }],
              facetLabels: { proceeding_code: { '17-108': 'Restoring Internet Freedom' } },
              preparedFields: {
                title: 'title',
                url: 'source_url',
                text: ['filing_text'],
                identifiers: 'docket_id',
                identifiersKind: 'scalar',
                date_default: 'filed_date',
              },
            }),
          );
        }
        return Response.json({ error: `Unknown collection: ${col}` }, { status: 404 });
      }
      if (url.pathname === '/v1/search') {
        const wire = JSON.parse(String(init?.body ?? '{}'));
        searchWires.push(wire);
        if (wire.collection === 'fcc_filings' && triggerFcc409) {
          triggerFcc409 = false;
          fccRev = cvFccV2;
          return Response.json({ error: 'stale', code: 'configuration_changed' }, { status: 409 });
        }
        const hit =
          wire.collection === 'fcc_filings'
            ? {
                collection: 'fcc_filings',
                id: 'fcc_filings:ecfs-900',
                source_id: 'fcc_filings',
                member_key: 'ecfs-900',
                title: 'Broadband Comment Filing',
                source_url: 'https://www.fcc.gov/ecfs/filing/900',
                score: '14.5',
                snippet: { field: 'filing_text', source_column: 'filing_text', text: 'broadband access' },
              }
            : {
                collection: 'state_comments',
                id: 'state_comments:ca-42',
                source_id: 'state_comments',
                member_key: 'ca-42',
                title: 'California Utility Comment',
                score: '11.2',
                snippet: { field: 'comment_body', source_column: 'comment_body', text: 'grid reliability' },
              };
        return Response.json({
          collection: wire.collection,
          configVersion: wire.configVersion,
          request: wire,
          results: [hit],
          hasMore: false,
        });
      }
      if (url.pathname === '/v1/facets') {
        const wire = JSON.parse(String(init?.body ?? '{}'));
        facetWires.push(wire);
        if (wire.collection === 'fcc_filings') {
          return Response.json({
            collection: 'fcc_filings',
            request: wire.request,
            field: wire.field,
            configVersion: fccRev,
            values: [{ value: '17-108', count: 12 }],
            missingCount: 0,
            hasMore: false,
          });
        }
        return Response.json({
          collection: 'state_comments',
          request: wire.request,
          field: wire.field,
          configVersion: cvSc,
          values: [{ value: 'CA', count: 7 }],
          missingCount: 1,
          hasMore: false,
        });
      }
      if (url.pathname === '/v1/record') {
        const col = url.searchParams.get('collection');
        const id = url.searchParams.get('id');
        const cv = url.searchParams.get('configVersion');
        recordQueries.push({ col, id, cv });
        if (col === 'fcc_filings') {
          return Response.json({
            configVersion: fccRev,
            id: 'fcc_filings:ecfs-900',
            source_id: 'fcc_filings',
            member_key: 'ecfs-900',
            title: 'Broadband Comment Filing',
            source_url: 'https://www.fcc.gov/ecfs/filing/900',
            record: {
              filing_id: 'ecfs-900',
              title: 'Broadband Comment Filing',
              filing_url: 'https://www.fcc.gov/ecfs/filing/900',
              filer_private_phone: '555-0199',
            },
          });
        }
        return Response.json({
          configVersion: cvSc,
          id: 'state_comments:ca-42',
          source_id: 'state_comments',
          member_key: 'ca-42',
          title: 'California Utility Comment',
          record: {
            comment_id: 'ca-42',
            title: 'California Utility Comment',
            private_email: 'hidden@example.org',
          },
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  // Unscoped single-catalog facets on multi-source mixed-collection catalog still require dataset selection;
  // unscoped single-catalog search fans out across all disclosed collections of that catalog (tested below).
  await assert.rejects(
    () => client.facets({ query: 'broadband' }, { snapshot: spicyRegs }),
    { code: 'invalid_search_request', status: 400 },
  );

  // Dataset='state-comments' inherits catalog searchCollection='state_comments'
  const scRes = (await client.search(
    { dataset: 'state-comments', query: 'grid', sort: 'recency' },
    { snapshot: spicyRegs },
  )) as any;
  assert.equal(searchWires[0].collection, 'state_comments');
  assert.equal(searchWires[0].source_id, 'state_comments');
  assert.equal(searchWires[0].configVersion, cvSc);
  assert.equal(scRes.results[0].locator.dataset, 'state-comments');
  assert.deepEqual(scRes.results[0].locator.primaryKey, { comment_id: 'ca-42' });

  // Dataset='fcc-filings' overrides to 'fcc_filings', triggers 409 -> refreshes ONLY fcc_filings!
  const fccRes = (await client.search(
    { dataset: 'fcc-filings', query: 'broadband', identifier: '17-108' },
    { snapshot: spicyRegs },
  )) as any;
  assert.deepEqual(catalogCalls, ['state_comments', 'fcc_filings', 'fcc_filings']);
  assert.equal(searchWires[1].collection, 'fcc_filings');
  assert.equal(searchWires[1].configVersion, cvFccV1);
  assert.equal(searchWires[2].collection, 'fcc_filings');
  assert.equal(searchWires[2].configVersion, cvFccV2);
  assert.equal(fccRes.results[0].locator.dataset, 'fcc-filings');
  assert.equal(fccRes.results[0].source_url, 'https://www.fcc.gov/ecfs/filing/900');

  // Switching via filters.source_id (SearchPanel scope select path) hits cached metadata (0 extra /v1/catalogs!)
  await client.search(
    { filters: { source_id: ['state_comments'] }, query: 'grid' },
    { snapshot: spicyRegs },
  );
  await client.search(
    { filters: { source_id: ['fcc_filings'] }, query: 'broadband' },
    { snapshot: spicyRegs },
  );
  assert.deepEqual(catalogCalls, ['state_comments', 'fcc_filings', 'fcc_filings']);
  assert.equal(searchWires[3].collection, 'state_comments');
  assert.equal(searchWires[4].collection, 'fcc_filings');

  // Explicit request.collection matching override succeeds; conflicting with source override fails closed (400)
  await client.search(
    { dataset: 'fcc-filings', collection: 'fcc_filings', query: 'broadband' },
    { snapshot: spicyRegs },
  );
  await assert.rejects(
    () => client.search({ dataset: 'fcc-filings', collection: 'state_comments', query: 'broadband' }, { snapshot: spicyRegs }),
    { code: 'invalid_search_request', status: 400 },
  );

  // Facets route to exact source effective collection (both dataset and filters.source_id)
  const scFacets = (await client.facets({ dataset: 'state-comments', query: 'grid' }, { snapshot: spicyRegs })) as any;
  const fccFacets = (await client.facets({ filters: { source_id: ['fcc_filings'] }, query: 'broadband' }, { snapshot: spicyRegs })) as any;
  assert.equal(facetWires[0].collection, 'state_comments');
  assert.equal(facetWires[0].field, 'state');
  assert.deepEqual(scFacets.facetLabels, { state: { CA: 'California' } });
  assert.equal(facetWires[1].collection, 'fcc_filings');
  assert.equal(facetWires[1].field, 'proceeding_code');
  assert.deepEqual(fccFacets.facetLabels, { proceeding_code: { '17-108': 'Restoring Internet Freedom' } });

  // Record lookup derives owning source from recordId and routes to effective collection with redaction
  const fccRec = (await client.record('fcc_filings:ecfs-900', { snapshot: spicyRegs })) as any;
  const scRec = (await client.record('state_comments:ca-42', { snapshot: spicyRegs })) as any;
  assert.deepEqual(recordQueries, [
    { col: 'fcc_filings', id: 'fcc_filings:ecfs-900', cv: cvFccV2 },
    { col: 'state_comments', id: 'state_comments:ca-42', cv: cvSc },
  ]);
  assert.equal(fccRec.record.filing_url, 'https://www.fcc.gov/ecfs/filing/900');
  assert.equal(fccRec.record.filer_private_phone, undefined);
  assert.equal(fccRec.locator.dataset, 'fcc-filings');
  assert.equal(scRec.record.private_email, undefined);
  assert.equal(scRec.locator.dataset, 'state-comments');
  // Conflicting explicit collection on record lookup fails closed
  await assert.rejects(
    () => client.record('fcc_filings:ecfs-900', { snapshot: spicyRegs, collection: 'state_comments' }),
    { code: 'invalid_search_request', status: 400 },
  );
  // Invalid recordId shapes / unknown source fail closed before transport
  const recordCallsBeforeInvalid = recordQueries.length;
  await assert.rejects(
    () => client.record('unknown_src:123', { snapshot: spicyRegs }),
    { code: 'unknown_dataset', status: 404 },
  );
  await assert.rejects(
    () => client.record('no_colon', { snapshot: spicyRegs }),
    { code: 'invalid_record_id', status: 400 },
  );
  assert.equal(recordQueries.length, recordCallsBeforeInvalid);

  // scopedCatalogMeta supports per-source filtering AND merged unscoped metadata across both collections
  const fccScopedMeta = (await client.scopedCatalogMeta(spicyRegs, { sourceId: 'fcc_filings' })) as any;
  assert.deepEqual(fccScopedMeta.recencySources, ['fcc_filings']);
  assert.deepEqual(fccScopedMeta.identifierSources, ['fcc_filings']);
  assert.deepEqual(fccScopedMeta.filterFields, [{ name: 'proceeding_code', label: 'Proceeding' }]);

  // Conflicting dataset vs sourceId on scopedCatalogMeta fails closed before transport
  const catalogCallsBeforeMetaConflict = catalogCalls.length;
  await assert.rejects(
    () => client.scopedCatalogMeta(spicyRegs, { dataset: 'state-comments', sourceId: 'fcc_filings' }),
    { code: 'invalid_search_request', status: 400 },
  );
  assert.equal(catalogCalls.length, catalogCallsBeforeMetaConflict);

  const mergedScopedMeta = (await client.scopedCatalogMeta(spicyRegs)) as any;
  assert.deepEqual(mergedScopedMeta.recencySources, ['state_comments', 'fcc_filings']);
  assert.deepEqual(mergedScopedMeta.identifierSources, ['fcc_filings']);
  assert.deepEqual(
    mergedScopedMeta.filterFields.map((f: any) => f.name),
    ['state', 'proceeding_code'],
  );
  assert.deepEqual(mergedScopedMeta.configVersions, {
    state_comments: cvSc,
    fcc_filings: cvFccV2,
  });

  // Confirm strictly ONE SereneDB origin across every request!
  assert.deepEqual([...seenOrigins], ['https://spicyengine.example.org']);

  // Verify HTTP routes (/api/search GET catalogs=1&sourceId=..., POST search, POST recordId, POST /api/facets)
  const mockCatalogService = {
    async list() { return { catalogs: [{ id: spicyRegs.id, capabilities: { search: true } }], unavailable: [] }; },
    async snapshot(id: string) {
      if (id === spicyRegs.id) return spicyRegs;
      throw Object.assign(new Error('not found'), { status: 404 });
    },
    async companion() { return new Uint8Array(); },
    async read() { return {}; },
    async query() { return {}; },
    async sql() { return {}; },
    async evidence() { return {}; },
    async impact() { return {}; },
  };
  setTestPlatformContainer(
    createPlatformContainer({
      provider: 'node-local',
      catalogService: mockCatalogService,
      searchEngine: client,
    }),
  );
  try {
    const metaHttp = await searchGet({
      url: new URL('https://viewer.example.org/api/search?catalogId=spicyregs&catalogs=1&sourceId=fcc_filings'),
      request: new Request('https://viewer.example.org/api/search?catalogId=spicyregs&catalogs=1&sourceId=fcc_filings'),
      locals: {},
    } as any);
    assert.equal(metaHttp.status, 200);
    assert.deepEqual((await metaHttp.json()).identifierSources, ['fcc_filings']);

    const facetHttp = await facetsPost({
      request: new Request('https://viewer.example.org/api/facets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogId: 'spicyregs', dataset: 'fcc-filings', query: 'broadband' }),
      }),
      locals: {},
    } as any);
    assert.equal(facetHttp.status, 200);
    assert.deepEqual((await facetHttp.json()).facets.proceeding_code, [{ value: '17-108', count: 12 }]);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('ddk-x17g: searchAll fans out one mixed-collection catalog into two collections with independent fail-closed scopes, selective 409 refresh, and skipped/overlap guards', async () => {
  const { ctSnap } = buildThreeCatalogFixtures();
  // SpicyRegs omits catalog-level searchCollection entirely; both sources specify per-source overrides!
  const spicyRegs = buildMixedSpicyRegsSnapshot();
  const cvCt = 'a'.repeat(64);
  const cvSc = 'b'.repeat(64);
  const cvFccV1 = 'c'.repeat(64);
  const cvFccV2 = 'd'.repeat(64);
  let fccRev = cvFccV1;
  let triggerFccStale = true;
  let simulateServerSkipFcc = false;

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
          return Response.json(
            makeMeta('ct', cvCt, {
              filterFields: [{ name: 'cited_reference', column: 'cited_reference' }],
              preparedFields: { title: 'title', text: ['body'] },
            }),
          );
        }
        if (col === 'state_comments') {
          return Response.json(
            makeMeta('state_comments', cvSc, {
              filterFields: [{ name: 'state', column: 'state' }],
              preparedFields: { title: 'title', text: ['comment_body'] },
            }),
          );
        }
        if (col === 'fcc_filings') {
          return Response.json(
            makeMeta('fcc_filings', fccRev, {
              filterFields: [{ name: 'proceeding_code', column: 'proceeding_code' }],
              preparedFields: { title: 'title', url: 'source_url', text: ['filing_text'] },
            }),
          );
        }
        return Response.json({ error: `Unknown collection: ${col}` }, { status: 404 });
      }
      if (url.pathname === '/v1/search') {
        const wire = JSON.parse(String(init?.body ?? '{}'));
        searchWires.push(wire);
        if (triggerFccStale) {
          triggerFccStale = false;
          fccRev = cvFccV2;
          return Response.json(
            { error: 'stale', code: 'configuration_changed', staleCollections: ['fcc_filings'] },
            { status: 409 },
          );
        }
        if (simulateServerSkipFcc) {
          const cvs = { ...wire.configVersions };
          delete cvs.fcc_filings;
          return Response.json({
            collections: wire.collections,
            skippedCollections: [{ collection: 'fcc_filings', reason: 'branch_timeout' }],
            fusion: { method: 'rrf', k: 60, branchLimit: 100 },
            request: wire,
            configVersion: 'e'.repeat(64),
            configVersions: cvs,
            hasMore: false,
            results: [
              {
                collection: 'state_comments',
                id: 'state_comments:ca-42',
                source_id: 'state_comments',
                member_key: 'ca-42',
                title: 'California Utility Comment',
                rrf_score: '0.0161',
                branch_rank: 1,
              },
              {
                // Rogue hit from server-skipped fcc_filings branch -> MUST be dropped fail-closed!
                collection: 'fcc_filings',
                id: 'fcc_filings:leaked-1',
                source_id: 'fcc_filings',
                member_key: 'leaked-1',
                title: 'Leaked Filing',
                rrf_score: '0.0155',
                branch_rank: 1,
              },
            ],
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
              id: 'archive-documents:doc-1',
              source_id: 'archive-documents',
              member_key: 'doc-1',
              title: 'Oversight Hearing',
              rrf_score: '0.0164',
              branch_rank: 1,
            },
            {
              collection: 'state_comments',
              id: 'state_comments:ca-42',
              source_id: 'state_comments',
              member_key: 'ca-42',
              title: 'California Utility Comment',
              rrf_score: '0.0161',
              branch_rank: 1,
            },
            {
              collection: 'fcc_filings',
              id: 'fcc_filings:ecfs-900',
              source_id: 'fcc_filings',
              member_key: 'ecfs-900',
              title: 'Broadband Comment Filing',
              source_url: 'https://www.fcc.gov/ecfs/filing/900',
              rrf_score: '0.0159',
              branch_rank: 1,
            },
          ],
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  // 1) Cross-catalog searchAll emits BOTH state_comments and fcc_filings from one spicyregs catalog
  const res = (await client.searchAll(
    { query: 'broadband', limit: 25, page: 1 },
    { snapshots: [ctSnap, spicyRegs], explicitCatalogIds: false },
  )) as any;

  // Selective 409 refresh: ct + state_comments stayed cached, ONLY fcc_filings refreshed!
  assert.deepEqual(catalogCalls.sort(), ['ct', 'fcc_filings', 'fcc_filings', 'state_comments']);
  assert.equal(searchWires.length, 2);
  assert.deepEqual(searchWires[1].collections, ['ct', 'state_comments', 'fcc_filings']);
  assert.deepEqual(searchWires[1].configVersions, {
    ct: cvCt,
    state_comments: cvSc,
    fcc_filings: cvFccV2,
  });
  // Independent fail-closed collection_scopes per collection
  assert.deepEqual(searchWires[1].collection_scopes, {
    ct: {
      source_id: 'archive-documents',
      search_fields: { text: ['body'], include_title: true, include_identifiers: false, include_cited_reference: true },
    },
    state_comments: {
      source_id: 'state_comments',
      search_fields: { text: ['comment_body'], include_title: true, include_identifiers: false },
    },
    fcc_filings: {
      source_id: 'fcc_filings',
      search_fields: { text: ['filing_text'], include_title: true, include_identifiers: false },
    },
  });

  // Deduplicated catalogIds and exact per-dataset locators on hits from both collections of spicyregs
  assert.deepEqual(res.catalogIds, ['congressional-tech', 'spicyregs']);
  assert.equal(res.results.length, 3);
  assert.equal(res.results[1].locator.catalogId, 'spicyregs');
  assert.equal(res.results[1].locator.dataset, 'state-comments');
  assert.deepEqual(res.results[1].locator.primaryKey, { comment_id: 'ca-42' });
  assert.equal(res.results[2].locator.catalogId, 'spicyregs');
  assert.equal(res.results[2].locator.dataset, 'fcc-filings');
  assert.deepEqual(res.results[2].locator.primaryKey, { filing_id: 'ecfs-900' });
  assert.equal(res.results[2].source_url, 'https://www.fcc.gov/ecfs/filing/900');

  // 2) Server-side skippedCollections on ONE branch of spicyregs drops leaked fcc_filings hit
  //    while keeping spicyregs in finalCatalogIds for healthy state_comments!
  simulateServerSkipFcc = true;
  const partialRes = (await client.searchAll(
    { query: 'broadband' },
    { snapshots: [spicyRegs], explicitCatalogIds: true },
  )) as any;
  assert.deepEqual(partialRes.catalogIds, ['spicyregs']);
  assert.deepEqual(partialRes.skippedCatalogs, [
    { catalogId: 'spicyregs', collection: 'fcc_filings', reason: 'branch_timeout' },
  ]);
  assert.equal(partialRes.results.length, 1);
  assert.equal(partialRes.results[0].locator.dataset, 'state-comments');
  simulateServerSkipFcc = false;

  // 3) Client-side fail-closed disclosure: if fcc_filings has all text withheld -> skipped in catalogIds='all'
  //    while state_comments still participates; rejected 400 when explicitCatalogIds=true!
  const spicyRegsWithheldFcc = buildMixedSpicyRegsSnapshot({ withholdFccText: true });
  const allRes = (await client.searchAll(
    { query: 'broadband' },
    { snapshots: [spicyRegsWithheldFcc], explicitCatalogIds: false },
  )) as any;
  assert.deepEqual(allRes.catalogIds, ['spicyregs']);
  assert.deepEqual(allRes.skippedCatalogs, [
    { catalogId: 'spicyregs', collection: 'fcc_filings', reason: 'no_searchable_text' },
  ]);
  assert.deepEqual(searchWires.at(-1).collections, ['state_comments']);

  await assert.rejects(
    () => client.searchAll({ query: 'broadband' }, { snapshots: [spicyRegsWithheldFcc], explicitCatalogIds: true }),
    { code: 'invalid_search_request', status: 400 },
  );

  // 4) Overlapping sourceId in the SAME collection across two catalogs via per-source override fails closed!
  const collidingCat = makeSnapshot({
    id: 'other-regs',
    title: 'Other Regs',
    datasets: [
      {
        alias: 'fcc-mirror',
        id: 'urn:other:ds:fcc-mirror',
        props: [{ name: 'filing_id' }, { name: 'title' }, { name: 'filing_text' }],
        disclosed: ['filing_id', 'title', 'filing_text'],
        keyFields: ['filing_id'],
      },
    ],
    searchSourceMap: {
      fcc_filings: {
        dataset: 'fcc-mirror',
        searchCollection: 'fcc_filings',
        keyFields: ['filing_id'],
        keyEncoding: 'raw',
        directTextFields: ['filing_text'],
      },
    },
  });
  await assert.rejects(
    () => client.searchAll({ query: 'broadband' }, { snapshots: [spicyRegs, collidingCat], explicitCatalogIds: false }),
    { code: 'invalid_search_config', status: 400 },
  );

  // 5) Same sourceId in TWO DIFFERENT collections across two catalogs does NOT collide!
  const disjointColCat = makeSnapshot({
    id: 'state-fcc-clone',
    title: 'State Clone',
    datasets: [
      {
        alias: 'clone-ds',
        id: 'urn:clone:ds:clone',
        props: [{ name: 'comment_id' }, { name: 'title' }, { name: 'comment_body' }],
        disclosed: ['comment_id', 'title', 'comment_body'],
        keyFields: ['comment_id'],
      },
    ],
    searchSourceMap: {
      // Same sourceId 'fcc_filings' as spicyRegs, but mapped to a DIFFERENT collection ('state_comments') -> no collision!
      fcc_filings: {
        dataset: 'clone-ds',
        searchCollection: 'state_comments',
        keyFields: ['comment_id'],
        keyEncoding: 'raw',
        directTextFields: ['comment_body'],
      },
    },
  });
  const nonColliding = (await client.searchAll(
    { query: 'broadband' },
    { snapshots: [spicyRegs, disjointColCat], explicitCatalogIds: true },
  )) as any;
  assert.deepEqual(nonColliding.catalogIds, ['spicyregs', 'state-fcc-clone']);
});

test('ddk-x17g: searchAll evicts all raw keys aliasing one canonical collection within a single mixed-override catalog on 409', async () => {
  const cvV1 = '1'.repeat(64);
  const cvV2 = '2'.repeat(64);
  let rev = cvV1;
  let trigger409 = true;
  const catalogPaths: string[] = [];

  // Single catalog: src_default omits searchCollection (__default__ -> canonical 'state_comments'),
  // src_explicit sets searchCollection: 'state_comments' -> BOTH share canonical 'state_comments'!
  const mixedAliasSnap = makeSnapshot({
    id: 'spicyregs-alias',
    title: 'SpicyRegs Alias',
    datasets: [
      {
        alias: 'comments-a',
        id: 'urn:sr:ds:a',
        props: [{ name: 'id' }, { name: 'title' }, { name: 'body' }],
        disclosed: ['id', 'title', 'body'],
        keyFields: ['id'],
      },
      {
        alias: 'comments-b',
        id: 'urn:sr:ds:b',
        props: [{ name: 'id' }, { name: 'title' }, { name: 'body' }],
        disclosed: ['id', 'title', 'body'],
        keyFields: ['id'],
      },
    ],
    searchSourceMap: {
      src_default: { dataset: 'comments-a', keyFields: ['id'], keyEncoding: 'raw', directTextFields: ['body'] },
      src_explicit: {
        dataset: 'comments-b',
        searchCollection: 'state_comments',
        keyFields: ['id'],
        keyEncoding: 'raw',
        directTextFields: ['body'],
      },
    },
  });

  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        catalogPaths.push(url.pathname + url.search);
        return Response.json(makeMeta('state_comments', rev, { preparedFields: { title: 'title', text: ['body'] } }));
      }
      const wire = JSON.parse(String(init?.body ?? '{}'));
      if (trigger409) {
        trigger409 = false;
        rev = cvV2;
        return Response.json(
          { error: 'stale', code: 'configuration_changed', staleCollections: ['state_comments'] },
          { status: 409 },
        );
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
          { collection: 'state_comments', id: 'src_default:1', source_id: 'src_default', member_key: '1', title: 'A', rrf_score: '0.016' },
          { collection: 'state_comments', id: 'src_explicit:2', source_id: 'src_explicit', member_key: '2', title: 'B', rrf_score: '0.015' },
        ],
      });
    },
  });

  const res = (await client.searchAll(
    { query: 'rule' },
    { snapshots: [mixedAliasSnap], explicitCatalogIds: true },
  )) as any;

  assert.deepEqual(catalogPaths.slice(0, 2).sort(), ['/v1/catalogs', '/v1/catalogs?collection=state_comments']);
  assert.deepEqual(catalogPaths.slice(2).sort(), ['/v1/catalogs', '/v1/catalogs?collection=state_comments']);
  assert.deepEqual(res.catalogIds, ['spicyregs-alias']);
  assert.deepEqual(
    res.results.map((r: any) => r.locator.dataset),
    ['comments-a', 'comments-b'],
  );
});

test('ddk-x17g P1: searchAll enforces 32-collection fan-out cap across 18 catalogs x 2 collections in explicit and implicit modes', async () => {
  const cv = '9'.repeat(64);
  const snapshots = Array.from({ length: 18 }, (_, idx) =>
    makeSnapshot({
      id: `cat-${idx}`,
      title: `Catalog ${idx}`,
      datasets: [
        {
          alias: `ds-${idx}-a`,
          id: `urn:test:ds:${idx}:a`,
          props: [{ name: 'id' }, { name: 'title' }, { name: 'body' }],
          disclosed: ['id', 'title', 'body'],
          keyFields: ['id'],
        },
        {
          alias: `ds-${idx}-b`,
          id: `urn:test:ds:${idx}:b`,
          props: [{ name: 'id' }, { name: 'title' }, { name: 'body' }],
          disclosed: ['id', 'title', 'body'],
          keyFields: ['id'],
        },
      ],
      searchSourceMap: {
        [`src_${idx}_a`]: {
          dataset: `ds-${idx}-a`,
          searchCollection: `col_${idx}_a`,
          keyFields: ['id'],
          keyEncoding: 'raw',
          directTextFields: ['body'],
        },
        [`src_${idx}_b`]: {
          dataset: `ds-${idx}-b`,
          searchCollection: `col_${idx}_b`,
          keyFields: ['id'],
          keyEncoding: 'raw',
          directTextFields: ['body'],
        },
      },
    }),
  );

  // 1) explicitCatalogIds: true fails fast with 400 BEFORE any /v1/catalogs or /v1/search transport call!
  let explicitTransportCalls = 0;
  const explicitClient = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async () => {
      explicitTransportCalls++;
      throw new Error('Must fail before transport');
    },
  });
  await assert.rejects(
    () => explicitClient.searchAll({ query: 'policy' }, { snapshots, explicitCatalogIds: true }),
    (err: any) => err instanceof SearchServiceError && err.code === 'invalid_search_request' && err.status === 400,
  );
  assert.equal(explicitTransportCalls, 0);

  // 2) explicitCatalogIds: false caps admitted collections at 32 and records 4 collection_limit_reached skips
  const searchWires: any[] = [];
  const implicitClient = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        const col = url.searchParams.get('collection') ?? 'default';
        return Response.json(makeMeta(col, cv, { preparedFields: { title: 'title', text: ['body'] } }));
      }
      const wire = JSON.parse(String(init?.body ?? '{}'));
      searchWires.push(wire);
      return Response.json({
        collections: wire.collections,
        skippedCollections: [],
        fusion: { method: 'rrf', k: 60, branchLimit: 100 },
        request: wire,
        configVersion: 'f'.repeat(64),
        configVersions: wire.configVersions,
        hasMore: false,
        results: [
          { collection: 'col_0_a', id: 'src_0_a:1', source_id: 'src_0_a', member_key: '1', title: 'Admitted', rrf_score: '0.016' },
          // Rogue hit from skipped collection #33 -> MUST be dropped fail-closed!
          { collection: 'col_16_a', id: 'src_16_a:9', source_id: 'src_16_a', member_key: '9', title: 'Leaked', rrf_score: '0.015' },
        ],
      });
    },
  });

  const res = (await implicitClient.searchAll(
    { query: 'policy' },
    { snapshots, explicitCatalogIds: false },
  )) as any;

  assert.equal(searchWires.length, 1);
  assert.equal(searchWires[0].collections.length, 32);
  assert.deepEqual(
    res.catalogIds,
    Array.from({ length: 16 }, (_, idx) => `cat-${idx}`),
  );
  assert.deepEqual(res.skippedCatalogs, [
    { catalogId: 'cat-16', collection: 'col_16_a', reason: 'collection_limit_reached' },
    { catalogId: 'cat-16', collection: 'col_16_b', reason: 'collection_limit_reached' },
    { catalogId: 'cat-17', collection: 'col_17_a', reason: 'collection_limit_reached' },
    { catalogId: 'cat-17', collection: 'col_17_b', reason: 'collection_limit_reached' },
  ]);
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].locator.catalogId, 'cat-0');
});

test('ddk-x17g P2: scopedCatalogMeta uses "default" instead of internal "__default__" when legacy /v1/catalogs omits collection', async () => {
  const cvDefault = '4'.repeat(64);
  const cvFcc = '5'.repeat(64);
  const legacyMixedSnap = makeSnapshot({
    id: 'legacy-mixed',
    title: 'Legacy Mixed',
    datasets: [
      {
        alias: 'default-ds',
        id: 'urn:legacy:ds:default',
        props: [{ name: 'id' }, { name: 'title' }, { name: 'body' }],
        disclosed: ['id', 'title', 'body'],
        keyFields: ['id'],
      },
      {
        alias: 'fcc-ds',
        id: 'urn:legacy:ds:fcc',
        props: [{ name: 'id' }, { name: 'title' }, { name: 'body' }],
        disclosed: ['id', 'title', 'body'],
        keyFields: ['id'],
      },
    ],
    searchSourceMap: {
      default_src: { dataset: 'default-ds', keyFields: ['id'], keyEncoding: 'raw', directTextFields: ['body'] },
      fcc_src: {
        dataset: 'fcc-ds',
        searchCollection: 'fcc_filings',
        keyFields: ['id'],
        keyEncoding: 'raw',
        directTextFields: ['body'],
      },
    },
  });

  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      const col = url.searchParams.get('collection');
      if (!col) {
        // Legacy /v1/catalogs response without top-level `collection` property
        const legacyMeta: any = makeMeta('ignored', cvDefault);
        delete legacyMeta.collection;
        return Response.json(legacyMeta);
      }
      return Response.json(makeMeta(col, cvFcc));
    },
  });

  const meta = (await client.scopedCatalogMeta(legacyMixedSnap)) as any;
  assert.deepEqual(meta.configVersions, {
    default: cvDefault,
    fcc_filings: cvFcc,
  });
  assert.equal(Object.hasOwn(meta.configVersions, '__default__'), false);
});

test('large multi-collection catalog (135 datasets x 19 collections) uses 1 bulk GET /v1/catalogs and completes without O(C*D^2) stall', async () => {
  const numCols = 19;
  const numDatasets = 135;
  const collections = Array.from({ length: numCols }, (_, i) => `col_${i}`);
  const props = Array.from({ length: 24 }, (_, j) => ({
    name: j === 0 ? 'id' : j === 1 ? 'title' : j === 2 ? 'body' : `field_${j}`,
    logicalType: 'string',
  }));
  const disclosed = props.map((p) => p.name);
  const datasets = Array.from({ length: numDatasets }, (_, i) => ({
    alias: `ds_${i}`,
    id: `urn:spicygov:ds:${i}`,
    props,
    disclosed,
    keyFields: ['id'],
  }));
  const searchSourceMap: Record<string, any> = {};
  for (let i = 0; i < numDatasets; i++) {
    searchSourceMap[`src_${i}`] = {
      dataset: `ds_${i}`,
      searchCollection: collections[i % numCols],
      keyFields: ['id'],
      keyEncoding: 'raw',
      directTextFields: ['body'],
    };
  }
  const bigSnap = makeSnapshot({
    id: 'spicygov-scale',
    title: 'SpicyGov Scale Fixture',
    datasets,
    searchSourceMap,
  });

  const bulkCollections: Record<string, any> = {};
  const expectedCvs: Record<string, string> = {};
  for (let i = 0; i < numCols; i++) {
    const col = collections[i]!;
    const cv = i.toString(16).padStart(2, '0').repeat(32);
    expectedCvs[col] = cv;
    bulkCollections[col] = makeMeta(col, cv);
  }

  const catalogCalls: string[] = [];
  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        catalogCalls.push(url.pathname + url.search);
        return Response.json({ ...bulkCollections[collections[0]!], collections: bulkCollections });
      }
      if (url.pathname === '/v1/search') {
        const wire = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({
          collections: wire.collections,
          skippedCollections: [],
          fusion: { method: 'rrf', k: 60, branchLimit: 100 },
          request: wire,
          configVersion: 'e'.repeat(64),
          configVersions: expectedCvs,
          hasMore: false,
          results: [
            {
              collection: 'col_0',
              id: 'src_0:row1',
              source_id: 'src_0',
              member_key: 'row1',
              title: 'Fast Scale Hit',
              rrf_score: '0.0163',
              branch_rank: 1,
            },
          ],
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  const t0 = performance.now();
  const res = (await client.searchAll(
    { query: 'cybersecurity', limit: 5 },
    { snapshots: [bigSnap], explicitCatalogIds: true },
  )) as any;
  const elapsedMs = performance.now() - t0;

  assert.deepEqual(catalogCalls, ['/v1/catalogs'], '19 collections must fetch 1 bulk /v1/catalogs');
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].title, 'Fast Scale Hit');
  assert.ok(elapsedMs < 500, `Expected < 500ms for 135 datasets x 19 collections, got ${elapsedMs.toFixed(1)}ms`);
});

test('/api/search preserves upstream throttling and distinguishes service failures', async () => {
  const { ctSnap } = buildThreeCatalogFixtures();
  for (const selection of [{ catalogIds: [ctSnap.id] }, { catalogId: ctSnap.id }]) {
    for (const [originStatus, delay, expectedStatus] of [
      [429, '7', 429], [429, null, 429], [500, '7', 503],
    ] as const) {
      const searches: string[] = [];
      const searchEngine = new SereneDbSearchClient({
        baseUrl: 'https://spicyengine.example.org',
        fetchImpl: async (input) => {
          const { pathname } = new URL(String(input));
          if (pathname === '/v1/catalogs') return Response.json(makeMeta('ct', '1'.repeat(64)));
          searches.push(pathname);
          return Response.json({ error: 'upstream error' }, {
            status: originStatus,
            headers: delay ? { 'Retry-After': delay } : {},
          });
        },
      });
      const container = createPlatformContainer({ provider: 'cloudflare', searchEngine });
      container.catalogService.searchSnapshot = async () => ctSnap;
      setTestPlatformContainer(container);
      try {
        const response = await searchPost({
          request: new Request('https://viewer.example.org/api/search', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...selection, query: 'hearing' }),
          }),
          locals: {},
        } as any);
        assert.equal(response.status, expectedStatus);
        assert.equal(response.headers.get('Retry-After'), originStatus === 429 ? delay : null);
        assert.equal((await response.json()).error.code, originStatus === 429 ? 'rate_limited' : 'search_unavailable');
        assert.equal(searches.length, 1);
      } finally {
        setTestPlatformContainer(undefined);
      }
    }
  }
});

test('named collections use native or combined ranking; ambiguous text keeps full scope', async () => {
  const snapshot = buildMixedSpicyRegsSnapshot();
  const names = ['state_comments', 'fcc_filings'];
  const metas = Object.fromEntries(names.map((col) => [col, makeMeta(col, 'a'.repeat(64), {
    preparedFields: { title: 'title', text: [col === 'state_comments' ? 'comment_body' : 'filing_text'] },
  })]));
  const wires: Record<string, any>[] = [];
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example.test',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        const col = url.searchParams.get('collection');
        return Response.json(col ? metas[col] : { ...metas.state_comments, collections: metas });
      }
      const wire = JSON.parse(String(init?.body));
      wires.push(wire);
      return Response.json({ ...wire, request: wire, results: [] });
    },
  });
  const options = { snapshots: [snapshot] };
  const direct = await client.searchAll({ query: 'Search state comments for broadband' }, options);
  assert.deepEqual(direct.fusion, { method: 'single_collection' });
  assert.equal(wires.length, 1);
  assert.equal(wires[0]!.query, 'broadband');
  assert.equal(wires[0]!.source_id, 'state_comments');
  assert.equal(wires[0]!.collection, 'state_comments');
  assert.equal(wires[0]!.limit, 5);
  assert.ok(wires[0]!.search_fields);
  assert.equal(wires[0]!.collections, undefined);

  await client.searchAll({ collections: names, query: 'broadband', limit: 9, page: 2 }, options);
  assert.equal(wires.length, 2);
  assert.deepEqual(new Set(wires[1]!.collections), new Set(names));
  assert.equal(wires[1]!.limit, 9);
  assert.equal(wires[1]!.page, 2);
  await client.searchAll({ query: 'How do state comments influence filings?' }, options);
  assert.deepEqual(new Set(wires.at(-1)!.collections), new Set(names));
  const grouped = await client.searchAll({ query: 'broadband', collections: names, resultMode: 'by_collection' }, options);
  assert.deepEqual((grouped.groups as any[]).map(g => g.collection), names);
  assert.deepEqual(wires.slice(-2).map(w => w.collection), names);
  const count = wires.length;
  for (const collections of [[], ['unknown'], [names[0]!, names[0]!]]) {
    await assert.rejects(client.searchAll({ query: 'broadband', collections }, options), SearchServiceError);
  }
  assert.equal(wires.length, count);
});
