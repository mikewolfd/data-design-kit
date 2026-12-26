import assert from 'node:assert/strict';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { atlasOf, type CompactCatalog, type StatedJoin } from '../../src/lib/screens/compact';
import { trailIn } from '../../src/lib/screens/follow';
import { oneThing, thingsHere, thingsOf } from '../../src/lib/screens/one-thing';
import { noPicks, readPicks } from '../../src/lib/screens/picks';

const catalog = (id: string, names: string[], joins: StatedJoin[] = []): CompactCatalog => ({
  id,
  catalogId: `urn:${id}`,
  title: `The ${id} catalog`,
  example: false,
  searchable: false,
  sql: true,
  asks: [],
  askCount: 0,
  entries: names.map((name) => ({
    id: `${id}/${name}`,
    publisher: `The ${id} catalog`,
    title: name,
    columns: [],
    joins: 0,
    rows: true,
    kept: false,
    leads: false,
  })),
  joins,
  outside: [],
  keys: [],
  builtFrom: [],
  groupInputs: [],
});
const join = (from: string, mine: string, to: string, theirs: string): StatedJoin => ({
  from,
  to,
  fromColumns: [mine],
  toColumns: [theirs],
  thing: 'office',
});
const list = (dataset: string, column: string) => ({
  catalog: 'offices',
  dataset,
  columns: [column],
});
const said = { thing: 'office', care: 'Count offices.' };
const uses = [
  { catalog: 'permits', dataset: 'permits', columns: ['code'], does: 'counts permits.' },
];
const picks = (more: object = {}) =>
  readPicks({
    things: [
      {
        id: 'office',
        name: 'Office',
        head: 'Written two ways',
        says: 'One list matches them.',
        ways: [
          { example: 'RIV', kind: 'Code', lists: [list('codes', 'code')] },
          { example: 'river', kind: 'Web name', lists: [list('names', 'slug')] },
        ],
        between: [{ catalog: 'offices', how: 'Reviewed.' }],
        care: 'Count offices.',
      },
    ],
    questions: [
      { ...said, asks: 'How many permits?', uses, sql: 'SELECT 1' },
      {
        ...said,
        asks: 'Did it testify?',
        uses: [
          ...uses,
          { catalog: 'offices', dataset: 'codes', columns: ['code'], does: 'matches it.' },
        ],
        trail: [
          { catalog: 'permits', dataset: 'permits', row: { code: 'RIV' } },
          { catalog: 'offices', dataset: 'codes', row: { code: 'RIV' } },
        ],
      },
      { ...said, asks: 'What does it cost?', uses, waits: 'Budgets are not public yet.' },
      {
        ...said,
        asks: 'Who runs it?',
        uses: [{ ...uses[0], catalog: 'silent' }],
        waits: 'Never shown.',
      },
    ],
    ...more,
  });
const permits = catalog(
  'permits',
  ['permits', 'fees'],
  [join('permits/permits', 'code', 'offices/codes', 'code')],
);
const tied = [
  join('offices/codes', 'office', 'offices/all', 'id'),
  join('offices/names', 'office', 'offices/all', 'id'),
];
const atlas = (links = tied, chosen = picks()) =>
  atlasOf([catalog('offices', ['codes', 'names', 'all'], links), permits], [], chosen);

test('a thing shows who writes it which way, and the stated links from one way to the next', () => {
  const here = atlas();
  const shown = oneThing(here, thingsHere(here)[0]!);
  assert.deepEqual(
    shown.ways.map(({ who }) => who.map(({ publisher, datasets }) => [publisher, datasets.length])),
    [
      [
        ['The offices catalog', 1],
        ['The permits catalog', 1],
      ],
      [['The offices catalog', 1]],
    ],
  );
  const [between] = shown.between;
  assert.equal(between!.by, 'The offices catalog');
  assert.deepEqual(
    between!.steps.map(({ says, columns }) => [says, columns]),
    [
      ['codes connects to all, by office', 'office = id'],
      ['all connects to names, by office', 'id = office'],
    ],
  );
  assert.match(between!.steps[0]!.measured, /not been measured/);
});

test('without a stated link the trail stops, and is never guessed', () => {
  const here = atlas([tied[0]!]);
  assert.deepEqual(oneThing(here, thingsHere(here)[0]!).between[0]!.steps, []);
});

test('a question opens its answer, says what it waits for, or is left out with its catalog', () => {
  const here = atlas();
  const { asks } = oneThing(here, thingsHere(here)[0]!);
  assert.deepEqual(
    asks.map((ask) => [ask.asks, ask.open?.label, ask.by, ask.waits]),
    [
      ['How many permits?', 'Get the answer', undefined, undefined],
      ['Did it testify?', 'Follow the rows', 'The offices catalog', undefined],
      ['What does it cost?', undefined, undefined, 'Budgets are not public yet.'],
    ],
  );
  assert.equal(
    asks[0]!.open!.href,
    '/ask?catalog=permits&dataset=permits&sql=SELECT+1&table=permits',
  );
  const stops = trailIn(new URL(asks[1]!.open!.href, 'https://a.test').searchParams);
  assert.deepEqual(
    stops.map(({ place, where }) => [place.catalog, { ...where }]),
    [
      ['permits', { code: 'RIV' }],
      ['offices', { code: 'RIV' }],
    ],
  );
});

test('a site that can’t run SQL doesn’t offer an answer, and can still follow rows', () => {
  const here = atlas();
  here.catalogs = here.catalogs.map((item) => ({ ...item, sql: false }));
  const [counted, followed] = oneThing(here, thingsHere(here)[0]!).asks;
  assert.equal(counted!.open, undefined);
  assert.match(counted!.waits!, /can’t work out answers/);
  assert.equal(followed!.open!.label, 'Follow the rows');
});

test('a dataset leads back to the things it helps to connect', () => {
  const here = atlas();
  assert.deepEqual(
    thingsOf(here, 'permits/permits').map(({ id }) => id),
    ['office'],
  );
  assert.deepEqual(thingsOf(here, 'permits/fees'), []);
  assert.deepEqual(thingsHere(atlasOf([permits], [], picks())), []);
  assert.deepEqual(thingsHere(atlas(tied, noPicks)), []);
});

test('half of a thing or question is never shown', () => {
  const [thing] = profile.picks.things;
  const [question] = profile.picks.questions;
  const read = readPicks({
    things: [{ ...thing, between: [] }, { ...thing, ways: [] }, null],
    questions: [
      { ...question, trail: [{ catalog: 'a', dataset: 'b', row: {} }] },
      { ...question, uses: [] },
    ],
  });
  assert.deepEqual([read.things, read.questions], [[], []]);
});

test('every link the reviewed file makes to a list of agencies can be reached from a thing', () => {
  const lists = new Set(
    readPicks(profile.picks).things.flatMap(({ ways }) =>
      ways.flatMap((way) => way.lists.map(({ id, columns }) => `${id} ${columns.join()}`)),
    ),
  );
  /* The catalog that ties the agency's names together is the one the file itself names. */
  const by = profile.picks.things[0]!.between![0]!.catalog;
  const registered = profile.relationships.filter(({ target }) => target.catalog === by);
  assert.ok(registered.length > 10);
  assert.deepEqual(
    registered
      .map(({ target }) => `${by}/${target.dataset} ${target.fields.join()}`)
      .filter((end) => !lists.has(end)),
    [],
  );
});
