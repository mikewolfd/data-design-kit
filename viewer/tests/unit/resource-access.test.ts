import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { CatalogSnapshot, ReadRequest } from '../../src/domain/types';
import { PUBLISHER_DISCOVERY, type PublisherRecord } from '../../src/features/publisher-metadata';
import { resourceRecordAccess } from '../../src/lib/resource-access';
import { CatalogAccess } from '../../src/server/access';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';

async function setup() {
  const pin = fixturePins.find((row) => row.id === 'grants')!;
  const store = new CatalogStore([
    { ...pin, directory: resolve('fixtures/grants'), mode: 'fixture' },
  ]);
  const snapshot = await store.snapshot(pin.id);
  const dataset = snapshot.catalog.datasets[0];
  const version = snapshot.catalog.versions.find(
    (row) => row.dataset === dataset.alias && row.id.endsWith(':v1'),
  )!;
  const representation = snapshot.catalog.representations.find(
    (row) => row.version === version.id,
  )!;
  const request: ReadRequest = {
    catalogId: snapshot.id,
    catalogSha256: snapshot.identity.catalogSha256,
    datasetId: dataset.id,
    versionId: version.id,
    representationId: representation.id,
    limit: 10,
    filter: { path: [{ field: 'program_code' }], equals: 'NEIGHBOR' },
  };
  const result = await new CatalogAccess(store).read(request);
  return { snapshot, dataset, version, representation, request, result };
}

function publisherResource(snapshot: CatalogSnapshot, record: PublisherRecord): CatalogSnapshot {
  const catalog = structuredClone(snapshot.catalog);
  const assembly = catalog.extensions!['urn:ddk:catalog:assembly'] as {
    projectExtensions: {
      project: typeof catalog.project;
      namespace: string;
      extensions: Record<string, unknown>;
    }[];
  };
  for (const row of assembly.projectExtensions) delete row.extensions[PUBLISHER_DISCOVERY];
  assembly.projectExtensions.push({
    project: catalog.project,
    namespace: '',
    extensions: { [PUBLISHER_DISCOVERY]: { schemaVersion: 1, records: [record] } },
  });
  return { ...snapshot, catalog };
}

test('resource facts stay bound to the exact representation and a notification is not readable', async () => {
  const { snapshot, dataset, version, representation } = await setup();
  const scoped = publisherResource(snapshot, {
    target: {
      kind: 'representation',
      datasetId: dataset.id,
      versionId: version.id,
      representationId: representation.id,
    },
    resource: {
      kind: 'notification',
      purpose: 'Announces data updates',
      byteSize: 0,
      destination: { kind: 'notification', url: 'https://publisher.example/updates' },
    },
    coverage: { period: { start: '2026-01-01', end: '2026-01-31' } },
    dates: [{ kind: 'dataUpdated', value: '2026-02-01' }],
    terms: [{ label: 'Notice reuse terms', scope: 'data' }],
  });
  assert.equal(resourceRecordAccess(scoped, dataset, version, representation), 'not_records');
});

test('availability and local record capability are independent; withheld and unsafe destinations are inert', async () => {
  const { snapshot, dataset, version, representation } = await setup();
  const noReader = { ...snapshot, capabilities: { read: true, query: false, readDatasetIds: [] } };
  assert.equal(resourceRecordAccess(noReader, dataset, version, representation), 'not_connected');
  assert.equal(
    resourceRecordAccess(snapshot, dataset, version, { ...representation, kind: 'service' }),
    'available',
  );
  assert.equal(
    resourceRecordAccess(snapshot, dataset, version, {
      ...representation,
      availability: 'unknown',
    }),
    'unknown',
  );
  assert.equal(
    resourceRecordAccess(
      snapshot,
      dataset,
      { ...version, referenceDisclosure: 'withheld' },
      representation,
    ),
    'withheld',
  );
});
