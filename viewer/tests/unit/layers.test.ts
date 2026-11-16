import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import {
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

test('buildDataMapGraph and computeLineageNeighborhood orient cross-layer relationships upstream-to-downstream', async () => {
  const snap = await baseSnapshot();
  const def = snap.catalog.datasets[0].definition;
  snap.catalog.datasets = [
    { alias: 'original/originals', id: 'urn:test:originals', title: 'Originals', definition: def },
    {
      alias: 'source/readings',
      id: 'urn:test:readings',
      title: 'Readings',
      definition: def,
    },
    {
      alias: 'linked/documents',
      id: 'urn:test:documents',
      title: 'Documents',
      definition: def,
    },
    {
      alias: 'answers/document-detail',
      id: 'urn:test:document-detail',
      title: 'Document detail',
      definition: def,
    },
  ];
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
  snap.catalog.concepts = [
    {
      concept: 'urn:ddk:congress:concept:body-sha256',
      definition: 'body-sha256',
      conceptKind: 'identifier',
      fields: [
        { dataset: 'original/originals', path: [{ field: 'sha256' }] },
        { dataset: 'source/readings', path: [{ field: 'body_sha' }] },
      ],
    },
  ];

  assert.equal(datasetFamily(snap, snap.catalog.datasets[1]).label, 'Hearings archive');

  const graph = buildDataMapGraph(snap);
  assert.equal(graph.nodes.length, 4);
  assert.equal(graph.edges.length, 3);
  assert.equal(graph.concepts.length, 1);

  // Focusing linked/documents should find original/originals + source/readings upstream,
  // and answers/document-detail downstream!
  const hood = computeLineageNeighborhood(graph, 'urn:test:documents');
  assert.deepEqual([...hood.upstreamIds].sort(), ['urn:test:originals', 'urn:test:readings']);
  assert.deepEqual([...hood.downstreamIds], ['urn:test:document-detail']);
  assert.equal(hood.activeEdgeIds.size, 3);
});
