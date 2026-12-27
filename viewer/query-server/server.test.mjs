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
      {'a': range} AS inside, [{'party': 'R', 'yea-total': range}] AS totals,
      [{'phone': 'hidden'}] AS people, 'hidden' AS secret FROM range(30)`,
  );
  await write('other.parquet', "SELECT 'not for you' AS word");
  if (!server.listening) await once(server, 'listening');
  query = `http://127.0.0.1:${server.address().port}`;
  const columns = ['id', 'donor', 'big', 'amount', 'day', 'pairs', 'inside'];
  /* The catalog shows every part of the totals, and hides a part of the people. */
  const inside = { totals: ['[true]', '[true,"party"]', '[true,"yea-total"]'], people: ['[true]'] };
  tables = [{ name: 'gifts', urls: [join(folder, 'gifts.parquet')], columns, inside }];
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
      totals: [{ party: 'R', 'yea-total': 0 }],
    },
  ]);
});

test('a list of groups can be read, unless the catalog hides a part of it', async () => {
  const { rows } = await ask(
    'SELECT id, item."yea-total" AS yea FROM gifts, unnest(totals) AS t(item) ORDER BY id DESC LIMIT 1',
  );
  assert.deepEqual(rows, [{ id: 29, yea: 29 }]);
  assert.match((await ask('SELECT people FROM gifts')).says, /“people” is left out of SQL/);
  assert.match((await ask('SELECT totals.party FROM gifts')).says, /unnest\(my_column\)/);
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

test('a table is read by its name, because its file can hold columns the catalog hides', async () => {
  const file = `${folder}/gifts.parquet`;
  for (const sql of [
    `SELECT secret FROM read_parquet('${file}')`,
    `SELECT secret FROM read_parquet('${folder}/gifts' || '.parquet')`,
    `SELECT secret FROM system.main."Parquet_Scan"(['${file}'])`,
    `SELECT secret FROM read_parquet/* a note */('${file}')`,
    `SELECT * FROM parquet_metadata('${file}')`,
    `SELECT secret FROM '${file}'`,
    `SELECT secret FROM "${file}"`,
    `SELECT secret FROM gifts, '${file}'`,
    `SELECT secret FROM '${folder}/./gifts.parquet'`,
    `FROM (SUMMARIZE '${file}')`,
    'SELECT secret FROM "https://publisher.example/gifts".parquet',
  ]) {
    const said = await ask(sql);
    assert.equal(said.problem, 'sql', `${sql}: ${JSON.stringify(said)}`);
    assert.match(said.says, /^Permission Error: .*by its name/, sql);
  }
  /* Other addresses are ordinary values. */
  const fine = "SELECT count(*) AS n FROM gifts WHERE donor <> 'https://publisher.example/a'";
  assert.deepEqual((await ask(fine)).rows, [{ n: 30 }]);
});

test('the engine’s own settings, secrets and lists can’t be read', async () => {
  for (const sql of [
    'SELECT * FROM duckdb_settings()',
    'SELECT * FROM "duckdb_settings"()',
    'SELECT * FROM system.main.DuckDB_Settings()',
    'SELECT * FROM duckdb_secrets()',
    "SELECT current_setting('threads') FROM gifts",
    "SELECT current_setting/* a note */('threads')",
    "SELECT 'threads'.current_setting()",
    "SELECT current_setting\u200b('threads')",
    'SELECT * FROM pg_settings',
    'SELECT * FROM information_schema.tables',
    "SELECT * FROM 'sqlite_master'",
    "SELECT * FROM query('SELECT * FROM duckdb_' || 'settings()')",
    "SELECT * FROM query_table('gifts')",
    'SHOW threads',
    'SELECT * FROM (SHOW threads)',
    'SELECT 1 UNION ALL SHOW threads',
    'SELECT * FROM (/* a note */ show threads)',
    'SELECT * FROM (-- a note\nshow threads)',
    'SELECT * FROM enable_logging()',
    'SELECT * FROM (SUMMARIZE SHOW threads)',
    'SELECT * FROM (DESCRIBE SHOW threads)',
    'SELECT current_query()',
  ]) {
    const said = await ask(sql);
    assert.equal(said.problem, 'sql', `${sql}: ${JSON.stringify(said)}`);
    assert.match(said.says, /^Permission Error: .*own settings/, sql);
  }
  /* Ordinary words, and functions about values, still work. */
  const fine = `WITH shown AS (SELECT donor AS query, 'pg. 4' AS checkpoint FROM gifts)
    SELECT query, checkpoint, pg_typeof(query) AS kind FROM shown LIMIT 1`;
  assert.deepEqual((await ask(fine)).rows, [
    { query: 'donor 0', checkpoint: 'pg. 4', kind: 'varchar' },
  ]);
});

/** An engine update can bring new ones. Each has to be refused, or listed here as harmless. */
test('every function of the engine that can stand for a table is refused or known', async () => {
  const connection = await (await DuckDBInstance.create()).connect();
  const names = (
    await connection.runAndReadAll(`SELECT DISTINCT function_name FROM duckdb_functions()
      WHERE function_type IN ('table', 'table_macro') UNION
      SELECT DISTINCT view_name FROM duckdb_views() WHERE internal AND schema_name = 'main'`)
  )
    .getRowsJS()
    .flat();
  const values =
    /^(generate_series|range|repeat|repeat_row|unnest|json_each|json_tree|histogram(_values)?|icu_calendar_names|pg_timezone_names|sql_tokenize|summary|test_all_types|test_vector_types|seq_scan|arrow_scan(_dumb)?)$/;
  /* This lists files, and the lock refuses every file but the question's own. */
  const files = /^glob$/;
  for (const name of names) {
    if (values.test(name) || files.test(name)) continue;
    assert.match(
      String((await ask(`SELECT * FROM ${name}()`)).says),
      /own settings|by its name/,
      name,
    );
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
