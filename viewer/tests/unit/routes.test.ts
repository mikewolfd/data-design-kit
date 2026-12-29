import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branches, reach, trail } from '../../style-guide/src/data/graph';
import type { Holds } from '../../style-guide/src/data/types';
import {
  atlasOf,
  compactCatalog,
  type CompactCatalog,
  type StatedJoin,
} from '../../src/lib/screens/compact';
import { firstRoute } from '../../src/lib/screens/routes';
import { CatalogStore } from '../../src/server/catalog-store';
import { applicationRegistrations } from '../../src/server/registry';

const spicy = applicationRegistrations.find(({ id }) => id === 'spicy-regs')!;

/** A link to rows of one list of ID numbers, which holds people and agencies side by side. */
const held = (kind: string, system: string): Holds[] => [
  { field: 'entity_kind', equals: kind },
  { field: 'source_system', equals: system },
];
const link = (from: string, to: string, columns: [string, string], rows?: Holds[]): StatedJoin => ({
  from: `one/${from}`,
  to: `one/${to}`,
  fromColumns: [columns[0]],
  toColumns: [columns[1]],
  thing: columns[1],
  ...(rows ? { only: [{ from: [], to: rows }] } : {}),
});
const ids: [string, string] = ['member_id', 'source_identifier'];
const joins = [
  link('bills', 'id-numbers', ids, held('person', 'bioguide')),
  link('members', 'id-numbers', ids, held('person', 'bioguide')),
  link('dockets', 'id-numbers', ids, held('organization', 'agency')),
  link('id-numbers', 'people', ['person_id', 'person_id']),
];
const stops = (list: StatedJoin[], from: string, to: string) =>
  trail(list, `one/${from}`, `one/${to}`)?.map(({ id }) => id.slice(4)) ?? null;

test('a list of ID numbers never leads from a person to an agency', () => {
  assert.equal(stops(joins, 'bills', 'dockets'), null);
  assert.deepEqual(stops(joins, 'bills', 'members'), ['bills', 'id-numbers', 'members']);
  assert.deepEqual(stops(joins, 'bills', 'people'), ['bills', 'id-numbers', 'people']);
  /* From the list itself every row is there to start with. */
  assert.deepEqual(stops(joins, 'id-numbers', 'dockets'), ['id-numbers', 'dockets']);
  assert.equal(reach(joins, 'one/bills').has('one/dockets'), false);
  assert.deepEqual(
    branches(joins, 'one/bills').map(({ others }) => others),
    [['one/members']],
  );
});

test('a longer way round is found when the short one is about other rows', () => {
  const round = [
    ...joins,
    link('bills', 'rules', ['rule_id', 'rule_id']),
    link('rules', 'comments', ['comment_id', 'comment_id']),
    link('comments', 'dockets', ['docket_id', 'docket_id']),
  ];
  assert.deepEqual(stops(round, 'bills', 'dockets'), ['bills', 'rules', 'comments', 'dockets']);
  /* The list is reached for a person first, and again for an agency. */
  const agencies = [
    ...joins,
    link('bills', 'agencies', ['agency', 'agency']),
    link('agencies', 'id-numbers', ['agency', 'source_identifier'], held('organization', 'agency')),
  ];
  assert.deepEqual(stops(agencies, 'bills', 'dockets'), [
    'bills',
    'agencies',
    'id-numbers',
    'dockets',
  ]);
});

const made = (names: string[], links: StatedJoin[], keys: string[] = []): CompactCatalog => ({
  id: 'one',
  catalogId: 'urn:one',
  title: 'one',
  example: false,
  searchable: false,
  asks: [],
  askCount: 0,
  entries: names.map((name) => ({
    id: `one/${name}`,
    publisher: 'one',
    title: `The ${name}`,
    columns: [],
    joins: 0,
    rows: true,
    kept: false,
    leads: false,
    ...(name === 'id-numbers' ? { linking: true } : {}),
  })),
  joins: links,
  outside: [],
  keys,
  builtFrom: [],
  groupInputs: [],
});

test('the rows a link is about survive turning it round, and stating it twice', () => {
  const names = ['id-numbers', 'people'];
  const kinds = ['person', 'organization'].map((equals) => [{ field: 'kind', equals }]);
  const stated = kinds.map((rows) => link('people', 'id-numbers', ['person_id', 'owner'], rows));
  const turnedRound = atlasOf([made(names, stated, ['one/people|person_id'])]).joins;
  assert.equal(turnedRound.length, 1);
  assert.equal(turnedRound[0]!.to, 'one/people');
  assert.deepEqual(
    turnedRound[0]!.only,
    kinds.map((rows) => ({ from: rows, to: [] })),
  );
  /* A link also stated for every row is about every row. */
  const every = link('people', 'id-numbers', ['person_id', 'owner']);
  assert.equal(atlasOf([made(names, [...stated, every])]).joins[0]!.only, undefined);
});

test('the rows a publisher names are read from its catalog', async () => {
  const snapshot = structuredClone(await new CatalogStore([spicy]).snapshot(spicy.id));
  const at = snapshot.catalog.relationships.find(
    ({ source, target }) => target.dataset && !target.catalog && target.dataset !== source.dataset,
  )!;
  snapshot.catalog.relationships = [at];
  assert.equal(compactCatalog(snapshot).joins[0]!.only, undefined);
  at.source.when = { field: 'congress', equals: { $number: '119' } };
  at.target.when = {
    all: [
      { field: 'kind', equals: 'person' },
      { field: 'current', equals: true },
    ],
  };
  assert.deepEqual(compactCatalog(snapshot).joins[0]!.only, [
    {
      from: [{ field: 'congress', equals: '119' }],
      to: [
        { field: 'kind', equals: 'person' },
        { field: 'current', equals: 'true' },
      ],
    },
  ]);
});

test('Connections opens on a short route about two things that ends on a table people read', () => {
  const names = ['bills', 'members', 'dockets', 'people', 'id-numbers', 'votes', 'results'];
  const route = (links: StatedJoin[]) => firstRoute(atlasOf([made(names, links)]), 'one/votes');
  const votes = link('votes', 'bills', ['bill_id', 'bill_id']);
  /* Not on the list of ID numbers, which is as near as the election results. */
  assert.equal(
    route([
      votes,
      ...joins,
      link('votes', 'members', ['seat', 'seat']),
      link('members', 'results', ['district', 'district']),
    ]),
    'one/results',
  );
  assert.equal(route([votes]), 'one/bills');
  assert.equal(route([]), undefined);
});
