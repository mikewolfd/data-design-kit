import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import {
  arrangeHierarchicalGroup,
  buildDataMapGraph,
  computeLineageNeighborhood,
  datasetFamily,
  datasetLayer,
} from '../../src/lib/layers';

async function baseSnapshot() {
  const pin = fixturePins.find((row) => row.id === 'watershed')!;
  return structuredClone(
    await new CatalogStore([
      { ...pin, mode: 'fixture', directory: resolve('fixtures/watershed') },
    ]).snapshot(pin.id),
  );
}

test('datasetLayer classifies explicit multi-layer prefixes and flat role/recipe topology', async () => {
  const snap = await baseSnapshot();
  snap.catalog.datasets = [
    {
      alias: 'original/originals',
      id: 'urn:test:originals',
      role: 'original',
      origin: 'publisher',
      definition: snap.catalog.datasets[0].definition,
    },
    {
      alias: 'source/bills',
      id: 'urn:test:bills',
      role: 'source_record',
      origin: 'publisher',
      definition: snap.catalog.datasets[0].definition,
    },
    {
      alias: 'linked/meetings',
      id: 'urn:test:meetings',
      role: 'derived',
      origin: 'derived',
      definition: snap.catalog.datasets[0].definition,
    },
    {
      alias: 'answers/hearing-list',
      id: 'urn:test:hearing-list',
      role: 'derived',
      origin: 'derived',
      definition: snap.catalog.datasets[0].definition,
    },
    {
      alias: 'flat-source',
      id: 'urn:test:flat-source',
      role: 'source_record',
      origin: 'publisher',
      definition: snap.catalog.datasets[0].definition,
    },
    {
      alias: 'flat-mid',
      id: 'urn:test:flat-mid',
      role: 'derived',
      origin: 'derived',
      definition: snap.catalog.datasets[0].definition,
    },
    {
      alias: 'flat-answer',
      id: 'urn:test:flat-answer',
      role: 'derived',
      origin: 'derived',
      definition: snap.catalog.datasets[0].definition,
    },
  ];
  snap.catalog.recipes = [
    {
      id: 'urn:test:recipe:answer',
      sql: 'sql/answer.sql',
      dialect: 'datafusion',
      inputs: { mid: 'flat-mid' },
      relationships: [],
      parameters: {},
      resultDataset: 'flat-answer',
    },
  ];
  snap.catalog.productions = [];

  const layers = Object.fromEntries(
    snap.catalog.datasets.map((ds) => [ds.alias, datasetLayer(snap, ds)]),
  );
  assert.deepEqual(layers, {
    'original/originals': 'original',
    'source/bills': 'source',
    'linked/meetings': 'linked',
    'answers/hearing-list': 'answers',
    'flat-source': 'source',
    'flat-mid': 'linked',
    'flat-answer': 'answers',
  });
});

test('buildDataMapGraph, arrangeHierarchicalGroup, and schemaSampleRows preserve intra-tier parent-child trees', async () => {
  const snap = await baseSnapshot();
  const def = snap.catalog.datasets[0].definition;
  snap.catalog.datasets = [
    { alias: 'original/acquisitions', id: 'urn:test:acquisitions', title: 'acquisitions', definition: def },
    { alias: 'original/originals', id: 'urn:test:originals', title: 'originals', definition: def },
    { alias: 'original/response-roles', id: 'urn:test:response-roles', title: 'Response roles', definition: def },
    { alias: 'source/readings', id: 'urn:test:readings', title: 'Readings', definition: def },
    { alias: 'source/bills', id: 'urn:test:bills', title: 'Congress bills', definition: def },
    { alias: 'source/bill-text', id: 'urn:test:bill-text', title: 'Bill text', definition: def },
    { alias: 'source/bill-sections', id: 'urn:test:bill-sections', title: 'Bill sections', definition: def },
    { alias: 'linked/documents', id: 'urn:test:documents', title: 'Documents', definition: def },
    { alias: 'answers/document-detail', id: 'urn:test:document-detail', title: 'Document detail', definition: def },
  ];
  snap.definitions = {
    'original/originals': {
      name: 'originals',
      properties: [
        {
          name: 'sha256',
          logicalType: 'string',
          physicalType: 'VARCHAR',
          primaryKey: true,
          examples: ['9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', '3b4f91a2'],
        },
        { name: 'bytes', logicalType: 'integer', physicalType: 'BIGINT', examples: [184320, 49210] },
      ],
    },
  };
  snap.catalog.products = [
    {
      id: 'urn:test:product:hearings-archive',
      alias: 'hearings-archive-product',
      version: '0.1.0',
      definition: { uri: 'file:///product.odps.json' },
      ports: [{ dataset: 'source/readings', direction: 'output' }],
    },
  ];
  snap.catalog.relationships = [
    {
      id: 'urn:test:rel:acq-orig',
      source: { dataset: 'original/acquisitions', paths: [[{ field: 'sha256' }]] },
      target: { dataset: 'original/originals', paths: [[{ field: 'sha256' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'required',
      nulls: 'reject',
      meaning: 'Acquisitions reference originals.',
    },
    {
      id: 'urn:test:rel:roles-orig',
      source: { dataset: 'original/response-roles', paths: [[{ field: 'body_sha256' }]] },
      target: { dataset: 'original/originals', paths: [[{ field: 'sha256' }]] },
      match: 'equal',
      cardinality: 'one_to_one',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Response roles classify originals.',
    },
    {
      id: 'urn:test:rel:text-bills',
      source: { dataset: 'source/bill-text', paths: [[{ field: 'bill_id' }]] },
      target: { dataset: 'source/bills', paths: [[{ field: 'bill_id' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Bill text belongs to bills.',
    },
    {
      id: 'urn:test:rel:sections-bills',
      source: { dataset: 'source/bill-sections', paths: [[{ field: 'bill_id' }]] },
      target: { dataset: 'source/bills', paths: [[{ field: 'bill_id' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Bill sections belong to bills.',
    },
    {
      id: 'urn:test:rel:sections-text',
      source: { dataset: 'source/bill-sections', paths: [[{ field: 'printing_id' }]] },
      target: { dataset: 'source/bill-text', paths: [[{ field: 'printing_id' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Bill sections derive from bill text.',
    },
    {
      id: 'urn:test:rel:readings-originals',
      source: { dataset: 'source/readings', paths: [[{ field: 'body_sha' }]] },
      target: { dataset: 'original/originals', paths: [[{ field: 'sha256' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Readings derive from originals.',
    },
    {
      id: 'urn:test:rel:documents-readings',
      source: { dataset: 'linked/documents', paths: [[{ field: 'connected_sha256' }]] },
      target: { dataset: 'source/readings', paths: [[{ field: 'body_sha' }]] },
      match: 'equal',
      cardinality: 'many_to_many',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Documents incorporate readings.',
    },
    {
      id: 'urn:test:rel:detail-documents',
      source: { dataset: 'answers/document-detail', paths: [[{ field: 'document_id' }]] },
      target: { dataset: 'linked/documents', paths: [[{ field: 'document_id' }]] },
      match: 'equal',
      cardinality: 'one_to_one',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Detail view exposes one document.',
    },
  ];
  snap.catalog.recipes = [];
  snap.catalog.concepts = [];

  assert.equal(datasetFamily(snap, snap.catalog.datasets[3]).label, 'Hearings archive');

  const graph = buildDataMapGraph(snap);

  // Verify L0 intra-tier hierarchy puts `originals` at depth 0 above `acquisitions` and `Response roles` at depth 1
  const l0Tree = arrangeHierarchicalGroup(graph.byLayer.original, graph);
  assert.deepEqual(
    l0Tree.map((x) => [x.node.shortAlias, x.depth, x.intraDescendantCount]),
    [
      ['originals', 0, 2],
      ['acquisitions', 1, 0],
      ['response-roles', 1, 0],
    ],
  );

  // Verify multi-level L1 tree: bills (depth 0) -> bill-text (depth 1) -> bill-sections (depth 2)
  const l1BillsTree = arrangeHierarchicalGroup(
    graph.byLayer.source.filter((n) => n.shortAlias.includes('bill')),
    graph,
  );
  assert.deepEqual(
    l1BillsTree.map((x) => [x.node.shortAlias, x.depth, x.parentNode?.shortAlias ?? null]),
    [
      ['bills', 0, null],
      ['bill-text', 1, 'bills'],
      ['bill-sections', 2, 'bill-text'],
    ],
  );

  // Verify ODCS column examples produce formatted schemaSampleRows
  const origNode = graph.nodeById.get('urn:test:originals')!;
  assert.equal(origNode.schemaSampleRows.length, 2);
  assert.equal(origNode.schemaSampleRows[0].sha256, '9f86d081…0a08');
  assert.equal(origNode.schemaSampleRows[0].bytes, '184320');

  // Focusing linked/documents finds ONLY originals + readings upstream (NOT response-roles!)
  const hood = computeLineageNeighborhood(graph, 'urn:test:documents');
  assert.deepEqual([...hood.upstreamIds].sort(), ['urn:test:originals', 'urn:test:readings']);
  assert.deepEqual([...hood.downstreamIds], ['urn:test:document-detail']);
});
