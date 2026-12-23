import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import { datasetIntroduction } from '../../src/lib/content';

async function snapshot() {
  const pin = fixturePins.find((row) => row.id === 'watershed')!;
  return structuredClone(
    await new CatalogStore([
      { ...pin, mode: 'fixture', directory: resolve('fixtures/watershed') },
    ]).snapshot(pin.id),
  );
}

test('introduction separates only explicitly marked publisher purpose and preserves original prose', async () => {
  const source = await snapshot();
  const dataset = source.catalog.datasets[0];
  source.definitions[dataset.alias].description =
    'One source observation.\n\nDefinition purpose: retained source interpretation.';
  const content = datasetIntroduction(source, dataset);
  assert.equal(content.purpose, 'Definition purpose: retained source interpretation.');
  assert.equal(
    content.description,
    'One source observation.\n\nDefinition purpose: retained source interpretation.',
  );
  source.definitions[dataset.alias].description =
    'Unstructured publisher purpose and scope stay intact.';
  assert.equal(
    datasetIntroduction(source, dataset).purpose,
    source.definitions[dataset.alias].description,
  );
});
