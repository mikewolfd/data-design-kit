import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { after, before } from 'node:test';
import duck from '@duckdb/duckdb-wasm/blocking';
import type { CatalogSnapshot } from '../../src/domain/types';
import { answerSql, inner, lockSql, tableSql, valueFrom } from '../../src/lib/engine/sql';
import { filledSql, type Blank } from '../../src/lib/screens/ask';
import { filesOf } from '../../src/lib/screens/open-files';
import { openTables } from '../../src/server/open-tables';

const require = createRequire(import.meta.url);
let conn: ReturnType<Awaited<ReturnType<typeof duck.createDuckDB>>['connect']>;
before(async () => {
  const db = await duck.createDuckDB(
    {
      base: {
        mainWorker: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-base.worker.cjs'),
        mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-base.wasm'),
      },
    },
    new duck.VoidLogger(),
    duck.NODE_RUNTIME,
  );
  await db.instantiate();
  conn = db.connect();
  conn.query('CREATE TABLE rows AS SELECT i AS n FROM range(250) t(i)');
});
after(() => conn?.close());

/** What the page does, with a table that is already there in place of a file. */
function ask(sql: string, limit = 100) {
  const columns = conn
    .prepare(`DESCRIBE SELECT * FROM ${inner(sql)}`)
    .query()
    .toArray()
    .map((row) => ({ name: String(row.column_name), type: String(row.column_type) }));
  const result = conn.prepare(answerSql(sql, columns, limit)).query();
  return {
    names: columns.map(({ name }) => name),
    rows: result.numRows,
    first: columns.map(({ type }, at) => valueFrom(result.getChildAt(at)?.get(0), type)),
  };
}

test('an answer keeps its order, and one row more says there are others', () => {
  const found = ask('SELECT n FROM rows ORDER BY n DESC;');
  assert.equal(found.rows, 101);
  assert.deepEqual(found.first, [249]);
  assert.equal(ask('SELECT n FROM rows WHERE n < 3 -- a note').rows, 3);
});

test('numbers keep every digit, and dates are written the standard way', () => {
  const found =
    ask(`SELECT 9007199254740993::BIGINT AS big, 3::BIGINT AS small, 1000.500000::DECIMAL(38,6) AS money,
    DATE '2025-01-02' AS day, TIMESTAMPTZ '2025-01-02 03:04:05+00' AS moment, 'NaN'::DOUBLE AS lost, NULL AS none,
    [1::BIGINT, 2] AS list, {'a': 1, 'b': 'x'} AS one, {'cost': 1.50::DECIMAL(9,2)} AS priced`);
  assert.deepEqual(found.first, [
    { $number: '9007199254740993' },
    3,
    1000.5,
    '2025-01-02',
    '2025-01-02T03:04:05Z',
    { type: 'float', value: 'NaN' },
    null,
    [1, 2],
    { a: 1, b: 'x' },
    "{'cost': 1.50}",
  ]);
});

test('two columns of one name are both kept', () => {
  assert.deepEqual(ask('SELECT 1 AS a, 2 AS a').names, ['a', 'a_1']);
});

test('only a question runs, never a command or a second statement', () => {
  for (const sql of [
    'DROP TABLE rows',
    'SELECT 1; DROP TABLE rows',
    'SELECT 1) t; DROP TABLE rows; SELECT * FROM (SELECT 1',
    'CREATE TABLE more AS SELECT 1',
  ])
    assert.throws(() => ask(sql), /Parser Error|multiple statements/i, sql);
  assert.equal(ask('SELECT count(*) FROM rows').first[0], 250);
});

test('a table holds only the columns the catalog shows', () => {
  const table = { name: 'money', urls: ["https://a.example/it's.parquet"], columns: ['a', 'gone'] };
  assert.equal(
    tableSql(table, ['a', 'secret']),
    `CREATE VIEW "money" AS SELECT "a" FROM read_parquet(['https://a.example/it''s.parquet'])`,
  );
  assert.throws(() => tableSql(table, ['secret']), /No column of money/);
});

test('once it is locked, SQL can’t reach another address or undo the lock', async () => {
  const db = await duck.createDuckDB(
    {
      base: {
        mainWorker: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-base.worker.cjs'),
        mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-base.wasm'),
      },
    },
    new duck.VoidLogger(),
    duck.NODE_RUNTIME,
  );
  await db.instantiate();
  const own = db.connect();
  for (const step of lockSql([{ name: 'a', urls: ['https://a.example/a.parquet'] }]))
    own.query(step);
  assert.throws(() => own.query("SELECT * FROM read_csv('https://b.example/b.csv')"), /Permission/);
  assert.throws(() => own.query('SET enable_external_access = true'), /locked|Cannot/);
  own.close();
});

test('a choice left empty is NULL when the question runs and keeps its place when copied', () => {
  const blanks: Blank[] = [
    { name: 'state', label: 'State', type: 'string', start: '', required: false },
  ];
  const sql = "SELECT '$state' WHERE $state IS NULL OR s = $state";
  assert.equal(filledSql(sql, blanks, { state: '' }), sql);
  assert.equal(
    filledSql(sql, blanks, { state: '' }, 'null'),
    "SELECT '$state' WHERE NULL IS NULL OR s = NULL",
  );
  assert.equal(
    filledSql(sql, blanks, { state: "O'Hare" }, 'null'),
    "SELECT '$state' WHERE 'O''Hare' IS NULL OR s = 'O''Hare'",
  );
});

const file = (more: object = {}) => ({
  id: 'file',
  version: 'v1',
  kind: 'table',
  availability: 'available',
  location: 'https://a.example/a.parquet',
  byteSize: 10,
  ...more,
});
function catalogOf(representation: object, more: object = {}): CatalogSnapshot {
  return {
    audience: 'public',
    definitions: {
      money: {
        properties: [
          { name: 'paid', logicalType: 'number' },
          { name: 'who', logicalType: 'object', properties: [{ name: 'phone' }] },
        ],
      },
    },
    catalog: {
      datasets: [{ id: 'urn:money', alias: 'money', ...more }],
      versions: [{ id: 'v1', dataset: 'urn:money' }],
      representations: [representation],
      extensions: {
        'urn:ddk:catalog:assembly': {
          disclosedDefinitionPaths: { money: [[{ field: 'paid' }], [{ field: 'who' }]] },
        },
      },
    },
  } as unknown as CatalogSnapshot;
}
const binding = { money: { datasetId: 'urn:money', versionId: 'v1', representationId: 'file' } };

test('a browser is sent only files it can open, all of them or none', () => {
  assert.deepEqual(filesOf(catalogOf(file()), 'file')?.urls, ['https://a.example/a.parquet']);
  const parts = (paths: string[]) =>
    filesOf(catalogOf(file({ members: paths.map((path) => ({ path, byteSize: 4 })) })), 'file');
  assert.equal(parts(['https://a.example/1.parquet', 'https://a.example/2.parquet'])?.bytes, 8);
  assert.equal(parts(['https://a.example/1.parquet', 'data/2.parquet']), undefined);
  for (const closed of [
    { location: 'data/a.parquet' },
    { location: 'http://a.example/a.parquet' },
    { location: 'https://a.example/a.csv' },
    { availability: 'unavailable' },
  ])
    assert.equal(filesOf(catalogOf(file(closed)), 'file'), undefined, JSON.stringify(closed));
});

test('a column with hidden parts is left out, and a mismatched file is refused', () => {
  assert.deepEqual(openTables(catalogOf(file()), binding), [
    { name: 'money', urls: ['https://a.example/a.parquet'], columns: ['paid'], bytes: 10 },
  ]);
  assert.throws(() => openTables(catalogOf(file({ version: 'v2' })), binding));
  assert.throws(() => openTables(catalogOf(file(), { id: 'urn:other' }), binding));
  assert.throws(() => openTables(catalogOf(file(), { disclosure: 'withheld' }), binding));
  assert.throws(() => openTables(catalogOf(file()), { 'a b': binding.money }));
  assert.throws(() => openTables(catalogOf(file()), {}));
});
