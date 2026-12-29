import assert from 'node:assert/strict';
import test from 'node:test';
import {
  easyValues,
  rawText,
  roundedNumber,
  roundsNumbers,
  withCommas,
} from '../../src/lib/screens/easy';
import { endWords } from '../../src/lib/screens/ask';
import { isHash, shortHash } from '../../src/lib/screens/hashes';
import {
  csvOf,
  filtersOf,
  frontOf,
  groupIn,
  nameColumn,
  openingColumns,
  withoutHashes,
  type Row,
} from '../../src/lib/screens/rows';

const n = (value: number | string) => ({ $number: String(value) });
const sha = (at: number) => `${at}a`.padStart(8, '0').repeat(8);
const column = (name: string) => ({ name, label: name, type: '' });
const rowsOf = (name: string, values: unknown[]) =>
  values.map((value) => ({ [name]: value })) as unknown as Row[];
const said = (name: string, values: unknown[]) =>
  values.map((value) => easyValues(rowsOf(name, values), name)(value).text);

test('a number is rounded to two decimals, and a small one never becomes zero', () => {
  for (const [exact, text] of [
    ['12.345678', '12.35'],
    ['142.85714285714286', '142.86'],
    ['12345678901234567890.123456', '1.23e19'],
    ['123456789012.98765', '123456789012.99'],
    ['1.10', '1.10'],
    ['5.000000', '5'],
    ['42', '42'],
    ['-0.5678', '-0.57'],
    ['0.0499', '0.0499'],
    ['0.00123456', '0.00123'],
    ['0.99996', '0.99996'],
    ['-0.99996', '-0.99996'],
    ['1.2345e-9', '1.23e-9'],
    ['5e-324', '5e-324'],
    ['0.000', '0'],
    ['1.5e3', '1500'],
  ] as const)
    assert.equal(roundedNumber(exact), text, exact);
});

test('rounding keeps apart the values a reader would compare', () => {
  assert.deepEqual(said('share', [n('0.9512'), n('0.9534')]), ['0.951', '0.953']);
  assert.deepEqual(said('latitude', [n('38.88948400000003')]), ['38.88948']);
  for (const name of ['cfr_section', 'paragraph', 'version', 'agencyCode'])
    assert.deepEqual(said(name, [n('1910.1200')]), ['1910.1200'], name);
  assert.deepEqual(said('citation', ['1910.1200', '10.12345/abc']), ['1910.1200', '10.12345/abc']);
  /* Two copies of one amount, one with a rounding error, still get two decimals. */
  assert.deepEqual(said('amount', [n('0.30000000000000004'), n('0.3')]), ['0.3', '0.3']);
  const say = easyValues(rowsOf('cost', [n('2.3456')]), 'cost');
  assert.deepEqual(say(n('2.3456')), { text: '2.35', exact: '2.3456' });
});

test('large amounts have commas, and numbers that name something never do', () => {
  assert.equal(withCommas('12970296347.00'), '12,970,296,347.00');
  assert.equal(withCommas('-104546'), '-104,546');
  assert.equal(withCommas('10000'), '10,000');
  for (const kept of ['9999', '2024', '1.23e19', '0.000012345', 'ACF-20070125'])
    assert.equal(withCommas(kept), kept);
  assert.deepEqual(said('total_spending_usd', [n('20774929225'), n('10454.6')]), [
    '20,774,929,225',
    '10,454.6',
  ]);
  /* The name doesn't say what these are, so their lengths do. */
  assert.deepEqual(said('reach', ['12', '345', '67890', '1234567', '8'].map(n)), [
    '12',
    '345',
    '67,890',
    '1,234,567',
    '8',
  ]);
  const providers = ['1003000126', '1003000134', '1003000142', '1003000423', '1003000480'];
  assert.deepEqual(said('npi', providers.map(n)), providers);
  for (const name of ['zip', 'cik', 'docket_number', 'district_id', 'year'])
    assert.deepEqual(said(name, [n('78704'), n('1234567')]), ['78704', '1234567'], name);
  /* Commas leave no digit out, so nothing is called rounded. */
  const paid = rowsOf('paid', [n('1234567')]);
  assert.deepEqual(easyValues(paid, 'paid')(n('1234567')), { text: '1,234,567' });
  assert.equal(roundsNumbers(paid, paid, ['paid']), false);
});

test('the highest value names its row, unless rows that tie have different names', () => {
  const end = { column: 'spending', way: 'highest' };
  const row = (drug: string | null, spending: string) => ({ drug, spending: n(spending) });
  const says = (...rows: object[]) => endWords(rows as unknown as Row[], end, { name: 'drug' });
  assert.equal(
    says(row('Eliquis', '20774929225'), row('Ozempic', '9')),
    'Eliquis has the highest, 20,774,929,225',
  );
  assert.equal(says(row('Eliquis', '12'), row('Eliquis', '12')), 'Eliquis has the highest, 12');
  assert.equal(says(row('Eliquis', '12'), row('Ozempic', '12')), 'The highest is 12');
  assert.equal(says(row(null, '12')), 'The highest is 12');
  assert.equal(says(row(sha(12), '12')), 'The highest is 12');
});

test('long made codes are told from the numbers people quote', () => {
  for (const code of [
    sha(12),
    `sha256:${sha(3)}`,
    `urn:spicy:agency:${sha(4)}`,
    '123e4567-e89b-12d3-a456-426614174000',
    '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    'n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=',
  ])
    assert.ok(isHash(code), code);
  for (const name of [
    'EPA-HQ-OAR-2021-0317-0001',
    '0000950123-24-012345',
    '4052020201234567890',
    'hr-6504-119',
    '1:21-cv-02130',
    'HSIF00',
    'accededefacedbeadeddefaced',
    '5493001KJTIIGC8Y1R12',
    `https://example.gov/${sha(5)}`,
    'Supplemental Catastrophic Premium',
    'IMPLEMENTATIONSOFTHEPROGRAM',
    12,
  ])
    assert.ok(!isHash(name), String(name));
  assert.equal(shortHash(`sha256:${sha(3)}`), 'sha256:0000003a…');
});

const rows = Array.from({ length: 12 }, (_, at) => ({
  record_id: sha(at),
  docket: `EPA-HQ-OAR-2021-${1000 + at}-00000000001234`,
  parents: [sha(at + 1), sha(at + 2)],
  office: JSON.stringify({ name: `Office ${at}`, notes: 'long '.repeat(100) }),
  cost: n(at / 7),
})) as unknown as Row[];
const columns = ['record_id', 'docket', 'parents', 'office', 'cost'].map(column);

test('columns of long codes are left out, named, and kept when asked for or when nothing else is there', () => {
  const names = (list: { name: string }[]) => list.map((item) => item.name);
  assert.deepEqual(names(withoutHashes(rows, columns).hidden), ['record_id', 'parents']);
  assert.deepEqual(names(withoutHashes(rows, columns, ['record_id']).hidden), ['parents']);
  assert.deepEqual(names(withoutHashes(rows, columns.slice(0, 1)).shown), ['record_id']);
  assert.ok(!openingColumns(rows, columns).includes('record_id'));
  assert.equal(nameColumn(rows, columns)?.name, 'docket');
  const front = frontOf(rows, columns, 'whole');
  assert.deepEqual(front.codes, ['record_id', 'parents']);
  assert.ok(!('record_id' in front.rows[0]!));
  const kept = frontOf(rows, columns, 'whole', undefined, false, undefined, {
    show: ['record_id'],
    carry: [],
  });
  assert.ok(names(kept.columns).includes('record_id'));
  /* A chart by kind never counts codes. */
  const same = rows.map((row, at) => ({ ...row, batch: sha(at % 3) })) as Row[];
  assert.ok(
    !filtersOf(same, [...columns, column('batch')]).some((item) => item.column.name === 'batch'),
  );
});

test('JSON reads as words on the front, also when it is kept as text and is long', () => {
  assert.deepEqual(
    said('office', [
      '{"name":"Region 1","rate":0.123456,"address":{"city":"Boston","state":"MA"},"closed":null}',
      '[{"name":"Ann"},{"name":"Bo"}]',
      '["a","b"]',
      '[{"x":1}]',
      '[1]',
      '[REDACTED]',
      '{broken}',
      '{}',
      '[]',
    ]),
    [
      'Name: Region 1; Rate: 0.12; Address: 2 values',
      '2 items: Ann, Bo',
      'a, b',
      '1 item',
      '[1]',
      '[REDACTED]',
      '{broken}',
      'Empty group',
      'Empty list',
    ],
  );
  const front = frontOf(rows, columns, 'whole');
  assert.match(
    String((front.rows[3] as Record<string, unknown>).office),
    /^Name: Office 3; Notes: /,
  );
  assert.deepEqual(
    groupIn('{"id":12345678901234567890}'),
    Object.assign(Object.create(null), { id: n('12345678901234567890') }),
  );
});

test('the Rows page and downloads keep every value as published', () => {
  assert.equal(rawText(n('142.85714285714286')), '142.85714285714286');
  assert.equal(rawText(sha(1)), sha(1));
  assert.equal(rawText('{"a": 1.23456}'), '{"a": 1.23456}');
  assert.match(rawText([{ a: n('1.23456') }]), /1\.23456/);
  const text = csvOf(rows, columns);
  assert.ok(text.includes(sha(11)) && text.includes(String(11 / 7)));
});

test('a page says its numbers are rounded only when one on show lost digits', () => {
  const rows = [
    { paid: 1.5, code: 'a'.repeat(64) },
    { paid: 2.123456, code: 'b'.repeat(64) },
  ];
  assert.equal(roundsNumbers(rows, rows, ['paid', 'code']), true);
  assert.equal(roundsNumbers(rows, rows.slice(0, 1), ['paid', 'code']), false);
  assert.equal(roundsNumbers(rows, rows, ['code']), false);
});
