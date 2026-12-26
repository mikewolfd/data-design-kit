import assert from 'node:assert/strict';
import test from 'node:test';
import { lastNameIn } from '../../src/lib/screens/person';
import { lookoutHref, lookouts, lookoutSays, lookoutSql } from '../../src/lib/screens/subjects';

test('a search for a person gives their last name, and a subject gives none', () => {
  for (const [query, last] of [
    ['Nancy Pelosi', 'Pelosi'],
    ['nancy pelosi', 'pelosi'],
    ['Rep. Alexandria Ocasio-Cortez', 'Ocasio-Cortez'],
    ['Senator Warren', 'Warren'],
    ['Robert F. Kennedy, Jr.', 'Kennedy'],
    ["Beto O'Rourke", undefined],
    ["Robert O'Rourke", "O'Rourke"],
  ] as const)
    assert.equal(lastNameIn(query), last, query);
  for (const query of [
    'climate change',
    'Student Loans',
    'bill cosponsors',
    'grant money',
    'traffic deaths',
    'virginia schools',
    'pelosi',
    'judge',
    'George 2024',
  ])
    assert.equal(lastNameIn(query), undefined, query);
});

test('a person is looked for by last name in tables of people that open', () => {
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
  ] as never;
  const subjects = [{ id: 'c/bills', column: 'title', holds: 'Bills in Congress' }];
  const found = lookouts('Nancy Pelosi', entries, subjects);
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
  assert.deepEqual(
    lookouts('solar storms', entries, subjects).map(({ entry }) => entry.id),
    ['c/bills'],
  );
});
