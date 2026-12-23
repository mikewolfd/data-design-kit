import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import type { CatalogSnapshot, ReadRequest, ReadResult } from '../../src/domain/types';
import {
  linksFor,
  lookupKey,
  nameFields,
  readNames,
  recordHref,
} from '../../src/lib/screens/named';
import type { NameLink } from '../../src/lib/screens/named';
import { frontOf, type Row } from '../../src/lib/screens/rows';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import { linkedColumns, namedColumns } from '../../src/server/names';

const store = new CatalogStore([
  {
    ...fixturePins.find(({ id }) => id === 'grants')!,
    directory: resolve('fixtures/grants'),
    mode: 'fixture',
  },
]);
const awards = 'urn:ddk-viewer:fixture:grants:dataset:awards';
/** The grants example with one thing about it changed. */
async function changed(change: (catalog: CatalogSnapshot['catalog']) => void) {
  const snapshot = structuredClone(await store.snapshot('grants'));
  change(snapshot.catalog);
  return namedColumns(store, snapshot, awards);
}

const link: NameLink = {
  column: 'agency',
  sourceFields: ['agency'],
  targetFields: ['iri'],
  catalogId: 'refspec',
  catalogSha256: 'a'.repeat(64),
  binding: { datasetId: 'orgs', versionId: 'v', representationId: 'r' },
  dataset: 'organizations',
  title: 'Organizations',
  names: ['name'],
  way: 'together',
};
const answers =
  (rows: Row[], extra: Partial<ReadResult> = {}, asked: ReadRequest[] = []) =>
  async (request: ReadRequest) => {
    asked.push(request);
    return { status: 'ok', rows, ...extra } as ReadResult;
  };

test('a table is named by its own name column, never by the name of something else in the row', () => {
  assert.deepEqual(nameFields(['id', 'title', 'canonical_name'], 'x'), ['canonical_name']);
  assert.deepEqual(nameFields(['id', 'name_last', 'name_first'], 'judges'), [
    'name_first',
    'name_last',
  ]);
  assert.deepEqual(nameFields(['fips', 'county_name'], 'dim-county-2022'), ['county_name']);
  assert.deepEqual(nameFields(['bill_id', 'sponsor_name'], 'congress-bills'), []);
  assert.deepEqual(nameFields(['agency_code', 'comments'], 'agency-stats'), []);
  assert.deepEqual(nameFields(['id', 'organization_name'], 'court-people-positions'), []);
});

test('a link names a row only through the other table’s key', async () => {
  const { links } = await changed(() => {});
  assert.deepEqual(
    links.map(({ column, dataset, names, way }) => ({ column, dataset, names, way })),
    [{ column: 'program_code', dataset: 'programs', names: ['name'], way: 'together' }],
  );
  const unkeyed = await changed((catalog) => {
    catalog.identities = catalog.identities.filter(({ dataset }) => dataset !== 'programs');
  });
  assert.deepEqual(unkeyed.links, []);
});

test('a link of several columns names none of them, and leaves the links of one column alone', async () => {
  /* As a vote and a senator lead to how that senator voted: the name is the senator's, not the vote's. */
  const together = (catalog: CatalogSnapshot['catalog'], keep: boolean) => {
    const lookup = catalog.relationships.find(({ target }) => target.dataset === 'programs')!;
    const both = structuredClone(lookup);
    both.id += ':together';
    both.source.paths = [[{ field: 'program_code' }], [{ field: 'note' }]];
    both.target.paths = [[{ field: 'code' }], [{ field: 'name' }]];
    catalog.relationships = [...(keep ? [lookup] : []), both];
    const key = catalog.identities.find(({ dataset }) => dataset === 'programs')!;
    const pair = structuredClone(key);
    pair.fields.push({ ...structuredClone(key.fields[0]!), path: [{ field: 'name' }] });
    catalog.identities.push(pair);
  };
  const { links } = await changed((catalog) => together(catalog, false));
  assert.deepEqual(links, []);
  const kept = await changed((catalog) => together(catalog, true));
  assert.deepEqual(
    kept.links.map(({ column, sourceFields }) => ({ column, sourceFields })),
    [{ column: 'program_code', sourceFields: ['program_code'] }],
  );
});

test('a table too large to search while someone waits is not searched', async () => {
  const { links } = await changed((catalog) => {
    for (const resource of catalog.representations)
      if (resource.id.includes(':programs:')) resource.rowCount = 5_000_000;
  });
  assert.equal(links[0]!.way, 'large');
});

test('the columns that lead to named things reach the front of a table', async () => {
  const linked = await linkedColumns(store, await store.snapshot('grants'), awards);
  assert.deepEqual(linked, { show: ['program_code'], carry: ['program_code'] });
  const columns = 'abcdefgh'.split('').map((name) => ({ name, label: name, type: 'string' }));
  const rows = [0, 1].map((at) =>
    Object.fromEntries(columns.map(({ name }) => [name, `${name}${at}`])),
  ) as Row[];
  const names = (linked?: Parameters<typeof frontOf>[6]) =>
    frontOf(rows, columns, 'whole', 2, false, undefined, linked).columns.map(({ name }) => name);
  assert.ok(!names().includes('h'));
  assert.ok(names({ show: ['h'], carry: ['h'] }).includes('h'));
  /* A column a link needs travels with the rows without taking a place on the page. */
  const kept = frontOf(rows, columns, 'whole', 2, false, undefined, { show: [], carry: ['h'] });
  assert.equal(kept.rows[0]!.h, 'h0');
  assert.ok(!kept.columns.some(({ name }) => name === 'h'));
});

test('several IDs are looked up in one read, and one that is not there has no name', async () => {
  const asked: ReadRequest[] = [];
  const rows = [{ agency: 'a' }, { agency: 'b' }, { agency: 'a' }] as Row[];
  const names = await readNames(answers([{ iri: 'a', name: 'Energy' }], {}, asked), link, rows);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.filters, [{ column: 'iri', op: 'in', value: ['a', 'b'] }]);
  assert.deepEqual(names.get(lookupKey(rows[0]!, link)), { name: 'Energy' });
  assert.equal(names.get(lookupKey(rows[1]!, link)), null);
  assert.match(recordHref(rows[0]!, link), /catalog=refspec&dataset=organizations/);
});

test('two rows that disagree name nothing, and an unfinished read is a failure', async () => {
  const rows = [{ agency: 'a' }] as Row[];
  const two = [
    { iri: 'a', name: 'Energy' },
    { iri: 'a', name: 'Commerce' },
  ];
  const names = await readNames(answers(two), link, rows);
  assert.deepEqual(names.get(lookupKey(rows[0]!, link)), {});
  await assert.rejects(readNames(answers([], { outcome: 'incomplete' }), link, rows));
  await assert.rejects(readNames(answers([], { status: 'unknown' }), link, rows));
});

test('a link that holds for some rows only is used for those, and a blank ID for none', () => {
  const some = { ...link, when: { field: 'kind', equals: 'org' } };
  const uses = (row: Row) => linksFor([some], 'agency', row).length;
  assert.equal(uses({ agency: 'a', kind: 'org' } as Row), 1);
  assert.equal(uses({ agency: 'a', kind: 'person' } as Row), 0);
  assert.equal(uses({ agency: null, kind: 'org' } as Row), 0);
});
