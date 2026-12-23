import assert from 'node:assert/strict';
import test from 'node:test';
import type { CatalogField } from '../../src/domain/types';
import { codesOf } from '../../src/lib/screens/codes';
import { compactCatalog } from '../../src/lib/screens/compact';
import { datasetView, findDataset } from '../../src/lib/screens/dataset-view';
import { oldLinkTarget } from '../../src/lib/screens/links';
import { CatalogStore } from '../../src/server/catalog-store';
import { applicationRegistrations } from '../../src/server/registry';

const spicy = applicationRegistrations.find(({ id }) => id === 'spicy-regs')!;
const field = (value: object) => value as CatalogField;

test('allowed values and documented values are told apart, also inside a list', () => {
  const lists = codesOf(
    [
      field({ name: 'size', enum: [{ value: { $number: '1' }, label: 'Small' }, { value: 'x' }] }),
      field({
        name: 'parts',
        items: { name: 'part', properties: [{ name: 'part_kind', enum: [{ value: 'a' }] }] },
      }),
      field({ name: 'plain' }),
    ],
    [
      {
        path: [{ field: 'parts' }, { each: true }, { field: 'part_kind' }],
        domain: 'd',
        locator: 'page 3',
        sourceUrl: 'https://example.org/codes',
        checked: false,
        values: [{ value: 'b', label: 'Bolt' }],
        observedAt: '2026-10-31',
      },
    ],
  );
  assert.deepEqual([...lists.keys()], ['size', 'parts']);
  assert.deepEqual(lists.get('size')![0]!.codes, [{ value: '1', means: 'Small' }, { value: 'x' }]);
  const [own, documented] = lists.get('parts')!;
  assert.deepEqual([own!.only, own!.part], [true, 'Part kind']);
  assert.deepEqual([documented!.only, documented!.part], [false, 'Part kind']);
  /* A list the publisher did not check is never said to have been compared. */
  assert.equal(documented!.compared, undefined);
});

test('a real code list reaches its column, with where it came from', async () => {
  const snapshot = await new CatalogStore([spicy]).snapshot(spicy.id);
  const column = (name: string, columnName: string) => {
    const dataset = snapshot.catalog.datasets.find((item) =>
      datasetView(
        snapshot,
        item,
        { catalog: snapshot.id, dataset: item.alias },
        'https://x.test',
      ).columns.some(({ name, codes }) => name === columnName && codes),
    );
    assert.ok(dataset, name);
    return datasetView(
      snapshot,
      dataset,
      { catalog: snapshot.id, dataset: dataset.alias },
      'https://x.test',
    ).columns.find((item) => item.name === columnName)!.codes![0]!;
  };
  const filing = column('lobbying filings', 'filing_type');
  assert.equal(filing.codes.find(({ value }) => value === 'RA')?.means, 'Registration - Amendment');
  assert.equal(filing.from?.url, 'https://lda.gov/api/v1/constants/filing/filingtypes/');
  assert.equal(filing.compared, 'October 31, 2026');
  const nested = column('unified agenda', 'related_rins');
  assert.equal(nested.part, 'RIN relation');
  assert.equal(nested.extra[0]?.value, 'Merged with');
});

test('a dataset marked withheld is not listed, linked or opened', async () => {
  const snapshot = structuredClone(await new CatalogStore([spicy]).snapshot(spicy.id));
  const before = compactCatalog(snapshot);
  const alias = before.joins[0]!.to.split('/').slice(1).join('/');
  const hidden = snapshot.catalog.datasets.find((item) => item.alias === alias)!;
  Object.assign(hidden, { disclosure: 'withheld' });
  const after = compactCatalog(snapshot);
  const key = before.joins[0]!.to;
  assert.equal(findDataset(snapshot, alias), undefined);
  assert.equal(after.entries.length, before.entries.length - 1);
  assert.ok(!after.joins.some(({ from, to }) => from === key || to === key));
});

test('an old link to a question keeps it, and an odd tab name opens the dataset', () => {
  const old = (query: string) => oldLinkTarget(new URLSearchParams(query));
  assert.equal(old('catalog=a&recipe=r1'), '/ask?catalog=a&q=r1');
  assert.equal(old('catalog=a&dataset=b&tab=constructor'), '/dataset?catalog=a&dataset=b');
});
