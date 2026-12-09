import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { parquetSchema, type FileMetaData } from 'hyparquet';
import type { CatalogSnapshot } from '../../src/domain/types';
import { parseSearchSourceTarget, resolveSearchSources } from '../../src/domain/search-source';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { createPlatformContainer, setTestPlatformContainer } from '../../src/server/container';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import { clearParquetFooterCache, queryRemoteParquetShards } from '../../src/server/hyparquet-shards';
import { MAX_PAGE_BYTES } from '../../src/server/parquet-compressors';
import { MAX_PAGE_VALUES, ParquetWindowBudget, readParquetWindow } from '../../src/server/parquet-window';
import {
  buildCatalogMaps,
  getAllowed,
  sanitizeSearchRecord,
  scopedCatalogMetadata,
} from '../../src/server/serenedb-policy';
import { SereneDbSearchClient } from '../../src/server/serenedb-search';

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
  title?: string;
  searchCollection?: string;
  datasets: Array<{
    alias: string;
    id?: string;
    props: Array<Record<string, any>>;
    disclosedPaths: Array<Array<Record<string, any>>>;
    keyFields?: string[];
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
        logicalType: 'string',
        ...p,
      })),
    };
    disclosedDefinitionPaths[ds.alias] = ds.disclosedPaths;
    if (ds.keyFields?.length) {
      identities.push({
        dataset: ds.alias,
        kind: 'key',
        scope: 'all',
        meaning: `${ds.alias} key`,
        fields: ds.keyFields.map((field) => ({ path: [{ field }], virtual: false, physicalType: 'VARCHAR' })),
      });
    }
  }
  return {
    id: config.id,
    catalogId: `urn:test:${config.id}`,
    title: config.title ?? config.id,
    description: `${config.id} fixture`,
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
        id: ds.id ?? `urn:test:ds:${ds.alias}`,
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
      search: true,
      rowAction: true,
    },
    definitions: datasetDefinitions,
  };
}

// --- Requirement 1: getAllowed() scalar-vs-list bug + planted negative controls ---

test('Req 1: scalar filter/identifier/citation_roles columns survive getAllowed() while array-without-each, composite, partial, and withheld stay blocked', async () => {
  const cv = '1'.repeat(64);
  const snapshot = makeSnapshot({
    id: 'spicygov',
    searchCollection: 'congress_disbursements',
    datasets: [
      {
        alias: 'bill-sections',
        props: [
          { name: 'bill_id', logicalType: 'string' },
          { name: 'version_code', logicalType: 'string' },
          { name: 'congress', logicalType: 'integer' },
          { name: 'body', logicalType: 'string' },
          { name: 'title', logicalType: 'string' },
          { name: 'identifiers', logicalType: 'string' },
          { name: 'citation_roles', logicalType: 'string' },
          // Planted negative controls
          { name: 'arr_no_each', logicalType: 'array', items: { name: 'item', logicalType: 'string' } },
          { name: 'untyped_arr_no_each', logicalType: 'array' },
          { name: 'struct_col', logicalType: 'object', properties: [{ name: 'pub', logicalType: 'string' }, { name: 'priv', logicalType: 'string' }] },
          { name: 'json_col', logicalType: 'string', physicalType: 'JSONB' },
          { name: 'arr_of_obj', logicalType: 'array', items: { name: 'item', logicalType: 'object', properties: [{ name: 'a', logicalType: 'string' }] } },
          { name: 'withheld_col', logicalType: 'string' },
        ],
        disclosedPaths: [
          [{ field: 'bill_id' }],
          [{ field: 'version_code' }],
          [{ field: 'congress' }],
          [{ field: 'body' }],
          [{ field: 'title' }],
          [{ field: 'identifiers' }],
          [{ field: 'citation_roles' }],
          // Parent-only array grants (NO {each: true}) -> MUST fail closed
          [{ field: 'arr_no_each' }],
          [{ field: 'untyped_arr_no_each' }],
          // Partial struct path -> MUST fail closed
          [{ field: 'struct_col' }, { field: 'pub' }],
          // Explicit composite/JSON even with each -> MUST fail closed
          [{ field: 'json_col' }],
          [{ field: 'arr_of_obj' }],
          [{ field: 'arr_of_obj' }, { each: true }],
        ],
        keyFields: ['bill_id', 'version_code'],
      },
      {
        alias: 'senate-disbursements',
        props: [
          { name: 'id', logicalType: 'string' },
          { name: 'office', logicalType: 'string' },
          { name: 'report_year', logicalType: 'integer' },
          { name: 'purpose', logicalType: 'string' },
        ],
        disclosedPaths: [
          [{ field: 'id' }],
          [{ field: 'office' }],
          [{ field: 'report_year' }],
          [{ field: 'purpose' }],
        ],
        keyFields: ['id'],
      },
    ],
    searchSourceMap: {
      bill_sections: {
        dataset: 'bill-sections',
        searchCollection: 'bill_sections',
        keyFields: ['bill_id', 'version_code'],
        keyEncoding: 'at',
        directTextFields: ['body'],
      },
      senate_disbursements: {
        dataset: 'senate-disbursements',
        searchCollection: 'congress_disbursements',
        keyFields: ['id'],
        keyEncoding: 'raw',
        snippetSourceFields: {
          title: ['office'],
          body: ['office', 'purpose'],
        },
      },
    },
  });

  const billMeta = makeMeta('bill_sections', cv, {
    filterFields: [
      { name: 'version_code', column: 'version_code' },
      { name: 'congress', column: 'congress' },
      { name: 'arr_no_each', column: 'arr_no_each' },
      { name: 'untyped_arr_no_each', column: 'untyped_arr_no_each' },
      { name: 'struct_col', column: 'struct_col' },
      { name: 'json_col', column: 'json_col' },
      { name: 'arr_of_obj', column: 'arr_of_obj' },
      { name: 'withheld_col', column: 'withheld_col' },
    ],
    preparedFields: {
      key: 'member_key',
      title: 'title',
      url: null,
      identifiers: 'identifiers',
      citation_roles: 'citation_roles',
      text: ['body'],
      date_default: null,
    },
  });
  const maps = buildCatalogMaps(snapshot, 'public');
  const billAllowed = getAllowed(maps, 'bill-sections', billMeta)!;

  // Disclosed scalar filter/identifier/citation_roles columns SURVIVE!
  assert.equal(billAllowed.has('version_code'), true);
  assert.equal(billAllowed.has('congress'), true);
  assert.equal(billAllowed.has('identifiers'), true);
  assert.equal(billAllowed.has('citation_roles'), true);

  // Planted negative controls ALL STAY BLOCKED!
  for (const blocked of ['arr_no_each', 'untyped_arr_no_each', 'struct_col', 'json_col', 'arr_of_obj', 'withheld_col']) {
    assert.equal(billAllowed.has(blocked), false, `${blocked} must remain blocked`);
  }

  // Verify senate_disbursements scalar `office` survives so title/body snippets & text search stay intact
  const disbMeta = makeMeta('congress_disbursements', cv, {
    filterFields: [
      { name: 'office', column: 'office' },
      { name: 'report_year', column: 'report_year' },
    ],
    preparedFields: { key: 'member_key', title: 'title', url: null, identifiers: null, text: ['body'], date_default: null },
  });
  const disbAllowed = getAllowed(maps, 'senate-disbursements', disbMeta)!;
  assert.equal(disbAllowed.has('office'), true);
  assert.equal(disbAllowed.has('report_year'), true);

  // End-to-end: bill_sections keeps pkDisclosed=true (version_code was NOT deleted!)
  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        const col = url.searchParams.get('collection');
        return Response.json(col === 'bill_sections' ? billMeta : disbMeta);
      }
      return Response.json({
        collection: 'bill_sections',
        configVersion: cv,
        results: [
          {
            collection: 'bill_sections',
            id: 'bill_sections:118-hr-1@ih',
            source_id: 'bill_sections',
            member_key: '118-hr-1@ih',
            title: 'Section 1',
            facets: { version_code: ['ih'], congress: ['118'], withheld_col: ['LEAK'], arr_no_each: ['LEAK'] },
          },
        ],
        hasMore: false,
      });
    },
  });
  const res = (await client.search({ dataset: 'bill-sections', query: 'section', filters: { version_code: ['ih'] } }, { snapshot })) as any;
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].id, 'bill_sections:118-hr-1@ih');
  assert.deepEqual(res.results[0].locator.primaryKey, { bill_id: '118-hr-1', version_code: 'ih' });
  assert.deepEqual(res.results[0].facets, { version_code: ['ih'], congress: ['118'] });
});

// --- Requirement 2: derivedFieldSources + sanitizeSearchRecord recovery + planted negative controls ---

test('Req 2: derivedFieldSources validation, merge, runtime disclosure across filters/dates/identifiers/citations/urls, and sanitizeSearchRecord recovery', async () => {
  // Parsing & validation rejects malformed entries fail-closed
  assert.equal(parseSearchSourceTarget({ dataset: 'docs', derivedFieldSources: { '': ['a'] } }), undefined);
  assert.equal(parseSearchSourceTarget({ dataset: 'docs', derivedFieldSources: { document_date: [] } }), undefined);
  assert.equal(parseSearchSourceTarget({ dataset: 'docs', derivedFieldSources: { document_date: ['  '] } }), undefined);
  assert.equal(parseSearchSourceTarget({ dataset: 'docs', derivedFieldSources: 'bad' as any }), undefined);

  const validTarget = parseSearchSourceTarget({
    dataset: 'docs',
    derivedFieldSources: {
      ' document_date ': [' publication_date '],
      cited_reference: ['body_text', 'body_text'],
    },
  });
  assert.deepEqual(validTarget?.derivedFieldSources, {
    document_date: ['publication_date'],
    cited_reference: ['body_text'],
  });

  // Merge semantics across catalog extension + registration map
  const cv = '2'.repeat(64);
  const snapshot = makeSnapshot({
    id: 'spicygov',
    searchCollection: 'legislation',
    datasets: [
      {
        alias: 'congress-bills',
        props: [
          { name: 'bill_id', logicalType: 'string' },
          { name: 'congress', logicalType: 'integer' },
          { name: 'title_text', logicalType: 'string' },
          { name: 'body_text', logicalType: 'string' },
          { name: 'summary_text', logicalType: 'string' },
          { name: 'introduced_date', logicalType: 'date' },
          { name: 'bill_type', logicalType: 'string' },
          { name: 'secret_notes', logicalType: 'string' },
        ],
        disclosedPaths: [
          [{ field: 'bill_id' }],
          [{ field: 'congress' }],
          [{ field: 'title_text' }],
          [{ field: 'body_text' }],
          [{ field: 'summary_text' }],
          [{ field: 'introduced_date' }],
          [{ field: 'bill_type' }],
        ],
        keyFields: ['bill_id'],
      },
    ],
    searchSourceMap: {
      congress_bills: {
        dataset: 'congress-bills',
        keyFields: ['bill_id'],
        keyEncoding: 'raw',
        snippetSourceFields: {
          title: ['title_text'],
          body: ['body_text'],
          summary: ['summary_text'],
        },
        derivedFieldSources: {
          document_date: ['introduced_date'],
          document_type: ['bill_type'],
          identifiers: ['bill_id'],
          cited_reference: ['body_text'],
          citation_roles: ['body_text'],
          source_url: ['bill_id', 'congress'],
          // Planted negative control: 1 disclosed + 1 withheld constituent -> MUST FAIL CLOSED!
          leaky_derived: ['bill_type', 'secret_notes'],
        },
      },
    },
  });

  const resolved = resolveSearchSources(snapshot.catalog, snapshot.searchSourceMap);
  assert.deepEqual(resolved.targets.get('congress_bills')?.derivedFieldSources?.document_date, ['introduced_date']);

  const meta = makeMeta('legislation', cv, {
    filterFields: [
      { name: 'document_type', column: 'document_type' },
      { name: 'cited_reference', column: 'cited_reference' },
      { name: 'leaky_derived', column: 'leaky_derived' },
    ],
    dateFields: [{ name: 'document_date', column: 'document_date' }],
    citedReferenceKinds: ['usc_section', 'public_law'],
    citationRoles: ['defining', 'value', 'amending', 'guard'],
    preparedFields: {
      key: 'member_key',
      title: 'title',
      url: 'source_url',
      identifiers: 'identifiers',
      citation_roles: 'citation_roles',
      text: ['body', 'summary'],
      date_default: 'document_date',
    },
  });

  // 1) scopedCatalogMetadata exposes derived filters, dates, recencySources, identifierSources, citedReferenceKinds, citationRoles — NEVER leaky_derived
  const scoped = scopedCatalogMetadata(snapshot, 'public', meta);
  assert.deepEqual(scoped.filterFields.map((f) => f.name), ['document_type', 'cited_reference']);
  assert.deepEqual(scoped.dateFields.map((f) => f.name), ['document_date']);
  assert.deepEqual(scoped.recencySources, ['congress_bills']);
  assert.deepEqual(scoped.identifierSources, ['congress_bills']);
  assert.deepEqual(scoped.citedReferenceKinds, ['usc_section', 'public_law']);
  assert.deepEqual(scoped.citationRoles, ['defining', 'value', 'amending', 'guard']);

  // 2) Runtime search, recency, identifier, cited_reference + citation_roles, facets, and Inspect record
  const seenWires: any[] = [];
  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') return Response.json(meta);
      if (url.pathname === '/v1/search') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        seenWires.push(body);
        return Response.json({
          collection: 'legislation',
          configVersion: cv,
          request: body,
          results: [
            {
              collection: 'legislation',
              id: 'congress_bills:118-hr-1',
              source_id: 'congress_bills',
              member_key: '118-hr-1',
              title: 'Clean Energy Act',
              source_url: 'https://www.congress.gov/bill/118th-congress/house-bill/1',
              publication_date: '2024-03-01',
              dates: { document_date: '2024-03-01' },
              facets: { document_type: ['hr'], cited_reference: ['usc_section:42-7401'], leaky_derived: ['SECRET'] },
              citation_rank: 0,
              citation_tier: 'defining',
              snippet: { field: 'body', text: 'clean energy section' },
            },
          ],
          hasMore: false,
        });
      }
      if (url.pathname === '/v1/facets') {
        return Response.json({
          collection: 'legislation',
          configVersion: cv,
          facets: {
            document_type: { values: [{ value: 'hr', count: 10 }], missingCount: 0, hasMore: false },
            cited_reference: { values: [{ value: 'usc_section:42-7401', count: 3 }], missingCount: 0, hasMore: false },
            leaky_derived: { values: [{ value: 'LEAK', count: 1 }] },
          },
        });
      }
      if (url.pathname === '/v1/record') {
        // Mimic spicyengine /v1/record: nests title, source_url, document_date inside `record`
        return Response.json({
          configVersion: cv,
          id: 'congress_bills:118-hr-1',
          source_id: 'congress_bills',
          member_key: '118-hr-1',
          record: {
            bill_id: '118-hr-1',
            title: 'Clean Energy Act',
            body: 'Full prepared bill body text.',
            summary: 'Prepared summary.',
            document_date: '2024-03-01',
            document_type: 'hr',
            identifiers: ['118-hr-1'],
            cited_reference: ['usc_section:42-7401'],
            source_url: 'https://www.congress.gov/bill/118th-congress/house-bill/1',
            // Planted leaks: partial-withheld derived field, raw withheld column, unmapped shard column
            leaky_derived: 'MUST_NOT_LEAK',
            secret_notes: 'MUST_NOT_LEAK',
            unmapped_internal_score: 999,
          },
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });

  const searchRes = (await client.search(
    {
      dataset: 'congress-bills',
      query: 'clean energy',
      identifier: '118-hr-1',
      sort: 'recency',
      date_from: '2024-01-01',
      filters: { document_type: ['hr'] },
      filters_all: { cited_reference: ['usc_section:42-7401'] },
      citation_roles: ['defining', 'guard'],
    },
    { snapshot },
  )) as any;
  assert.deepEqual(seenWires[0].search_fields, {
    text: ['body', 'summary'],
    include_title: true,
    include_identifiers: true,
  });
  const hit = searchRes.results[0];
  assert.equal(hit.source_url, 'https://www.congress.gov/bill/118th-congress/house-bill/1');
  assert.equal(hit.publication_date, '2024-03-01');
  assert.deepEqual(hit.dates, { document_date: '2024-03-01' });
  assert.deepEqual(hit.facets, { document_type: ['hr'], cited_reference: ['usc_section:42-7401'] });
  assert.equal(hit.citation_rank, 0);
  assert.equal(hit.citation_tier, 'defining');

  // Planted negative control: filtering on partially-withheld derived field MUST fail closed (400)!
  await assert.rejects(
    () => client.search({ dataset: 'congress-bills', filters: { leaky_derived: ['x'] } }, { snapshot }),
    { code: 'invalid_search_request', status: 400 },
  );
  await assert.rejects(
    () => client.facets({ dataset: 'congress-bills', field: 'leaky_derived' }, { snapshot }),
    { code: 'invalid_search_request', status: 400 },
  );

  // Batch facets returns disclosed derived fields and drops leaky_derived
  const facetsRes = (await client.facets({ dataset: 'congress-bills', query: 'clean' }, { snapshot })) as any;
  assert.deepEqual(Object.keys(facetsRes.facets).sort(), ['cited_reference', 'document_type']);

  // Inspect record recovers prepared shard fields AND copies nested display fields onto safeOut — ZERO leaks!
  const rec = (await client.record('congress_bills:118-hr-1', { snapshot })) as any;
  assert.equal(rec.title, 'Clean Energy Act');
  assert.equal(rec.source_url, 'https://www.congress.gov/bill/118th-congress/house-bill/1');
  assert.equal(rec.publication_date, '2024-03-01');
  assert.deepEqual(rec.record, {
    bill_id: '118-hr-1',
    title: 'Clean Energy Act',
    body: 'Full prepared bill body text.',
    summary: 'Prepared summary.',
    document_date: '2024-03-01',
    document_type: 'hr',
    identifiers: ['118-hr-1'],
    cited_reference: ['usc_section:42-7401'],
    source_url: 'https://www.congress.gov/bill/118th-congress/house-bill/1',
  });
  assert.equal(Object.hasOwn(rec.record, 'leaky_derived'), false);
  assert.equal(Object.hasOwn(rec.record, 'secret_notes'), false);
  assert.equal(Object.hasOwn(rec.record, 'unmapped_internal_score'), false);

  // Direct unit check: sanitizeSearchRecord with withheld URL constituent NEVER leaks source_url
  const maps = buildCatalogMaps(snapshot, 'public');
  const blockedUrlTarget = {
    ...maps.sourceTargets.get('congress_bills')!,
    derivedFieldSources: { source_url: ['bill_id', 'secret_notes'] },
  };
  const safeBlocked = sanitizeSearchRecord(
    {
      source_id: 'congress_bills',
      id: 'congress_bills:118-hr-1',
      member_key: '118-hr-1',
      record: { bill_id: '118-hr-1', source_url: 'https://secret.example/private', secret_notes: 'NO' },
    },
    'congress_bills',
    '118-hr-1',
    getAllowed(maps, 'congress-bills', meta),
    maps.allowedPathsByAlias.get('congress-bills')!,
    blockedUrlTarget,
    true,
    [],
    { catalogId: 'spicygov', dataset: 'congress-bills', versionId: null },
    meta,
  );
  assert.equal(safeBlocked.source_url, undefined);
  assert.equal(Object.hasOwn(safeBlocked.record as Record<string, unknown>, 'source_url'), false);
  assert.equal(Object.hasOwn(safeBlocked.record as Record<string, unknown>, 'secret_notes'), false);
});

// --- Requirement 3: spicysearch query planner (/v1/search/interpreted) + adversarial disclosure refusal ---

test('Req 3: natural-language queries route to /v1/search/interpreted, fallback on 404/405/501/400, and refuse planner-injected undisclosed predicates', async () => {
  const cv = '3'.repeat(64);
  const snapshot = makeSnapshot({
    id: 'ct',
    searchCollection: 'ct',
    datasets: [
      {
        alias: 'detail',
        props: [
          { name: 'id', logicalType: 'string' },
          { name: 'title', logicalType: 'string' },
          { name: 'body', logicalType: 'string' },
          { name: 'secret_filter', logicalType: 'string' },
          { name: 'secret_body', logicalType: 'string' },
        ],
        disclosedPaths: [[{ field: 'id' }], [{ field: 'title' }], [{ field: 'body' }]],
        keyFields: ['id'],
      },
    ],
    searchSourceMap: {
      archive: {
        dataset: 'detail',
        keyFields: ['id'],
        keyEncoding: 'raw',
        directTextFields: ['body'],
      },
    },
  });

  let mode: 'ok' | 'status_501' | 'status_404' | 'inject_filter' | 'widen_fields' | 'swap_source' = 'ok';
  const calls: Array<{ path: string; body: any }> = [];
  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        return Response.json(
          makeMeta('ct', cv, {
            queryPlanner: 'spicysearch',
            filterFields: [{ name: 'secret_filter', column: 'secret_filter' }],
            preparedFields: { key: 'member_key', title: 'title', url: null, identifiers: null, text: ['body', 'secret_body'], date_default: null },
          }),
        );
      }
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ path: url.pathname, body });
      if (url.pathname === '/v1/search/interpreted') {
        if (mode === 'status_501') return Response.json({ error: 'Not implemented' }, { status: 501 });
        if (mode === 'status_404') return Response.json({ error: 'Not found' }, { status: 404 });
        const plannedReq =
          mode === 'inject_filter'
            ? { ...body, matching: 'any', filters: { secret_filter: ['classified'] } }
            : mode === 'widen_fields'
              ? { ...body, matching: 'any', search_fields: { text: ['body', 'secret_body'], include_title: true, include_identifiers: false } }
              : mode === 'swap_source'
                ? { ...body, matching: 'any', source_id: 'other_source' }
                : { ...body, matching: 'any' };
        return Response.json({
          collection: 'ct',
          configVersion: cv,
          request: plannedReq,
          interpretation: { planner: 'spicysearch', mode: 'natural_language' },
          results: [
            {
              collection: 'ct',
              id: 'archive:1',
              source_id: 'archive',
              member_key: '1',
              title: mode === 'ok' ? 'Section 230 Hearing' : 'LEAKED_PLANNER_HIT',
            },
          ],
          hasMore: false,
        });
      }
      return Response.json({
        collection: 'ct',
        configVersion: cv,
        request: body,
        results: [{ collection: 'ct', id: 'archive:2', source_id: 'archive', member_key: '2', title: 'Literal Fallback Hit' }],
        hasMore: false,
      });
    },
  });

  // 1) Happy path: omits default matching, preserves search_fields/configVersion/collection, returns interpretation
  const ok = (await client.search({ dataset: 'detail', query: 'How does Section 230 protect platforms?' }, { snapshot })) as any;
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, '/v1/search/interpreted');
  assert.equal(Object.hasOwn(calls[0]!.body, 'matching'), false);
  assert.deepEqual(calls[0]!.body.search_fields, { text: ['body'], include_title: true, include_identifiers: false });
  assert.deepEqual(ok.interpretation, { planner: 'spicysearch', mode: 'natural_language' });
  assert.equal(ok.results[0].title, 'Section 230 Hearing');

  // 2) searchMode: 'literal' bypasses /v1/search/interpreted
  calls.length = 0;
  const lit = (await client.search({ dataset: 'detail', query: 'Section 230', searchMode: 'literal' }, { snapshot })) as any;
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, '/v1/search');
  assert.equal(lit.results[0].title, 'Literal Fallback Hit');

  // 3) 501 and 404 safely fall back to POST /v1/search
  for (const fallbackMode of ['status_501', 'status_404'] as const) {
    mode = fallbackMode;
    calls.length = 0;
    const fb = (await client.search({ dataset: 'detail', query: 'Section 230' }, { snapshot })) as any;
    assert.deepEqual(calls.map((c) => c.path), ['/v1/search/interpreted', '/v1/search']);
    assert.equal(fb.results[0].title, 'Literal Fallback Hit');
    assert.equal(fb.interpretation, undefined);
  }

  // 4) Planted adversarial planner attacks: undisclosed filter, widened search_fields, swapped source_id -> ALL REFUSED + safe literal fallback!
  for (const attackMode of ['inject_filter', 'widen_fields', 'swap_source'] as const) {
    mode = attackMode;
    calls.length = 0;
    const safe = (await client.search({ dataset: 'detail', query: 'Section 230' }, { snapshot })) as any;
    assert.deepEqual(calls.map((c) => c.path), ['/v1/search/interpreted', '/v1/search'], `attack ${attackMode} must fall back`);
    assert.equal(safe.results[0].title, 'Literal Fallback Hit');
    assert.equal(safe.interpretation, undefined);
  }
});

// --- Requirement 4: Single-catalog multi-source search without dataset + spicyentities `label` preservation + P0 security ---

test('Req 4: single-catalog search without dataset fans out cleanly and preserves spicyentities label without weakening P0 pruned-schema isolation', async () => {
  const cvSe = '4'.repeat(64);
  const seSnap = makeSnapshot({
    id: 'spicyentities',
    title: 'SpicyEntities',
    searchCollection: 'spicy_entities',
    datasets: [
      {
        alias: 'organizations',
        props: [{ name: 'org_id' }, { name: 'canonical_name' }, { name: 'ein_private' }],
        disclosedPaths: [[{ field: 'org_id' }], [{ field: 'canonical_name' }]],
        keyFields: ['org_id'],
      },
      {
        alias: 'entity-labels',
        props: [{ name: 'entity_id' }, { name: 'label' }],
        disclosedPaths: [[{ field: 'entity_id' }], [{ field: 'label' }]],
        keyFields: ['entity_id'],
      },
      {
        alias: 'people',
        props: [{ name: 'person_id' }, { name: 'canonical_name' }],
        disclosedPaths: [[{ field: 'person_id' }], [{ field: 'canonical_name' }]],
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
        keyFields: ['entity_id'],
        keyEncoding: 'raw',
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

  const sentWires: any[] = [];
  const searchEngine = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        return Response.json(
          makeMeta('spicy_entities', cvSe, {
            preparedFields: { key: 'member_key', title: 'title', url: null, identifiers: null, text: ['canonical_name', 'label', 'ein_private'], date_default: null },
          }),
        );
      }
      const wire = JSON.parse(String(init?.body ?? '{}'));
      sentWires.push(wire);
      if (wire.source_id === 'entity_labels') {
        return Response.json({
          collection: 'spicy_entities',
          configVersion: cvSe,
          request: wire,
          results: [{ collection: 'spicy_entities', id: 'entity_labels:org:boeing', source_id: 'entity_labels', member_key: 'org:boeing', title: 'BOEING CO', score: '12.0' }],
          hasMore: false,
        });
      }
      if (wire.source_id === 'organizations') {
        return Response.json({
          collection: 'spicy_entities',
          configVersion: cvSe,
          request: wire,
          results: [{ collection: 'spicy_entities', id: 'organizations:org:boeing', source_id: 'organizations', member_key: 'org:boeing', title: 'THE BOEING COMPANY', score: '15.0' }],
          hasMore: false,
        });
      }
      return Response.json({ collection: 'spicy_entities', configVersion: cvSe, request: wire, results: [], hasMore: false });
    },
  });

  // Single-catalog search WITHOUT dataset succeeds and preserves `label` on entity_labels!
  const singleRes = (await searchEngine.search({ query: 'Boeing' }, { snapshot: seSnap })) as any;
  assert.equal(singleRes.status, 'succeeded');
  assert.equal(singleRes.results.length, 2);
  const labelWire = sentWires.find((w) => w.source_id === 'entity_labels');
  const orgWire = sentWires.find((w) => w.source_id === 'organizations');
  const peopleWire = sentWires.find((w) => w.source_id === 'people');
  assert.deepEqual(labelWire?.search_fields, { text: ['label'], include_title: true, include_identifiers: false });
  assert.deepEqual(orgWire?.search_fields, { text: ['canonical_name'], include_title: true, include_identifiers: false });
  assert.deepEqual(peopleWire?.search_fields, { text: ['canonical_name'], include_title: true, include_identifiers: false });
  // Never leaks withheld ein_private on ANY branch!
  assert.ok(sentWires.every((w) => !w.search_fields.text.includes('ein_private')));

  // Edge MCP catalog_search(catalogId="spicyentities", query="Boeing") WITHOUT dataset succeeds too!
  const mockStore = {
    async list() { return { catalogs: [], unavailable: [] }; },
    async snapshot(id: string) {
      if (id === 'spicyentities') return seSnap;
      throw Object.assign(new Error('not found'), { code: 'unknown_catalog', status: 404 });
    },
    async companion() { return new Uint8Array(); },
  };
  const container = createPlatformContainer({
    provider: 'node-local',
    catalogService: mockStore as any,
    searchEngine,
  });
  setTestPlatformContainer(container);
  try {
    const mcpRes = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: { name: 'catalog_search', arguments: { catalogId: 'spicyentities', query: 'Boeing' } },
      },
      { access: mockStore as any, store: mockStore as any, searchEngine },
    )) as any;
    assert.equal(mcpRes.error, undefined);
    assert.equal(mcpRes.result.structuredContent.results.length, 2);
  } finally {
    setTestPlatformContainer(undefined);
  }

  // Planted P0 pruned-schema negative control: source_a discloses `col_x`, source_b had `col_x` withheld & pruned.
  const prunedSnap = makeSnapshot({
    id: 'pruned-cat',
    searchCollection: 'mixed_col',
    datasets: [
      { alias: 'ds-a', props: [{ name: 'id' }, { name: 'col_x' }, { name: 'common' }], disclosedPaths: [[{ field: 'id' }], [{ field: 'col_x' }], [{ field: 'common' }]], keyFields: ['id'] },
      // catalog_output.py stripped `col_x` from ds-b's properties AND disclosedPaths!
      { alias: 'ds-b', props: [{ name: 'id' }, { name: 'common' }], disclosedPaths: [[{ field: 'id' }], [{ field: 'common' }]], keyFields: ['id'] },
    ],
    searchSourceMap: {
      source_a: { dataset: 'ds-a', keyFields: ['id'], keyEncoding: 'raw', directTextFields: ['col_x', 'common'] },
      source_b: { dataset: 'ds-b', keyFields: ['id'], keyEncoding: 'raw', directTextFields: ['common'] },
    },
  });
  const p0Wires: any[] = [];
  const p0Client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        return Response.json(makeMeta('mixed_col', cvSe, { preparedFields: { key: 'member_key', title: null, url: null, identifiers: null, text: ['col_x', 'common'], date_default: null } }));
      }
      const w = JSON.parse(String(init?.body ?? '{}'));
      p0Wires.push(w);
      return Response.json({ collection: 'mixed_col', configVersion: cvSe, request: w, results: [], hasMore: false });
    },
  });
  await p0Client.search({ query: 'test' }, { snapshot: prunedSnap });
  const wireA = p0Wires.find((w) => w.source_id === 'source_a');
  const wireB = p0Wires.find((w) => w.source_id === 'source_b');
  assert.ok(wireA && wireB, 'heterogeneous collection must run isolated per-source branches');
  assert.deepEqual(wireA.search_fields.text, ['col_x', 'common']);
  assert.deepEqual(wireB.search_fields.text, ['common'], 'source_b must NEVER search pruned/withheld col_x');
});

// --- Requirement 5: Edge MCP Parquet page budgets, UTF-8/DATE/TIMESTAMP pruning, parallel multi-RG pointLookup, & structured diagnostics ---

function buildPyArrowParquet(pythonSnippet: string): Uint8Array {
  const py = resolve(process.cwd(), '../.venv/bin/python');
  const script = `import io, sys, pyarrow as pa, pyarrow.parquet as pq\nbuf = io.BytesIO()\n${pythonSnippet}\n${pythonSnippet.includes('pq.write_table') ? '' : 'pq.write_table(table, buf)\n'}sys.stdout.buffer.write(buf.getvalue())\n`;
  return new Uint8Array(execFileSync(py, ['-c', script], { maxBuffer: 64 * 1024 * 1024 }));
}

test('Req 5a: high page value count (>256k values) succeeds with compact level buffers while >2M values remains blocked', async () => {
  // 350,000 values in ONE page (exceeds old 262,144 limit, reproducing federal-register-documents)
  const varint = (value: number): number[] => (value < 128 ? [value] : [128 | (value & 127), ...varint(value >>> 7)]);
  const pageBytes = (type: number, rawSize: number, body: Buffer, fields: number[]) =>
    Buffer.concat([Buffer.from([0x15, type * 2, 0x15, ...varint(2 * rawSize), 0x15, ...varint(2 * body.length), ...fields, 0, 0]), body]);
  const count = 350_000;
  const defs = Buffer.from([...varint(count * 2), 1]); // RLE run of `count` 1s (all non-null)
  const vals = Buffer.alloc(count * 4);
  vals.writeInt32LE(777_123, 349_990 * 4);
  const compressedVals = zstdCompressSync(vals);
  const body = Buffer.concat([defs, compressedVals]);
  const v2Page = pageBytes(
    3,
    defs.length + vals.length,
    body,
    [0x5c, 0x15, ...varint(2 * count), 0x15, 0, 0x15, ...varint(2 * count), 0x15, 0, 0x15, 2 * defs.length, 0x15, 0, 0x11],
  );
  const file = Buffer.concat([Buffer.from('PAR1'), v2Page]);
  const group: FileMetaData['row_groups'][number] = {
    num_rows: BigInt(count),
    total_byte_size: BigInt(v2Page.length),
    columns: [
      {
        file_offset: 4n,
        meta_data: {
          path_in_schema: ['doc_id'],
          type: 'INT32',
          codec: 'ZSTD',
          encodings: ['PLAIN', 'RLE'],
          data_page_offset: 4n,
          num_values: BigInt(count),
          total_compressed_size: BigInt(v2Page.length),
          total_uncompressed_size: BigInt(defs.length + vals.length),
        },
      },
    ],
  };
  const metadata: FileMetaData = {
    version: 2,
    schema: [
      { name: 'schema', repetition_type: 'REQUIRED', num_children: 1 },
      { name: 'doc_id', type: 'INT32', repetition_type: 'OPTIONAL' },
    ],
    num_rows: BigInt(count),
    row_groups: [group],
    metadata_length: 0,
  };
  const telemetry = { pagesScanned: 0, uncompressedPageBytes: 0 };
  const rows = await readParquetWindow(
    async (start, len) => file.subarray(start, start + len),
    group,
    parquetSchema(metadata),
    ['doc_id'],
    349_990,
    349_991,
    {},
    new ParquetWindowBudget(telemetry),
  );
  assert.deepEqual(rows, [{ doc_id: 777_123 }]);
  assert.equal(telemetry.pagesScanned, 1);

  // Planted negative control: > MAX_PAGE_VALUES (2M) STILL fails closed with remote_budget!
  const hugeCount = MAX_PAGE_VALUES + 1;
  const bombPage = pageBytes(
    3,
    16,
    Buffer.from([0]),
    [0x5c, 0x15, ...varint(2 * hugeCount), 0x15, 0, 0x15, ...varint(2 * hugeCount), 0x15, 0, 0x15, 0, 0x15, 0, 0x12],
  );
  const bombFile = Buffer.concat([Buffer.from('PAR1'), bombPage]);
  const bombGroup: FileMetaData['row_groups'][number] = {
    num_rows: BigInt(hugeCount),
    total_byte_size: BigInt(bombPage.length),
    columns: [
      {
        file_offset: 4n,
        meta_data: {
          path_in_schema: ['doc_id'],
          type: 'INT32',
          codec: 'UNCOMPRESSED',
          encodings: ['PLAIN'],
          data_page_offset: 4n,
          num_values: BigInt(hugeCount),
          total_compressed_size: BigInt(bombPage.length),
          total_uncompressed_size: 16n,
        },
      },
    ],
  };
  await assert.rejects(
    () =>
      readParquetWindow(
        async (start, len) => bombFile.subarray(start, start + len),
        bombGroup,
        parquetSchema(metadata),
        ['doc_id'],
        0,
        1,
        {},
        new ParquetWindowBudget({ pagesScanned: 0 }),
      ),
    { code: 'remote_budget', status: 413 },
  );
});

test('Req 5b: wide 14 MiB hearing-transcript ZSTD page succeeds, UTF-8/DATE/TIMESTAMP row-group stats prune RGs, and unclustered multi-RG pointLookup runs in parallel batches', async () => {
  clearParquetFooterCache();
  // 1) Hearing transcript 14 MiB uncompressed ZSTD page (> old 8 MiB limit, <= new 32 MiB limit) + UTF-8 & TIMESTAMP pruning
  const transcriptParquet = buildPyArrowParquet([
    'import datetime',
    'pkg_ids = [f"CHRG-119hhrg{10000 + i:05d}" for i in range(40)]',
    'modified = [datetime.datetime(2026, 1, 1 + (i // 10), 12, 0, 0, tzinfo=datetime.timezone.utc) for i in range(40)]',
    'texts = ["short transcript" for _ in range(40)]',
    'texts[25] = "Mr. Chairman, thank you for holding this hearing. " * (290 * 1024)',
    'table = pa.table({"package_id": pkg_ids, "last_modified": pa.array(modified, type=pa.timestamp("us", tz="UTC")), "transcript_text": texts})',
    'pq.write_table(table, buf, compression="zstd", row_group_size=10, use_dictionary=False)',
  ].join('\n'));

  const memStore = (bytes: Uint8Array, onGet?: () => Promise<void>) => {
    let inFlight = 0;
    let maxInFlight = 0;
    return {
      get maxInFlight() { return maxInFlight; },
      store: {
        async head() { return { size: bytes.byteLength, etag: '"etag-1"' }; },
        async getBytes(_key: string, opts?: { offset?: number; length?: number }) {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            if (onGet) await onGet();
            const start = opts?.offset ?? 0;
            const len = opts?.length ?? (bytes.byteLength - start);
            return bytes.subarray(start, start + len);
          } finally {
            inFlight--;
          }
        },
      },
    };
  };

  const t1 = memStore(transcriptParquet);
  const out1 = await queryRemoteParquetShards({
    shards: [{ url: 'r2://bucket/hearing_transcripts.parquet', objectKey: 'hearing_transcripts.parquet', byteSize: transcriptParquet.byteLength }],
    objectStore: t1.store as any,
    filters: [
      { column: 'package_id', op: 'eq', value: 'CHRG-119hhrg10025' },
      { column: 'last_modified', op: 'eq', value: '2026-01-03T12:00:00Z' },
    ],
    limit: 1,
    pointLookup: true,
    deadline: Date.now() + 15_000,
  });
  assert.equal(out1.outcome, 'complete');
  assert.equal(out1.rows.length, 1);
  assert.equal(out1.rows[0]!.package_id, 'CHRG-119hhrg10025');
  assert.ok(String(out1.rows[0]!.transcript_text).length > 13 * 1024 * 1024, 'full 14 MiB transcript recovered');
  // UTF-8 + TIMESTAMP min/max pruning skipped 3 of 4 row groups!
  assert.equal(out1.telemetry.rowGroupsTotal, 4);
  assert.equal(out1.telemetry.rowGroupsPruned, 3);
  assert.equal(out1.telemetry.rowGroupsScanned, 1);

  // 2) DATE pruning + unclustered multi-RG parallel pointLookup (reproducing lobbying-activities)
  clearParquetFooterCache();
  const lobbyingParquet = buildPyArrowParquet([
    'import datetime',
    'uuids, idxs, dates, summaries = [], [], [], []',
    'for rg in range(8):',
    '    for row in range(10):',
    '        # Deliberately span "0000...".."ffff..." in every RG so stats cannot prune, testing parallel RG batches!',
    '        u = "0000-aa" if row == 0 else ("ffff-zz" if row == 9 else f"5555-rg{rg}-row{row}")',
    '        uuids.append(u)',
    '        idxs.append(row)',
    '        dates.append(datetime.date(2025, 1, 1 + rg))',
    '        summaries.append(f"summary-{rg}-{row}")',
    'table = pa.table({"filing_uuid": uuids, "activity_index": pa.array(idxs, type=pa.int64()), "filing_date": pa.array(dates, type=pa.date32()), "summary": summaries})',
    'pq.write_table(table, buf, compression="zstd", row_group_size=10)',
  ].join('\n'));

  // Test DATE row-group pruning: filing_date == 2025-01-06 prunes 7 of 8 row groups!
  const tDate = memStore(lobbyingParquet);
  const outDate = await queryRemoteParquetShards({
    shards: [{ url: 'r2://bucket/lobbying.parquet', objectKey: 'lobbying.parquet', byteSize: lobbyingParquet.byteLength }],
    objectStore: tDate.store as any,
    filters: [{ column: 'filing_date', op: 'eq', value: '2025-01-06' }],
    limit: 5,
    deadline: Date.now() + 15_000,
  });
  assert.equal(outDate.outcome, 'more');
  assert.equal(outDate.telemetry.rowGroupsPruned, 7);
  assert.equal(outDate.telemetry.rowGroupsScanned, 1);

  // Test unclustered multi-RG pointLookup: scans in parallel batches (maxInFlight > 1) and finds unique row in RG 6!
  const tPar = memStore(lobbyingParquet, () => new Promise((r) => setTimeout(r, 15)));
  const outPar = await queryRemoteParquetShards({
    shards: [{ url: 'r2://bucket/lobbying_par.parquet', objectKey: 'lobbying_par.parquet', byteSize: lobbyingParquet.byteLength }],
    objectStore: tPar.store as any,
    filters: [
      { column: 'filing_uuid', op: 'eq', value: '5555-rg6-row4' },
      { column: 'activity_index', op: 'eq', value: 4 },
    ],
    limit: 1,
    pointLookup: true,
    deadline: Date.now() + 15_000,
  });
  assert.equal(outPar.outcome, 'complete');
  assert.equal(outPar.rows.length, 1);
  assert.equal(outPar.rows[0]!.summary, 'summary-6-4');
  assert.ok(tPar.maxInFlight > 1, `expected parallel RG batch fetches, got maxInFlight=${tPar.maxInFlight}`);
});

test('Req 5c: Edge MCP catalog_read returns structured error diagnostics and telemetry on budget/timeout instead of opaque empty rows', async () => {
  clearParquetFooterCache();
  // Oversized 35 MiB ZSTD page (> MAX_PAGE_BYTES = 32 MiB) triggers structured remote_budget diagnostics via CloudflareEdgeCatalogService
  const bombParquet = buildPyArrowParquet([
    'ids = [f"doc-{i}" for i in range(10)]',
    'bodies = ["ok" for _ in range(10)]',
    'bodies[5] = "oversized transcript " * (1750 * 1024)',
    'table = pa.table({"id": ids, "body": bodies})',
    'pq.write_table(table, buf, compression="zstd", row_group_size=10, use_dictionary=False)',
  ].join('\n'));
  const sha = createHash('sha256').update(bombParquet).digest('hex');

  const catalogDoc = {
    specVersion: '0.1',
    kind: 'catalog',
    id: 'urn:ddk:catalog:diag-test',
    audience: 'public',
    project: { id: 'urn:ddk:project:diag', version: '1.0.0' },
    datasets: [
      {
        id: 'urn:ddk:dataset:docs',
        alias: 'docs',
        definition: { contractId: 'c:docs', object: 'docs', version: '1', source: { uri: 'u' } },
      },
    ],
    versions: [{ id: 'v1', dataset: 'docs', retention: 'available', referenceDisclosure: 'disclosed' }],
    representations: [
      { id: 'r1', version: 'v1', mediaType: 'application/vnd.apache.parquet', availability: 'available', location: 'r2://ddk-catalog/diag/data/docs.parquet' },
    ],
    releases: [{ id: 'rel1', membership: 'complete', members: ['v1'] }],
    selections: [{ authority: 'publisher', purpose: 'current', release: 'rel1' }],
    currentSelection: { authority: 'publisher', purpose: 'current' },
    identities: [{ dataset: 'docs', kind: 'key', scope: 'dataset', fields: [{ virtual: false, path: [{ field: 'id' }] }] }],
    relationships: [],
    recipes: [],
    checks: [],
    files: [{ path: 'data/docs.parquet', role: 'representation', sha256: sha, sizeBytes: bombParquet.byteLength }],
    extensions: {
      'urn:ddk:catalog:assembly': {
        disclosedDefinitionPaths: { docs: [[{ field: 'id' }], [{ field: 'body' }]] },
        datasetDefinitions: {
          docs: { name: 'docs', properties: [{ name: 'id', logicalType: 'string' }, { name: 'body', logicalType: 'string' }] },
        },
      },
    },
  };
  const reportBytes = new TextEncoder().encode(JSON.stringify({ specVersion: '0.1', kind: 'report', status: 'passed', checks: [] }));
  const reportSha = createHash('sha256').update(reportBytes).digest('hex');
  const catalogBytes = new TextEncoder().encode(JSON.stringify(catalogDoc));
  const catalogSha = createHash('sha256').update(catalogBytes).digest('hex');
  const lockBytes = new TextEncoder().encode(
    JSON.stringify({
      specVersion: '0.1',
      kind: 'lock',
      audience: 'public',
      catalog: { path: 'catalog.ddk.json', sha256: catalogSha, sizeBytes: catalogBytes.byteLength },
      extensions: {
        'urn:ddk:catalog:output-set': [
          { path: 'catalog.ddk.json', role: 'catalog', sha256: catalogSha, sizeBytes: catalogBytes.byteLength },
          { path: 'catalog.report.json', role: 'report', sha256: reportSha, sizeBytes: reportBytes.byteLength },
          { path: 'data/docs.parquet', role: 'representation', sha256: sha, sizeBytes: bombParquet.byteLength },
        ],
      },
    }),
  );
  const lockSha = createHash('sha256').update(lockBytes).digest('hex');
  const objects = new Map<string, Uint8Array>([
    ['diag/catalog.ddk.json', catalogBytes],
    ['diag/catalog.report.json', reportBytes],
    ['diag/catalog.lock.json', lockBytes],
    ['diag/data/docs.parquet', bombParquet],
  ]);
  const r2Store = {
    async head(key: string) {
      const b = objects.get(key);
      if (!b) throw new Error(`missing ${key}`);
      return { size: b.byteLength, etag: `"${key}"` };
    },
    async getBytes(key: string, opts?: { offset?: number; length?: number }) {
      const b = objects.get(key);
      if (!b) throw new Error(`missing ${key}`);
      const start = opts?.offset ?? 0;
      const len = opts?.length ?? (b.byteLength - start);
      return b.subarray(start, start + len);
    },
  };
  const svc = new CloudflareEdgeCatalogService(
    r2Store as any,
    [{ id: 'diag', prefix: 'diag', audience: 'public', lockSha256: lockSha }],
    'public',
    false,
  );
  const mcpRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: {
        name: 'catalog_read',
        arguments: {
          catalogId: 'diag',
          dataset: 'docs',
          filters: [{ column: 'id', op: 'eq', value: 'doc-5' }],
          limit: 1,
        },
      },
    },
    { access: svc as any, store: svc as any },
  )) as any;
  const content = mcpRes.result.structuredContent;
  assert.equal(content.status, 'unknown');
  assert.equal(content.outcome, 'incomplete');
  assert.equal(content.error.code, 'remote_budget');
  assert.equal(content.error.retryable, false);
  assert.ok(typeof content.error.suggestion === 'string' && content.error.suggestion.includes('columns'));
  assert.ok(content.readEvidence?.details?.rangeRequests >= 1);
  assert.ok(content.readEvidence?.details?.bytesFetched > 0);
  assert.ok(MAX_PAGE_BYTES === 32 * 1024 * 1024);
});
