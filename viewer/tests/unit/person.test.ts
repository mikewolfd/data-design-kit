import assert from 'node:assert/strict';
import test from 'node:test';
import { textContains } from '../../src/domain/order';
import type { ReadRequest } from '../../src/domain/types';
import {
  lookoutHref,
  lookouts,
  lookoutSays,
  lookoutSql,
  namesTables,
} from '../../src/lib/screens/subjects';
import { matchesWholeWords, tablesWithPerson } from '../../src/server/people';

const table = (id: string, title: string, row: string, more: object = {}) => ({
  id: `c/${id}`,
  publisher: 'C',
  title,
  row,
  columns: ['name_first', 'name_last'],
  joins: 0,
  rows: true,
  ...more,
});
const entries = [
  table('judges', 'Judges', 'One judge in one saved copy of the list.'),
  table('members', 'Members of Congress', 'One member of Congress.', { joins: 9 }),
  table('seats', 'Committee seats', 'One member’s seat on one committee.'),
  table('closed', 'Old members', 'One member of Congress.', { rows: false }),
  table('earlier', 'Earlier members', 'One member of Congress.', { kept: true }),
  { ...table('bills', 'Bills', 'One bill.'), columns: ['title'] },
] as never as Parameters<typeof lookouts>[1];
const subjects = [{ id: 'c/bills', column: 'title', holds: 'Bills in Congress' }];

/** First and last names in the shapes the public tables have. Many last names are everyday words. */
const rows: Record<string, [string, string][]> = {
  members:
    `Nancy Pelosi|Hakeem Jeffries|Nanette Barragán|Ben Luján|Beto O’Rourke|Virginia Foxx|Ed Case|J._French Hill|Tom Cotton
    Chris Van_Hollen|Debbie Wasserman_Schultz|Alexandria Ocasio-Cortez|Cindy Hyde-Smith|Ilhan Omar|Rand Paul|Maxine Waters
    Bernard Sanders|John Power|Mary House|Jim Banks|Al Law|Ray York|Ted Rice|Sam Fish|Ann Parks|Kay Worth|Lou Gold|Joe Day
    Bob Child|Ida Price|Lee River|Hal County|Eva Court|Guy Wells|Mel Wood|Tim Bridge|Val Land|Kim Beach|Abe Money`
      .split(/[|\n]/)
      .map(
        (name) =>
          name
            .trim()
            .split(' ')
            .map((part) => part.replace('_', ' ')) as [string, string],
      ),
  judges: [
    ['Clarence', 'Thomas'],
    ['Raul', 'Barragan'],
  ],
  drugs: [],
};
const reads: string[] = [];
const reader = {
  snapshot: async (id: string) =>
    ({
      id,
      identity: { catalogSha256: 'x' },
      catalog: {
        releases: [],
        selections: [],
        datasets: Object.keys(rows).map((alias) => ({ id: alias, alias })),
        versions: Object.keys(rows).map((alias) => ({ id: `${alias}-v`, dataset: alias })),
        representations: Object.keys(rows).map((alias) => ({
          id: `${alias}-r`,
          dataset: alias,
          version: `${alias}-v`,
          kind: 'parquet',
          location: `https://x.example/${alias}.parquet`,
        })),
      },
    }) as never,
  read: async ({ datasetId, filters }: ReadRequest) => {
    reads.push(datasetId);
    return {
      status: 'ok',
      rows: rows[datasetId]!.filter(([, last]) => textContains(last, filters![0]!.value)).map(
        ([name_first, name_last]) => ({ name_first, name_last }),
      ),
    };
  },
};
const having = (query: string) => tablesWithPerson(query, entries, reader);

test('a search by name leads to the tables that have that person', async () => {
  for (const query of [
    'Nancy Pelosi',
    'nancy pelosi',
    'pelosi',
    'Rep. Alexandria Ocasio-Cortez',
    'Cortez',
    'Rep. Jeffries',
    'Congressman Hakeem Jeffries',
    'Lujan',
    'Ben Ray Luján',
    "O'Rourke",
    'O’Rourke',
    "beto o'rourke",
    'Virginia Foxx',
    'virginia foxx',
    'Ed Case',
    'ed case',
    'Rep. Case',
    'J. Hill',
    'J. French Hill',
    'Tom Cotton',
    'Senator Cotton',
    'Van Hollen',
    'chris van hollen',
    'debbie wasserman schultz',
    'Hyde-Smith',
    'ilhan omar',
    'Senator Rand Paul',
    'Maxine Waters',
    'Bernie Sanders',
    'Charles J. "Chuck" Pelosi, Jr.',
  ])
    assert.deepEqual(await having(query), ['c/members'], query);
  for (const query of ['barragan', 'Rep. Barragán'])
    assert.deepEqual(await having(query), ['c/judges', 'c/members'], query);
  for (const query of ['Justice Thomas', 'judge clarence thomas'])
    assert.deepEqual(await having(query), ['c/judges'], query);
});

test('everyday searches never offer a person, whoever has one of the words as a name', async () => {
  const phrases =
    `grant applications|Grant Funding|rose growers|art museums|amber alerts|hope scholarships|will kits|Georgia Power
    Virginia Tech|Student Loans|Climate Change|Clean Water Act|Social Security|Farm Bill|New York|Fort Worth|San Jose
    Long Term Care|Gun Violence|Rice Farmers|Cotton Prices|Big Banks|White House|Supreme Court|Space Force|Oil Wells
    National Parks|Gold Reserves|Price Gouging|Day Care|Child Care|Foster Care|Virginia schools|virginia beach
    carolina rice|dakota land|montana fish|savannah river|lincoln memorial|jefferson county|jordan river|martin county
    grant money|grant land|bill law|rob banks|dean list|faith groups|april inflation|summer jobs|gene therapy|gay rights
    holly springs|chase bank|chip shortage|bud light|sandy hook|crystal lake|pearl harbor|rose garden|taylor swift
    van sales|will power|young people|young voters|olive oil|hunter safety|grace period|judge salaries|judge shopping
    justice department|president house|speaker vote|dr visits|tony awards|martin luther king day|henry ford hospital
    george washington bridge|james river|elizabeth river|leon county|monica bay|ruth chris|mark up|robin hood
    rice|cotton|fish|power|price|house|law|banks|parks|gold|water|child|wood|river|court|case|hill|york|paul revere
    climate change|traffic deaths|judge|secretary of state|George 2024|gas prices by state|bills`
      .split(/[|\n]/)
      .map((phrase) => phrase.trim());
  assert.ok(phrases.length > 100);
  for (const phrase of phrases) assert.deepEqual(await having(phrase), [], phrase);
});

test('a search that can’t be a name has no rows looked in', async () => {
  reads.length = 0;
  for (const query of ['bills', 'cotton', 'secretary of state', 'tariffs in 2024', '3M'])
    await having(query);
  assert.deepEqual(reads, []);
  const down = { ...reader, read: async () => Promise.reject(new Error('down')) };
  const said = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await tablesWithPerson('Nancy Pelosi', entries, down), []);
  } finally {
    console.error = said;
  }
});

test('the tables that have a person come before those of every subject', () => {
  const both = ['c/judges', 'c/members'];
  const found = lookouts('Nancy Pelosi', entries, subjects, both);
  assert.deepEqual(
    found.map(({ entry }) => entry.id),
    ['c/members', 'c/judges', 'c/bills'],
  );
  assert.equal(lookoutSays(found[0]!), 'Members of Congress with the last name “Pelosi”');
  assert.equal(
    lookoutHref(found[0]!),
    '/table?catalog=c&dataset=members&find=name_last&has=Pelosi',
  );
  assert.match(lookoutSql(found[0]!), /FROM "members" WHERE .*"name_last".*pelosi/i);
  assert.equal(lookouts('Rep. Jeffries', entries, subjects, both)[0]!.text, 'Jeffries');
  assert.match(
    lookoutSql(lookouts('Ben Luján', entries, subjects, both)[0]!),
    /strip_accents.*'lujan'/,
  );
  for (const query of ['solar storms', 'Nancy Pelosi'])
    assert.deepEqual(
      lookouts(query, entries, subjects, []).map(({ entry }) => entry.id),
      ['c/bills'],
      'nobody was found, so nobody is offered',
    );
});

test('part of a text is found with or without its accents', () => {
  assert.ok(textContains('Barragán', 'barragan'));
  assert.ok(textContains('Garcia', 'García'));
  assert.ok(textContains('O’Rourke', "o'rourke"));
  assert.ok(!textContains('Garcia', 'Garza'));
});

test('a drug that no table is about leads to the spending rows that name it', async () => {
  const drugs = {
    ...table('drugs', 'Medicare spending on prescription drugs', 'One drug in one year.'),
    columns: ['generic_name', 'brand_name'],
  };
  const all = [...entries, drugs] as typeof entries;
  const picks = [
    ...subjects,
    { id: 'c/drugs', column: 'generic_name', holds: 'Medicare drug spending' },
    { id: 'c/drugs', column: 'gone_name', holds: 'Nothing' },
  ];
  const names = [
    { generic_name: 'Insulin Glargine,Hum.Rec.Anlog', brand_name: 'Lantus' },
    { generic_name: 'Spironolactone', brand_name: 'Aldactone' },
    { generic_name: 'Insulin NPH', brand_name: 'Novolin Insulin' },
  ];
  const look = async (query: string) => {
    const found = await tablesWithPerson(
      query,
      all,
      {
        ...reader,
        read: async ({ filters, columns }: ReadRequest) => ({
          status: 'ok',
          rows: names.filter((row) =>
            textContains(row[columns![0] as keyof typeof row], filters![0]!.value as string),
          ),
        }),
      },
      picks,
    );
    return lookouts(query, all, picks, found);
  };
  for (const query of [
    'insulin',
    'Insulin',
    'medicare insulin',
    'spending on insulin',
    'insulin in Texas',
  ]) {
    const [first, ...rest] = await look(query);
    assert.equal(
      lookoutSays(first!).toLowerCase(),
      'medicare drug spending with “insulin” in the generic name',
      query,
    );
    /* A search with its words apart has no one phrase to look for in titles. */
    assert.equal(rest.length, /spending on|cost/.test(query) ? 0 : 1, query);
  }
  const [lantus] = await look('lantus');
  assert.equal(lookoutHref(lantus!), '/table?catalog=c&dataset=drugs&find=brand_name&has=lantus');
  assert.match(lookoutSql(lantus!), /FROM "drugs" WHERE .*"brand_name".*lantus/i);
  /* Part of a longer word is another drug, and other subjects are never offered here. */
  for (const query of ['lactone', 'gun laws', 'prescription drugs', 'medicare'])
    assert.ok(!(await look(query)).some(({ thing }) => thing), query);
});

test('whole-word matching handles trailing punctuation and rejects empty punctuation queries', () => {
  assert.equal(matchesWholeWords('U.S. Pharmacopeia', 'U.S.'), true);
  assert.equal(matchesWholeWords('Solution, I.V.', 'I.V.'), true);
  assert.equal(matchesWholeWords('Iron sucrose', 'iron'), true);
  assert.equal(matchesWholeWords('Spironolactone', 'iron'), false);
  assert.equal(matchesWholeWords('Something ending in dot.', '...'), false);
  assert.equal(matchesWholeWords('Dash-terminated-', '---'), false);
});

test('namesTables and lookouts skip kept (archived) tables', () => {
  const archivedDrugs = {
    ...table('archived-drugs', 'Old drug spending', 'One drug in one year.', { kept: true }),
    columns: ['generic_name'],
  };
  const archivedBills = {
    ...table('archived-bills', 'Old bills', 'One bill.', { kept: true }),
    columns: ['title'],
  };
  const list = [...entries, archivedDrugs, archivedBills] as typeof entries;
  const picks = [
    { id: 'c/archived-drugs', column: 'generic_name', holds: 'Old drug spending' },
    { id: 'c/archived-bills', column: 'title', holds: 'Old bills' },
  ];
  assert.deepEqual(namesTables('insulin', list, picks), []);
  assert.deepEqual(lookouts('insulin', list, picks, ['c/archived-drugs|generic_name']), []);
  assert.deepEqual(lookouts('solar storms', list, picks, []), []);
});
