import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import type { FederationLink } from '../../src/domain/types';
import { buildCrossStackOntology, projectSnapshotForOntology } from '../../src/lib/ontology';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import { fields, recordRoutes } from '../../src/server/record-links';
import { list, pin, registrations, writtenLinks } from './published-list';

async function setup() {
  const fixture = fixturePins.find((row) => row.id === 'watershed')!;
  const original = await new CatalogStore([
    { ...fixture, mode: 'fixture', directory: resolve('fixtures/watershed') },
  ]).snapshot(fixture.id);

  function catalog(
    id: keyof typeof registrations,
    catalogId: string,
    datasets: Record<string, string[]>,
  ) {
    const s = structuredClone(original);
    s.identity.lockSha256 = pin(id).lockSha256;
    s.id = id;
    s.catalogId = s.catalog.id = catalogId;
    s.audience = s.catalog.audience = 'public';
    s.catalog.relationships = [];
    s.catalog.datasets = Object.keys(datasets).map((alias) => ({
      ...original.catalog.datasets[0],
      alias,
      id: 'urn:test:' + alias,
    }));
    s.catalog.extensions = {
      'urn:ddk:catalog:assembly': {
        disclosedDefinitionPaths: Object.fromEntries(
          Object.entries(datasets).map(([alias, keys]) => [
            alias,
            keys.map((field) => [{ field }]),
          ]),
        ),
      },
    };
    return s;
  }

  const regs = catalog('spicyregs', 'urn:ddk:catalog:civictechdc-spicy-regs', {
    'agency-stats': ['agency_code'],
    'congress-bills': ['bill_id'],
  });
  const gov = catalog('spicygov', 'urn:spicy-regs:catalog:public', {
    'agency-stats': ['agency_code'],
  });
  const ct = catalog('congressional-tech', 'urn:congressional-tech:catalog:archive', {
    bills: ['bill_id'],
    members: ['bioguide_id'],
  });
  const entities = catalog('spicyentities', 'urn:spicyentities:catalog:public', {
    'entity-identifiers': ['entity_kind', 'source_system', 'source_identifier'],
  });
  const catalogs = [regs, gov, ct, entities];
  const store = {
    list: async () => ({ catalogs, unavailable: [] }),
    snapshot: async (id: string) => catalogs.find((s) => s.id === id)!,
  };
  return { regs, gov, ct, entities, store, catalogs };
}

test('viewer links navigate each public pair in either direction without adding imports', async () => {
  const { regs, gov, ct, entities, store, catalogs } = await setup();
  // Production supplies these routes in the selected graph. Both sort the
  // SpicyRegs endpoint last, so navigation starts in the reverse direction.
  const links: FederationLink[] = [...writtenLinks];
  for (const [owner, dataset, peerDataset, field, concept] of [
    [
      'spicygov',
      'agency-stats',
      'agency-stats',
      'agency_code',
      'urn:ddk:regulatory:concept:agency-code',
    ],
    [
      'congressional-tech',
      'bills',
      'congress-bills',
      'bill_id',
      'urn:ddk:legislative:concept:bill-id',
    ],
  ] as const) {
    const paths = [[{ field }]];
    links.push({
      id: 'urn:test:derived:' + field,
      origin: 'derived',
      concept,
      source: { pin: pin(owner), dataset, paths },
      target: { pin: pin('spicyregs'), dataset: peerDataset, paths },
    });
  }
  for (const snapshot of catalogs) {
    snapshot.federation = {
      digest: 'a'.repeat(64),
      list,
      pin: pin(snapshot.id),
      links,
    };
  }
  assert.equal(new Set(links.map((link) => link.id)).size, links.length);
  for (const [source, dataset, field, target, destination, key, system] of [
    [regs, 'agency-stats', 'agency_code', gov, 'agency-stats', 'agency_code'],
    [
      regs,
      'agency-stats',
      'agency_code',
      entities,
      'entity-identifiers',
      'source_identifier',
      'regulations_gov_agency',
    ],
    [regs, 'congress-bills', 'bill_id', ct, 'bills', 'bill_id'],
    [ct, 'members', 'bioguide_id', entities, 'entity-identifiers', 'source_identifier', 'bioguide'],
  ] as const) {
    const { routes } = await recordRoutes(store, source, dataset, { targetCatalogId: target.id });
    assert.equal(routes.length, 1);
    const [link] = routes;
    assert.equal(link.direction, system ? 'forward' : 'reverse');
    assert.equal(link.origin, system ? 'federation' : 'derived');
    assert.equal(link.to.dataset, destination);
    assert.deepEqual(fields(link.from), [field]);
    assert.deepEqual(fields(link.to), [key]);
    const selection = { relationshipId: link.relationshipId };
    assert.deepEqual((await recordRoutes(store, source, dataset, selection)).routes, routes);
    const back = await recordRoutes(store, target, destination, selection);
    assert.equal(back.routes.length, 1);
    assert.equal(back.routes[0].direction, system ? 'reverse' : 'forward');
    assert.equal(back.routes[0].origin, link.origin);
    assert.equal(back.routes[0].target.id, source.id);
    assert.deepEqual(back.routes[0].from, link.to);
    if (system)
      assert.deepEqual(link.to.when, {
        all: [
          { field: 'entity_kind', equals: system === 'bioguide' ? 'person' : 'organization' },
          { field: 'source_system', equals: system },
        ],
      });
  }
  assert.ok(catalogs.every((s) => !s.catalog.imports && !s.catalog.relationships.length));
});

test('both release pins and all key and discriminator grants are required', async () => {
  const { regs, entities, store } = await setup();
  for (const snapshot of [regs, entities])
    snapshot.federation = {
      digest: 'a'.repeat(64),
      list,
      pin: pin(snapshot.id),
      links: writtenLinks,
    };
  const summary = () =>
    buildCrossStackOntology([regs, entities].map((s) => projectSnapshotForOntology(s)));
  assert.equal(summary().imports.length, 0);
  assert.equal(summary().viewerLinks?.length, 1);
  const projected = projectSnapshotForOntology(entities);
  projected.disclosedPaths = { 'entity-identifiers': [[{ field: 'source_identifier' }]] };
  assert.equal(
    buildCrossStackOntology([projectSnapshotForOntology(regs), projected]).viewerLinks,
    undefined,
  );
  const lookup = () => recordRoutes(store, regs, 'agency-stats', { targetCatalogId: entities.id });
  assert.equal((await lookup()).routes.length, 1);
  for (const snapshot of [regs, entities]) {
    for (const [obj, property, value] of [
      [snapshot.identity, 'lockSha256', '0'.repeat(64)],
      [snapshot.catalog, 'id', 'urn:wrong'],
      [snapshot, 'id', 'different-registration'],
      [snapshot, 'audience', 'local'],
      [snapshot.catalog, 'audience', 'local'],
    ] as const) {
      const original = Reflect.get(obj, property);
      Reflect.set(obj, property, value);
      assert.deepEqual((await lookup()).routes, []);
      assert.equal(summary().viewerLinks, undefined);
      Reflect.set(obj, property, original);
    }
  }
});
