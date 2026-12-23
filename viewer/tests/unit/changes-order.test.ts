import assert from 'node:assert/strict';
import test from 'node:test';
import type { DatasetView } from '../../src/lib/screens/dataset-view';
import { wholeFile } from '../../src/lib/screens/use';
import { comparedWith } from '../../src/server/changes';

/** Three editions, newest first as the catalog's series lists them, each with a column of its own. */
const page = (here: string) => {
  const definitions = Object.fromEntries(
    ['2022', '2024', '2026'].map((year) => [
      `votes-${year}`,
      { properties: [{ name: 'county' }, { name: `only_${year}` }] },
    ]),
  );
  const columns = [{ name: 'county' }, { name: `only_${here}` }];
  return {
    container: { catalogService: { impact: async () => ({ available: false }) } },
    snapshot: { id: 'one', identity: {}, definitions, catalog: { versions: [], datasets: [] } },
    view: {
      place: { catalog: 'one', dataset: `votes-${here}` },
      columns: columns.map((column) => ({ ...column, label: column.name, type: 'string' })),
      versions: [],
      editions: ['2026', '2024', '2022'].map((year) => ({
        key: `votes-${year}`,
        label: year,
        here: year === here,
      })),
    },
  } as unknown as Parameters<typeof comparedWith>[0];
};
const said = async (here: string, asked: string | null = null) => {
  const found = await comparedWith(page(here), asked);
  return [
    found!.before,
    found!.now,
    found!.columns!.gone.map(({ name }) => name).join(),
    found!.columns!.arrived.map(({ name }) => name).join(),
  ];
};

test('the earlier edition is always the one before, whichever page is open', async () => {
  const forward = ['Edition 2024', 'Edition 2026', 'only_2024', 'only_2026'];
  assert.deepEqual(await said('2026'), forward);
  assert.deepEqual(await said('2024', 'edition:votes-2026'), forward);
  assert.deepEqual(await said('2022'), ['Edition 2022', 'Edition 2026', 'only_2022', 'only_2026']);
});

test('an edition is first compared with the one it replaced', async () => {
  assert.deepEqual(await said('2024'), ['Edition 2022', 'Edition 2024', 'only_2022', 'only_2024']);
});

test('the full file is offered only where the catalog gives an address', () => {
  const view = (more: object) =>
    ({
      place: { catalog: 'one', dataset: 'votes' },
      downloads: [],
      ...more,
    }) as unknown as DatasetView;
  const file = { url: 'https://data.example/votes.parquet', says: 'Parquet, 3 GB' };
  assert.equal(wholeFile(view({})), undefined);
  assert.deepEqual(wholeFile(view({ downloads: [file] })), {
    href: file.url,
    says: 'Download the full file (Parquet, 3 GB)',
  });
  assert.equal(
    wholeFile(view({ downloads: [file, file] }))!.href,
    '/dataset?catalog=one&dataset=votes#use',
  );
  assert.equal(wholeFile(view({ original: 'https://a.example/' }))!.href, 'https://a.example/');
});
