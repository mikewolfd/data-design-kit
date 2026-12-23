import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test, { after, before } from 'node:test';
import type { CatalogSnapshot, ReadRequest, ReadResult } from '../../src/domain/types';
import { createPlatformContainer } from '../../src/server/container';
import { fillsOf, gapsOf } from '../../src/lib/screens/gaps';
import type { CatalogServicePort } from '../../src/server/ports';

let server: ChildProcess;
let service: CatalogServicePort;
let snapshot: CatalogSnapshot;

before(async () => {
  server = spawn(process.env.DDK_TEST_PYTHON ?? resolve('../.venv/bin/python'), [
    resolve('tests/hard_rows.py'),
  ]);
  let problem = '';
  server.stderr!.on('data', (text) => (problem += text));
  const line = await new Promise<string>((done, stop) => {
    createInterface({ input: server.stdout! }).once('line', done);
    server.once('exit', () => stop(new Error(`The rows were not served. ${problem}`)));
  });
  service = createPlatformContainer({ env: JSON.parse(line) }).catalogService;
  snapshot = await service.snapshot('hard-rows');
});
after(() => server.stdin!.end());

async function read(alias: string, extra: Partial<ReadRequest> = {}): Promise<ReadResult> {
  const { catalog, identity } = snapshot;
  const version = catalog.versions!.find((row) => row.dataset === alias)!;
  return (await service.read({
    catalogId: 'hard-rows',
    catalogSha256: identity.catalogSha256,
    datasetId: catalog.datasets.find((row) => row.alias === alias)!.id,
    versionId: version.id,
    representationId: catalog.representations!.find((row) => row.version === version.id)!.id,
    limit: 100,
    ...extra,
  })) as ReadResult;
}

test('every table with invented rows says so in its title', () => {
  const titles = snapshot.catalog.versions!.map((version) =>
    snapshot.catalog.datasets.find((row) => row.alias === version.dataset)!,
  );
  const real = titles.filter((row) => !row.title!.startsWith('Made-up: ')).map((row) => row.alias);
  assert.deepEqual(real.sort(), ['birdstrikes', 'budget', 'earthquakes']);
});

test('real rows arrive as published', async () => {
  const [first] = (await read('budget')).rows;
  assert.equal(first!['Account name'], 'Supplemental Catastrophic Premium, Refunds, FSMI');
  assert.equal(first!['1990'], '-566,000');
  const { rows } = await read('earthquakes', { limit: 1 });
  assert.equal(rows[0]!.place, '4km W of Castaic, CA');
  assert.equal(rows[0]!.felt, null);
});

test('different kinds of blank stay different', async () => {
  const { rows } = await read('made-up-blanks', { limit: 6 });
  assert.deepEqual(
    rows.map((row) => row.note),
    [null, '', ' ', '\t', '\u200b', 'N/A'],
  );
  assert.deepEqual(
    rows.slice(0, 5).map((row) => row.tags),
    [null, [], [null], [''], ['a', null]],
  );
});

test('exact numbers and placeholder dates keep every digit', async () => {
  const [number] = (await read('made-up-odd-numbers', { limit: 1 })).rows;
  assert.deepEqual(number!['exact integer'], { $number: '9223372036854775807' });
  assert.deepEqual(number!['exact decimal'], {
    $number: '12345678901234567890.123456789012345678',
  });
  const { rows } = await read('made-up-odd-dates');
  /* Days from 1970 to December 31, 9999. */
  assert.deepEqual(rows[7]!.day, { type: 'date', days: { $number: '2932896' } });
});

test('an empty table is complete, and a missing or damaged file is not', async () => {
  const empty = await read('made-up-no-rows');
  assert.equal(empty.status, 'ok');
  assert.equal(empty.total, 0);
  assert.equal((await read('made-up-missing-file')).status, 'unknown');
  await assert.rejects(read('made-up-damaged-file'), { code: 'integrity_mismatch' });
});

test('a filter reaches the last of three million rows', async () => {
  const found = await read('made-up-many-rows', {
    filters: [{ column: 'status', op: 'eq', value: 'rare' }],
  } as Partial<ReadRequest>);
  assert.deepEqual(
    found.rows.map((row) => row.row_id),
    [{ $number: '40' }, { $number: '2999999' }],
  );
  assert.equal(found.total, 2);
});

test('gaps and fill counts a publisher records reach the page', () => {
  const { catalog } = snapshot;
  const dataset = catalog.datasets.find((row) => row.alias === 'made-up-blanks')!;
  const version = catalog.versions!.find((row) => row.dataset === dataset.alias)!;
  const { own, others } = gapsOf(snapshot, dataset, version);
  assert.deepEqual(
    own.map((gap) => [gap.period, gap.matters]),
    [
      ['2025', true],
      ['2024', false],
      ['Before 2024', false],
    ],
  );
  assert.equal(others.length, 1);
  assert.deepEqual(
    fillsOf(snapshot, [], version)!.some.map((fill) => [fill.name, fill.words]),
    [
      ['never filled in', 'None'],
      ['mostly missing amount', '10%'],
      ['answer', '66.7%'],
      ['note', '83.3%'],
    ],
  );
});
