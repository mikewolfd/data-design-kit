import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
      activeLayerFilter: '',
      onSelectLayerFilter: () => {},
      onOpenDataset: () => {},
    }),
  );
  assert.match(html, /L2 Extracted/);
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
  assert.match(html, /datamap-svg-base/);
  assert.match(html, /datamap-svg-active/);
  assert.match(html, /Focused edges \(1\)/);
  assert.match(html, /All edges \(1\)/);
  assert.doesNotMatch(html, /Table 15/);
});
