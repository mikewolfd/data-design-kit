import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { foldLinking, isLinking, joinsWords, LINKING_TAG } from '../../src/lib/linking';
import { datasetPrompt } from '../../src/lib/screens/assistant';
import { compactCatalog, atlasOf, openers } from '../../src/lib/screens/compact';
import { datasetView, findDataset } from '../../src/lib/screens/dataset-view';
import { frontOf, rowsToShow, type Row } from '../../src/lib/screens/rows';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import { linkedColumns } from '../../src/server/names';

const store = new CatalogStore([
  {
    ...fixturePins.find(({ id }) => id === 'grants')!,
    directory: resolve('fixtures/grants'),
    mode: 'fixture',
  },
]);
/** The grants example, with its awards marked the way a publisher marks a linking table. */
async function marked() {
  const snapshot = structuredClone(await store.snapshot('grants'));
  const dataset = findDataset(snapshot, 'awards')!;
  dataset.tags = [LINKING_TAG];
  return { snapshot, dataset };
}

test('only the publisher’s tag makes a linking table', () => {
  assert.equal(isLinking({ tags: ['layer:linked'] }), false);
  assert.equal(isLinking({ tags: ['layer:linked', 'kind:linking'] }), true);
  assert.equal(isLinking({ contract: { tags: ['kind:linking'] } } as never), true);
  assert.equal(isLinking({}), false);
});

test('linking tables wait apart, unless asked for or alone', () => {
  const list = [{ name: 'agencies' }, { name: 'successors', linking: true }];
  const fold = (items: typeof list, asked = '') =>
    foldLinking(
      items,
      (item) => item,
      ({ name }) => name === asked,
    );
  assert.deepEqual(fold(list), { main: [list[0]], linking: [list[1]] });
  assert.deepEqual(fold(list, 'successors'), { main: list, linking: [] });
  assert.deepEqual(fold([list[1]!]), { main: [list[1]], linking: [] });
});

test('what a linking table joins is said in words', () => {
  assert.equal(joinsWords(['Agencies', 'Agencies']), 'Links entries in “Agencies” to each other');
  assert.equal(joinsWords(['Bills', 'Votes', 'Bills']), 'Links “Bills” and “Votes”');
  assert.equal(joinsWords(['Bills']), 'Links to “Bills”');
  assert.equal(joinsWords([]), '');
});

test('a marked table is listed as one, never leads, and says what it joins to people and assistants', async () => {
  const { snapshot, dataset } = await marked();
  const atlas = atlasOf([compactCatalog(snapshot)]);
  const entry = atlas.entries.get('grants/awards')!;
  assert.equal(entry.linking, true);
  assert.equal(entry.leads, false);
  assert.equal(openers(atlas).at(-1)!.id, 'grants/awards');
  const view = datasetView(
    snapshot,
    dataset,
    { catalog: 'grants', dataset: 'awards' },
    'https://ddk.invalid',
  );
  assert.deepEqual(view.joins, [
    { columns: ['program_code'], title: 'Synthetic grant programs', key: 'grants/programs' },
  ]);
  const { text } = datasetPrompt(view, 'https://ddk.invalid');
  assert.match(text, /This is a linking table/);
  assert.match(text, /- program_code leads to Synthetic grant programs/);
});

test('a link of another catalog’s table of the same name is not taken for this one’s', async () => {
  const { snapshot, dataset } = await marked();
  const pin = {
    registration: snapshot.id,
    id: snapshot.catalog.id,
    audience: snapshot.catalog.audience,
    lockSha256: snapshot.identity.lockSha256,
  };
  const link = (registration: string, field: string) => ({
    id: `urn:test:${field}`,
    source: { pin: { ...pin, registration }, dataset: 'awards', paths: [[{ field }]] },
    target: { pin: { ...pin, registration: 'peer' }, dataset: 'things', paths: [[{ field }]] },
  });
  snapshot.federation = {
    links: [link('elsewhere', 'recipient_name'), link(snapshot.id, 'award_id')],
  } as never;
  const view = datasetView(
    snapshot,
    dataset,
    { catalog: 'grants', dataset: 'awards' },
    'https://ddk.invalid',
  );
  assert.deepEqual(
    view.joins!.map(({ columns }) => columns[0]),
    ['program_code', 'award_id'],
  );
  const { carry } = await linkedColumns(store, snapshot, dataset.id);
  assert.ok(carry.includes('award_id'));
  assert.ok(!carry.includes('recipient_name'));
});

test('an unmarked table reads as it did', async () => {
  const snapshot = await store.snapshot('grants');
  const entry = compactCatalog(snapshot).entries.find(({ id }) => id === 'grants/awards')!;
  assert.ok(!('linking' in entry));
  const linked = await linkedColumns(store, snapshot, findDataset(snapshot, 'awards')!.id);
  assert.ok(!('joins' in linked));
});

test('both ends come first on a linking table’s page, and no chart is drawn', async () => {
  const { snapshot, dataset } = await marked();
  assert.equal((await linkedColumns(store, snapshot, dataset.id)).joins, true);
  const columns = ['name', 'amount', 'from', 'to', 'a', 'b'].map((name) => ({
    name,
    label: name,
    type: name === 'amount' ? 'number' : 'string',
  }));
  const rows = [1, 2, 3].map((n) => ({
    ...Object.fromEntries(columns.map(({ name }) => [name, `${name} ${n}`])),
    amount: n * 10,
  })) as Row[];
  const front = frontOf(rows, columns, 'whole', 3, false, undefined, {
    joins: true,
    show: ['from', 'to'],
    carry: [],
  });
  assert.equal(front.picture.kind, 'rows');
  assert.deepEqual(
    front.columns.slice(0, 2).map(({ name }) => name),
    ['from', 'to'],
  );
  assert.equal(front.columns.length, 4);
});

test('a linking table’s preview shows the rows with both sides filled in first', () => {
  const columns = ['from', 'to', 'note'].map((name) => ({ name, label: name, type: 'string' }));
  const row = (from: string | null, to: string | null) => ({ from, to, note: 'why' });
  const rows = [
    row(null, ''),
    row('a', null),
    row('b', 'c'),
    row(null, null),
    row('d', 'e'),
  ] as Row[];
  const linked = { joins: true, show: ['from', 'to'], carry: [] };
  const front = frontOf(rows, columns, 'more', undefined, false, undefined, linked);
  /* Each number is the row's own place, so its link still opens that row. */
  assert.deepEqual(rowsToShow(front, 3), [2, 4, 1]);
  assert.deepEqual(front.rows[2], rows[2]);
  /* Other tables, and rows in order of date, stay as they are. */
  assert.deepEqual(rowsToShow(frontOf(rows, columns, 'more'), 3), [0, 1, 2]);
  assert.deepEqual(rowsToShow({ ...front, newest: columns[2]! }, 3), [0, 1, 2]);
});
