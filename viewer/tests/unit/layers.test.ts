import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseMetadata } from '../../src/domain/exact';
import { DataMapExplorer } from '../../src/components/DataMapExplorer';
import { Overview } from '../../src/components/MetadataPanels';
import { datasetIntroduction } from '../../src/lib/content';
import { discoveryItems } from '../../src/lib/discovery';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import {
  arrangeHierarchicalGroup,
  buildDataMapGraph,
  computeLineageNeighborhood,
  datasetFamily,
  datasetLayer,
  extractEdgeTransitions,
  extractReadPresets,
  LAYER_META,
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
      alias: 'extracted/bill-sections',
      id: 'urn:test:bill-sections',
      role: 'derived',
      origin: 'rule',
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
    'extracted/bill-sections': 'extracted',
    'linked/meetings': 'linked',
    'answers/hearing-list': 'answers',
    'flat-source': 'source',
    'flat-mid': 'linked',
    'flat-answer': 'answers',
  });
});

test('datasetLayer honors explicit layer:* tags on flat aliases without overriding alias prefixes', async () => {
  const snap = await baseSnapshot();
  const def = snap.catalog.datasets[0].definition;
  snap.catalog.datasets = [
    {
      alias: 'bill-outcomes',
      id: 'urn:test:bill-outcomes',
      role: 'evidence',
      origin: 'rule',
      tags: ['subject:congress', 'layer:original'],
      definition: def,
    },
    {
      alias: 'court-dockets',
      id: 'urn:test:court-dockets',
      role: 'source_record',
      origin: 'third_party',
      tags: ['layer:source'],
      definition: def,
    },
    {
      alias: 'state-program-approvals',
      id: 'urn:test:state-program-approvals',
      role: 'derived',
      origin: 'rule',
      tags: ['layer:extracted'],
      definition: def,
    },
    {
      alias: 'fr-docket-links',
      id: 'urn:test:fr-docket-links',
      role: 'derived',
      origin: 'rule',
      contract: { tags: ['layer:linked'] },
      definition: def,
    },
    {
      alias: 'agency-stats',
      id: 'urn:test:agency-stats',
      role: 'application',
      origin: 'rule',
      tags: ['layer:answers'],
      definition: def,
    },
    {
      alias: 'source/prefix-wins',
      id: 'urn:test:prefix-wins',
      role: 'derived',
      origin: 'rule',
      tags: ['layer:answers'],
      definition: def,
    },
    {
      alias: 'invalid-layer-fallback',
      id: 'urn:test:invalid-layer-fallback',
      role: 'source_record',
      origin: 'publisher',
      tags: ['layer:bogus'],
      definition: def,
    },
  ];
  snap.catalog.recipes = [];
  snap.catalog.productions = [];

  const layers = Object.fromEntries(
    snap.catalog.datasets.map((ds) => [ds.alias, datasetLayer(snap, ds)]),
  );
  assert.deepEqual(layers, {
    'bill-outcomes': 'original',
    'court-dockets': 'source',
    'state-program-approvals': 'extracted',
    'fr-docket-links': 'linked',
    'agency-stats': 'answers',
    'source/prefix-wins': 'source',
    'invalid-layer-fallback': 'source',
  });

  const html = renderToStaticMarkup(
    createElement(Overview, {
      snapshot: snap,
      dataset: snap.catalog.datasets[0],
    }),
  );
  assert.match(html, /Layer/);
  assert.match(html, /L0 Original/);
  assert.match(html, /subject:congress/);
  assert.doesNotMatch(html, /layer:original/);

  const disc = discoveryItems(snap);
  const billOutcomeTopics = disc.find((item) => item.dataset.alias === 'bill-outcomes')?.facets.topic ?? [];
  assert.ok(billOutcomeTopics.includes('subject:congress'));
  assert.ok(!billOutcomeTopics.some((t) => t.startsWith('layer:')));
});

test('buildDataMapGraph, arrangeHierarchicalGroup, and schemaSampleRows preserve intra-tier parent-child trees', async () => {
  const snap = await baseSnapshot();
  const def = snap.catalog.datasets[0].definition;
  snap.catalog.datasets = [
    { alias: 'original/acquisitions', id: 'urn:test:acquisitions', title: 'acquisitions', origin: 'publisher', definition: def },
    { alias: 'original/captures', id: 'urn:test:captures', title: 'captures', origin: 'publisher', definition: def },
    { alias: 'original/originals', id: 'urn:test:originals', title: 'originals', origin: 'publisher', definition: def },
    { alias: 'original/url-state', id: 'urn:test:url-state', title: 'Url state', origin: 'rule', definition: def },
    { alias: 'original/response-roles', id: 'urn:test:response-roles', title: 'Response roles', origin: 'rule', definition: def },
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
          transformSourceObjects: ['original/captures', 'original/acquisitions'],
          examples: ['9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', '3b4f91a2'],
        },
        { name: 'bytes', logicalType: 'integer', physicalType: 'BIGINT', examples: [184320, 49210] },
      ],
    },
    'original/url-state': {
      name: 'url_state',
      physicalType: 'view',
      customProperties: [{ vendor: 'ddk', property: 'operationalLoopTo', value: ['original/captures'] }],
      properties: [
        {
          name: 'requested_url',
          logicalType: 'string',
          physicalType: 'VARCHAR',
          primaryKey: true,
          transformSourceObjects: ['original/captures'],
        },
      ],
    },
    'original/response-roles': {
      name: 'response_roles',
      physicalType: 'view',
      properties: [
        {
          name: 'body_sha256',
          logicalType: 'string',
          physicalType: 'VARCHAR',
          primaryKey: true,
          transformSourceObjects: ['original/captures', 'original/originals'],
        },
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
      meaning: 'Acquisitions store bytes into originals.',
    },
    {
      id: 'urn:test:rel:cap-orig',
      source: { dataset: 'original/captures', paths: [[{ field: 'body_sha256' }]] },
      target: { dataset: 'original/originals', paths: [[{ field: 'sha256' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Captures store bytes into originals.',
    },
    {
      id: 'urn:test:rel:cap-url',
      source: { dataset: 'original/captures', paths: [[{ field: 'requested_url' }]] },
      target: { dataset: 'original/url-state', paths: [[{ field: 'requested_url' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Captures roll up into url_state.',
    },
    {
      id: 'urn:test:rel:url-orig',
      source: { dataset: 'original/url-state', paths: [[{ field: 'response_sha256' }]] },
      target: { dataset: 'original/originals', paths: [[{ field: 'sha256' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Latest good response points to stored original.',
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

  assert.equal(datasetFamily(snap, snap.catalog.datasets[5]).label, 'Hearings archive');

  const graph = buildDataMapGraph(snap);

  // Verify L0 causal hierarchy: `captures` (depth 0 intake root) -> `originals` (depth 1) -> `response-roles` (depth 2)
  // and `captures` -> `url-state` (depth 1, with operationalLoopTo -> captures), plus `acquisitions` (depth 0 -> originals)!
  const l0Tree = arrangeHierarchicalGroup(graph.byLayer.original, graph);
  assert.deepEqual(
    l0Tree.map((x) => [x.node.shortAlias, x.depth, x.parentNode?.shortAlias ?? null]),
    [
      ['captures', 0, null],
      ['originals', 1, 'captures'],
      ['response-roles', 2, 'originals'],
      ['url-state', 1, 'captures'],
      ['acquisitions', 0, null],
    ],
  );
  assert.equal(graph.nodeById.get('urn:test:url-state')!.operationalLoops[0].targetId, 'urn:test:captures');

  // Verify multi-level L1 entity tree: bills (depth 0) -> bill-text (depth 1) -> bill-sections (depth 2)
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

  // Focusing linked/documents traces all the way back through readings -> originals -> captures + acquisitions!
  const hood = computeLineageNeighborhood(graph, 'urn:test:documents');
  assert.deepEqual([...hood.upstreamIds].sort(), [
    'urn:test:acquisitions',
    'urn:test:captures',
    'urn:test:originals',
    'urn:test:readings',
  ]);
  assert.deepEqual([...hood.downstreamIds], ['urn:test:document-detail']);
});

test('DataMapExplorer cards show title + per-table description without inline field previews', async () => {
  const snap = await baseSnapshot();
  const sharedDef = { ...snap.catalog.datasets[0].definition, contractId: 'urn:test:contract:multi' };
  const sharedContract = {
    description: { purpose: 'Shared multi-table contract umbrella summary.' },
  };
  snap.catalog.datasets = [
    {
      alias: 'answers/hearing-list',
      id: 'urn:test:hearing-list',
      title: 'Hearing list',
      role: 'application',
      origin: 'model',
      model: {
        id: 'gemini-2.5-pro-hearing-brief',
        version: '1.0.0',
        configurationSha256: 'a4f09d8b31e2c54a761f82c9e0b13d456789abcdeffedcba9876543210fedcba',
        review: 'spot_checked',
      },
      description: 'Searchable directory of congressional hearings with committee and bill counts.',
      contract: sharedContract,
      definition: { ...sharedDef, object: 'hearing_list' },
    },
    {
      alias: 'linked/entity-overrides',
      id: 'urn:test:entity-overrides',
      title: 'Entity overrides',
      role: 'evidence',
      origin: 'human',
      description: 'Reviewed human adjudication overrides for witness-to-person merges.',
      contract: sharedContract,
      definition: { ...sharedDef, object: 'entity_overrides' },
    },
    {
      alias: 'answers/document-detail',
      id: 'urn:test:document-detail',
      title: 'Document detail',
      description: 'Full single-document dossier joining transcript text, witnesses, and citations.',
      contract: sharedContract,
      definition: { ...sharedDef, object: 'document_detail' },
    },
  ];
  snap.definitions = {
    'answers/hearing-list': {
      name: 'hearing_list',
      description: 'Searchable directory of congressional hearings with committee and bill counts.',
      properties: [{ name: 'event_id', logicalType: 'string', primaryKey: true, examples: ['118012'] }],
    },
    'answers/document-detail': {
      name: 'document_detail',
      description: 'Full single-document dossier joining transcript text, witnesses, and citations.',
      properties: [{ name: 'doc_id', logicalType: 'string', primaryKey: true, examples: ['doc-1'] }],
    },
  };

  snap.catalog.relationships = [
    {
      id: 'urn:test:rel:peer-spicygov',
      source: { dataset: 'answers/hearing-list', paths: [[{ field: 'event_id' }]] },
      target: {
        external: 'urn:spicygov:map:catalog',
        externalDataset: 'linked/rulemakings',
        externalKeyFields: ['rulemaking_id'],
      },
      match: 'equal',
      cardinality: 'many_to_many',
      scope: 'external',
      resolution: 'external',
      nulls: 'skip',
      meaning: 'Cross-catalog peer bridge to SpicyGov rulemakings.',
    },
  ];

  assert.equal(
    datasetIntroduction(snap, snap.catalog.datasets[0]).purpose,
    'Searchable directory of congressional hearings with committee and bill counts.',
  );
  assert.equal(
    datasetIntroduction(snap, snap.catalog.datasets[2]).purpose,
    'Full single-document dossier joining transcript text, witnesses, and citations.',
  );

  const html = renderToStaticMarkup(
    createElement(DataMapExplorer, {
      snapshot: snap,
      initialDatasetId: 'urn:test:hearing-list',
      initialLayoutMode: 'lanes',
      activeLayerFilter: '',
      onSelectLayerFilter: () => {},
      onOpenDataset: () => {},
    }),
  );
  assert.doesNotMatch(html, /data-layer="original"/);
  assert.doesNotMatch(html, /data-layer="source"/);
  assert.doesNotMatch(html, /data-layer="extracted"/);
  assert.match(html, /data-layer="linked"/);
  assert.match(html, /data-layer="answers"/);
  assert.match(html, /--datamap-col-count:2/);
  assert.match(html, /L3 Linked/);
  assert.match(html, /L4 Answers/);
  assert.match(html, /gemini-2\.5-pro-hearing-brief@1\.0\.0/);
  assert.match(html, /Cross-catalog peer bridges/);
  assert.match(html, /SpicyGov · linked\/rulemakings/);
  assert.match(html, /class="datamap-node-title">Hearing list<\/span>/);
  assert.match(
    html,
    /class="datamap-node-desc"[^>]*>Searchable directory of congressional hearings with committee and bill counts\.<\/span>/,
  );
  assert.doesNotMatch(html, /datamap-card-preview/);
  assert.doesNotMatch(html, /datamap-card-col-row/);
  assert.doesNotMatch(html, /datamap-card-expand-cols/);
  assert.doesNotMatch(html, /Card column &amp; sample preview/);
  assert.doesNotMatch(html, /datamap-strata-strip/);
  assert.doesNotMatch(html, /datamap-metrics/);
  assert.match(html, /datamap-inspector-tabs/);
  assert.match(html, /Lineage &amp; joins/);
  assert.match(html, /Sample &amp; schema/);
  assert.match(html, /aria-controls="[^"]+-panel-lineage"/);
  assert.match(html, /aria-controls="[^"]+-panel-schema"/);
  assert.match(html, /aria-labelledby="[^"]+-tab-lineage"/);
  assert.match(html, /aria-labelledby="[^"]+-tab-schema"/);
  assert.match(html, /class="datamap-canvas-scroll" tabindex="0" role="region"/i);
  assert.match(html, /class="datamap-ledger-table-wrap" tabindex="0" role="region"/i);
  assert.match(html, /<caption class="sr-only">/);
  assert.match(html, /<th scope="col">/);
  assert.match(html, /role="status" aria-live="polite"/);

  // Default view renders Radial constellation graph with center focal node & orbiting neighbors
  const radialHtml = renderToStaticMarkup(
    createElement(DataMapExplorer, {
      snapshot: snap,
      initialDatasetId: 'urn:test:hearing-list',
      activeLayerFilter: '',
      onSelectLayerFilter: () => {},
      onOpenDataset: () => {},
    }),
  );
  assert.match(radialHtml, /datamap-radial-stage/);
  assert.match(radialHtml, /datamap-radial-node layer-answers is-center/);
  assert.match(radialHtml, /aria-label="Map view"/);
  assert.match(radialHtml, /Radial graph/);
  assert.match(radialHtml, /Layer lanes/);
});

test('extractEdgeTransitions derives dynamic transition pills including skip-layer flows', async () => {
  const snap = await baseSnapshot();
  const def = snap.catalog.datasets[0].definition;
  snap.catalog.datasets = [
    { alias: 'original/captures', id: 'urn:test:captures', definition: def },
    { alias: 'extracted/readings', id: 'urn:test:readings', definition: def },
    { alias: 'linked/meetings', id: 'urn:test:meetings', definition: def },
    { alias: 'answers/briefs', id: 'urn:test:briefs', definition: def },
    { alias: 'answers/audit', id: 'urn:test:audit', definition: def },
  ];
  snap.catalog.relationships = [
    {
      id: 'urn:test:rel:cap-read',
      source: { dataset: 'extracted/readings', paths: [[{ field: 'sha' }]] },
      target: { dataset: 'original/captures', paths: [[{ field: 'sha' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'required',
      nulls: 'reject',
      meaning: 'Readings extract from L0 captures.',
    },
    {
      id: 'urn:test:rel:read-brief',
      source: { dataset: 'answers/briefs', paths: [[{ field: 'id' }]] },
      target: { dataset: 'extracted/readings', paths: [[{ field: 'id' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'required',
      nulls: 'reject',
      meaning: 'Briefs summarize L2 readings directly.',
    },
    {
      id: 'urn:test:rel:brief-audit',
      source: { dataset: 'answers/audit', paths: [[{ field: 'id' }]] },
      target: { dataset: 'answers/briefs', paths: [[{ field: 'id' }]] },
      match: 'equal',
      cardinality: 'one_to_one',
      scope: 'version_pair',
      resolution: 'required',
      nulls: 'reject',
      meaning: 'Audit checks briefs in L4.',
    },
  ];
  snap.catalog.recipes = [];
  const graph = buildDataMapGraph(snap);
  const transitions = extractEdgeTransitions(graph.edges);
  assert.deepEqual(
    transitions.map((t) => [t.id, t.label, t.count]),
    [
      ['all', 'All transitions', 3],
      ['cross', 'Cross-layer only', 2],
      ['original->extracted', 'L0 → L2', 1],
      ['extracted->answers', 'L2 → L4', 1],
      ['intra', 'Within same layer', 1],
    ],
  );
});

test('DataMapExplorer defaults to Focused lineage on >18-node catalogs and preserves Full map toggle', async () => {
  const snap = await baseSnapshot();
  const def = snap.catalog.datasets[0].definition;
  snap.catalog.datasets = Array.from({ length: 22 }, (_, idx) => ({
    alias: idx === 0 ? 'original/captures' : idx === 1 ? 'answers/summary' : `source/table-${idx}`,
    id: `urn:test:ds-${idx}`,
    title: idx === 0 ? 'Captures' : idx === 1 ? 'Summary' : `Table ${idx}`,
    definition: def,
  }));
  snap.catalog.relationships = [
    {
      id: 'urn:test:rel:0-1',
      source: { dataset: 'answers/summary', paths: [[{ field: 'id' }]] },
      target: { dataset: 'original/captures', paths: [[{ field: 'id' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'version_pair',
      resolution: 'required',
      nulls: 'reject',
      meaning: 'Summary traces back to captures.',
    },
  ];
  snap.catalog.recipes = [];

  const html = renderToStaticMarkup(
    createElement(DataMapExplorer, {
      snapshot: snap,
      initialDatasetId: 'urn:test:ds-1',
      activeLayerFilter: '',
      onSelectLayerFilter: () => {},
      onOpenDataset: () => {},
    }),
  );
  assert.match(html, /Focused lineage/);
  assert.match(html, /Full map \(22\)/);
  assert.match(html, /\+20 other tables — Show full map/);
  assert.match(html, /datamap-radial-stage/);
  assert.match(html, /datamap-svg-base/);
  assert.match(html, /datamap-svg-ports/);
  assert.match(html, /Focused edges \(1\)/);
  assert.match(html, /All edges \(1\)/);
  assert.doesNotMatch(html, /Table 15/);
});

test('buildDataMapGraph collects urn:ddk:lineage:derivations and extractReadPresets parses projectExtensions array', async () => {
  const snap = await baseSnapshot();
  const def = snap.catalog.datasets[0].definition;
  snap.catalog.datasets = [
    { alias: 'source/raw', id: 'urn:test:ds-raw', title: 'Raw Rows', definition: def },
    { alias: 'derived/clean', id: 'urn:test:ds-clean', title: 'Clean Rows', definition: def },
  ];
  snap.catalog.relationships = [];
  snap.catalog.recipes = [];
  snap.catalog.extensions = {
    ...(snap.catalog.extensions ?? {}),
    'urn:ddk:catalog:assembly': {
      projectExtensions: [
        {
          project: snap.catalog.project,
          namespace: '',
          extensions: {
            'urn:ddk:lineage:derivations': [
              {
                upstream: 'source/raw',
                downstream: 'derived/clean',
                label: 'normalized_rows',
                meaning: 'Clean rows derive from raw rows.',
              },
            ],
            'urn:ddk:read-presets': [
              {
                id: 'recent-clean',
                dataset: 'derived/clean',
                title: 'Recent clean rows',
                description: 'Filter to active status.',
                columns: ['id', 'status'],
                filters: [{ column: 'status', op: 'eq', value: 'active' }],
                sort: [{ column: 'id', direction: 'desc' }],
                limit: 20,
              },
              {
                id: 'raw-sample',
                dataset: 'source/raw',
                title: 'Raw sample',
              },
            ],
          },
        },
      ],
    },
  };

  const graph = buildDataMapGraph(snap);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].isCausalDerivation, true);
  assert.equal(graph.edges[0].derivationBasis, 'declared');
  assert.equal(graph.edges[0].upstreamId, 'urn:test:ds-raw');
  assert.equal(graph.edges[0].downstreamId, 'urn:test:ds-clean');
  assert.equal(graph.edges[0].meaning, 'Clean rows derive from raw rows.');

  const allPresets = extractReadPresets(snap);
  assert.equal(allPresets.length, 2);
  const cleanPresets = extractReadPresets(snap, snap.catalog.datasets[1]);
  assert.equal(cleanPresets.length, 1);
  assert.equal(cleanPresets[0].id, 'recent-clean');
  assert.deepEqual(cleanPresets[0].columns, ['id', 'status']);
  assert.equal(cleanPresets[0].limit, 20);
});

test('extractReadPresets rejects malformed presets atomically and scopes imported project namespaces', async () => {
  const snap = await baseSnapshot();
  const def = snap.catalog.datasets[0].definition;
  snap.catalog.datasets = [
    { alias: 'bills', id: 'urn:test:root:bills', title: 'Root Bills', definition: def },
    { alias: 'peer/bills', id: 'urn:test:peer:bills', title: 'Peer Bills', definition: def },
    { alias: 'peer/votes', id: 'urn:test:peer:votes', title: 'Peer Votes', definition: def },
  ];
  snap.catalog.relationships = [];
  snap.catalog.recipes = [];
  const eq = { column: 'code', op: 'eq', value: 'A1' };
  const order = { column: 'code', direction: 'asc' };
  const invalidPresets = [
    { columns: ['code', ' code '] }, { columns: [] }, { columns: ['x'.repeat(129)] },
    { columns: Array.from({ length: 257 }, (_, i) => `col-${i}`) },
    { filters: Array(33).fill(eq) }, { filters: [{ ...eq, column: 'x'.repeat(129) }] },
    { filters: [{ ...eq, op: 'in', value: [] }] },
    { filters: [{ ...eq, value: 'é'.repeat(2048) }] },
    { filters: Array(9).fill({ ...eq, value: 'A'.repeat(3900) }) },
    { filters: [{ ...eq, op: 'in', value: Array(257).fill('A1') }] },
    { sort: [] }, { sort: Array(9).fill(order) }, { sort: [{ ...order, column: 'x'.repeat(129) }] },
  ].map((shape, i) => ({ ...shape, dataset: 'bills', id: `invalid-${i}`, title: 'Invalid' }));
  snap.catalog.extensions = {
    'urn:ddk:catalog:assembly': {
      projectExtensions: [
        {
          project: snap.catalog.project,
          namespace: '',
          extensions: {
            'urn:ddk:read-presets': [
              ...invalidPresets,
              {
                id: 'bad-widened',
                dataset: 'bills',
                title: 'Should be rejected',
                filters: [{ column: 'secret', op: 'regex' as any, value: 'x' }],
              },
              {
                id: 'root-valid',
                dataset: 'bills',
                title: 'Root Valid',
              },
            ],
          },
        },
        {
          project: { id: 'urn:test:peer-project', version: '1.0.0' },
          namespace: 'peer',
          extensions: {
            'urn:ddk:read-presets': [
              {
                id: 'peer-only',
                dataset: 'bills',
                title: 'Peer Bills Preset',
                limit: 10,
              },
            ],
            'urn:ddk:lineage:derivations': [
              {
                upstream: 'bills',
                downstream: 'votes',
                label: 'peer_votes',
              },
            ],
          },
        },
      ],
    },
  };

  const presets = extractReadPresets(snap);
  assert.deepEqual(presets.map((p) => p.id).sort(), ['peer-only', 'root-valid']);
  assert.equal(presets.find((p) => p.id === 'bad-widened'), undefined);
  const peerPreset = presets.find((p) => p.id === 'peer-only');
  assert.equal(peerPreset?.dataset, 'peer/bills');

  const graph = buildDataMapGraph(snap);
  const peerEdge = graph.edges.find((e) => e.upstreamFields === 'peer_votes');
  assert.equal(peerEdge?.upstreamId, 'urn:test:peer:bills');
  assert.equal(peerEdge?.downstreamId, 'urn:test:peer:votes');
});

test('read preset value and options limits count literal transport keys as raw wire JSON', async () => {
  const snap = await baseSnapshot();
  const dataset = snap.catalog.datasets[0]!;
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const value = { $object: 'x', $number: '' };
  value.$number = 'é'.repeat((4096 - bytes(value)) / 2);
  value.$number += 'x'.repeat(4096 - bytes(value));
  assert.equal(bytes(value), 4096);
  const filter = { column: 'id', op: 'eq', value };
  const filters = Array(7).fill(filter).concat({ ...filter, value: { $object: '', $number: 'x' } });
  const last = filters[7]!;
  last.value.$object = 'x'.repeat(32768 - bytes({ filters }));
  assert.equal(bytes({ filters }), 32768);
  const presets = [
    { id: 'value-exact', filters: [filter] },
    { id: 'value-over', filters: [{ ...filter, value: { ...value, $number: value.$number + 'x' } }] },
    { id: 'options-exact', filters },
    { id: 'options-over', filters: [...filters.slice(0, 7),
      { ...last, value: { ...last.value, $object: last.value.$object + 'x' } }] },
  ].map((preset) => ({ ...preset, title: preset.id, dataset: dataset.alias }));
  snap.catalog.extensions = parseMetadata(JSON.stringify({
    'urn:ddk:catalog:assembly': {
      projectExtensions: [{ project: snap.catalog.project, namespace: '', extensions: { 'urn:ddk:read-presets': presets } }],
    },
  }));
  assert.deepEqual(extractReadPresets(snap).map(({ id }) => id), ['value-exact', 'options-exact']);
});

test('DataMap falls back to catalog.identities for PKs, prefers product.name over hashed alias, and surfaces self-hierarchy loops', async () => {
  const snap = await baseSnapshot();
  snap.catalog.products = [
    {
      id: 'urn:spicyentities:product:public',
      alias: 'public-a8792157cb4f27fb949c035f45518c61e884bb86e6f420204379c2baa8beb66e',
      name: 'SpicyEntities',
      version: '1.0.0',
      definition: { uri: 'urn:ddk:sha256:test', sha256: '0'.repeat(64) },
      ports: [{ dataset: 'organizations', direction: 'output', port: 'organizations' }],
    },
  ];
  snap.catalog.datasets = [
    {
      id: 'urn:spicyentities:dataset:organizations',
      alias: 'organizations',
      title: 'Publishable civic and federal organizations',
      role: 'derived',
      origin: 'rule',
      tags: ['layer:linked'],
      definition: {
        contractId: 'urn:spicyentities:contract:organizations',
        version: '1.0.0',
        object: 'organizations',
        source: { uri: 'urn:ddk:sha256:test', sha256: '0'.repeat(64) },
      },
    },
  ];
  snap.definitions = {
    organizations: {
      name: 'organizations',
      logicalType: 'object',
      properties: [
        { name: 'org_id', logicalType: 'string', physicalType: 'utf8', required: true },
        { name: 'parent_org_id', logicalType: 'string', physicalType: 'utf8' },
      ],
    },
  };
  snap.catalog.identities = [
    {
      dataset: 'organizations',
      kind: 'key',
      scope: 'dataset_version',
      meaning: 'Declared row identity',
      fields: [{ path: [{ field: 'org_id' }], virtual: false, physicalType: 'utf8' }],
    },
  ];
  snap.catalog.relationships = [
    {
      id: 'urn:spicyentities:relationship:organizations-parent',
      source: { dataset: 'organizations', paths: [[{ field: 'parent_org_id' }]] },
      target: { dataset: 'organizations', paths: [[{ field: 'org_id' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'same_release',
      resolution: 'unresolved_allowed',
      nulls: 'skip',
      meaning: 'Links a subagency or subsidiary to its parent organization.',
    },
  ];
  snap.catalog.recipes = [];
  snap.catalog.concepts = [];

  const graph = buildDataMapGraph(snap);
  const org = graph.nodeById.get('urn:spicyentities:dataset:organizations')!;
  assert.equal(org.familyLabel, 'SpicyEntities');
  assert.deepEqual(org.primaryKeys, ['org_id']);
  assert.equal(org.columns.find((c) => c.name === 'org_id')?.isPrimaryKey, true);
  assert.equal(org.operationalLoops.length, 1);
  assert.equal(org.operationalLoops[0].kind, 'hierarchy');
  assert.equal(org.operationalLoops[0].detail, 'parent_org_id → org_id');
});

test('DataMapExplorer default focus selects highest cross-layer hub when initialDatasetId is omitted', async () => {
  const snap = await baseSnapshot();
  snap.catalog.datasets = [
    {
      id: 'urn:test:alpha-leaf',
      alias: 'source/alpha-leaf',
      title: 'Alpha leaf',
      role: 'source_record',
      origin: 'publisher',
      definition: {
        contractId: 'urn:test:c:alpha',
        version: '1.0.0',
        object: 'alpha_leaf',
        source: { uri: 'urn:test:s:alpha', sha256: 'a'.repeat(64) },
      },
    },
    {
      id: 'urn:test:beta-source',
      alias: 'source/beta-source',
      title: 'Beta source',
      role: 'source_record',
      origin: 'publisher',
      definition: {
        contractId: 'urn:test:c:beta',
        version: '1.0.0',
        object: 'beta_source',
        source: { uri: 'urn:test:s:beta', sha256: 'b'.repeat(64) },
      },
    },
    {
      id: 'urn:test:gamma-hub',
      alias: 'linked/gamma-hub',
      title: 'Gamma cross-layer hub',
      role: 'derived',
      origin: 'rule',
      definition: {
        contractId: 'urn:test:c:gamma',
        version: '1.0.0',
        object: 'gamma_hub',
        source: { uri: 'urn:test:s:gamma', sha256: 'c'.repeat(64) },
      },
    },
    {
      id: 'urn:test:delta-answer',
      alias: 'answers/delta-answer',
      title: 'Delta answer',
      role: 'application',
      origin: 'rule',
      definition: {
        contractId: 'urn:test:c:delta',
        version: '1.0.0',
        object: 'delta_answer',
        source: { uri: 'urn:test:s:delta', sha256: 'd'.repeat(64) },
      },
    },
  ];
  snap.catalog.relationships = [
    {
      id: 'urn:test:rel:beta-gamma',
      source: { dataset: 'linked/gamma-hub', paths: [[{ field: 'id' }]] },
      target: { dataset: 'source/beta-source', paths: [[{ field: 'id' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'same_release',
      resolution: 'required',
      nulls: 'reject',
      meaning: 'Links L3 hub to L1 source.',
    },
    {
      id: 'urn:test:rel:delta-gamma',
      source: { dataset: 'answers/delta-answer', paths: [[{ field: 'id' }]] },
      target: { dataset: 'linked/gamma-hub', paths: [[{ field: 'id' }]] },
      match: 'equal',
      cardinality: 'many_to_one',
      scope: 'same_release',
      resolution: 'required',
      nulls: 'reject',
      meaning: 'Links L4 answer to L3 hub.',
    },
  ];
  snap.catalog.recipes = [];
  snap.catalog.concepts = [];

  const html = renderToStaticMarkup(
    createElement(DataMapExplorer, {
      snapshot: snap,
      activeLayerFilter: '',
      onSelectLayerFilter: () => {},
      onOpenDataset: () => {},
    }),
  );
  // Must focus Gamma cross-layer hub (2 cross-layer edges), NOT alphabetical datasets[0] (Alpha leaf)
  assert.match(html, /<h2>Gamma cross-layer hub<\/h2>/);
  assert.match(html, /datamap-radial-stage/);

  // Verify 1-hop vs 2-hop lineage partitioning
  const graph = buildDataMapGraph(snap);
  const nhFromAnswer = computeLineageNeighborhood(graph, 'urn:test:delta-answer');
  assert.deepEqual([...nhFromAnswer.directUpstreamIds], ['urn:test:gamma-hub']);
  assert.deepEqual([...nhFromAnswer.secondHopIds], ['urn:test:beta-source']);
  assert.equal(nhFromAnswer.directEdgeIds.size, 1);
  assert.equal(nhFromAnswer.secondHopEdgeIds.size, 1);
  assert.equal(nhFromAnswer.twoHopNodeIds.has('urn:test:beta-source'), true);
});

test('datasetFamily omits withheld products, blocks withheld port hijacking, drops ambiguous suffixes, and tolerates malformed ports', async () => {
  const snap = await baseSnapshot();
  const def = snap.catalog.datasets[0]!.definition;
  snap.catalog.datasets = [
    {
      alias: 'turnout',
      id: 'urn:layer:secret-turnout',
      role: 'source_record',
      definition: def,
      ...({ disclosure: 'withheld' } as Record<string, unknown>),
    },
    { alias: 'answers/turnout', id: 'urn:layer:pub-turnout', role: 'application', definition: def },
    { alias: 'source/bills', id: 'urn:layer:src-bills', role: 'source_record', definition: def },
    { alias: 'answers/bills', id: 'urn:layer:ans-bills', role: 'application', definition: def },
    { alias: 'source/courts', id: 'urn:layer:src-courts', role: 'source_record', definition: def },
  ];
  snap.catalog.products = [
    {
      id: 'urn:layer:prod:withheld',
      alias: 'withheld-prod',
      name: 'Withheld Family',
      version: '1.0.0',
      disclosure: 'withheld',
      definition: def.source,
      ports: [{ dataset: 'source/courts', direction: 'output' }],
    },
    {
      id: 'urn:layer:prod:hijack',
      alias: 'hijack-prod',
      name: 'Hijack Family',
      version: '1.0.0',
      definition: def.source,
      ports: [{ dataset: 'turnout', direction: 'output' }],
    },
    {
      id: 'urn:layer:prod:ambig',
      alias: 'ambig-prod',
      name: 'Ambiguous Family',
      version: '1.0.0',
      definition: def.source,
      ports: [{ dataset: 'bills', direction: 'output' }],
    },
    {
      id: 'urn:layer:prod:bad',
      alias: 'bad-ports',
      version: '1.0.0',
      definition: def.source,
      ports: 'invalid' as any,
    },
    {
      id: 'urn:layer:prod:courts',
      alias: 'courts-product',
      name: 'Federal Courts',
      version: '1.0.0',
      definition: def.source,
      ports: [{ dataset: 'courts', direction: 'output' }],
    },
  ];
  snap.catalog.relationships = [];
  snap.catalog.recipes = [];
  snap.catalog.concepts = [];

  assert.deepEqual(datasetFamily(snap, snap.catalog.datasets[1]!), {
    id: 'layer-answers',
    label: LAYER_META.answers.title,
  });
  assert.deepEqual(datasetFamily(snap, snap.catalog.datasets[2]!), {
    id: 'layer-source',
    label: LAYER_META.source.title,
  });
  assert.deepEqual(datasetFamily(snap, snap.catalog.datasets[3]!), {
    id: 'layer-answers',
    label: LAYER_META.answers.title,
  });
  assert.deepEqual(datasetFamily(snap, snap.catalog.datasets[4]!), {
    id: 'courts-product',
    label: 'Federal Courts',
  });

  const graph = buildDataMapGraph(snap);
  assert.equal(graph.nodeById.has('urn:layer:secret-turnout'), false);
  assert.equal(graph.nodeById.get('urn:layer:pub-turnout')?.familyId, 'layer-answers');
  assert.equal(graph.nodeById.get('urn:layer:src-bills')?.familyId, 'layer-source');
  assert.equal(graph.nodeById.get('urn:layer:src-courts')?.familyLabel, 'Federal Courts');
});
