import assert from 'node:assert/strict';
import test from 'node:test';
import { RowActionContext, RowActionDefinition } from '../../src/domain/row-actions';
import type { CatalogSnapshot } from '../../src/domain/types';
import { readRowAction } from '../../src/server/row-action-read';

test('readRowAction follows cross-catalog relationship onto bound peer with multi-predicate when.all', async () => {
  const sourceSnapshot = {
    id: 'spicycongress',
    audience: 'local',
    definitions: {
      'source/members': {
        properties: [{ name: 'bioguide_id', logicalType: 'string' }],
      },
    },
    identity: { catalogSha256: 'a'.repeat(64), lockSha256: '1'.repeat(64) },
    catalog: {
      id: 'urn:spicycongress:catalog',
      audience: 'local',
      imports: {
        spicyentities: {
          id: 'urn:spicyentities:catalog',
          audience: 'local',
          lockSha256: '2'.repeat(64),
        },
      },
      datasets: [
        {
          id: 'urn:sc:dataset:members',
          alias: 'source/members',
          title: 'Members',
          disclosure: 'disclosed',
        },
      ],
      versions: [
        {
          id: 'urn:sc:ver:members:1',
          dataset: 'source/members',
          retention: 'present',
          disclosure: 'disclosed',
          referenceDisclosure: 'disclosed',
        },
      ],
      representations: [
        {
          id: 'urn:sc:rep:members:1',
          version: 'urn:sc:ver:members:1',
          availability: 'available',
          kind: 'file',
          disclosure: 'disclosed',
        },
      ],
      releases: [],
      selections: [],
      relationships: [
        {
          id: 'urn:sc:rel:members-to-spicyentities',
          source: { dataset: 'source/members', paths: [[{ field: 'bioguide_id' }]] },
          target: {
            catalog: 'spicyentities',
            dataset: 'linked/entity-identifiers',
            paths: [[{ field: 'source_identifier' }]],
            when: {
              all: [
                { field: 'entity_kind', equals: 'person' },
                { field: 'source_system', equals: 'bioguide' },
              ],
            },
          },
          match: 'equal',
          cardinality: 'many_to_one',
          scope: 'version_pair',
          resolution: 'unresolved_allowed',
          meaning: 'Resolve member Bioguide ID to SpicyEntities person identifier.',
          nulls: 'skip',
        },
      ],
      recipes: [],
      files: [],
      extensions: {
        'urn:ddk:catalog:assembly': {
          datasetDefinitions: {
            'source/members': {
              properties: [{ name: 'bioguide_id', logicalType: 'string' }],
            },
          },
        },
      },
    },
  } as unknown as CatalogSnapshot;

  const peerSnapshot = {
    id: 'spicyentities',
    audience: 'local',
    identity: { catalogSha256: 'b'.repeat(64), lockSha256: '2'.repeat(64) },
    catalog: {
      id: 'urn:spicyentities:catalog',
      audience: 'local',
      datasets: [
        {
          id: 'urn:se:dataset:identifiers',
          alias: 'linked/entity-identifiers',
          title: 'Entity Identifiers',
        },
      ],
      versions: [
        {
          id: 'urn:se:ver:identifiers:1',
          dataset: 'linked/entity-identifiers',
          retention: 'present',
        },
      ],
      representations: [
        {
          id: 'urn:se:rep:identifiers:1',
          version: 'urn:se:ver:identifiers:1',
          availability: 'available',
          kind: 'file',
        },
      ],
      releases: [],
      selections: [],
      relationships: [],
      recipes: [],
      files: [],
      extensions: {
        'urn:ddk:catalog:assembly': {
          datasetDefinitions: {
            'source/members': {
              properties: [{ name: 'bioguide_id', logicalType: 'string' }],
            },
          },
        },
      },
    },
  } as unknown as CatalogSnapshot;

  const action = new RowActionDefinition({
    id: 'follow-entity',
    label: 'Resolve in SpicyEntities',
    kind: 'follow_relationship',
    relationshipId: 'urn:sc:rel:members-to-spicyentities',
    context: new RowActionContext({
      datasetId: 'urn:sc:dataset:members',
      versionId: 'urn:sc:ver:members:1',
      representationId: 'urn:sc:rep:members:1',
    }),
  });

  const calls: any[] = [];
  const options: any[] = [];
  const outcome = await readRowAction(
    sourceSnapshot,
    { action, boundParams: {} },
    { bioguide_id: 'S000148' },
    async (req, option) => {
      calls.push(req);
      options.push(option);
      return {
        status: 'ok',
        rows: [
          {
            entity_id: 'person:0000000000000001',
            source_system: 'bioguide',
            source_identifier: 'S000148',
          },
        ],
        columns: ['entity_id', 'source_system', 'source_identifier'],
        returned: 1,
        hasMore: false,
        transport: 'ddk-exact-json-v1',
      } as any;
    },
    {
      list: async () => ({ catalogs: [peerSnapshot], unavailable: [] }),
      snapshot: async (id) => {
        assert.equal(id, peerSnapshot.id);
        return peerSnapshot;
      },
    },
  );

  assert.ok(outcome);
  assert.equal(outcome.status, 'singular', `${outcome.refusalCode}: ${outcome.refusalReason}`);
  assert.equal(outcome.records.length, 1);
  assert.equal((outcome.records[0] as any).entity_id, 'person:0000000000000001');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].catalogId, 'spicyentities');
  // What ties a cursor to this link, beside the destination and the key.
  assert.deepEqual(options, [{ link: ['a'.repeat(64), 'urn:sc:rel:members-to-spicyentities', 'forward'] }]);
  assert.deepEqual(calls[0].filters, [
    { column: 'source_identifier', op: 'eq', value: 'S000148' },
    { column: 'entity_kind', op: 'eq', value: 'person' },
    { column: 'source_system', op: 'eq', value: 'bioguide' },
  ]);
});

test('reverse lookup honors endpoint conditions, full keys, nulls and unique ownership', async () => {
  const make = (id: string, alias: string) =>
    ({
      id,
      audience: 'local',
      identity: { catalogSha256: id.repeat(64), lockSha256: id.repeat(64) },
      catalog: {
        id,
        audience: 'local',
        datasets: [{ id: alias, alias }],
        versions: [{ id: 'v1', dataset: alias, retention: 'present' }],
        representations: [{ id: 'r1', version: 'v1', availability: 'available' }],
        relationships: [],
        releases: [],
        selections: [],
      },
    }) as unknown as CatalogSnapshot;
  const owner = make('a', 'orders');
  const peer = make('b', 'products');
  owner.catalog.imports = { inventory: { id: 'b', audience: 'local', lockSha256: 'b'.repeat(64) } };
  const relation = {
    id: 'item',
    match: 'equal',
    cardinality: 'many_to_one',
    scope: 'version_pair',
    resolution: 'unresolved_allowed',
    nulls: 'reject',
    meaning: 'Order item',
    source: {
      dataset: 'orders',
      paths: [[{ field: 'sku' }], [{ field: 'region' }]],
      when: { field: 'category', equals: 'book' },
    },
    target: {
      catalog: 'inventory',
      dataset: 'products',
      paths: [[{ field: 'code' }], [{ field: 'zone' }]],
      when: {
        all: [
          { field: 'type', equals: 'book' },
          { field: 'listed', equals: true },
        ],
      },
    },
  };
  owner.catalog.relationships.push(relation);
  const peers = [owner];
  const store = {
    list: async () => ({ catalogs: peers, unavailable: [] }),
    snapshot: async (id: string) => peers.find((p) => p.id === id)!,
  };
  const action = new RowActionDefinition({
    id: 'follow',
    label: 'Orders',
    kind: 'follow_relationship',
    relationshipId: 'item',
    context: { datasetId: 'products', versionId: 'v1', representationId: 'r1' },
  });
  let reads = 0;
  const code = { $number: '9007199254740993' };
  const run = (extra = {}, selection = {}) =>
    readRowAction(
      peer,
      { action, boundParams: {} },
      { code, zone: 'US', type: 'book', listed: true, ...extra },
      async (input) => {
        reads++;
        assert.equal(input.catalogId, 'a');
        assert.deepEqual(input.filters, [
          { column: 'sku', op: 'eq', value: code },
          { column: 'region', op: 'eq', value: 'US' },
          { column: 'category', op: 'eq', value: 'book' },
        ]);
        return {
          status: 'ok',
          binding: { datasetId: 'orders', versionId: 'v1', representationId: 'r1' },
          rows: [{ order: '1' }, { order: '2' }],
          columns: ['order'],
          returned: 2,
          hasMore: false,
          transport: 'ddk-exact-json-v1',
        };
      },
      store,
      selection,
    );
  assert.equal((await run())?.status, 'multiple');
  assert.equal((await run({ listed: false }))?.status, 'missing');
  assert.equal((await run({ listed: undefined }))?.refusalCode, 'ACTION-COMPOSITE-SCOPE-MISSING');
  assert.equal((await run({ type: undefined, listed: false }))?.refusalCode, 'ACTION-COMPOSITE-SCOPE-MISSING');
  assert.equal((await run({ zone: undefined }))?.refusalCode, 'ACTION-COMPOSITE-SCOPE-MISSING');
  assert.equal((await run({ code: null }))?.refusalCode, 'ACTION-KEY-NULL');
  assert.equal((await run({}, { direction: 'forward' }))?.status, 'refused');
  relation.match = 'project_rule';
  assert.equal((await run())?.status, 'refused');
  relation.match = 'equal';
  peers.push({ ...owner, id: 'c' });
  assert.equal((await run())?.refusalCode, 'ACTION-RELATIONSHIP-AMBIGUOUS');
  assert.equal((await run({}, { targetCatalogId: 'a', direction: 'reverse' }))?.status, 'multiple');
  assert.equal(reads, 2);
});
