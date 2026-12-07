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
        { id: 'urn:sc:dataset:members', alias: 'source/members', title: 'Members', disclosure: 'disclosed' },
      ],
      versions: [
        { id: 'urn:sc:ver:members:1', dataset: 'source/members', retention: 'present', disclosure: 'disclosed', referenceDisclosure: 'disclosed' },
      ],
      representations: [
        { id: 'urn:sc:rep:members:1', version: 'urn:sc:ver:members:1', availability: 'available', kind: 'file', disclosure: 'disclosed' },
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
    identity: { catalogSha256: 'b'.repeat(64), lockSha256: '2'.repeat(64) },
    catalog: {
      id: 'urn:spicyentities:catalog',
      audience: 'local',
      datasets: [
        { id: 'urn:se:dataset:identifiers', alias: 'linked/entity-identifiers', title: 'Entity Identifiers' },
      ],
      versions: [
        { id: 'urn:se:ver:identifiers:1', dataset: 'linked/entity-identifiers', retention: 'present' },
      ],
      representations: [
        { id: 'urn:se:rep:identifiers:1', version: 'urn:se:ver:identifiers:1', availability: 'available', kind: 'file' },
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
  const outcome = await readRowAction(
    sourceSnapshot,
    { action, boundParams: {} },
    { bioguide_id: 'S000148' },
    async (req) => {
      calls.push(req);
      return {
        status: 'ok',
        rows: [{ entity_id: 'person:0000000000000001', source_system: 'bioguide', source_identifier: 'S000148' }],
        columns: ['entity_id', 'source_system', 'source_identifier'],
        returned: 1,
        hasMore: false,
        transport: 'ddk-exact-json-v1',
      } as any;
    },
    async (alias) => (alias === 'spicyentities' ? peerSnapshot : undefined),
  );

  assert.ok(outcome);
  assert.equal(outcome.status, 'singular', `${outcome.refusalCode}: ${outcome.refusalReason}`);
  assert.equal(outcome.records.length, 1);
  assert.equal((outcome.records[0] as any).entity_id, 'person:0000000000000001');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].catalogId, 'spicyentities');
  assert.deepEqual(calls[0].filters, [
    { column: 'source_identifier', op: 'eq', value: 'S000148' },
    { column: 'entity_kind', op: 'eq', value: 'person' },
    { column: 'source_system', op: 'eq', value: 'bioguide' },
  ]);
});
