import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import {
  exactSafeInteger,
  exactToIntegralBigInt,
  isBinaryField,
  parseRequest,
} from '../../src/domain/exact';
import {
  extractLookupKeys,
  extractReadPresets,
  isCompositeDeclaredField,
  LOOKUP_KEYS_EXT,
} from '../../src/domain/read-presets';
import { buildDataMapGraph } from '../../src/lib/layers';
import { FieldTree } from '../../src/features/field-dictionary/FieldTree';
import { DataMapInspector } from '../../src/components/datamap/DataMapInspector';
import { definedColumnKind } from '../../src/server/read-disclosure';
import { buildWirePayload, buildSingleFacetWire } from '../../src/server/serenedb-policy';
import { SereneDbSearchClient } from '../../src/server/serenedb-search';
import { pageLimit, ViewerError } from '../../src/server/shared';
import { queryRemoteParquetShards } from '../../src/server/hyparquet-shards';
import { catalogRouteMetadata, withSearchReadFallback } from '../../src/server/catalog-routes';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import { createCatalogMcpServer } from '../../src/pages/api/mcp';
import type { CatalogSnapshot } from '../../src/domain/types';

function buildPyArrowParquet(pythonSnippet: string): Uint8Array {
  const py = resolve(process.cwd(), '../.venv/bin/python');
  const script = `import io, sys, pyarrow as pa, pyarrow.parquet as pq\n${pythonSnippet}\nbuf = io.BytesIO()\npq.write_table(table, buf)\nsys.stdout.buffer.write(buf.getvalue())\n`;
  return new Uint8Array(execFileSync(py, ['-c', script]));
}

function makeMinimalSnapshot(overrides?: Partial<CatalogSnapshot>): CatalogSnapshot {
  const base: CatalogSnapshot = {
    id: 'test-cat',
    audience: 'public',
    capabilities: {
      read: true,
      structuredRead: true,
      query: false,
      search: false,
      rowAction: true,
    },
    identity: {
      lockSha256: 'a'.repeat(64),
      catalogSha256: 'b'.repeat(64),
    },
    catalog: {
      specVersion: '0.1',
      kind: 'catalog',
      id: 'urn:ddk:catalog:test-cat',
      project: { id: 'urn:ddk:project:test-cat', version: '1.0.0' },
      products: [],
      ports: [],
      datasets: [
        {
          id: 'urn:ddk:dataset:oira_reviews',
          alias: 'oira_reviews',
          rowMeaning: 'One OIRA review row',
          definition: {
            contractId: 'urn:ddk:contract:oira_reviews',
            object: 'oira_reviews',
            version: '1.0.0',
            source: { uri: 'urn:test:oira_reviews' },
          },
        },
        {
          id: 'urn:ddk:dataset:meetings',
          alias: 'meetings',
          rowMeaning: 'One congressional meeting row',
          definition: {
            contractId: 'urn:ddk:contract:meetings',
            object: 'meetings',
            version: '1.0.0',
            source: { uri: 'urn:test:meetings' },
          },
        },
      ],
      versions: [
        {
          id: 'urn:ddk:version:oira_reviews:v1',
          dataset: 'oira_reviews',
          retention: 'available',
          referenceDisclosure: 'disclosed',
        },
        {
          id: 'urn:ddk:version:meetings:v1',
          dataset: 'meetings',
          retention: 'available',
          referenceDisclosure: 'disclosed',
        },
      ],
      representations: [
        {
          id: 'urn:ddk:rep:oira_reviews:v1',
          version: 'urn:ddk:version:oira_reviews:v1',
          format: 'parquet',
          availability: 'available',
          location: 'https://example.invalid/oira_reviews.parquet',
        },
        {
          id: 'urn:ddk:rep:meetings:v1',
          version: 'urn:ddk:version:meetings:v1',
          format: 'parquet',
          availability: 'available',
          location: 'https://example.invalid/meetings.parquet',
        },
      ],
      releases: [
        {
          id: 'urn:ddk:release:r1',
          membership: 'complete',
          members: ['urn:ddk:version:oira_reviews:v1', 'urn:ddk:version:meetings:v1'],
        },
      ],
      selections: [
        {
          authority: 'publisher',
          purpose: 'current',
          release: 'urn:ddk:release:r1',
        },
      ],
      currentSelection: { authority: 'publisher', purpose: 'current' },
      identities: [
        {
          dataset: 'oira_reviews',
          kind: 'key',
          scope: 'dataset',
          fields: [{ path: [{ field: 'review_id' }] }],
        },
      ],
      relationships: [],
      recipes: [],
      checks: [],
      files: [],
      extensions: {
        'urn:ddk:catalog:assembly': {
          disclosedDefinitionPaths: {
            oira_reviews: [
              [{ field: 'review_id' }],
              [{ field: 'rin' }],
              [{ field: 'docket_id' }],
            ],
            meetings: [
              [{ field: 'event_id' }],
              [{ field: 'title' }],
            ],
          },
          projectExtensions: [],
        },
        [LOOKUP_KEYS_EXT]: [
          {
            dataset: 'oira_reviews',
            fields: ['rin'],
            cardinality: 'one-to-many',
            meaning: 'A RIN can undergo multiple OIRA reviews over time',
          },
          {
            dataset: 'oira_reviews',
            fields: ['docket_id'],
            cardinality: 'partial',
            meaning: 'Present when linked to a Regulations.gov docket',
          },
        ],
      },
    } as unknown as CatalogSnapshot['catalog'],
    definitions: {
      oira_reviews: {
        name: 'oira_reviews',
        properties: [
          { name: 'review_id', logicalType: 'string', physicalType: 'VARCHAR', required: true, primaryKey: true },
          { name: 'rin', logicalType: 'string', physicalType: 'VARCHAR', required: false },
          { name: 'docket_id', logicalType: 'string', physicalType: 'VARCHAR', required: false },
        ],
      },
      meetings: {
        name: 'meetings',
        properties: [
          { name: 'event_id', logicalType: 'integer', physicalType: 'BIGINT', required: true, primaryKey: true },
          { name: 'title', logicalType: 'string', physicalType: 'VARCHAR', required: false },
        ],
      },
    },
    companions: {},
    checks: [],
  } as unknown as CatalogSnapshot;
  return { ...base, ...overrides };
}

test('ddk-erdu: catalog.schema.json matches pinned digest and lookup-keys stay in extensions', () => {
  const schemaPath = resolve(process.cwd(), '../schemas/0.1/catalog.schema.json');
  const digest = createHash('sha256').update(readFileSync(schemaPath)).digest('hex');
  assert.equal(digest, 'c44fafbd62b0e0d880c181c0b0b6a1fad719e475272eba9be5b6447a0bd69af7');

  const snapshot = makeMinimalSnapshot();
  const keys = extractLookupKeys(snapshot, snapshot.catalog.datasets[0]);
  assert.equal(keys.length, 2);
  assert.deepEqual(keys[0], {
    dataset: 'oira_reviews',
    fields: ['rin'],
    cardinality: 'one-to-many',
    meaning: 'A RIN can undergo multiple OIRA reviews over time',
  });
  assert.deepEqual(keys[1], {
    dataset: 'oira_reviews',
    fields: ['docket_id'],
    cardinality: 'partial',
    meaning: 'Present when linked to a Regulations.gov docket',
  });

  // FieldTree renders "Key" for review_id and distinct "Lookup" badge for rin & docket_id.
  const fieldTreeHtml = renderToStaticMarkup(
    createElement(FieldTree, {
      fields: snapshot.definitions.oira_reviews!.properties!,
      identities: snapshot.catalog.identities,
      lookupKeys: keys,
    }),
  );
  assert.match(fieldTreeHtml, />Key<\/span>/);
  assert.match(fieldTreeHtml, />Lookup<\/span>/);
  assert.match(fieldTreeHtml, /one-to-many/);
  assert.match(fieldTreeHtml, /partial/);

  // DataMap marks review_id as PK and rin/docket_id as Lookup (never PK).
  const dataMap = buildDataMapGraph(snapshot);
  const oiraNode = dataMap.nodes.find((n) => n.alias === 'oira_reviews');
  assert.ok(oiraNode);
  const byName = new Map(oiraNode.columns.map((c) => [c.name, c]));
  assert.equal(byName.get('review_id')?.isPrimaryKey, true);
  assert.equal(byName.get('rin')?.isPrimaryKey, false);
  assert.equal(byName.get('rin')?.isLookupKey, true);
  assert.equal(byName.get('rin')?.lookupCardinality, 'one-to-many');
  assert.equal(byName.get('docket_id')?.isPrimaryKey, false);
  assert.equal(byName.get('docket_id')?.isLookupKey, true);
  assert.equal(byName.get('docket_id')?.lookupCardinality, 'partial');

  const inspectorHtml = renderToStaticMarkup(
    createElement(DataMapInspector, {
      focusedNode: oiraNode,
      onOpenDataset: () => {},
      inspectorTab: 'schema',
      setInspectorTab: () => {},
      tabLineageId: 'tab-lineage',
      tabSchemaId: 'tab-schema',
      panelLineageId: 'panel-lineage',
      panelSchemaId: 'panel-schema',
      tabLineageRef: { current: null },
      tabSchemaRef: { current: null },
      selectNode: () => {},
      selectedConcept: '',
      setSelectedConcept: () => {},
      nodeById: new Map([[oiraNode.id, oiraNode]]),
      isLiveSample: false,
      inspectorSampleRows: [],
      columnFilter: '',
      setColumnFilter: () => {},
      visibleColumns: oiraNode.columns,
    }),
  );
  assert.match(inspectorHtml, />PK</);
  assert.match(inspectorHtml, />Lookup</);
});

test('ddk-1yg9 Sol 10 / Astra W3: integral decimal and exponent JSON tokens align across parser, limits, and INT64 filters', async () => {
  const parsed = parseRequest(
    '{"limit":10.0,"page":1e0,"event_id":100031.0,"exp_id":1e5,"frac":100031.5,"big":9007199254740993.0}',
  );
  assert.equal(parsed.limit, 10);
  assert.equal(parsed.page, 1);
  assert.equal(parsed.event_id, 100031);
  assert.equal(parsed.exp_id, 100000);
  assert.deepEqual(parsed.frac, { $number: '100031.5' });
  assert.deepEqual(parsed.big, { $number: '9007199254740993.0' });

  assert.equal(pageLimit({ $number: '10.0' }), 10);
  assert.equal(pageLimit({ $number: '1e1' }), 10);
  assert.throws(() => pageLimit('10'), ViewerError);
  assert.throws(() => pageLimit(true), ViewerError);
  assert.throws(() => pageLimit({ $number: '10.5' }), ViewerError);

  assert.equal(exactSafeInteger({ $number: '1e1' }), 10);
  assert.equal(exactSafeInteger({ $number: '10.5' }), undefined);
  assert.equal(exactToIntegralBigInt({ $number: '100031.0' }), 100031n);
  assert.equal(exactToIntegralBigInt('1e5'), 100000n);
  assert.equal(exactToIntegralBigInt('100031.5'), undefined);

  const wire = buildWirePayload({ catalogId: 'c', query: 'x', limit: { $number: '5.0' } as unknown as number, page: { $number: '1e0' } as unknown as number });
  assert.equal(wire.limit, 5);
  assert.equal(wire.page, 1);
  const facetWire = buildSingleFacetWire('f', {}, { catalogId: 'c', limit: { $number: '1e1' } as unknown as number });
  assert.equal(facetWire.limit, 10);

  // Live hyparquet INT64 filter with integral decimals and exponents (100031.0, 1e5, { $number: "100031.0" }).
  const bytes = buildPyArrowParquet(
    `table = pa.table({"event_id": pa.array([100000, 100031, 100032], type=pa.int64()), "title": ["Hearing A", "Hearing B", "Hearing C"]})`,
  );
  const objectStore = {
    async head() { return { size: bytes.byteLength, etag: '"e1"' }; },
    async getBytes(_key: string, opts?: { offset?: number; length?: number }) {
      const start = opts?.offset ?? 0;
      const end = opts?.length !== undefined ? start + opts.length : bytes.byteLength;
      return bytes.subarray(start, end);
    },
  };
  const baseQuery = {
    shards: [{ url: 'https://example.invalid/meetings.parquet', objectKey: 'meetings.parquet', byteSize: bytes.byteLength }],
    objectStore,
    limit: 10,
    offset: 0,
    deadline: Date.now() + 10_000,
  };

  for (const val of [100031.0, { $number: '100031.0' }, '100031.0', '1.00031e5']) {
    const res = await queryRemoteParquetShards({
      ...baseQuery,
      filters: [{ column: 'event_id', op: 'eq', value: val }],
    });
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0]?.title, 'Hearing B');
  }
  const expRes = await queryRemoteParquetShards({
    ...baseQuery,
    filters: [{ column: 'event_id', op: 'eq', value: { $number: '1e5' } }],
  });
  assert.equal(expRes.rows.length, 1);
  assert.equal(expRes.rows[0]?.title, 'Hearing A');

  // Invalid non-numeric, fractional, empty, array, and boolean values fail cleanly with 400 invalid_parameters (W1).
  for (const bad of ['not-a-number', 100031.5, '100031.5', '9007199254740993.5', '', '  ', true, []]) {
    await assert.rejects(
      () =>
        queryRemoteParquetShards({
          ...baseQuery,
          filters: [{ column: 'event_id', op: 'eq', value: bad }],
        }),
      (err: unknown) => err instanceof ViewerError && err.code === 'invalid_parameters' && err.status === 400,
    );
  }
});

test('ddk-1yg9 Sol 11 & Sol 12 / Astra N1/B3: scoped preset IDs stay distinct and declared composite classifier catches JSON/arrays', () => {
  const snap = makeMinimalSnapshot();
  (snap.catalog.datasets as unknown[]).push({
    id: 'urn:ddk:dataset:child:items',
    alias: 'child/items',
    definition: { contractId: 'c', object: 'items', version: '1', source: { uri: 'u' } },
  });
  const assembly = snap.catalog.extensions!['urn:ddk:catalog:assembly'] as Record<string, unknown>;
  assembly.projectExtensions = [
    {
      namespace: 'child',
      project: { id: 'urn:ddk:project:child', version: '1.0.0' },
      extensions: {
        'urn:ddk:read-presets': [
          { id: 'latest', dataset: 'items', title: 'Child Latest', limit: 5 },
        ],
      },
    },
    {
      namespace: '',
      project: { id: 'urn:ddk:project:test-cat', version: '1.0.0' },
      extensions: {
        'urn:ddk:read-presets': [
          { id: 'latest', dataset: 'child/items', title: 'Root Override Latest', limit: 10 },
        ],
      },
    },
  ];
  const presets = extractReadPresets(snap, { id: 'urn:ddk:dataset:child:items', alias: 'child/items' });
  assert.equal(presets.length, 2);
  assert.equal(presets[0]?.id, 'latest');
  assert.equal(presets[1]?.id, 'latest');
  assert.notEqual(presets[0]?.scopedId, presets[1]?.scopedId);

  // Unified declared composite/list classifier catches JSON-as-string and typed arrays.
  assert.equal(definedColumnKind({ name: 'meta', logicalType: 'string', physicalType: 'JSON' }), 'composite');
  assert.equal(definedColumnKind({ name: 'nums', logicalType: 'string', physicalType: 'INTEGER[]' }), 'scalar-list');
  assert.equal(isCompositeDeclaredField({ logicalType: 'string', physicalType: 'JSON' }), true);
  assert.equal(isCompositeDeclaredField({ logicalType: 'string', physicalType: 'INTEGER[]' }), true);
  assert.equal(isCompositeDeclaredField({ logicalType: 'string', physicalType: 'VARCHAR' }), false);
});

test('ddk-t1ow: catalog route discovery metadata, catalog_browse scope/lookupKeys filtering, and search_not_indexed structured-read fallback', async () => {
  const snapshot = makeMinimalSnapshot();
  snapshot.catalog.datasets[0]!.contract = {
    description: {
      purpose: 'OMB OIRA EO 12866 regulatory reviews.',
      usage: 'Filter by rin to trace review history.',
      limitations: 'Covers federal EO 12866 reviews only; independent agencies are excluded.',
    },
  };
  const meta = catalogRouteMetadata(snapshot);
  assert.equal(meta.activeReleaseId, 'urn:ddk:release:r1');
  assert.equal(meta.capabilities.read, true);
  assert.equal(meta.capabilities.structuredRead, true);
  assert.equal(meta.capabilities.search, false);

  await assert.rejects(
    () =>
      withSearchReadFallback(snapshot, 'oira_reviews', async () => {
        throw new ViewerError('search_not_indexed', 'No search index is configured.', 501);
      }),
    (err: unknown) => {
      assert.ok(err instanceof ViewerError);
      assert.equal(err.code, 'search_not_indexed');
      assert.ok(err.data && typeof err.data === 'object');
      const fallback = (err.data as Record<string, unknown>).fallback as Record<string, unknown>;
      assert.ok(fallback);
      assert.equal(fallback.endpoint, '/api/read');
      assert.equal(fallback.tool, 'catalog_read');
      assert.equal(fallback.dataset, 'oira_reviews');
      assert.equal(fallback.activeReleaseId, 'urn:ddk:release:r1');
      assert.equal(fallback.structuredRead, true);
      assert.match(String(fallback.limitations), /independent agencies are excluded/);
      assert.ok(Array.isArray(fallback.lookupKeys) && (fallback.lookupKeys as any[]).length === 2);
      return true;
    },
  );

  // MCP catalog_browse exposes description, limitations, lookupKeys and supports dataset & query filters.
  const store = {
    list: async () => [{ id: snapshot.id, title: 'Test' }],
    snapshot: async () => snapshot,
  };
  const server = createCatalogMcpServer({
    store: store as unknown as Parameters<typeof createCatalogMcpServer>[0]['store'],
    access: {} as unknown as Parameters<typeof createCatalogMcpServer>[0]['access'],
  });
  const callToolHandler = (server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> })
    ._requestHandlers.get('tools/call');
  assert.ok(callToolHandler);
  const narrowed = (await callToolHandler({
    method: 'tools/call',
    params: { name: 'catalog_browse', arguments: { catalogId: snapshot.id, dataset: 'oira_reviews' } },
  })) as { content: Array<{ text: string }> };
  const narrowedPayload = JSON.parse(narrowed.content[0]!.text);
  assert.equal(narrowedPayload.datasets.length, 1);
  assert.equal(narrowedPayload.datasets[0].alias, 'oira_reviews');
  assert.match(narrowedPayload.datasets[0].description, /EO 12866/);
  assert.match(narrowedPayload.datasets[0].limitations, /independent agencies are excluded/);
  assert.match(narrowedPayload.datasets[0].usage, /Filter by rin/);
  assert.equal(narrowedPayload.datasets[0].lookupKeys[0].fields[0], 'rin');

  const queried = (await callToolHandler({
    method: 'tools/call',
    params: { name: 'catalog_browse', arguments: { catalogId: snapshot.id, query: 'independent agencies' } },
  })) as { content: Array<{ text: string }> };
  const queriedPayload = JSON.parse(queried.content[0]!.text);
  assert.deepEqual(queriedPayload.datasets.map((d: any) => d.alias), ['oira_reviews']);
});

test('ddk-kqw7: CloudflareEdgeCatalogService.rowAction executes inspect_row with hex binary key and refuses unsupported kinds', async () => {
  const keyHex = '6aec1123829dd0d4';
  const parquetBytes = buildPyArrowParquet(
    `table = pa.table({"link_key": pa.array([bytes.fromhex("${keyHex}")], type=pa.binary(8)), "archive_title": ["East Palestine Rail Hearing"]})`,
  );
  const parquetSha = createHash('sha256').update(parquetBytes).digest('hex');
  const catalogDoc = {
    specVersion: '0.1',
    kind: 'catalog',
    id: 'urn:ddk:catalog:congressional-tech',
    audience: 'public',
    project: { id: 'urn:ddk:project:ct', version: '1.0.0' },
    datasets: [
      {
        id: 'urn:ddk:dataset:detail',
        alias: 'detail',
        definition: { contractId: 'c', object: 'detail', version: '1', source: { uri: 'u' } },
      },
    ],
    versions: [
      { id: 'v1', dataset: 'detail', retention: 'available', referenceDisclosure: 'disclosed' },
    ],
    representations: [
      {
        id: 'r1',
        version: 'v1',
        mediaType: 'application/vnd.apache.parquet',
        availability: 'available',
        location: 'r2://ddk-catalog/ct/data/detail.parquet',
      },
    ],
    releases: [{ id: 'rel1', membership: 'complete', members: ['v1'] }],
    selections: [{ authority: 'publisher', purpose: 'current', release: 'rel1' }],
    currentSelection: { authority: 'publisher', purpose: 'current' },
    identities: [
      { dataset: 'detail', kind: 'key', scope: 'dataset', fields: [{ path: [{ field: 'link_key' }] }] },
    ],
    relationships: [],
    recipes: [],
    checks: [],
    files: [
      { path: 'data/detail.parquet', role: 'representation', sha256: parquetSha, sizeBytes: parquetBytes.byteLength },
    ],
    extensions: {
      'urn:ddk:catalog:assembly': {
        disclosedDefinitionPaths: {
          detail: [[{ field: 'link_key' }], [{ field: 'archive_title' }]],
        },
      },
      'urn:ddk:catalog:definitions': {
        detail: {
          name: 'detail',
          properties: [
            { name: 'link_key', logicalType: 'binary', physicalType: 'fixed[8]', required: true, primaryKey: true },
            { name: 'archive_title', logicalType: 'string', physicalType: 'VARCHAR', required: false },
          ],
        },
      },
    },
  };
  const reportDoc = { specVersion: '0.1', kind: 'report', status: 'passed', checks: [] };
  const reportBytes = new TextEncoder().encode(JSON.stringify(reportDoc));
  const reportSha = createHash('sha256').update(reportBytes).digest('hex');
  const catalogBytes = new TextEncoder().encode(JSON.stringify(catalogDoc));
  const catalogSha = createHash('sha256').update(catalogBytes).digest('hex');
  const lockDoc = {
    specVersion: '0.1',
    kind: 'lock',
    audience: 'public',
    catalog: { path: 'catalog.ddk.json', sha256: catalogSha, sizeBytes: catalogBytes.byteLength },
    extensions: {
      'urn:ddk:catalog:output-set': [
        { path: 'catalog.ddk.json', role: 'catalog', sha256: catalogSha, sizeBytes: catalogBytes.byteLength },
        { path: 'catalog.report.json', role: 'report', sha256: reportSha, sizeBytes: reportBytes.byteLength },
        { path: 'data/detail.parquet', role: 'representation', sha256: parquetSha, sizeBytes: parquetBytes.byteLength },
      ],
    },
  };
  const lockBytes = new TextEncoder().encode(JSON.stringify(lockDoc));
  const lockSha = createHash('sha256').update(lockBytes).digest('hex');
  const objects = new Map<string, Uint8Array>([
    ['ct/catalog.ddk.json', catalogBytes],
    ['ct/catalog.report.json', reportBytes],
    ['ct/catalog.lock.json', lockBytes],
    ['ct/data/detail.parquet', parquetBytes],
  ]);
  const objectStore = {
    async head(key: string) {
      const data = objects.get(key);
      if (!data) throw new ViewerError('not_found', `Missing ${key}`, 404);
      return { size: data.byteLength, etag: `"${key}"` };
    },
    async getBytes(key: string, opts?: { offset?: number; length?: number }) {
      const data = objects.get(key);
      if (!data) throw new ViewerError('not_found', `Missing ${key}`, 404);
      const start = opts?.offset ?? 0;
      const end = opts?.length !== undefined ? start + opts.length : data.byteLength;
      return data.subarray(start, end);
    },
  };
  const service = new CloudflareEdgeCatalogService(
    objectStore,
    [{ id: 'congressional-tech', prefix: 'ct', audience: 'public', lockSha256: lockSha }],
    'public',
    false,
  );
  const snapshot = await service.snapshot('congressional-tech');
  assert.deepEqual(snapshot.capabilities.rowActionKinds, ['inspect_row', 'follow_relationship']);

  // B1 guard: array binary types must not classify as scalar binary.
  assert.equal(isBinaryField({ logicalType: 'string', physicalType: 'fixed[8]' }), true);
  assert.equal(isBinaryField({ logicalType: 'string', physicalType: 'binary[]' }), false);
  assert.equal(isBinaryField({ logicalType: 'array', physicalType: 'binary[]' }), false);

  const binding = { datasetId: 'urn:ddk:dataset:detail', versionId: 'v1', representationId: 'r1', releaseId: 'rel1' };
  const inspectResult = await service.rowAction({
    catalogId: 'congressional-tech',
    catalogSha256: snapshot.identity.catalogSha256,
    lockSha256: snapshot.identity.lockSha256,
    binding,
    context: binding,
    action: {
      id: 'inspect-detail',
      label: 'Inspect Detail',
      kind: 'inspect_row',
      context: binding,
      parameters: [{ name: 'link_key', type: 'binary', required: true }],
    },
    row: { link_key: keyHex },
  });
  assert.equal(inspectResult.status, 'singular');
  assert.equal(inspectResult.records.length, 1);
  assert.equal(inspectResult.records[0]?.archive_title, 'East Palestine Rail Hearing');

  const relatedResult = await service.rowAction({
    catalogId: 'congressional-tech',
    catalogSha256: snapshot.identity.catalogSha256,
    lockSha256: snapshot.identity.lockSha256,
    binding,
    context: binding,
    action: {
      id: 'related-detail',
      label: 'Related Detail',
      kind: 'related_rows',
      recipeId: 'urn:ddk:recipe:some-recipe',
      context: binding,
      parameters: [{ name: 'link_key', type: 'binary', required: true }],
    },
    row: { link_key: keyHex },
  });
  assert.equal(relatedResult.status, 'refused');
});

test('B1 + W3/W5: variable-length binary hex key inspect_row and follow_relationship (when, disclosure, ambiguous target)', async () => {
  const varHex = '01020304deadbeef09';
  const docsBytes = buildPyArrowParquet(
    `table = pa.table({"var_key": pa.array([bytes.fromhex("${varHex}")], type=pa.binary()), "meeting_id": ["M-1"], "kind": ["hearing"], "secret_col": ["hidden"]})`,
  );
  const meetingsBytes = buildPyArrowParquet(
    `table = pa.table({"meeting_id": ["M-1", "M-2"], "status": ["active", "archived"], "title": ["Rail Safety Hearing", "Old Hearing"]})`,
  );
  const docsSha = createHash('sha256').update(docsBytes).digest('hex');
  const meetingsSha = createHash('sha256').update(meetingsBytes).digest('hex');

  const catalogDoc = {
    specVersion: '0.1',
    kind: 'catalog',
    id: 'urn:ddk:catalog:varbin-rel',
    audience: 'public',
    project: { id: 'urn:ddk:project:vr', version: '1.0.0' },
    datasets: [
      { id: 'urn:ddk:dataset:docs', alias: 'docs', definition: { contractId: 'c1', object: 'docs', version: '1', source: { uri: 'u' } } },
      { id: 'urn:ddk:dataset:meetings', alias: 'meetings', definition: { contractId: 'c2', object: 'meetings', version: '1', source: { uri: 'u' } } },
    ],
    versions: [
      { id: 'vd1', dataset: 'docs', retention: 'available', referenceDisclosure: 'disclosed' },
      { id: 'vm1', dataset: 'meetings', retention: 'available', referenceDisclosure: 'disclosed' },
      { id: 'vm2', dataset: 'meetings', retention: 'available', referenceDisclosure: 'disclosed' },
    ],
    representations: [
      { id: 'rd1', version: 'vd1', mediaType: 'application/vnd.apache.parquet', availability: 'available', location: 'r2://b/vr/data/docs.parquet' },
      { id: 'rm1', version: 'vm1', mediaType: 'application/vnd.apache.parquet', availability: 'available', location: 'r2://b/vr/data/meetings.parquet' },
      { id: 'rm2', version: 'vm2', mediaType: 'application/vnd.apache.parquet', availability: 'available', location: 'r2://b/vr/data/meetings2.parquet' },
    ],
    releases: [
      { id: 'rel1', membership: 'complete', members: ['vd1', 'vm1'] },
      { id: 'rel-ambig', membership: 'complete', members: ['vd1', 'vm1', 'vm2'] },
    ],
    selections: [{ authority: 'publisher', purpose: 'current', release: 'rel1' }],
    currentSelection: { authority: 'publisher', purpose: 'current' },
    identities: [
      { dataset: 'docs', kind: 'key', scope: 'dataset', fields: [{ path: [{ field: 'var_key' }] }] },
      { dataset: 'meetings', kind: 'key', scope: 'dataset', fields: [{ path: [{ field: 'meeting_id' }] }] },
    ],
    relationships: [
      {
        id: 'rel-docs-to-meetings',
        source: { dataset: 'docs', paths: [[{ field: 'meeting_id' }]], when: { field: 'kind', equals: 'hearing' } },
        target: { dataset: 'meetings', paths: [[{ field: 'meeting_id' }]], when: { field: 'status', equals: 'active' } },
        match: 'equal',
        cardinality: 'many-to-one',
        scope: 'dataset',
        resolution: 'resolved',
        meaning: 'Hearing documents link to active meetings',
        nulls: 'skip',
      },
    ],
    recipes: [],
    sources: [],
    runs: [],
    checks: [],
    files: [],
    productions: [],
    concepts: [],
    extensions: {
      'urn:ddk:catalog:assembly': {
        datasetDefinitions: {
          docs: {
            name: 'docs',
            logicalType: 'object',
            properties: [
              { name: 'var_key', logicalType: 'string', physicalType: 'binary', primaryKey: true },
              { name: 'meeting_id', logicalType: 'string', physicalType: 'VARCHAR' },
              { name: 'kind', logicalType: 'string', physicalType: 'VARCHAR' },
            ],
          },
          meetings: {
            name: 'meetings',
            logicalType: 'object',
            properties: [
              { name: 'meeting_id', logicalType: 'string', physicalType: 'VARCHAR', primaryKey: true },
              { name: 'status', logicalType: 'string', physicalType: 'VARCHAR' },
              { name: 'title', logicalType: 'string', physicalType: 'VARCHAR' },
            ],
          },
        },
        disclosedDefinitionPaths: {
          docs: [[{ field: 'var_key' }], [{ field: 'meeting_id' }], [{ field: 'kind' }]],
          meetings: [[{ field: 'meeting_id' }], [{ field: 'status' }], [{ field: 'title' }]],
        },
      },
    },
  };
  const catalogBytes = Buffer.from(JSON.stringify(catalogDoc), 'utf-8');
  const catalogSha = createHash('sha256').update(catalogBytes).digest('hex');
  const reportBytes = Buffer.from(JSON.stringify({ specVersion: '0.1', kind: 'report', id: 'r', version: '1', decision: 'passed', checks: [] }), 'utf-8');
  const reportSha = createHash('sha256').update(reportBytes).digest('hex');
  const lockDoc = {
    specVersion: '0.1',
    kind: 'lock',
    id: 'l',
    version: '1',
    project: 'p',
    files: [
      { path: 'data/docs.parquet', role: 'representation', sha256: docsSha, identity: 'rd1' },
      { path: 'data/meetings.parquet', role: 'representation', sha256: meetingsSha, identity: 'rm1' },
      { path: 'data/meetings2.parquet', role: 'representation', sha256: meetingsSha, identity: 'rm2' },
    ],
    tools: {},
    standards: {},
    extensions: {
      'urn:ddk:catalog:output-set': [
        { path: 'catalog.ddk.json', role: 'catalog', sha256: catalogSha },
        { path: 'catalog.report.json', role: 'report', sha256: reportSha },
      ],
    },
  };
  const lockBytes = Buffer.from(JSON.stringify(lockDoc), 'utf-8');
  const lockSha = createHash('sha256').update(lockBytes).digest('hex');
  const files = new Map<string, Uint8Array>([
    ['vr/catalog.lock.json', lockBytes],
    ['vr/catalog.ddk.json', catalogBytes],
    ['vr/catalog.report.json', reportBytes],
    ['vr/data/docs.parquet', docsBytes],
    ['vr/data/meetings.parquet', meetingsBytes],
    ['vr/data/meetings2.parquet', meetingsBytes],
  ]);
  const store = {
    async head(key: string) {
      const b = files.get(key);
      if (!b) throw new Error(`Missing ${key}`);
      return { size: b.byteLength, etag: '"e"' };
    },
    async getBytes(key: string, opts?: { offset?: number; length?: number }) {
      const b = files.get(key);
      if (!b) throw new Error(`Missing ${key}`);
      const start = opts?.offset ?? 0;
      const end = opts?.length !== undefined ? start + opts.length : b.byteLength;
      return b.subarray(start, end);
    },
  };
  const service = new CloudflareEdgeCatalogService(
    store,
    [{ id: 'varbin-rel', prefix: 'vr', lockSha256: lockSha, audience: 'public' }],
    'public',
  );
  const snapshot = await service.snapshot('varbin-rel');
  const docsBinding = { datasetId: 'urn:ddk:dataset:docs', versionId: 'vd1', representationId: 'rd1', releaseId: 'rel1' };

  // B1: hex string on variable-length BYTE_ARRAY column returns singular row via inspect_row!
  const inspectVar = await service.rowAction({
    catalogId: 'varbin-rel',
    catalogSha256: snapshot.identity.catalogSha256,
    lockSha256: snapshot.identity.lockSha256,
    binding: docsBinding,
    context: docsBinding,
    action: {
      id: 'inspect-var',
      label: 'Inspect Var',
      kind: 'inspect_row',
      context: docsBinding,
      parameters: [{ name: 'var_key', type: 'binary', required: true }],
    },
    row: { var_key: varHex },
  });
  assert.equal(inspectVar.status, 'singular');
  assert.equal(inspectVar.records[0]?.meeting_id, 'M-1');

  // W3: follow_relationship returns singular target row when source & target `when` match.
  const followOk = await service.rowAction({
    catalogId: 'varbin-rel',
    catalogSha256: snapshot.identity.catalogSha256,
    lockSha256: snapshot.identity.lockSha256,
    binding: docsBinding,
    context: docsBinding,
    action: {
      id: 'follow-meeting',
      label: 'Follow Meeting',
      kind: 'follow_relationship',
      relationshipId: 'rel-docs-to-meetings',
      context: docsBinding,
      parameters: [{ name: 'meeting_id', type: 'string', required: true }],
    },
    row: { meeting_id: 'M-1', kind: 'hearing' },
  });
  assert.equal(followOk.status, 'singular');
  assert.equal(followOk.records[0]?.title, 'Rail Safety Hearing');

  // Source `when` mismatch returns missing cleanly.
  const followMiss = await service.rowAction({
    catalogId: 'varbin-rel',
    catalogSha256: snapshot.identity.catalogSha256,
    lockSha256: snapshot.identity.lockSha256,
    binding: docsBinding,
    context: docsBinding,
    action: {
      id: 'follow-meeting',
      label: 'Follow Meeting',
      kind: 'follow_relationship',
      relationshipId: 'rel-docs-to-meetings',
      context: docsBinding,
      parameters: [{ name: 'meeting_id', type: 'string', required: true }],
    },
    row: { meeting_id: 'M-1', kind: 'memo' },
  });
  assert.equal(followMiss.status, 'missing');

  // W5: ambiguous target binding (two target versions vm1 & vm2 in rel-ambig) returns unresolved outcome instead of throwing.
  const ambigRelBinding = { datasetId: 'urn:ddk:dataset:docs', versionId: 'vd1', representationId: 'rd1', releaseId: 'rel-ambig' };
  const followUnresolved = await service.rowAction({
    catalogId: 'varbin-rel',
    catalogSha256: snapshot.identity.catalogSha256,
    lockSha256: snapshot.identity.lockSha256,
    binding: ambigRelBinding,
    context: ambigRelBinding,
    action: {
      id: 'follow-meeting-ambig',
      label: 'Follow Meeting Ambig',
      kind: 'follow_relationship',
      relationshipId: 'rel-docs-to-meetings',
      context: ambigRelBinding,
      parameters: [{ name: 'meeting_id', type: 'string', required: true }],
    },
    row: { meeting_id: 'M-1', kind: 'hearing' },
  });
  assert.equal(followUnresolved.status, 'unresolved');
});

test('ddk-1yg9 Sol 9 / Astra W1: canonical discovery advances past failing unhinted registrations on retry', async () => {
  const targetCanonicalId = 'urn:ddk:catalog:healthy-33';
  const targetSnapshot = makeMinimalSnapshot({ id: 'healthy-33' });
  targetSnapshot.catalog.id = targetCanonicalId;

  const entries = [
    ...Array.from({ length: 32 }, (_, idx) => ({ id: `broken-${idx}`, title: `Broken ${idx}`, audience: 'public' as const })),
    { id: 'healthy-33', title: 'Healthy 33', audience: 'public' as const },
  ];
  const store = {
    async list() { return { catalogs: entries }; },
    async snapshot(id: string) {
      if (id === 'healthy-33') return targetSnapshot;
      if (id.startsWith('broken-')) throw new Error('upstream 502');
      throw new ViewerError('unknown_catalog', `Unknown catalog ${id}`, 404);
    },
    verifiedCatalogId() { return undefined; },
  };
  const server = createCatalogMcpServer({
    store: store as unknown as Parameters<typeof createCatalogMcpServer>[0]['store'],
    access: {} as unknown as Parameters<typeof createCatalogMcpServer>[0]['access'],
  });
  // Access the registered CallTool handler directly via MCP server request handler.
  const callToolHandler = (server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> })
    ._requestHandlers.get('tools/call');
  assert.ok(callToolHandler);

  // Attempt 1 probes the 32 broken entries and reports 503 catalog_lookup_incomplete.
  await assert.rejects(
    () =>
      callToolHandler({
        method: 'tools/call',
        params: { name: 'catalog_browse', arguments: { catalogId: targetCanonicalId } },
      }),
    (err: unknown) => Boolean(err && typeof err === 'object' && 'message' in err && String((err as Error).message).includes('probe budget')),
  );

  // Attempt 2 deprioritizes previously failed entries and discovers healthy-33 immediately.
  const second = (await callToolHandler({
    method: 'tools/call',
    params: { name: 'catalog_browse', arguments: { catalogId: targetCanonicalId } },
  })) as { content: Array<{ text: string }> };
  const payload = JSON.parse(second.content[0]!.text);
  assert.equal(payload.catalogId, 'healthy-33');
});

test('ddk-p49f: Viewer SereneDbSearchClient sends public search_fields and restores verified score and page links', async () => {
  const { SereneDbSearchClient } = await import('../../src/server/serenedb-search');
  const snapshot = makeMinimalSnapshot();
  snapshot.audience = 'public';
  snapshot.capabilities.search = true;
  snapshot.catalog.datasets = [
    {
      id: 'urn:ddk:dataset:detail',
      alias: 'detail',
      definition: { contractId: 'c', object: 'detail', version: '1', source: { uri: 'u', sha256: 'a'.repeat(64) } },
    },
  ];
  snapshot.catalog.identities = [
    {
      dataset: 'detail',
      kind: 'key',
      scope: 'row',
      meaning: 'Document key',
      fields: [{ path: [{ field: 'link_key' }], virtual: false, physicalType: 'fixed[8]' }],
    },
  ];
  const assembly = snapshot.catalog.extensions!['urn:ddk:catalog:assembly'] as Record<string, unknown>;
  snapshot.definitions = {
    detail: {
      name: 'detail',
      properties: [
        { name: 'link_key', logicalType: 'string', physicalType: 'fixed[8]' },
        { name: 'title', logicalType: 'string', physicalType: 'VARCHAR' },
      ],
    },
  };
  assembly.datasetDefinitions = snapshot.definitions;
  assembly.disclosedDefinitionPaths = {
    detail: [[{ field: 'link_key' }], [{ field: 'title' }]],
  };
  snapshot.catalog.extensions!['urn:ddk:search:source-map'] = {
    'archive-documents': {
      dataset: 'detail',
      keyFields: ['link_key'],
      keyEncoding: 'hex',
      allowSnippetFields: ['body'],
      allowPageOffsetColumns: ['page_offsets'],
    },
  };

  const sentBodies: Record<string, unknown>[] = [];
  const makeFetch = (opts: { echoScope: boolean; offsetCol?: string }): typeof fetch =>
    (async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/catalogs')) {
        return new Response(
          JSON.stringify({
            configVersion: 'a'.repeat(64),
            filterFields: [],
            dateFields: [],
            facetLabels: {},
            preparedFields: {
              key: 'member_key',
              title: 'title',
              url: 'source_url',
              text: ['body'],
              identifiers: 'identifiers',
              date_default: null,
              pageOffsets: { body: 'page_offsets' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const req = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(req);
      const snippet: Record<string, unknown> = {
        text: 'My name is Alan Shaw',
        field: 'body',
        source_column: 'body',
        spans: [{ start: 11, end: 20 }],
        page: 33,
        page_end: 34,
        page_url: '/page?id=archive-documents%3A6aec1123829dd0d4&field=body&page=33',
        page_end_url: '/page?id=archive-documents%3A6aec1123829dd0d4&field=body&page=34',
        url: 'https://example.gov/hearing.pdf#page=33',
      };
      if (opts.offsetCol) snippet.page_offset_column = opts.offsetCol;
      return new Response(
        JSON.stringify({
          configVersion: 'a'.repeat(64),
          request: {
            query: req.query,
            source_id: req.source_id,
            ...(opts.echoScope ? { search_fields: req.search_fields } : {}),
          },
          results: [
            {
              id: 'archive-documents:6aec1123829dd0d4',
              source_id: 'archive-documents',
              member_key: '6aec1123829dd0d4',
              title: 'East Palestine Hearing',
              source_url: 'https://example.gov/hearing.pdf',
              score: '0.3333',
              passage: { start_char: 100, end_char: 200 },
              passage_url: '/passage?id=archive-documents%3A6aec1123829dd0d4&field=body&start=100&end=200',
              snippet,
            },
          ],
          hasMore: false,
          pageLimitReached: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

  // 1. Verified provenance restores score, page, page_end, page_url, and passage_url.
  const clientOk = new SereneDbSearchClient({ baseUrl: 'https://search.example', fetchImpl: makeFetch({ echoScope: true, offsetCol: 'page_offsets' }) });
  const resOk = await clientOk.search({ query: 'Alan Shaw' }, { snapshot, audience: 'public' });
  assert.deepEqual(sentBodies.at(-1)?.search_fields, {
    text: ['body'],
    include_title: true,
    include_identifiers: false,
  });
  const hitOk = (resOk.results as Record<string, any>[])[0]!;
  assert.equal(hitOk.score, '0.3333');
  assert.match(String(hitOk.passage_url), /^\/passage\?/);
  assert.equal(hitOk.snippet.source_column, 'body');
  assert.equal(hitOk.snippet.page, 33);
  assert.equal(hitOk.snippet.page_end, 34);
  assert.equal(hitOk.snippet.page_offset_column, 'page_offsets');
  assert.match(String(hitOk.snippet.page_url), /^\/page\?/);
  assert.equal(hitOk.snippet.url, undefined);
  assert.equal(hitOk.source_url, undefined);

  // 2. Unverified scope echo & absent offset provenance fail closed.
  const clientClosed = new SereneDbSearchClient({ baseUrl: 'https://search.example', fetchImpl: makeFetch({ echoScope: false }) });
  await assert.rejects(clientClosed.search({ query: 'Alan Shaw' }, { snapshot, audience: 'public' }),
    { code: 'search_error', status: 502 });
  const noOffset = new SereneDbSearchClient({ baseUrl: 'https://search.example', fetchImpl: makeFetch({ echoScope: true }) });
  const resClosed = await noOffset.search({ query: 'Alan Shaw' }, { snapshot, audience: 'public' });
  const hitClosed = (resClosed.results as Record<string, any>[])[0]!;
  assert.equal(hitClosed.score, '0.3333');
  assert.equal(hitClosed.snippet.page, undefined);
  assert.equal(hitClosed.snippet.page_url, undefined);
});

test('ddk-1yg9 Sol 3 & Sol 8: native identifiers require array grant without scalar evidence, and physical scalar overrides catalog list', async () => {
  const snapshot = makeMinimalSnapshot();
  snapshot.capabilities.search = true;
  const assembly = snapshot.catalog.extensions!['urn:ddk:catalog:assembly'] as Record<string, any>;
  const oiraDef = snapshot.definitions.oira_reviews!;
  oiraDef.properties = [
    ...(oiraDef.properties ?? []),
    { name: 'title', logicalType: 'string' },
    { name: 'identifiers', logicalType: 'array', items: { name: 'item', logicalType: 'string' } },
  ];
  assembly.datasetDefinitions = { ...(assembly.datasetDefinitions ?? {}), oira_reviews: oiraDef };
  assembly.disclosedDefinitionPaths = {
    oira_reviews: [[{ field: 'review_id' }], [{ field: 'rin' }], [{ field: 'title' }], [{ field: 'identifiers' }]],
  };
  snapshot.catalog.extensions!['urn:ddk:search:source-map'] = {
    oira: { dataset: 'oira_reviews', keyFields: ['review_id'], keyEncoding: 'raw' },
  };
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    if (String(input).endsWith('/v1/catalogs')) {
      return Response.json({
        configVersion: 'c'.repeat(64),
        filterFields: [],
        dateFields: [],
        preparedFields: {
          key: 'member_key',
          title: 'title',
          url: null,
          identifiers: 'identifiers',
          text: ['title'],
          date_default: null,
        },
        sources: [{ id: 'oira', label: 'OIRA' }],
      });
    }
    return Response.json({ request: JSON.parse(String(init?.body)), configVersion: 'c'.repeat(64), results: [] });
  }) as typeof fetch;

  const client = new SereneDbSearchClient({ baseUrl: 'https://search.example', fetchImpl });
  await assert.rejects(
    () => client.search({ query: 'rule', identifier: '2060-AA01' }, { snapshot, audience: 'public' }),
    (err: unknown) => (err as { code?: string }).code === 'invalid_search_request',
  );
  assembly.disclosedDefinitionPaths.oira_reviews.push([{ field: 'identifiers' }, { each: true }]);
  const ok = await client.search({ query: 'rule', identifier: '2060-AA01' }, { snapshot, audience: 'public' });
  assert.deepEqual(ok.results, []);

  // Whole-column disclosed ODCS scalar identifiers column also survives without requiring { each: true }.
  oiraDef.properties = oiraDef.properties.map((p: any) =>
    p.name === 'identifiers' ? { name: 'identifiers', logicalType: 'string' } : p,
  );
  assembly.disclosedDefinitionPaths.oira_reviews = [
    [{ field: 'review_id' }], [{ field: 'rin' }], [{ field: 'title' }], [{ field: 'identifiers' }],
  ];
  const scalarOk = await client.search({ query: 'rule', identifier: '2060-AA01' }, { snapshot, audience: 'public' });
  assert.deepEqual(scalarOk.results, []);

  // Sol 8: enforceReadDisclosure defers catalog-kind rejection when physical reader validates columns.
  const { enforceReadDisclosure } = await import('../../src/server/read-disclosure');
  oiraDef.properties.push({
    name: 'overdeclared_list',
    logicalType: 'array',
    items: { name: 'item', logicalType: 'string' },
  });
  assembly.disclosedDefinitionPaths.oira_reviews.push([{ field: 'overdeclared_list' }]);
  assert.throws(
    () =>
      enforceReadDisclosure(
        snapshot,
        'oira_reviews',
        undefined,
        [{ column: 'overdeclared_list', op: 'eq', value: 'x' }],
        undefined,
      ),
    (err: unknown) => (err as { code?: string }).code === 'disclosure_refused',
  );
  const deferred = enforceReadDisclosure(
    snapshot,
    'oira_reviews',
    undefined,
    [{ column: 'overdeclared_list', op: 'eq', value: 'x' }],
    undefined,
    undefined,
    { deferCatalogKindCheck: true },
  );
  assert.equal(deferred.emptyRefusal, undefined);
});

test('ddk-q16g: bounded Federal Register point lookup succeeds for body_url via late materialization and preserves unknown/incomplete on oversized ZSTD body_text', async () => {
  const targetDocNum = '2026-24227';
  const targetDate = '2026-11-30';
  const targetUrl = 'https://www.federalregister.gov/documents/full_text/xml/2026/11/30/2026-24227.xml';
  // Multi-row-group ZSTD Parquet where the pinned row's uncompressed body_text page exceeds MAX_PAGE_BYTES (32 MiB).
  const py = resolve(process.cwd(), '../.venv/bin/python');
  const script = [
    'import io, sys, pyarrow as pa, pyarrow.parquet as pq',
    'doc_nums = [f"2026-{24000 + i:05d}" for i in range(60)]',
    'pub_dates = ["2026-11-29" if i < 30 else "2026-11-30" for i in range(60)]',
    'urls = [f"https://www.federalregister.gov/documents/full_text/xml/2026/11/29/{d}.xml" for d in doc_nums]',
    'bodies = ["short body" for _ in range(60)]',
    `doc_nums[42] = ${JSON.stringify(targetDocNum)}`,
    `pub_dates[42] = ${JSON.stringify(targetDate)}`,
    `urls[42] = ${JSON.stringify(targetUrl)}`,
    'bodies[42] = "compliance pathway " * (1850 * 1024)',
    'table = pa.table({"document_number": doc_nums, "publication_date": pub_dates, "body_url": urls, "body_text": bodies})',
    'buf = io.BytesIO()',
    'pq.write_table(table, buf, compression="zstd", row_group_size=15, use_dictionary=False)',
    'sys.stdout.buffer.write(buf.getvalue())',
  ].join('\n');
  const parquetBytes = new Uint8Array(execFileSync(py, ['-c', script]));
  const parquetSha = createHash('sha256').update(parquetBytes).digest('hex');

  const catalogDoc = {
    specVersion: '0.1',
    kind: 'catalog',
    id: 'urn:ddk:catalog:spicyregs',
    audience: 'public',
    project: { id: 'urn:ddk:project:spicyregs', version: '1.0.0' },
    datasets: [
      {
        id: 'urn:ddk:dataset:federal-register-document-bodies',
        alias: 'federal-register-document-bodies',
        definition: {
          contractId: 'urn:ddk:contract:fr-bodies',
          object: 'federal-register-document-bodies',
          version: '1',
          source: { uri: 'u' },
        },
      },
    ],
    versions: [
      { id: 'v1', dataset: 'federal-register-document-bodies', retention: 'available', referenceDisclosure: 'disclosed' },
    ],
    representations: [
      {
        id: 'r1',
        version: 'v1',
        mediaType: 'application/vnd.apache.parquet',
        availability: 'available',
        location: 'r2://ddk-catalog/sr/data/fr_bodies.parquet',
      },
    ],
    releases: [{ id: 'rel1', membership: 'complete', members: ['v1'] }],
    selections: [{ authority: 'publisher', purpose: 'current', release: 'rel1' }],
    currentSelection: { authority: 'publisher', purpose: 'current' },
    identities: [
      {
        dataset: 'federal-register-document-bodies',
        kind: 'key',
        scope: 'dataset',
        fields: [
          { virtual: false, path: [{ field: 'document_number' }] },
          { virtual: false, path: [{ field: 'publication_date' }] },
        ],
      },
    ],
    relationships: [],
    recipes: [],
    checks: [],
    files: [
      { path: 'data/fr_bodies.parquet', role: 'representation', sha256: parquetSha, sizeBytes: parquetBytes.byteLength },
    ],
    extensions: {
      'urn:ddk:catalog:assembly': {
        disclosedDefinitionPaths: {
          'federal-register-document-bodies': [
            [{ field: 'document_number' }],
            [{ field: 'publication_date' }],
            [{ field: 'body_url' }],
            [{ field: 'body_text' }],
          ],
        },
      },
      'urn:ddk:catalog:definitions': {
        'federal-register-document-bodies': {
          name: 'federal-register-document-bodies',
          properties: [
            { name: 'document_number', logicalType: 'string', physicalType: 'VARCHAR', required: true, primaryKey: true, primaryKeyPosition: 1 },
            { name: 'publication_date', logicalType: 'string', physicalType: 'VARCHAR', required: true, primaryKey: true, primaryKeyPosition: 2 },
            { name: 'body_url', logicalType: 'string', physicalType: 'VARCHAR', required: false },
            { name: 'body_text', logicalType: 'string', physicalType: 'VARCHAR', required: false },
          ],
        },
      },
    },
  };
  const reportBytes = new TextEncoder().encode(JSON.stringify({ specVersion: '0.1', kind: 'report', status: 'passed', checks: [] }));
  const reportSha = createHash('sha256').update(reportBytes).digest('hex');
  const catalogBytes = new TextEncoder().encode(JSON.stringify(catalogDoc));
  const catalogSha = createHash('sha256').update(catalogBytes).digest('hex');
  const lockBytes = new TextEncoder().encode(JSON.stringify({
    specVersion: '0.1',
    kind: 'lock',
    audience: 'public',
    catalog: { path: 'catalog.ddk.json', sha256: catalogSha, sizeBytes: catalogBytes.byteLength },
    extensions: {
      'urn:ddk:catalog:output-set': [
        { path: 'catalog.ddk.json', role: 'catalog', sha256: catalogSha, sizeBytes: catalogBytes.byteLength },
        { path: 'catalog.report.json', role: 'report', sha256: reportSha, sizeBytes: reportBytes.byteLength },
        { path: 'data/fr_bodies.parquet', role: 'representation', sha256: parquetSha, sizeBytes: parquetBytes.byteLength },
      ],
    },
  }));
  const lockSha = createHash('sha256').update(lockBytes).digest('hex');
  const objects = new Map<string, Uint8Array>([
    ['sr/catalog.ddk.json', catalogBytes],
    ['sr/catalog.report.json', reportBytes],
    ['sr/catalog.lock.json', lockBytes],
    ['sr/data/fr_bodies.parquet', parquetBytes],
  ]);
  let parquetRangeReads = 0;
  const objectStore = {
    async head(key: string) {
      const data = objects.get(key);
      if (!data) throw new ViewerError('not_found', `Missing ${key}`, 404);
      return { size: data.byteLength, etag: `"${key}"` };
    },
    async getBytes(key: string, opts?: { offset?: number; length?: number }) {
      const data = objects.get(key);
      if (!data) throw new ViewerError('not_found', `Missing ${key}`, 404);
      if (key.endsWith('.parquet')) parquetRangeReads++;
      const start = opts?.offset ?? 0;
      const end = opts?.length !== undefined ? start + opts.length : data.byteLength;
      return data.subarray(start, end);
    },
  };
  const service = new CloudflareEdgeCatalogService(
    objectStore,
    [{ id: 'spicyregs', prefix: 'sr', audience: 'public', lockSha256: lockSha }],
    'public',
    false,
  );
  const snapshot = await service.snapshot('spicyregs');
  const baseRead = {
    catalogId: 'spicyregs',
    catalogSha256: snapshot.identity.catalogSha256,
    datasetId: 'urn:ddk:dataset:federal-register-document-bodies',
    versionId: 'v1',
    representationId: 'r1',
    releaseId: 'rel1',
    pointLookup: { document_number: targetDocNum, publication_date: targetDate },
    limit: 1,
  };

  // 1. Narrow body_url projection succeeds within Range budget via late materialization without decompressing body_text.
  parquetRangeReads = 0;
  const urlRead = await service.read({
    ...baseRead,
    columns: ['document_number', 'publication_date', 'body_url'],
  });
  assert.equal(urlRead.status, 'ok');
  assert.equal(urlRead.outcome, 'complete');
  assert.equal(urlRead.rows.length, 1);
  assert.deepEqual(urlRead.rows[0], {
    document_number: targetDocNum,
    publication_date: targetDate,
    body_url: targetUrl,
  });
  assert.ok(parquetRangeReads > 0 && parquetRangeReads < 32, `expected bounded Range reads, got ${parquetRangeReads}`);

  // 2. Requesting oversized uncompressed ZSTD body_text page preserves explicit status="unknown", outcome="incomplete".
  const bodyRead = await service.read({
    ...baseRead,
    columns: ['document_number', 'publication_date', 'body_url', 'body_text'],
  });
  assert.equal(bodyRead.status, 'unknown');
  assert.equal(bodyRead.outcome, 'incomplete');
  assert.deepEqual(bodyRead.rows, []);
  assert.match(String(bodyRead.reason ?? ''), /exceeds the bounded read budget/i);
});
