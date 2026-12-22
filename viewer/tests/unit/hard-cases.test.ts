import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { publisherMetadata } from '../../src/features/publisher-metadata';
import { CatalogStore, sha256 } from '../../src/server/catalog-store';
import { hardCasesRegistration as registration } from '../../src/server/registry';

test('hard-case examples admit as real metadata without records', async () => {
  const capture = JSON.parse(await readFile(join(registration.directory, 'capture.json'), 'utf8'));
  assert.equal(capture.lockSha256, registration.lockSha256);
  for (const file of capture.files) {
    const bytes = await readFile(join(registration.directory, file.path));
    assert.equal(sha256(bytes), file.sha256);
    assert.equal(bytes.byteLength, file.bytes);
  }
  const snapshot = await new CatalogStore([registration]).snapshot(registration.id);
  assert.equal(snapshot.catalog.datasets.length, capture.datasetCount);
  assert.equal(snapshot.capabilities.read, false);
  assert.equal(snapshot.capabilities.query, false);
  assert.equal(snapshot.definitions['covid19']?.properties?.length, 700);
});

test('hard-case gaps reach the viewer as stated unknowns', async () => {
  const snapshot = await new CatalogStore([registration]).snapshot(registration.id);
  const metadata = publisherMetadata(snapshot);
  assert.deepEqual(metadata.refusals, []);
  const record = (alias: string) =>
    metadata.datasets.get(snapshot.catalog.datasets.find((row) => row.alias === alias)!.id);
  assert.deepEqual(
    record('movies')?.unknowns?.map(({ fact }) => fact),
    ['publishers', 'terms'],
  );
  assert.deepEqual(
    record('ncei-0086075')?.unknowns?.map(({ fact }) => fact),
    ['fields', 'description', 'terms'],
  );
  assert.equal(record('penguins')?.unknowns, undefined);
});
