import assert from 'node:assert/strict';
import test from 'node:test';
import { textContains } from '../../src/domain/order';
import { personIn } from '../../src/lib/screens/person';
import { lookoutHref, lookouts, lookoutSays, lookoutSql } from '../../src/lib/screens/subjects';

test('a search for a person gives their last name, and a subject gives none', () => {
  for (const [query, last] of [
    ['Nancy Pelosi', 'Pelosi'],
    ['nancy pelosi', 'pelosi'],
    ['Rep. Alexandria Ocasio-Cortez', 'Ocasio-Cortez'],
    ['Rep. Jeffries', 'Jeffries'],
    ['Senator Rand Paul', 'Paul'],
    ['Robert F. Kennedy, Jr.', 'Kennedy'],
    ['Robert O’Rourke', "O'Rourke"],
    ['Charles J. "Chuck" Fleischmann', 'Fleischmann'],
    ['Ben Ray Luján', 'Luján'],
    ['mark warner', 'warner'],
    ['Virginia Foxx', 'Foxx'],
    ['Ed Case', 'Case'],
    ['J. French Hill', 'Hill'],
  ] as const)
    assert.deepEqual(personIn(query), { last, unsure: false }, query);
  for (const [query, last] of [
    ['virginia foxx', 'foxx'],
    ['Justice Sotomayor', 'Sotomayor'],
    ['virginia schools', 'schools'],
  ] as const)
    assert.deepEqual(personIn(query), { last, unsure: true }, query);
  for (const query of [
    'climate change',
    'Student Loans',
    'traffic deaths',
    'pelosi',
    'judge',
    'secretary of state',
    'George 2024',
  ])
    assert.equal(personIn(query), undefined, query);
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
    lookouts('virginia bills', entries, subjects),
    [],
    'a table is about the last word, so nobody is meant',
  );
  assert.equal(lookouts('Rep. Jeffries', entries, subjects)[0]!.text, 'Jeffries');
  assert.equal(lookouts('virginia foxx', entries, subjects)[0]!.text, 'foxx');
  assert.match(lookoutSql(lookouts('Ben Luján', entries, subjects)[0]!), /strip_accents.*'lujan'/);
  assert.deepEqual(
    lookouts('solar storms', entries, subjects).map(({ entry }) => entry.id),
    ['c/bills'],
  );
});

test('part of a text is found with or without its accents', () => {
  assert.ok(textContains('Barragán', 'barragan'));
  assert.ok(textContains('Garcia', 'García'));
  assert.ok(!textContains('Garcia', 'Garza'));
});
