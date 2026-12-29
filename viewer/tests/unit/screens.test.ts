import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ReadResult } from '../../src/domain/types';
import {
  atlasOf,
  linkCounts,
  linkEndsOf,
  fromElsewhere,
  connectedStart,
  everydayThings,
  leadsHere,
  openers,
  plainPair,
  sharedThings,
  type CompactCatalog,
  type Entry,
} from '../../src/lib/screens/compact';
import { datasetHref, oldLinkTarget, placeOf, sharedAddress } from '../../src/lib/screens/links';
import { readPicks } from '../../src/lib/screens/picks';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { columnsOf, dayWords, sizeWords, thingOf } from '../../src/lib/screens/names';
import { endOf, readFront, readRows } from '../../src/lib/screens/read';
import { setTestPlatformContainer } from '../../src/server/container';
import { compactById, loadAtlas } from '../../src/server/screens';
import {
  blankWords,
  cell,
  cellText,
  columnSays,
  filtersOf,
  frontOf,
  pictureOf,
  pictureWorth,
  toldOf,
  toldTitle,
  valueText,
  type Row,
  type RowColumn,
} from '../../src/lib/screens/rows';
import { parseViewerTheme } from '../../src/lib/theme';

const old = (query: string) => oldLinkTarget(new URLSearchParams(query));

test('links shared before the new screens lead to the screen that took their place', () => {
  assert.equal(old(''), undefined);
  assert.equal(old('theme=x'), undefined);
  assert.equal(old('catalog=a&dataset=b'), '/dataset?catalog=a&dataset=b');
  assert.equal(
    old('catalog=a&dataset=b&tab=Data&version=v%2F1&snapshot=abc'),
    '/table?catalog=a&dataset=b&version=v%2F1&snapshot=abc',
  );
  assert.equal(old('catalog=a&dataset=b&tab=Connections'), '/connections?catalog=a&dataset=b');
  assert.equal(old('catalog=a&dataset=b&tab=Evidence'), '/sources?catalog=a&dataset=b');
  assert.equal(old('catalog=a&dataset=b&tab=Query'), '/ask?catalog=a&dataset=b');
  assert.equal(old('catalog=a&dataset=b&tab=Connections&recipe=r'), '/ask?catalog=a&dataset=b&q=r');
  assert.equal(old('catalog=a&dataset=b&tab=Compare'), '/changes?catalog=a&dataset=b');
  assert.equal(old('catalog=a&guide=g%201'), '/ask?catalog=a#g%201');
  assert.equal(old('view=datamap'), '/connections');
  assert.equal(old('catalog=a&tab=Query'), '/ask?catalog=a');
  assert.equal(old('catalog=a'), '/find?catalog=a');
  assert.equal(old('catalog=a&q=two+words'), '/find?q=two+words&catalog=a');
  const at = (path: string, query = '') => oldLinkTarget(new URLSearchParams(query), path);
  assert.equal(at('/workbench'), '/find');
  assert.equal(
    at('/workbench', 'catalog=a&dataset=b&tab=Activity'),
    '/sources?catalog=a&dataset=b',
  );
  assert.equal(at('/datamap', 'catalog=a&dataset=b'), '/connections?catalog=a&dataset=b');
  assert.equal(at('/ontology'), '/connections');
});

test('a dataset name with a slash or space survives its address', () => {
  assert.deepEqual(placeOf('cat/folder/name'), { catalog: 'cat', dataset: 'folder/name' });
  assert.equal(datasetHref('cat/a b&c'), '/dataset?catalog=cat&dataset=a+b%26c');
});

test('a link to another publisher names that publisher, and a link within one does not', () => {
  const entry = (publisher: string) => ({ publisher }) as Entry;
  assert.equal(fromElsewhere(entry('River office'), entry('Lake office')), 'from Lake office');
  assert.equal(fromElsewhere(entry('River office'), entry('River office')), '');
});

test('reading one cell never lists every column, so wide rows stay fast', () => {
  const row = new Proxy(
    { state: 'Open' },
    {
      ownKeys: () => {
        throw new Error('listed every column');
      },
    },
  );
  assert.equal(cell(row as unknown as Row, 'state'), 'Open');
});

test('names are said in words and nested columns can be found', () => {
  const [column] = columnsOf([
    {
      name: 'party_totals',
      logicalType: 'array',
      items: { name: 'item', properties: [{ name: 'party_name' }] },
    },
  ] as never);
  assert.equal(column!.label, 'Party totals');
  assert.deepEqual(column!.inside, ['Party name']);
  assert.equal(thingOf(['station_code'], ['code'], 'Stations'), 'station code');
  assert.equal(dayWords('2026-12-20'), 'December 20, 2026');
  assert.equal(dayWords('last spring'), 'last spring');
  assert.equal(sizeWords(1_900_000), '1.9 MB');
});

test('blank values keep their different meanings and numbers keep every digit', () => {
  assert.deepEqual([undefined, null, '', []].map(blankWords), [
    'Not in this row',
    'No value',
    'Empty text',
    'Empty list',
  ]);
  assert.equal(blankWords(0), undefined);
  assert.equal(blankWords(false), undefined);
  assert.equal(valueText({ $number: '9007199254740993' }), '9007199254740993');
  assert.equal(valueText({ $number: '1.10' }), '1.10');
  assert.equal(cellText([{ a: 1 }]), '1 item');
});

const column = (name: string): RowColumn => ({ name, label: name, type: '' });
const number = (value: number) => ({ $number: String(value) });
const many = (make: (at: number) => Record<string, unknown>, n = 20) =>
  Array.from({ length: n }, (_, at) => make(at)) as Row[];
const day = (at: number) => `2026-${String((at % 12) + 1).padStart(2, '0')}-11`;

test('rows are drawn by date, by size, by kind or not at all', () => {
  const votes = many((at) => ({
    title: `Vote ${at} on something`,
    day: day(at),
    yea: number(at),
    nay: number(20 - at),
  }));
  const both = pictureOf(votes, ['title', 'day', 'yea', 'nay'].map(column));
  assert.ok(both.kind === 'time' && both.against?.name === 'nay');
  const times = both.marks.map((mark) => mark.time!);
  assert.deepEqual(
    times,
    [...times].sort((a, b) => a - b),
  );

  /* Rows with amounts and no dates still get a picture. */
  const sizes = pictureOf(
    many((at) => ({ name: `Lake ${at}`, area: number((at * 7) % 20) })),
    ['name', 'area'].map(column),
  );
  assert.ok(sizes.kind === 'ranked');
  assert.deepEqual(
    sizes.marks.map((mark) => mark.amount),
    Array.from({ length: 20 }, (_, at) => at),
  );

  const kinds = pictureOf(
    many((at) => ({ name: `Row ${at}`, state: at % 3 ? 'Open' : 'Closed' })),
    ['name', 'state'].map(column),
  );
  assert.ok(
    kinds.kind === 'kinds' && kinds.tallies[0]!.value === 'Open' && kinds.tallies[0]!.count === 13,
  );
  assert.equal(
    pictureOf(
      many((at) => ({ id: number(at) })),
      [column('id')],
    ).kind,
    'rows',
    'an identifier is never drawn as an amount',
  );
  assert.equal(pictureOf([], []).kind, 'rows');
});

test('rows with nothing to draw are counted, not hidden', () => {
  const picture = pictureOf(
    many((at) => ({ size: at < 4 ? null : number(at) })),
    [column('size')],
  );
  assert.ok(picture.kind === 'ranked' && picture.left === 4 && picture.marks.length === 16);
});

test('the front of a page carries only the columns it draws and shortens long text', () => {
  const columns = Array.from({ length: 500 }, (_, at) => column(`c${at}`));
  const rows = many(
    () => Object.fromEntries(columns.map(({ name }) => [name, 'long '.repeat(200)])),
    5,
  );
  const front = frontOf(rows, columns, 'more', 900);
  assert.ok(front.columns.length <= 9);
  assert.ok(JSON.stringify(front).length < 30_000);
  assert.equal(front.total, 900);
});

test('every filter bar counts exactly the rows it would leave', () => {
  const rows = many(
    (at) => ({ day: day(at), amount: number(at * 1.5), kind: ['a', 'b', ''][at % 3] }),
    40,
  );
  const filters = filtersOf(rows, ['day', 'amount', 'kind'].map(column));
  assert.equal(filters.length, 3);
  for (const filter of filters) {
    for (const bin of filter.bins)
      assert.equal(
        rows.filter((row) => bin.test((row as Record<string, unknown>)[filter.column.name])).length,
        bin.count,
      );
    assert.equal(
      filter.bins.reduce((sum, bin) => sum + bin.count, 0),
      40,
    );
  }
  /* A blank is shown as a choice, but a server is never asked for the words this page uses for it. */
  const blank = filters
    .find((filter) => filter.shape === 'list')!
    .bins.find((bin) => bin.label === 'Empty text')!;
  assert.equal(blank.exact, undefined);
});

test('a page of rows that is too large is asked for again, smaller, and other failures are not', async () => {
  const asked: number[] = [];
  const ok = (limit: number) =>
    ({ status: 'ok', rows: [], columns: [], returned: limit }) as unknown as ReadResult;
  const request = { catalogId: 'a' } as never;
  const { limit } = await readRows(async (body) => {
    asked.push(body.limit!);
    if (body.limit! > 5) throw Object.assign(new Error('big'), { code: 'result_budget' });
    return ok(5);
  }, request);
  assert.deepEqual([asked, limit], [[100, 25, 5], 5]);
  asked.length = 0;
  await assert.rejects(
    readRows(async (body) => {
      asked.push(body.limit!);
      throw Object.assign(new Error('no'), { code: 'deadline' });
    }, request),
  );
  assert.deepEqual(asked, [100]);
});

test('a table is only called whole when the reader says it ended', async () => {
  const page = (more: Partial<ReadResult>, n = 100) =>
    ({
      status: 'ok',
      rows: Array.from({ length: n }, () => ({ a: 'x' })),
      columns: ['a'],
      returned: n,
      ...more,
    }) as unknown as ReadResult;
  assert.equal(endOf(page({ continuation: 'unknown' })), 'unknown');
  assert.equal(endOf(page({})), 'unknown');
  assert.equal(endOf(page({ continuation: 'complete' })), 'whole');
  assert.equal(endOf(page({ hasMore: false })), 'whole');
  assert.equal(endOf(page({ total: 100 })), 'whole');
  assert.equal(endOf(page({ total: 300 })), 'more');
  assert.equal(endOf(page({ total: 300 }), 200), 'whole');
  assert.equal(endOf(page({ nextCursor: 'next' })), 'more');
  const front = await readFront(async () => page({ continuation: 'unknown' }), {} as never, {
    known: [],
    structured: false,
  });
  assert.equal(front.end, 'unknown');
});

test('several rows where one was expected is unfinished, never “no match”', async () => {
  const unclear = {
    status: 'ok',
    outcome: 'ambiguous',
    rows: [],
    columns: [],
    returned: 0,
    total: 2,
    hasMore: false,
    continuation: 'complete',
  } as unknown as ReadResult;
  await assert.rejects(readRows(async () => unclear, {} as never));
});

const never = new Promise<never>(() => undefined);
const platform = (provider: 'cloudflare' | 'node-local', service: object) =>
  ({ provider, catalogService: service }) as never;

test('on the edge, one visitor’s unfinished read never holds up the next', async () => {
  let turn = 0;
  const broken = { code: 'gone' };
  const service = {
    snapshot: () => {
      turn += 1;
      return turn === 1 ? never : Promise.reject(broken);
    },
  };
  void compactById(platform('cloudflare', service), 'a');
  await assert.rejects(
    compactById(platform('cloudflare', service), 'a'),
    (error) => error === broken,
  );
  assert.equal(turn, 2);
});

test('a list of catalogs that did not open is not an empty site', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  t.after(() => setTestPlatformContainer(undefined));
  setTestPlatformContainer(
    platform('cloudflare', { list: () => Promise.reject(new Error('no index')) }),
  );
  assert.equal((await loadAtlas({})).unlisted, true);
  setTestPlatformContainer(
    platform('cloudflare', { list: async () => ({ catalogs: [], unavailable: [] }) }),
  );
  assert.equal((await loadAtlas({})).unlisted, undefined);
});

const entry = (id: string): Entry => ({
  id,
  publisher: id.split('/')[0]!,
  title: id,
  columns: [],
  joins: 0,
  rows: false,
  kept: false,
  leads: false,
});
const catalog = (
  id: string,
  names: string[],
  more: Partial<CompactCatalog> = {},
): CompactCatalog => ({
  id,
  catalogId: `urn:${id}`,
  title: id,
  example: false,
  searchable: false,
  asks: [],
  askCount: 0,
  entries: names.map((name) => entry(`${id}/${name}`)),
  joins: [],
  outside: [],
  keys: [],
  builtFrom: [],
  groupInputs: [],
  ...more,
});

test('links between catalogs appear only once both have answered', () => {
  const one = catalog('one', ['bills'], {
    outside: [
      {
        from: 'one/bills',
        fromColumns: ['bill_id'],
        toColumns: ['bill_id'],
        catalogId: 'urn:two',
        dataset: 'laws',
      },
    ],
  });
  assert.equal(atlasOf([one], [{ id: 'two', title: 'Two' }]).joins.length, 0);
  const both = atlasOf([one, catalog('two', ['laws'])]);
  assert.equal(both.joins[0]!.to, 'two/laws');
  assert.equal(both.entries.get('two/laws')!.joins, 1);
  /* Find counts from the ends alone, and has to say the same as Connections. */
  const ends = (item: CompactCatalog) => ({
    id: item.id,
    entries: item.entries,
    ...linkEndsOf(item),
  });
  const two = catalog('two', ['laws']);
  assert.equal(linkCounts([ends(one)]).size, 0);
  assert.deepEqual(
    [...linkCounts([ends(one), ends(two)])],
    [
      ['one/bills', 1],
      ['two/laws', 1],
    ],
  );
  assert.deepEqual(
    sharedThings(both).map(({ name, datasets }) => [name, datasets.length]),
    [['bill', 2]],
  );
});

test('a theme names one of the ready-made palettes, and nothing else', () => {
  assert.equal(parseViewerTheme().palette, 'grove');
  assert.equal(parseViewerTheme({ palette: 'newsprint' }).palette, 'newsprint');
  assert.throws(() => parseViewerTheme({ palette: 'red}' }), /palette must be/);
});

test('the site serves the same fonts the style guide was drawn with', () => {
  for (const name of ['newsreader-display-latin.woff2', 'libre-franklin-latin-wght-normal.woff2'])
    assert.ok(
      readFileSync(new URL(`../../public/fonts/${name}`, import.meta.url)).equals(
        readFileSync(new URL(`../../style-guide/public/fonts/${name}`, import.meta.url)),
      ),
    );
});

test('the home page opens on records with amounts, not on a list of codes', () => {
  const link = (from: string, to: string) => ({
    from: `one/${from}`,
    to: `one/${to}`,
    fromColumns: ['id'],
    toColumns: ['id'],
    thing: 'state',
  });
  const atlas = atlasOf([
    catalog('one', ['states', 'grants', 'awards', 'agencies'], {
      entries: ['states', 'grants', 'awards', 'agencies'].map((name) => ({
        ...entry(`one/${name}`),
        rows: true,
      })),
      joins: [link('grants', 'states'), link('awards', 'states'), link('awards', 'agencies')],
    }),
  ]);
  assert.deepEqual(
    openers(atlas)
      .slice(0, 2)
      .map(({ id }) => id),
    ['one/awards', 'one/grants'],
  );
  const yesNo = pictureOf(
    many((at) => ({ name: `State ${at}`, is_territory: at % 5 ? 'No' : 'Yes' })),
    ['name', 'is_territory'].map(column),
  );
  const amounts = pictureOf(
    many((at) => ({ name: `Lake ${at}`, area: number((at * 7) % 20) })),
    ['name', 'area'].map(column),
  );
  assert.equal(pictureWorth(yesNo), 0);
  assert.ok(pictureWorth(amounts) > pictureWorth(yesNo));
});

test('the question on the home page uses things a newcomer knows, or is left out', () => {
  const thing = (name: string, ...datasets: string[]) => ({ name, whose: '', hub: name, datasets });
  const inHouse = [thing('recipient state code', 'a', 'b'), thing('source identifier', 'a', 'b')];
  assert.equal(plainPair(inHouse), undefined);
  assert.deepEqual(
    plainPair([...inHouse, thing('bill', 'a'), thing('committee', 'a')])?.map(({ name }) => name),
    ['bill', 'committee'],
  );
});

test('a code is called by the thing it stands for', () => {
  const named = (column: string) => thingOf([column], [column], 'A list');
  assert.equal(named('recipient_state_code'), 'state');
  assert.equal(named('state_abbr'), 'state');
  assert.equal(named('county_geoid'), 'county');
  assert.equal(named('county_fips_2020'), 'county');
  assert.equal(named('cd_geoid_119'), 'congressional district');
  assert.equal(named('org_id'), 'organization');
  assert.equal(named('state_of_the_art'), 'state of the art');
});

test('things newcomers know are listed once, and one question asks about two of them', () => {
  const link = (from: string, to: string, column: string) => ({
    from: `one/${from}`,
    to: `one/${to}`,
    fromColumns: [column],
    toColumns: [column],
    thing: thingOf([column], [column], to),
  });
  const names = ['counties', 'old-counties', 'bills', 'committees', 'files', 'a', 'b', 'c'];
  const things = sharedThings(
    atlasOf([
      catalog('one', names, {
        joins: [
          link('a', 'counties', 'county_fips_2022'),
          link('b', 'counties', 'county_fips_2022'),
          link('c', 'old-counties', 'county_fips_2020'),
          link('a', 'bills', 'bill_id'),
          link('a', 'committees', 'system_code'),
          link('c', 'files', 'source_file'),
        ],
      }),
    ]),
  );
  const listed = (list: typeof things) =>
    list.map(({ name, whose, hub, datasets }) => [name, whose, hub, datasets.length]);
  const everyday = [
    ['county', '', 'one/counties', 5],
    ['bill', '', 'one/bills', 2],
    ['committee', '', 'one/committees', 2],
  ];
  /* Only a name from inside a catalog needs its main list to explain it. */
  assert.deepEqual(listed(things), [
    ...everyday,
    ['source file', 'Main list: one/files', 'one/files', 2],
  ]);
  assert.deepEqual(listed(everydayThings(things)), everyday);
  assert.deepEqual(
    plainPair(things)?.map(({ name }) => name),
    ['bill', 'committee'],
  );
});

test('a main list that links on to other catalogs keeps its place and its datasets', () => {
  const out = (from: string, column: string, dataset: string, to: string) => ({
    from,
    fromColumns: [column],
    toColumns: [to],
    catalogId: 'urn:two',
    dataset,
  });
  const uses = (from: string, to: string, column: string) => ({
    from: `one/${from}`,
    to: `one/${to}`,
    fromColumns: [column],
    toColumns: [column],
    thing: thingOf([column], [column], to),
  });
  const things = sharedThings(
    atlasOf([
      catalog('one', ['states', 'turnout', 'laws', 'members', 'votes'], {
        joins: [
          uses('turnout', 'states', 'state_abbr'),
          uses('laws', 'states', 'state_abbr'),
          uses('votes', 'members', 'bioguide_id'),
        ],
        outside: [
          out('one/states', 'state_abbr', 'leases', 'state'),
          out('one/states', 'state_abbr', 'awards', 'recipient_state_code'),
          out('one/members', 'bioguide_id', 'id-numbers', 'source_identifier'),
        ],
      }),
      catalog('two', ['leases', 'awards', 'id-numbers']),
    ]),
  );
  assert.deepEqual(
    things.map(({ name, hub, datasets }) => [name, hub, datasets.length]),
    [
      /* Not named after awards, the last place its links lead, and leases is not lost. */
      ['state', 'one/states', 5],
      /* Members stay members, though a list of every kind of ID number holds theirs too. */
      ['ID number of a person or organization', 'two/id-numbers', 2],
      ['member of Congress', 'one/members', 2],
    ],
  );
});

test('a link points at the main list whichever end the publisher stated it from', () => {
  const link = (from: string, to: string, fromColumn: string, toColumn: string) => ({
    from: `one/${from}`,
    to: `one/${to}`,
    fromColumns: [fromColumn],
    toColumns: [toColumn],
    thing: thingOf([fromColumn], [toColumn], to),
  });
  const { joins, entries } = atlasOf([
    catalog('one', ['states', 'awards', 'leases', 'territories'], {
      keys: ['one/states|state_abbr', 'one/territories|state'],
      joins: [
        /* Stated from the list, from both ends, and between two lists that each name one row. */
        link('states', 'awards', 'state_abbr', 'recipient_state_code'),
        link('awards', 'states', 'recipient_state_code', 'state_abbr'),
        link('leases', 'states', 'state', 'state_abbr'),
        link('states', 'territories', 'state_abbr', 'state'),
      ],
    }),
  ]);
  assert.deepEqual(
    joins.map(({ from, to, thing }) => [from, to, thing]),
    [
      ['one/awards', 'one/states', 'state'],
      ['one/leases', 'one/states', 'state'],
      ['one/territories', 'one/states', 'state'],
    ],
  );
  assert.equal(entries.get('one/states')!.joins, 3);
});

test('two lists that link to each other share one link, and a turned link says whose rows were counted', () => {
  const link = (from: string, to: string, measured?: string) => ({
    from: `one/${from}`,
    to: `one/${to}`,
    fromColumns: ['bill_id'],
    toColumns: ['bill_id'],
    thing: 'bill',
    ...(measured ? { measured } : {}),
  });
  const { joins } = atlasOf([
    catalog('one', ['bills', 'laws', 'votes'], {
      keys: ['one/bills|bill_id', 'one/laws|bill_id'],
      joins: [link('bills', 'laws'), link('laws', 'bills'), link('bills', 'votes', '5 of 9 rows')],
    }),
  ]);
  assert.deepEqual(
    joins.map(({ from, to, measured }) => [from, to, measured]),
    [
      ['one/bills', 'one/laws', undefined],
      ['one/votes', 'one/bills', '5 of 9 rows, counting rows in one/bills'],
    ],
  );
});

test('a link between two tables that are not lists stays as the publisher stated it', () => {
  const join = {
    from: 'one/a',
    to: 'one/b',
    fromColumns: ['bill_id'],
    toColumns: ['bill_id'],
    thing: 'bill',
  };
  assert.deepEqual(atlasOf([catalog('one', ['a', 'b'], { joins: [join] })]).joins, [join]);
});

test('the opening picture is chosen by the catalogs, and skipped when they changed', () => {
  const has = (id: string, more: object) => ({ ...entry(id), rows: true, leads: true, ...more });
  const lead = (name: string) => ({
    id: `one/${name}`,
    columns: ['day', 'seats'],
    newest: 'day',
    only: { column: 'chamber', value: 'House' },
    told: { rows: 'terms', title: [], also: [] },
  });
  const columns = ['day', 'seats', 'chamber'];
  const pick = (first: object) =>
    leadsHere(
      atlasOf([
        catalog('one', ['a', 'b'], { entries: [has('one/a', first), has('one/b', { columns })] }),
      ]),
      [lead('a'), lead('b')],
    )[0]?.id;
  assert.equal(pick({ columns }), 'one/a');
  assert.equal(pick({ columns: ['day', 'seats'] }), 'one/b');
  assert.equal(pick({ columns, leads: false }), 'one/b');
  assert.equal(pick({ columns, kept: true }), 'one/b');
});

test('the front page draws the links of the chosen table, or of the best connected one', () => {
  const names = ['states', 'votes', 'grants'];
  const link = (from: string) => ({
    from: `one/${from}`,
    to: 'one/states',
    fromColumns: ['id'],
    toColumns: ['id'],
    thing: 'state',
  });
  const start = (linked: string[], more: object = {}, picked = 'votes') =>
    connectedStart(
      atlasOf(
        [
          catalog('one', names, {
            entries: names.map((name) => ({ ...entry(`one/${name}`), rows: true, leads: true })),
            joins: linked.map(link),
            ...more,
          }),
        ],
        [],
        {
          charts: [
            {
              id: `one/${picked}`,
              columns: [],
              newest: 'day',
              told: { rows: 'votes', title: [], also: [] },
            },
          ],
          tables: [],
          subjects: [],
          questions: [],
          follows: [],
        },
      ),
    )?.id;
  assert.equal(start(['votes', 'grants']), 'one/votes');
  assert.equal(start(['grants']), 'one/grants', 'a chosen table without links gives way');
  assert.equal(start([]), undefined, 'nothing is drawn when nothing connects');
  assert.equal(start(['votes'], { example: true }), 'one/votes', 'made-up data shows alone');
});

test('row bookkeeping is never drawn, and two parties face each other', () => {
  const kept = pictureOf(
    many((at) => ({
      name: `Row ${at}`,
      source_ordinal: number(at),
      identifier_count: number((at * 7) % 20),
    })),
    ['name', 'source_ordinal', 'identifier_count'].map(column),
  );
  assert.ok(!('amount' in kept));
  const seats = pictureOf(
    many((at) => ({ majority_seats: number(218 + at), minority_seats: number(217 - at) })),
    ['majority_seats', 'minority_seats'].map(column),
  );
  assert.equal('against' in seats && seats.against?.name, 'minority_seats');
});

test('a vote on the home page names its bill and the two thirds it needed', () => {
  const { told } = readPicks(profile.picks).charts.find(
    ({ id }) => id === 'spicygov/roll-call-votes',
  )!;
  const vote = {
    question: 'On Motion to Suspend the Rules and Pass',
    result: 'Failed',
    vote_desc: 'Clean Lakes Act',
    legis_num: 'H R 5103',
  };
  assert.equal(toldTitle(vote, told), 'Clean Lakes Act');
  assert.deepEqual(toldOf(vote, told), [
    'On Motion to Suspend the Rules and Pass',
    'Measure: H\u00a0R\u00a05103',
    'Result: Failed',
    'This kind of vote needs two thirds to pass',
  ]);
  /* With no name, the question leads and nothing is said twice. “ADJOURN” is no bill number. */
  const plain = { ...vote, vote_desc: '', legis_num: 'ADJOURN', question: 'On Motion to Adjourn' };
  assert.equal(toldTitle(plain, told), 'On Motion to Adjourn');
  assert.deepEqual(toldOf(plain, told), ['Result: Failed']);
});

test('a heading says in words what no chart can show', () => {
  const rows = [
    { id: 'a1', one: 'x', some: 'x', none: null },
    { id: 'a2', one: 'x', some: null, none: null },
    { id: 'a3', one: 'x', some: 'y', none: '' },
    { id: 'a4', one: 'x', some: 'y', none: null },
  ] as unknown as Row[];
  assert.equal(columnSays(rows, 'id'), 'All different');
  assert.equal(columnSays(rows, 'one'), 'All the same');
  assert.equal(columnSays(rows, 'some'), '2 different, 1 blank');
  assert.equal(columnSays(rows, 'none'), 'All blank');
});

test('a shared address keeps what the page shows and drops what a site added to follow the click', () => {
  assert.equal(
    sharedAddress(
      new URL(
        'https://ddk.example/table?catalog=a&dataset=b&utm_source=linkedin&trk=feed&is=x%20y#rows',
      ),
    ),
    'https://ddk.example/table?catalog=a&dataset=b&is=x+y',
  );
});
