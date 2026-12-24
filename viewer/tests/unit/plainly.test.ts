/** A publisher's sentences for people come first, the ones for computers fold away, and none is lost. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  eachRow,
  forComputers,
  openingOf,
  saysNothing,
  sentencesOf,
  sortWords,
  traceColumn,
  warnsPeople,
  withoutSaid,
} from '../../src/lib/screens/plainly';

test('sentences about files, stored names and checks are told apart from ones about the data', () => {
  for (const text of [
    'Verify Parquet Arrow schema parity under urn:ddk:odcs:arrow-declaration:3.',
    'Lock SHA-256 a9d2acd1dcfdcf24, audited fail-closed before publication.',
    'Keyed on county_fips_2022.',
    'Filter is_preferred_source == True first.',
    'State_Abbr is NULL for courts.',
    'Published separately in alfin_county_units.parquet.',
  ])
    assert.ok(forComputers(text), text);
  for (const text of [
    'One vote held in one chamber.',
    'Covers only reviews under Executive Order 12866.',
    'Use the nominations dataset in the SpicyGov catalog, at https://ddk.example/dataset?dataset=a_b.',
    'Goes back to 1999. FEC form F3X is included.',
    'Replication data from Chen et al. (2022), doi:10.7910/DVN/RRHANS.',
    'Amounts are in dollars, so $1,000,000 is a million.',
  ])
    assert.ok(!forComputers(text), text);
});

test('a note is split between people and computers without losing a word', () => {
  const text =
    'Covers the 50 U.S. states and D.C. as of 2024. Keyed on county_fips_2022. Meredith et al. 2024 explain why.';
  assert.deepEqual(sentencesOf(text), [
    'Covers the 50 U.S. states and D.C. as of 2024.',
    'Keyed on county_fips_2022.',
    'Meredith et al. 2024 explain why.',
  ]);
  assert.deepEqual(sortWords(text), {
    people: 'Covers the 50 U.S. states and D.C. as of 2024. Meredith et al. 2024 explain why.',
    computers: 'Keyed on county_fips_2022.',
  });
});

test('a warning that could change what someone does is never folded for the names it holds', () => {
  const kept = [
    "Every row is labeled coa_scope_grade='general_admin_proxy' and MUST NOT be treated as election-only spending without calibration.",
    'Never conflate A12e and A12d (removed_failed_notice) in list-maintenance or purge analyses.',
    'Not a uniform public-domain dataset: individual vocabularies carry distinct reuse terms.',
    'Check source_release and per-scheme rights metadata before republishing individual vocabulary rows.',
    'Excludes suspicious 00:00 timestamps in evid_db.',
  ];
  for (const text of kept) {
    assert.ok(warnsPeople(text), text);
    assert.deepEqual(sortWords(text, { warning: true }), { people: text, computers: '' });
  }
  /* The rest of the same warning can still fold. */
  assert.deepEqual(sortWords(`Keyed on county_fips_2022. ${kept[1]}`, { warning: true }), {
    people: kept[1],
    computers: 'Keyed on county_fips_2022.',
  });
  assert.equal(sortWords(kept[1]!).people, '');
  /* "Sec." doesn't end a sentence, so a warning isn't cut there. */
  assert.equal(sentencesOf('Tracks NVRA Sec. 8(d) removals, never felony removals.').length, 1);
});

test('an opening is made of whole sentences, and a page doesn’t say them twice', () => {
  const text = 'How each member voted. Members who were absent are listed. Votes go back to 1990.';
  assert.equal(openingOf(text, 60), 'How each member voted. Members who were absent are listed.');
  assert.equal(openingOf(text, 5), 'How each member voted.');
  assert.equal(withoutSaid(text, openingOf(text, 60)), 'Votes go back to 1990.');
  assert.equal(
    eachRow('One vote held in one chamber.'),
    'Each row is one vote held in one chamber.',
  );
  assert.equal(eachRow('Votes by member.'), 'Each row: Votes by member.');
});

test('columns that only trace a file, and descriptions that only repeat a name, are known', () => {
  for (const name of ['source_sha256', 'sourceLocator', 'source_locator_json', 'row_hash'])
    assert.ok(traceColumn(name), name);
  for (const name of ['federal_share', 'vote_id', 'hash_rate', 'title'])
    assert.ok(!traceColumn(name), name);
  assert.ok(saysNothing('state_name', "polls column 'state_name' (state name; unit/scale: text)."));
  assert.ok(saysNothing('state_name', 'State name'));
  assert.ok(!saysNothing('wait', "polls column 'wait' (minutes in line; unit/scale: numeric)."));
  assert.ok(!saysNothing('state_name', 'The state’s name in English.'));
});
