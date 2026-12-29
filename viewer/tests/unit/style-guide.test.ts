import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { after, before } from 'node:test';
import duck from '@duckdb/duckdb-wasm/blocking';
import { answer, first, months, type Choices, type QuestionId } from '../../style-guide/src/data/ask';
import { billIn } from '../../style-guide/src/data/bills';
import { compare, mentioned } from '../../style-guide/src/data/changes';
import { branches, reach, trail } from '../../style-guide/src/data/graph';
import { drawMap, mapOf, nameGroups } from '../../style-guide/src/data/map';
import { palettes } from '../../style-guide/src/data/palettes';
import { addressStates, states, statesIn } from '../../style-guide/src/data/places';
import { marked, named, sameFamily, search, topicOf, triedAlone, typedWords } from '../../style-guide/src/data/search';
import { heard, senators, voteId } from '../../style-guide/src/data/senate';
import { contrast, planeTheme } from '../../style-guide/src/data/theme';
import { columnWords, firstSentence, looksLikeName, lower, sharedThing, splitTitle } from '../../style-guide/src/data/words';
import { votes } from '../../style-guide/src/data/votes';
import { fields, lookUp } from '../../style-guide/src/data/lookup';
import { codesOf } from '../../style-guide/src/data/codes';
import { openWith } from '../../style-guide/src/data/opening';
import { columnsUsed, partyRows, partySql, reads, withColumn, withJoin } from '../../style-guide/src/data/tables';
import { amount, fills, gaps, whole } from '../../style-guide/src/data/gaps';
import { endings, groups } from '../../style-guide/src/data/states';

const joins = [
  { from: 'positions', to: 'votes', fromColumns: ['vote_id'], toColumns: ['vote_id'] },
  { from: 'votes', to: 'bills', fromColumns: ['bill_id'], toColumns: ['bill_id'] },
  { from: 'laws', to: 'bills', fromColumns: ['bill_id'], toColumns: ['bill_id'] },
];

test('a trail follows joins in either direction and is null when none exists', () => {
  assert.deepEqual(trail(joins, 'positions', 'laws')?.map((stop) => stop.id), ['positions', 'votes', 'bills', 'laws']);
  assert.equal(trail(joins, 'positions', 'weather'), null);
  assert.deepEqual([...reach(joins, 'laws')], [['bills', 1], ['votes', 2], ['positions', 3]]);
});

test('branches name the shared column, the list it belongs to and who else uses it', () => {
  assert.deepEqual(branches(joins, 'votes'), [
    { ways: [['vote_id']], hub: 'votes', hubColumns: ['vote_id'], others: ['positions'] },
    { ways: [['bill_id']], hub: 'bills', hubColumns: ['bill_id'], others: ['laws'] },
  ]);
});

test('several columns that point at one list stay on one line', () => {
  const codes = ['code_1', 'code_2'].map((name) => ({ from: 'plants', to: 'fuels', fromColumns: [name], toColumns: ['code'] }));
  assert.deepEqual(branches(codes, 'plants'), [{ ways: [['code_1'], ['code_2']], hub: 'fuels', hubColumns: ['code'], others: [] }]);
});

test('only known build wording is moved off a title', () => {
  assert.deepEqual(splitTitle('Public comments — native output definition'), { title: 'Public comments', titleNote: 'native output definition' });
  assert.deepEqual(splitTitle('Rates — by county'), { title: 'Rates — by county' });
});

test('a thing matched by several columns is not named by the last one alone', () => {
  assert.equal(sharedThing(['table3_key'], 'Federal laws'), 'law');
  assert.equal(sharedThing(['generic_name', 'benefit_year']), 'drug and year');
  assert.equal(sharedThing(['state', 'district']), 'congressional district');
  assert.equal(sharedThing(['report_year']), 'report year');
  assert.equal(sharedThing(['org_ein']), 'employer ID number (EIN)');
  assert.equal(sharedThing(['resource_iri'], 'Federal agencies'), 'agency');
});

test('short names keep their capitals in a sentence, and a one-word table name is no title', () => {
  assert.equal(columnWords('usps_code'), 'USPS code');
  assert.equal(lower('Recipient UEI'), 'recipient UEI');
  assert.equal(lower('UEI'), 'UEI');
  assert.equal(looksLikeName('timeseries'), true);
  assert.equal(looksLikeName('Agencies'), false);
});

test('names become words without inventing meaning', () => {
  assert.equal(columnWords('fec_committee_id'), 'FEC committee ID');
  assert.equal(sharedThing(['bill_id']), 'bill');
  assert.equal(columnWords('core_eia860__scd_plants'), 'Core EIA 860 scd plants');
  assert.equal(sharedThing(['plant_id_eia', 'generator_id', 'report_date']), 'generator and report date');
  assert.equal(sharedThing(['code'], 'Core EIA codes energy sources'), 'energy source');
  assert.equal(sharedThing(['odd_code']), 'odd code');
  assert.equal(firstSentence('Processing:\n  Data was cleaned.'), '');
  assert.equal(firstSentence('Records from 344 [penguins](https://x.test/a)  across\nthree islands. More.'), 'Records from 344 penguins across three islands.');
  assert.equal(firstSentence("One row per roll call: the publisher's own tally. The four tally columns are"), "One row per roll call: the publisher's own tally.");
});

test('a dataset map takes turns between shared things and counts what it leaves out', () => {
  const many = [...joins, ...['notes', 'costs', 'texts'].map((from) => ({ from, to: 'bills', fromColumns: ['bill_id'], toColumns: ['bill_id'] }))];
  const map = mapOf(many, 'votes', 4, 2);
  assert.deepEqual(map.near.map((item) => item.id), ['positions', 'bills']);
  assert.deepEqual(map.far, [{ id: 'laws', through: 1 }, { id: 'notes', through: 1 }]);
  assert.equal(map.farMore, 2);
  assert.equal(map.farMoreFrom, 1);
  assert.equal(mapOf(many, 'bills', 2).nearMore, 3);
  assert.deepEqual(mapOf(many, 'weather'), { near: [], nearMore: 0, far: [], farMore: 0 });
});

test('a dataset map draws a line only where one dataset leads to another', () => {
  const linked = [['here', 'a'], ['here', 'b'], ['a', 'far1'], ['b', 'far2'], ['a', 'far3'], ['b', 'far4']]
    .map(([from, to]) => ({ from: from!, to: to!, fromColumns: ['id'], toColumns: ['id'] }));
  /* What is left out lies beyond both, so no single line may claim it. */
  const map = mapOf(linked, 'here', 4, 2);
  assert.equal(map.farMore, 2);
  assert.equal('farMoreFrom' in map, false);
  const drawn = drawMap([
    { kind: 'from', head: 'Built from', items: [] },
    { kind: 'here', head: 'This dataset', items: [{ title: 'here' }] },
    { kind: 'near', head: 'Near', items: [{ title: 'a' }, { title: 'b' }] },
    { kind: 'far', head: 'Far', items: [{ title: 'far1', from: 0 }, { title: '2 more', more: true, from: map.farMoreFrom }] },
  ]);
  assert.deepEqual(drawn.columns.map((column) => column.kind), ['here', 'near', 'far']);
  assert.equal(drawn.lines.length, 3);
  assert.deepEqual(drawn.columns[1]!.items.map((item) => item.leads), [true, false]);
});

test('column names are only drawn when groups cover at least half of a wide table', () => {
  const named = (word: string, n: number) => Array.from({ length: n }, (_, at) => ({ name: `${word}_${at}` }));
  assert.deepEqual(nameGroups([...named('new', 30), ...named('age', 12)]), [{ word: 'new', count: 30 }, { word: 'age', count: 12 }]);
  assert.deepEqual(nameGroups(named('new', 10)), []);
  assert.deepEqual(nameGroups([...named('new', 10), ...Array.from({ length: 60 }, (_, at) => ({ name: `x${at}_y` }))]), []);
});

test('a publisher color is shifted until charts can be read on both pages', () => {
  for (const color of ['#ffc21a', '#0f5c4a', '#8a8a86', '#1d4ed8']) {
    const answer = planeTheme(color);
    assert.ok(answer.ok);
    assert.ok(contrast(answer.theme.light, '#ffffff') >= 5.5 && contrast(answer.theme.dark, '#0e1814') >= 5.5, color);
  }
  assert.equal(planeTheme('#fdf6e3').ok, false);
});

test('every theme stays readable in light and dark', () => {
  for (const { id, plane, light, dark } of palettes) {
    assert.ok(contrast(plane.plane, plane.onPlane) >= 7 && contrast(plane.plane, plane.onPlaneQuiet) >= 4.5, `${id} plane`);
    for (const [mode, shade] of [['light', light], ['dark', dark]] as const) {
      const grounds = [shade.ground, shade.soft, shade.picked];
      const least = (color: string) => Math.min(...grounds.map((ground) => contrast(color, ground)));
      const at = `${id} ${mode}`;
      assert.ok(least(shade.ink) >= 7, `${at} ink`);
      assert.ok(least(shade.quiet) >= 4.5, `${at} quiet`);
      assert.ok(least(shade.mark) >= 7, `${at} mark`);
      assert.ok(contrast(shade.against, shade.ground) >= 4.5, `${at} against`);
      assert.ok(contrast(shade.againstInk, shade.ground) >= 4.5, `${at} against ink`);
      assert.ok(contrast(shade.edge, shade.ground) >= 3, `${at} edge`);
      assert.ok(contrast(shade.caution, shade.ground) >= 4.5, `${at} caution`);
    }
  }
});

const require = createRequire(import.meta.url);
let conn: ReturnType<Awaited<ReturnType<typeof duck.createDuckDB>>['connect']>;
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const stored = { yes: 'yea', no: 'nay', absent: 'not_voting' };
const numbers: Record<string, string> = { July: '07', August: '08', September: '09', October: '10', November: '11', December: '12' };
before(async () => {
  const db = await duck.createDuckDB({ base: { mainWorker: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-base.worker.cjs'), mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-base.wasm') } }, new duck.VoidLogger(), duck.NODE_RUNTIME);
  await db.instantiate();
  conn = db.connect();
  conn.query('CREATE TABLE member_votes (vote_id VARCHAR, lis_id VARCHAR, member_name VARCHAR, party VARCHAR, state VARCHAR, position_normalized VARCHAR)');
  conn.query(`INSERT INTO member_votes VALUES ${senators.flatMap((senator) => senator.votes.map(({ n, position }) => `(${[voteId(n), senator.id, senator.name, senator.party, senator.state, stored[position]].map(quote).join(',')})`)).join(',')}`);
  conn.query('CREATE TABLE roll_call_votes (vote_id VARCHAR, result VARCHAR, chamber VARCHAR, congress VARCHAR, session VARCHAR, roll_number VARCHAR, vote_day VARCHAR, yea BIGINT, nay BIGINT)');
  conn.query(`INSERT INTO roll_call_votes VALUES ${votes.map((vote) => { const [month, day] = vote.long.replace(',', '').split(' '); return `(${quote(voteId(vote.n))},${quote(vote.result)},'senate','119','2','${vote.n}','2026-${numbers[month ?? '']}-${String(day).padStart(2, '0')}',${vote.yes},${vote.no})`; }).join(',')}`);
});
after(() => conn?.close());

test('every answer on Ask matches what its SQL returns', () => {
  const run = (question: QuestionId, pick: Partial<Choices>) => {
    const got = answer(question, { ...first, ...pick });
    const rows = conn.query(got.sql).toArray().map((row) => row.toJSON());
    return { got, rows, at: `${question} ${JSON.stringify(pick)}` };
  };
  const word = (value: unknown) => ({ yea: 'yes', nay: 'no' })[String(value)] ?? String(value);
  for (const vote of heard) {
    const broke = run('broke', { vote });
    assert.deepEqual(broke.rows.map((row) => [row.member_name, row.state, word(row.position), word(row.most)]), broke.got.rows.map(({ cells }) => [cells[0], cells[2], cells[3], cells[4]]), broke.at);
    for (const position of ['yes', 'no', 'absent'] as const) {
      const said = run('said', { vote, position });
      assert.deepEqual(said.rows.map((row) => [row.member_name, row.state]), said.got.rows.map(({ cells }) => [cells[0], cells[2]]), said.at);
    }
    for (const other of heard) {
      const moved = run('moved', { vote, other });
      assert.deepEqual(moved.rows.map((row) => [row.member_name, row.state, word(row.first_vote), word(row.second_vote)]), moved.got.rows.map(({ cells }) => [cells[0], cells[2], cells[3], cells[4]]), moved.at);
    }
  }
  for (const margin of [2, 5, 10]) for (const month of ['', ...months]) {
    const close = run('close', { margin, month });
    assert.deepEqual(close.rows.map((row) => [String(row.roll_number), Number(row.apart)]), close.got.rows.map(({ key, cells }) => [key, cells[4]]), close.at);
  }
  const month = run('month', {});
  assert.deepEqual(month.rows.map((row) => [String(row.month), Number(row.votes)]), month.got.rows.map(({ cells }) => [`2026-${numbers[String(cells[0])]}`, cells[1]]));
});

test('a bill number is recognised however it is typed, and other words are not', () => {
  for (const text of ['hr11270', 'H.R. 11270', 'h r 11270']) assert.equal(billIn(text)?.bill, 'H.R. 11270', text);
  assert.deepEqual(billIn('hr 99999'), { key: 'hr99999', bill: undefined });
  assert.equal(billIn('farm programs'), null);
});

test('two layouts are compared by name and type, and code is matched by whole words', () => {
  const column = (name: string, type: string) => ({ name, type }) as Parameters<typeof compare>[0][number];
  const found = compare([column('a', 'string'), column('b', 'string'), column('c', 'string')], [column('b', 'date'), column('c', 'string'), column('d', 'string')]);
  assert.deepEqual([found.gone, found.arrived, found.same].map((list) => list.map((item) => item.name)), [['a'], ['d'], ['c']]);
  assert.deepEqual(found.retyped, [{ name: 'b', was: 'string', now: 'date' }]);
  assert.deepEqual(mentioned('SELECT name_source_2, org FROM t', ['name_source', 'org']), ['org']);
});

test('a title that names the thing asked for comes before titles that only mention it', () => {
  const entry = (title: string, joins = 0) => ({ id: title, title, publisher: 'P', columns: [], joins });
  const titles = ['Member vote positions', 'Bill vote references', 'House and Senate roll-call votes', 'Votes by member and by date of session'];
  const found = search(titles.map((title, at) => entry(title, at ? 1 : 9)), 'votes').map(({ entry: { title } }) => title);
  assert.deepEqual(new Set(found.slice(0, 2)), new Set(titles.slice(2)));
  assert.equal(found.length, titles.length);
});

/* Titles and IDs as SpicyGov and Congressional Tech published them on December 23, 2026. */
const published = [
  ['spicygov/congress-bills', 'Bills and resolutions in Congress', 'One bill or resolution.'],
  ['spicygov/bill-family-archives', 'Bill download checkpoints', 'One saved step.'],
  ['spicygov/laws', 'Laws passed by Congress', 'One law.'],
  ['spicygov/statute-compilations', 'Major federal laws with their amendments', 'One law.'],
  ['spicygov/roll-call-votes', 'House and Senate roll-call votes', 'One vote.'],
  ['spicygov/member-votes', 'How each member voted', 'One member in one vote.'],
  ['spicygov/ofac-entity-observations', 'People and organizations under U.S. sanctions', 'One person or organization.'],
  ['spicygov/court-dockets', 'Lawsuits challenging federal agency actions', 'One lawsuit.'],
  ['spicygov/court-docket-groups', 'Court dockets that belong to the same case', 'One group.'],
  ['congressional-tech/bills', 'Bills linked to committee work', 'One bill.'],
  ['congressional-tech/committee-records', 'Amendment and vote papers from House meetings', 'One paper.'],
].map(([id = '', title = '', row = '']) => ({ id, title, row, publisher: id.startsWith('spicygov') ? 'SpicyGov' : 'Congressional Tech', columns: ['congress'], joins: 0 }));
const foundFor = (query: string) => search(published, query).map(({ entry }) => entry.id);

test('ordinary words find the table they name, in any form and by its stored name', () => {
  assert.equal(foundFor('congressional bills')[0], 'spicygov/congress-bills');
  assert.equal(foundFor('congress-bills')[0], 'spicygov/congress-bills');
  assert.equal(foundFor('congress_bills')[0], 'spicygov/congress-bills');
  assert.equal(foundFor('law')[0], 'spicygov/laws');
  assert.equal(foundFor('court dockets')[0], 'spicygov/court-dockets');
  assert.deepEqual(foundFor('OFAC'), ['spicygov/ofac-entity-observations']);
  assert.deepEqual(foundFor('US sanctions'), ['spicygov/ofac-entity-observations']);
  assert.deepEqual(foundFor('voting'), foundFor('votes'));
  assert.ok(foundFor('votes').includes('spicygov/member-votes'));
  assert.deepEqual(foundFor('zebra bills'), []);
});

test('a match the title does not show says where it was', () => {
  const why = (query: string, about?: string) => search(published.slice(6, 7).map((entry) => ({ ...entry, ...(about ? { about } : {}) })), query)[0]?.why;
  assert.equal(why('ofac'), 'Stored under the name ofac-entity-observations');
  assert.equal(why('sanctions'), undefined);
  assert.equal(why('treasury', 'From the Treasury Department.'), 'Mentioned in its description');
  assert.equal(why('treasury'), undefined);
});

test('a word that means the same finds the table, below tables that use the word itself', () => {
  const entry = (title: string, more = {}) => ({ id: `p/${title}`, title, publisher: 'P', columns: [], joins: 0, ...more });
  const list = [entry('Members of Congress', { joins: 20 }), entry('Members of the board'), entry('Districts', { row: 'One legislative district.' }), entry('Bills and what became of them', { columns: ['legislator'] })];
  const titles = (query: string) => search(list, query).map((match) => match.entry.title);
  assert.deepEqual(titles('legislators'), ['Districts', 'Members of Congress', 'Bills and what became of them']);
  assert.equal(search(list, 'lawmakers')[0]?.why, 'Uses a word with the same meaning');
  assert.deepEqual(search([entry('House spending')], 'house expenses').map((match) => match.entry.title), ['House spending']);
  assert.deepEqual(search([entry('Contributions by state'), entry('Donations by state')], 'donations').map((match) => match.entry.title), ['Donations by state', 'Contributions by state']);
});

test('a word that only means the same never passes the typed words in a title, name or row, and says what it is', () => {
  const entry = (id: string, title: string, row = '', joins = 0) => ({ id: `p/${id}`, title, row, publisher: 'P', columns: [], joins });
  const typed = entry('payments', 'Payments', 'One of the house expenses.');
  const meant = entry('house-spending', 'House spending', '', 20);
  const found = search([meant, typed], 'house expenses');
  assert.deepEqual(found.map((match) => match.entry), [typed, meant]);
  assert.equal(found[0]?.why, undefined);
  assert.equal(found[1]?.why, 'Uses a word with the same meaning');
  const mixed = search([entry('house-costs', 'Spending by office')], 'house expenses')[0];
  assert.equal(mixed?.why, 'Uses a word with the same meaning');
});

test('only a listed word counts as meaning the same, not another form of it', () => {
  const titles = ['Members of Congress', 'Legislative districts', 'Federal spending', 'Lawful residents'];
  const found = (query: string) => search(titles.map((title) => ({ id: `p/${title}`, title, publisher: 'P', columns: [], joins: 0 })), query).map((match) => match.entry.title);
  assert.deepEqual(found('legislation'), ['Legislative districts']);
  assert.deepEqual(found('legislative'), ['Legislative districts']);
  assert.deepEqual(found('lawmakers'), ['Members of Congress']);
  assert.deepEqual(found('expensive'), []);
  assert.deepEqual(found('expenses'), ['Federal spending']);
  assert.deepEqual(found('statutes'), []);
});

test('a title written for readers comes before one made from a stored name', () => {
  const entry = (id: string, title: string, more = {}) => ({ id: `p/${id}`, title, publisher: 'P', columns: [], joins: 0, ...more });
  const made = entry('mart-1-turnout-residual-votes', 'Mart 1 turnout residual votes', { madeFrom: 'mart_1_turnout_residual_votes', joins: 20 });
  const written = entry('roll-call-votes', 'House and Senate roll-call votes');
  assert.deepEqual(search([made, written], 'votes').map((match) => match.entry), [written, made]);
  assert.equal(search([made], 'residual votes').length, 1);
  assert.equal(search([made], 'mart_1_turnout_residual_votes').length, 1);
  const product = { ...made, title: 'Uncounted votes' };
  assert.deepEqual(search([written, product], 'votes').map((match) => match.entry), [product, written]);
});

test('a made title still finds its table when the stored name says something else', () => {
  const entry = { id: 'p/t_0042', title: 'Drug prices', madeFrom: 'drug_prices', publisher: 'P', columns: [], joins: 0 };
  const written = { id: 'p/costs', title: 'Drug prices by year', publisher: 'P', columns: [], joins: 0 };
  for (const query of ['drug prices', 'drug', 'drug_prices', 't_0042']) assert.equal(search([entry], query).length, 1, query);
  assert.equal(search([entry], 'drug')[0]?.why, undefined);
  assert.ok(named(entry, 'drug_prices'));
  assert.deepEqual(search([entry, written], 'drug').map((match) => match.entry), [written, entry]);
});

test('forms of one word match, and words that only look alike do not', () => {
  for (const [one, other] of [['congressional', 'congress'], ['vote', 'voting'], ['voter', 'voted'], ['legislator', 'legislation'], ['regulation', 'regulatory'], ['nominee', 'nomination'], ['lobbyist', 'lobbying'], ['compared', 'comparison']] as const) {
    assert.ok(sameFamily(one, other), `${one} and ${other}`);
    assert.ok(sameFamily(other, one), `${other} and ${one}`);
  }
  for (const [one, other] of [['count', 'county'], ['general', 'generation'], ['state', 'station'], ['treaty', 'treated'], ['public', 'publication'], ['community', 'communication'], ['part', 'party']] as const)
    assert.ok(!sameFamily(one, other), `${one} and ${other}`);
});

test('a word that only looks like another finds nothing, and an unfinished one still does', () => {
  const titles = ['House and Senate votes', 'Bankruptcy court dockets', 'Population and median income', 'Comments by county', 'Appropriations bills', 'Federal regulations'];
  const found = (query: string) => search(titles.map((title) => ({ id: `p/${titles.indexOf(title)}`, title, publisher: 'P', columns: [], joins: 0 })), query).map((match) => match.entry.title);
  for (const query of ['housing', 'bank', 'media', 'count', 'post']) assert.deepEqual(found(query), [], query);
  assert.deepEqual(found('house'), ['House and Senate votes']);
  assert.deepEqual(found('approp'), ['Appropriations bills']);
  assert.deepEqual(found('regulatory'), ['Federal regulations']);
  assert.deepEqual(marked('House and Senate votes', 'housing'), ['House and Senate votes']);
});

test('a phrase finds the table that says it another way, before tables with only half of it', () => {
  const entry = (title: string, about = '') => ({ id: `p/${title}`, title, about, publisher: 'P', columns: [], joins: 0 });
  const list = [entry('Popular names of federal laws', 'Names of public laws.'), entry('Laws passed by Congress')];
  assert.equal(search(list, 'public laws')[0]?.entry.title, 'Laws passed by Congress');
  assert.equal(search(list, 'public laws')[0]?.why, 'Uses words with the same meaning');
  assert.deepEqual(search([entry('Campaign money received'), entry('Campaign offices')], 'campaign finance').map((match) => match.entry.title), ['Campaign money received']);
});

test('the words that only ask a question are not looked for', () => {
  assert.deepEqual(foundFor('Which bills are there?')[0], foundFor('bills')[0]);
  assert.deepEqual(foundFor('Which bills are there?'), foundFor('bills'));
  assert.equal(topicOf('How many evictions are there in New Mexico?'), 'evictions');
  assert.equal(topicOf('new mexico'), undefined);
  assert.deepEqual(triedAlone('hospitals in New Mexico'), ['hospitals', 'New Mexico']);
});

test('a state is found where it is named, then in tables with a column of states, and never in another state’s table', () => {
  const state = (column: string, holds: 'abbr' | 'fips' = 'abbr') => ({ columns: [column], states: [{ column, holds }] });
  const entry = (title: string, more = {}) => ({ id: `p/${title}`, title, publisher: 'P', columns: [] as string[], joins: 0, ...more });
  const list = [
    entry('Office leases', state('state')),
    entry('Population by county', state('state_code', 'fips')),
    entry('Polling places', { ...state('State'), row: 'One polling place in North Carolina.' }),
    entry('Awards', { ...state('state'), about: 'Awards for Alaska.' }),
    entry('Households', { ...state('state'), about: 'Every county in the 50 states and Puerto Rico.' }),
    entry('New rules on mail'),
    entry('Water in New Mexico'),
  ];
  const found = search(list, 'New Mexico');
  assert.deepEqual(found.map(({ entry: { title } }) => title), ['Water in New Mexico', 'Population by county', 'Households', 'Office leases']);
  assert.equal(found[0]?.within, undefined);
  assert.deepEqual([found[1]?.within?.state.fips, found[1]?.within?.column.column], ['35', 'state_code']);
  assert.deepEqual(search(list, 'leases in new mexico').map(({ entry: { title } }) => title), ['Office leases']);
  assert.deepEqual(search(list, 'zebras in new mexico'), []);
  assert.equal(search(list, 'north carolina')[0]?.entry.title, 'Polling places');
  assert.deepEqual(marked('New rules on mail', 'new mexico'), ['New rules on mail']);
  assert.deepEqual(statesIn('West Virginia and Washington, D.C.').map(({ abbr }) => abbr), ['WV', 'DC']);
  assert.equal(states.length, 56);
});

test('a "state" beside a city or a district is a place, and one alone is how far a step got', () => {
  assert.deepEqual(addressStates(['state', 'detail_state', 'title']), []);
  assert.deepEqual(addressStates(['State', 'City', 'payee_state', 'payee_zip', 'conduit_state']), [{ column: 'State' }, { column: 'payee_state' }]);
});

test('a dataset is asked for by name through its title or its whole stored name', () => {
  const archive = published[1]!;
  assert.ok(named(archive, 'bill checkpoints'));
  assert.ok(named(archive, 'bill-family-archives'));
  assert.ok(!named(archive, 'archives'));
});

test('the words that matched are marked in the text as it is written', () => {
  assert.deepEqual(marked('Bills and resolutions in Congress', 'congressional bills'), ['', 'Bills', ' and resolutions in ', 'Congress', '']);
  assert.deepEqual(marked('House and Senate roll-call votes', 'zebra'), ['House and Senate roll-call votes']);
});

test('the two-table answer matches what its SQL returns', () => {
  const rows = conn.query(partySql).toArray().map((row) => row.toJSON());
  const day = (text: string) => { const [month, date] = text.replace(',', '').split(' '); return `2026-${numbers[month ?? '']}-${String(date).padStart(2, '0')}`; };
  assert.deepEqual(rows.map((row) => [row.vote_day, row.result, row.party, Number(row.yes), Number(row.no)]), partyRows.map((row) => [day(row.day), row.result, row.party, row.yes, row.no]));
});

test('a join goes after the others, and quoted text is never taken for a column', () => {
  assert.equal(withJoin('SELECT a\nFROM t\nWHERE a', 'JOIN u ON 1'), 'SELECT a\nFROM t\nJOIN u ON 1\nWHERE a');
  assert.equal(withJoin('SELECT 1', 'JOIN u ON 1'), 'SELECT 1');
  const table = (name: string, columns: string[]) => ({ name, columns, title: name, href: '' });
  const [one, two] = [table('one', ['id', 'yea']), table('two', ['id', 'day'])];
  assert.deepEqual([...columnsUsed("SELECT id, day, one.id FROM one WHERE x = 'yea'", one, [one, two])], ['id']);
  assert.deepEqual([...columnsUsed("SELECT id, day, one.id FROM one WHERE x = 'yea'", two, [one, two])], ['day']);
});

test('a lookup is exact, refuses the wrong kind of value and offers the nearest real one', () => {
  const field = (key: string) => fields.find((item) => item.key === key)!;
  const found = lookUp(votes, field('bill'), ' H.R. 11270 ');
  assert.ok(found.state === 'found' && found.votes.length === 3);
  const near = lookUp(votes, field('result'), 'confirm');
  assert.ok(near.state === 'none' && near.near[0]?.value === 'Confirmed');
  assert.equal(lookUp(votes, field('yes'), '5x').state, 'wrong');
  assert.deepEqual(lookUp(votes, field('yes'), '101'), { state: 'none', near: [] });
});

test('what is missing is counted from the rows, and an unknown total stays unknown', () => {
  assert.deepEqual(gaps.map(amount), ['4 of 132 votes are here', '132 of 340 votes are here', 'None here. How many there should be is not stated']);
  assert.equal(whole.here, whole.should);
  assert.equal(fills.find((fill) => fill.label === 'Bill')?.filled, votes.filter((vote) => vote.bill).length);
});

test('only a look that did not finish offers to try again', () => {
  const known = new Set(endings.map((item) => item.ending));
  for (const { screen, states } of groups) for (const state of states) {
    assert.ok(known.has(state.ending), `${screen}: ${state.where}`);
    if (/again$/i.test(state.offers ?? '')) assert.ok(['part', 'stopped'].includes(state.ending), `${screen}: ${state.where}`);
  }
});

test('a column joins the SELECT list, and a table counts as read only outside quotes', () => {
  assert.equal(withColumn('SELECT a\nFROM t', 't.b'), 'SELECT a,\n       t.b\nFROM t');
  assert.equal(withColumn("SELECT extract(year FROM d), ' from '\nFROM t", 'b'), "SELECT extract(year FROM d), ' from ',\n       b\nFROM t");
  assert.equal(withColumn('SELECT', 'b'), 'SELECT b');
  assert.equal(reads('SELECT 1 FROM bills', 'bills'), true);
  assert.equal(reads("SELECT 'from bills' FROM big_bills", 'bills'), false);
});

test('a code list keeps what the publisher did and did not check', () => {
  const types = codesOf('current-bill-actions', 'action_type');
  assert.deepEqual(types.extra.map(({ value }) => value), ['Veto']);
  assert.equal(types.compared, 'October 31, 2026');
  const codes = codesOf('current-bill-actions', 'action_code');
  assert.equal(codes.compared, undefined);
  assert.match(codes.caution ?? '', /does not exist/);
  assert.equal(codesOf('current-unified-agenda', 'related_rins.rin_relation').part, 'rin relation');
});

test('a wide table opens with names, dates and amounts, and leaves codes for last', () => {
  const column = (name: string, type = 'string') => ({ name, type });
  const columns = [column('plant_id', 'integer'), column('fips'), column('Agency', 'integer'), column('Agency name'), column('area'), column('Account name'), column('paid on', 'date'), column('amount'), column('zone')];
  const rows = [
    [1, '04013', 9, 'Health', '02', 'Premiums', '2026-01-01', '-566,000', 'a'],
    [2, '04015', 9, 'Health', '03', 'Refunds', '2026-01-02', '', 'a'],
  ];
  assert.deepEqual(openWith(columns, rows), ['Account name', 'paid on', 'amount', 'Agency name', 'zone', 'plant_id', 'fips', 'Agency', 'area']);
  /* Years that don't all fit give way from the oldest. */
  const years = ['2017', '2018', '2019', '2020'].map((name) => column(name));
  assert.deepEqual(openWith([column('Account'), ...years], [['x', '1', '2', '3', '4']], 3), ['Account', '2019', '2020']);
});

test('a word to search for by itself is shown as its reader typed it, and only once', () => {
  assert.deepEqual(typedWords('How do Votes in the United States compare to U.S. votes?'), [
    'How',
    'do',
    'Votes',
    'United',
    'States',
    'compare',
    'U.S.',
  ]);
  assert.deepEqual(typedWords('drug-prices.'), ['drug', 'prices']);
});
