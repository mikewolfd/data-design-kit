import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { parseMetadata } from '../../src/domain/exact';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import { datasetLayer } from '../../src/lib/dataset-layer';
import { extractReadPresets } from '../../src/domain/read-presets';

async function baseSnapshot() {
  const pin = fixturePins.find((row) => row.id === 'watershed')!;
  return structuredClone(
    await new CatalogStore([
      { ...pin, mode: 'fixture', directory: resolve('fixtures/watershed') },
    ]).snapshot(pin.id),
  );
}

test('datasetLayer reads the folder and never guesses from a role, a recipe or a word in a name', async () => {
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
    snap.catalog.datasets.map((ds) => [ds.alias, datasetLayer(ds) ?? 'not stated']),
  );
  assert.deepEqual(layers, {
    'original/originals': 'original',
    'source/bills': 'source',
    'extracted/bill-sections': 'extracted',
    'linked/meetings': 'linked',
    'answers/hearing-list': 'answers',
    'flat-source': 'not stated',
    'flat-mid': 'not stated',
    'flat-answer': 'not stated',
  });
});

test('datasetLayer reads the field first, then the folder, then a layer tag', async () => {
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
      alias: 'source/field-wins',
      id: 'urn:test:field-wins',
      role: 'derived',
      origin: 'rule',
      layer: 'linked',
      tags: ['layer:answers'],
      definition: def,
    },
    {
      alias: 'invalid-layer',
      id: 'urn:test:invalid-layer',
      role: 'source_record',
      origin: 'publisher',
      tags: ['layer:bogus'],
      definition: def,
    },
  ];
  snap.catalog.recipes = [];
  snap.catalog.productions = [];

  const layers = Object.fromEntries(
    snap.catalog.datasets.map((ds) => [ds.alias, datasetLayer(ds) ?? 'not stated']),
  );
  assert.deepEqual(layers, {
    'bill-outcomes': 'original',
    'court-dockets': 'source',
    'state-program-approvals': 'extracted',
    'fr-docket-links': 'linked',
    'agency-stats': 'answers',
    'source/prefix-wins': 'source',
    'source/field-wins': 'linked',
    'invalid-layer': 'not stated',
  });

});

test('extractReadPresets parses projectExtensions array', async () => {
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
