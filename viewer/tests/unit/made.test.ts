import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { CatalogDataset, CatalogSnapshot } from '../../src/domain/types';
import { besideName, compactCatalog, type Entry } from '../../src/lib/screens/compact';
import { datasetView, sourcesView } from '../../src/lib/screens/dataset-view';
import { mayHoldAmountsOverTime } from '../../src/lib/screens/rows';
import { waysToUse } from '../../src/lib/screens/use';
import { madeBy } from '../../style-guide/src/data/made';

function open(name: string): CatalogSnapshot {
  const raw = readFileSync(
    new URL(`../../fixtures/applications/${name}/catalog.ddk.json`, import.meta.url),
    'utf8',
  );
  return {
    id: name,
    title: name,
    mode: 'live',
    audience: 'local',
    catalog: JSON.parse(raw),
    capabilities: { read: true },
    identity: { catalogSha256: 'a'.repeat(64) },
  } as unknown as CatalogSnapshot;
}
const shop = open('commerce-native');

/** The shop, with facts about one dataset replaced. */
function shopWith(facts: Partial<CatalogDataset>, change?: (snapshot: CatalogSnapshot) => void) {
  const snapshot = structuredClone(shop);
  const dataset = snapshot.catalog.datasets.find((item) => item.alias === 'daily-revenue')!;
  Object.assign(dataset, facts);
  change?.(snapshot);
  const view = datasetView(
    snapshot,
    dataset,
    { catalog: snapshot.id, dataset: dataset.alias },
    'https://example.org',
  );
  return { snapshot, dataset, view };
}
const says = (view: ReturnType<typeof shopWith>['view']) => view.before.map((item) => item.says);

test('only a build record says what a dataset was built from', () => {
  const key = 'commerce-native/daily-revenue';
  const recorded = compactCatalog(shop);
  assert.ok(recorded.builtFrom.some(([to]) => to === key));
  assert.ok(!recorded.groupInputs.some(([to]) => to === key));

  const { snapshot } = shopWith({}, (it) => (it.catalog.productions = []));
  const listed = compactCatalog(snapshot);
  assert.deepEqual(listed.builtFrom, []);
  assert.deepEqual(listed.groupInputs, [
    [key, ['commerce-native/orders', 'commerce-native/customers']],
  ]);
});

test('a group’s sources are counted as the group’s', () => {
  const { snapshot, dataset, view } = shopWith({});
  assert.deepEqual(sourcesView(snapshot, dataset, view).groups, [{ size: 1, inputs: 2 }]);
});

test('a word this site doesn’t know is quoted, and a missing one is not guessed', () => {
  assert.match(madeBy({ origin: 'aggregation' }).says, /doesn’t know: “aggregation”$/);
  assert.equal(madeBy({}).says, 'The publisher hasn’t said who made these values');
  assert.equal(madeBy({}).stated, false);
  /* `origin` comes from a file, so a word such as this must not find what every object carries. */
  assert.equal(madeBy({ origin: 'constructor' }).stated, false);
});

test('a dataset that uses a model can’t lead, and its label goes with copied text', () => {
  const facts = { rowMeaning: 'One row is one day of sales.', origin: 'rule' } as const;
  const entry = (more: Partial<CatalogDataset>) =>
    compactCatalog(shopWith({ ...facts, ...more }).snapshot).entries.find((item) =>
      item.id.endsWith('daily-revenue'),
    )!;
  assert.equal(entry({}).origin, 'rule');
  for (const more of [{ origin: 'model' }, { role: 'evidence' }, { rowMeaning: '' }] as const)
    assert.equal(entry(more).leads, false, JSON.stringify(more));

  const { view } = shopWith({ origin: 'model' });
  view.columns = [{ name: 'day', label: 'Day', type: 'date' }];
  const text = waysToUse(view, view.link).find((way) => way.name === 'AI assistant')!.text;
  assert.match(text, /Who made the values: Some or all values come from a computer model/);
});

test('a lead needs a date and something to count, and a code is not a count', () => {
  const holds = (...columns: [string, string][]) =>
    mayHoldAmountsOverTime(columns.map(([name, type]) => ({ name, label: name, type })));
  assert.ok(holds(['filed_on', 'string'], ['total_amount', 'number']));
  assert.ok(holds(['day', 'date'], ['votes', 'integer']));
  assert.ok(!holds(['name', 'string'], ['is_territory', 'boolean']));
  assert.ok(!holds(['day', 'date'], ['state_code', 'integer']));
  assert.ok(!holds(['name', 'string'], ['votes', 'integer']));
});

test('lists mark a model and a record of collecting, and nothing else', () => {
  const entry = (more: Partial<Entry>) => ({ publisher: 'Shop', ...more }) as Entry;
  assert.equal(besideName(entry({}), entry({ origin: 'rule' })), '');
  assert.equal(besideName(entry({}), entry({ origin: 'model' })), 'uses a computer model');
  assert.equal(
    besideName(entry({}), entry({ publisher: 'Other', role: 'evidence' })),
    'from Other, shows how data was collected or matched',
  );
});

test('what the catalog says about a copy is said before it is used', () => {
  assert.deepEqual(
    says(shopWith({ status: 'active' }).view).filter((line) => /marks this/.test(line)),
    [],
  );
  const old = shopWith({ status: 'retired' }).view.before[0]!;
  assert.equal(old.says, 'The publisher marks this dataset “retired”.');
  assert.equal(old.go, 'Search for a newer one');
  assert.equal(shopWith({ status: 'draft' }).view.before[0]!.go, undefined);

  const covering = (kind: 'sampled' | 'window' | 'true_range' | 'empty') =>
    shopWith({}, (it) => {
      for (const version of it.catalog.versions)
        version.coverage = [
          {
            scope: 'all',
            unit: 'rows',
            status: 'partial',
            kind,
            bounds: { field: 'order_date', min: '2015', max: '2026' },
            record: { uri: 'x', sha256: 'y' } as never,
          },
        ];
    }).view;
  assert.ok(says(covering('sampled')).includes('The catalog calls this a sample.'));
  assert.ok(says(covering('window')).includes('This covers part of the record: 2015 to 2026.'));
  const covered = (kind: 'window' | 'true_range') =>
    covering(kind).facts.covers.lines.map(({ title }) => title);
  assert.ok(covered('true_range').includes('Order date runs from 2015 to 2026.'));
  assert.ok(!covered('window').some((line) => /runs from/.test(line)));
  assert.equal(covering('empty').empty, true);
  assert.equal(shopWith({ tags: ['coverage:empty'] }).view.empty, true);
  assert.equal(shopWith({}).view.empty, false);

  const live = shopWith({}, (it) => {
    for (const item of it.catalog.representations) item.sourceMode = 'live_external';
  }).view;
  assert.ok(says(live).includes('These rows can change without a new version.'));
});

test('the sources page names the function versions that made a dataset', () => {
  const { snapshot, dataset, view } = shopWith({}, (it) => {
    for (const run of it.catalog.runs)
      run.functions = [
        { name: 'share', version: '2', kind: 'scalar', sha256: 'b'.repeat(64), repeatable: true },
      ];
  });
  const said = sourcesView(snapshot, dataset, view);
  assert.deepEqual(said.built?.functions, ['share 2']);
  assert.ok(
    said.exact.some(({ name, value }) => name === 'Function share 2' && value === 'b'.repeat(64)),
  );
});
