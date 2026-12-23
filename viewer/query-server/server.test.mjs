/** Runs the built server on made-up files. Local files stand in for a publisher's, so no network is needed. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DuckDBInstance } from '@duckdb/node-api';

process.env.PORT = '0';
const { server } = await import('./dist/server.js');
let folder;
let tables;
let query;

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ddk-query-'));
  const connection = await (await DuckDBInstance.create()).connect();
  const write = (name, sql) => connection.run(`COPY (${sql}) TO '${join(folder, name)}'`);
  await write(
    'gifts.parquet',
    `SELECT range AS id, 'donor ' || range % 3 AS donor, 9007199254740993 + range AS big,
      (range / 10)::DECIMAL(9, 2) AS amount, DATE '2026-01-02' AS day, [[1, 2]] AS pairs,
      {'a': range} AS inside, 'hidden' AS secret FROM range(30)`,
  );
  await write('other.parquet', "SELECT 'not for you' AS word");
  if (!server.listening) await once(server, 'listening');
  query = `http://127.0.0.1:${server.address().port}`;
  const columns = ['id', 'donor', 'big', 'amount', 'day', 'pairs', 'inside'];
  tables = [{ name: 'gifts', urls: [join(folder, 'gifts.parquet')], columns }];
});
after(async () => {
  server.close();
  server.closeAllConnections();
  await rm(folder, { recursive: true });
});

const ask = async (sql, more = {}) => {
  const body = JSON.stringify({ tables, sql, limit: 10, ...more });
  const response = await fetch(query, { method: 'POST', body });
  return { status: response.status, ...(await response.json()) };
};

test('it counts rows by group', async () => {
  assert.deepEqual(
    await ask('SELECT donor, count(*) AS n FROM gifts GROUP BY donor ORDER BY donor'),
    {
      status: 200,
      columns: ['donor', 'n'],
      rows: ['donor 0', 'donor 1', 'donor 2'].map((donor) => ({ donor, n: 10 })),
      more: false,
    },
  );
});

test('values keep every digit, and it says when there are more rows', async () => {
  const { rows, more } = await ask('SELECT * FROM gifts ORDER BY id', { limit: 1 });
  assert.equal(more, true);
  assert.deepEqual(rows, [
    {
      id: 0,
      donor: 'donor 0',
      big: { $number: '9007199254740993' },
      amount: 0,
      day: '2026-01-02',
      pairs: [[1, 2]],
      inside: { a: 0 },
    },
  ]);
});

test('only the named files and shown columns can be read, and nothing can be changed', async () => {
  for (const sql of [
    'SELECT secret FROM gifts',
    `SELECT * FROM '${folder}/other.parquet'`,
    "SELECT * FROM read_text('/etc/hostname')",
    "SELECT * FROM glob('/*')",
    'SELECT 1; SELECT 2',
    'SELECT 1); SET threads = 9; SELECT (1',
    `COPY gifts TO '${folder}/copy.csv'`,
    `ATTACH '${folder}/new.db'`,
    'SET lock_configuration = false',
    'INSTALL spatial',
    'DROP VIEW gifts',
  ]) {
    const said = await ask(sql);
    assert.equal(said.problem, 'sql', `${sql}: ${JSON.stringify(said)}`);
    assert.equal(said.status, 400);
  }
});

test('a question that takes too much is stopped, and the next one is answered', async () => {
  const large = await ask("SELECT list(range || repeat('x', 500)) FROM range(20000000)");
  assert.match(String(large.problem), /^(memory|sql|time)$/);
  assert.equal((await ask("SELECT repeat('x', 2000000) AS x FROM gifts")).problem, 'size');
  assert.equal((await ask('SELECT 1 AS one')).rows[0].one, 1);
});

test('a slow question ends in time, and too many at once are turned away', async () => {
  const slow =
    'SELECT count(*) FROM range(10000000) a, range(10000000) b WHERE a.range + b.range = 3.5';
  const started = Date.now();
  const all = await Promise.all(Array.from({ length: 7 }, () => ask(slow)));
  assert.ok(Date.now() - started < 30_000);
  assert.deepEqual(all.map(({ problem }) => problem).sort(), [...Array(6).fill('busy'), 'time']);
});

test('what is not a question is refused', async () => {
  assert.equal((await fetch(query, { method: 'POST', body: 'no' })).status, 400);
  assert.equal((await ask('SELECT 1', { limit: 1000 })).status, 400);
  assert.equal((await fetch(query)).status, 200);
});
