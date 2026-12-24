import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { after, before } from 'node:test';
import duck from '@duckdb/duckdb-wasm/blocking';
import type { CatalogSnapshot } from '../../src/domain/types';
import {
  answerSql,
  hintFor,
  inner,
  lockSql,
  partsOf,
  rowsSql,
  sheetName,
  sheetSql,
  sheetValue,
  tableSql,
  valueFrom,
} from '../../src/lib/engine/sql';
import { filledSql, type Blank } from '../../src/lib/screens/ask';
import { csvLine } from '../../src/lib/screens/rows';
import { filesOf } from '../../src/lib/screens/open-files';
import { openTables } from '../../src/server/open-tables';

const plain = (...names: string[]) => names.map((name) => ({ name, type: 'VARCHAR' }));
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

/** The lines of a spreadsheet, made the way the page makes them. */
async function sheet(sql: string, limit = 1000) {
  const columns = conn
    .query(`DESCRIBE SELECT * FROM ${inner(sql)}`)
    .toArray()
    .map((row) => ({ name: String(row.column_name), type: String(row.column_type) }));
  const lines = [csvLine(columns.map(sheetName))];
  for (const batch of await conn.send(sheetSql(sql, columns, limit), true))
    for (let at = 0; at < batch.numRows; at += 1)
      lines.push(
        csvLine(columns.map(({ type }, to) => sheetValue(batch.getChildAt(to)?.get(at), type))),
      );
  return lines;
}

test('a spreadsheet has dates, times and numbers it can read, and every digit', async () => {
  const [head, line] =
    await sheet(`SELECT DATE '2010-07-02' AS day, TIMESTAMP '2025-01-02 03:04:05' AS at,
    TIMESTAMPTZ '2025-01-02 03:04:05.5+00' AS moment, 9007199254740993::BIGINT AS big, 0.1::FLOAT AS small,
    1.50::DECIMAL(9,2) AS cost, true AS yes, NULL AS none, 'a, "b"' AS said, [1, 2] AS list, {'a': 'x'} AS one`);
  assert.equal(head, 'day,at,moment (UTC),big,small,cost,yes,none,said,list,one');
  assert.equal(
    line,
    '2010-07-02,2025-01-02 03:04:05,2025-01-02 03:04:05.5,9007199254740993,0.1,1.50,true,,' +
      '"a, ""b""","[1,2]","{""a"":""x""}"',
  );
});

test('a spreadsheet has one line for each row, in order, and one more says there are others', async () => {
  const lines = await sheet('SELECT i AS n FROM range(300000) t(i)', 1_000_000);
  assert.equal(lines.length, 300_001);
  assert.ok(lines.every((line, at) => at === 0 || line === String(at - 1)));
  assert.equal((await sheet('SELECT i AS n FROM range(300000) t(i)', 5000)).length, 5002);
});

test('a spreadsheet that fails on the way fails, and is never a short one', async () => {
  await assert.rejects(
    sheet(
      `SELECT CASE WHEN i = 250000 THEN error('lost') ELSE i END AS n FROM range(300000) t(i)`,
      1_000_000,
    ),
    /lost/,
  );
});

test('a filter on a whole table is asked for exactly, whatever it holds', () => {
  const at = (column: string, value: Parameters<typeof rowsSql>[1][number]['value']) =>
    rowsSql('rows', [{ column, value }]);
  assert.equal(rowsSql('rows', []), 'SELECT * FROM "rows"');
  assert.equal(at('who "x"', "O'Hare"), `SELECT * FROM "rows" WHERE "who ""x""" = 'O''Hare'`);
  assert.throws(() => at('n', { $number: '1 OR true' }));
  assert.throws(() => at('n', ['a']));
  assert.equal(ask(at('n', { $number: '12' })).rows, 1);
  /* Part of a value is found whatever its capital letters, and its signs stand for themselves. */
  const part = (value: string) =>
    ask(
      `SELECT * FROM (${rowsSql('t', [{ column: 'who', value, part: true }]).replace('"t"', "(VALUES ('Moreno (R-OH)'), ('O''Hare'), (NULL)) t(who)")})`,
    ).rows;
  assert.deepEqual(["o'h", 'MORENO', '(r-', '%', 'x'].map(part), [1, 1, 1, 0, 0]);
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
    tableSql(table, plain('a', 'secret')),
    `CREATE VIEW "money" AS SELECT "a" FROM read_parquet(['https://a.example/it''s.parquet'])`,
  );
  assert.throws(() => tableSql(table, plain('secret')), /No column of money/);
});

const votes =
  'STRUCT(party VARCHAR, "yea-total" BIGINT, paid DECIMAL(9,2), "odd ""name""" STRUCT(a TIMESTAMP WITH TIME ZONE)[])[]';
const parts = [
  [true],
  [true, 'party'],
  [true, 'yea-total'],
  [true, 'paid'],
  [true, 'odd "name"'],
  [true, 'odd "name"', true],
  [true, 'odd "name"', true, 'a'],
].map((part) => JSON.stringify(part));

test('a list or group is read when the catalog shows every part the file has', () => {
  assert.deepEqual(partsOf(votes), parts);
  assert.deepEqual(partsOf('VARCHAR'), []);
  assert.deepEqual(partsOf('INTEGER[2][]'), ['[true]', '[true,true]']);
  for (const odd of ['MAP(VARCHAR, INTEGER)', 'STRUCT(a MAP(VARCHAR, INTEGER))', 'STRUCT(a', ''])
    assert.equal(partsOf(odd), undefined, odd);
  const open = (inside: string[], type = votes) =>
    tableSql(
      {
        name: 'v',
        urls: ['https://a.example/v.parquet'],
        columns: ['id'],
        inside: { totals: inside },
      },
      [
        { name: 'id', type: 'BIGINT' },
        { name: 'totals', type },
      ],
    ).includes('"totals"');
  assert.equal(open(parts), true);
  assert.equal(open(parts.slice(0, -1)), false, 'a part is hidden, or only the file has it');
  assert.equal(open(parts, 'VARCHAR'), false, 'JSON in text can’t be checked');
  assert.equal(open([], 'MAP(VARCHAR, INTEGER)'), false);
  /* The same for a part: the catalog calls it a group, and the file keeps it as text. */
  const who = ['[true]', '[true,"who"]', '[true,"who","name"]'];
  assert.equal(open(who, 'STRUCT(who VARCHAR)[]'), false);
  assert.equal(open(who, 'STRUCT(who STRUCT("name" VARCHAR))[]'), true);
  assert.equal(open(['[true]', '[true,"name"]'], 'VARCHAR[]'), false);
});

test('an error about a list says how to read one, or why it isn’t there', () => {
  const said = (sql: string) => {
    try {
      ask(sql);
    } catch (error) {
      return hintFor(String(error), [{ name: 'v', urls: [], inside: { gone: [] } }]);
    }
    return assert.fail(sql);
  };
  const from = "FROM (SELECT [{'yea-total': 1}] AS totals)";
  assert.match(said(`SELECT totals.party ${from}`), /unnest/);
  assert.match(said(`SELECT totals[1].yea-total ${from}`), /double quotes/);
  assert.match(said(`SELECT 1 ${from} WHERE totals LIKE '%x%'`), /unnest/);
  assert.match(said(`SELECT gone ${from}`), /“gone” is left out/);
  assert.equal(said(`SELECT nothing ${from}`), '');
  assert.deepEqual(ask(`SELECT item."yea-total" ${from}, unnest(totals) AS t(item)`).first, [1]);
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

test('the engine’s own settings, secrets and lists can’t be read', () => {
  for (const sql of [
    'SELECT * FROM duckdb_settings()',
    'SELECT * FROM "duckdb_settings"()',
    'SELECT * FROM system.main.DuckDB_Settings()',
    'SELECT * FROM duckdb_secrets()',
    "SELECT current_setting('threads') FROM rows",
    "SELECT current_setting/* a note */('threads')",
    "SELECT 'threads'.current_setting()",
    "SELECT current_setting\u200b('threads')",
    'SELECT * FROM pg_settings',
    'SELECT * FROM information_schema.tables',
    "SELECT * FROM 'sqlite_master'",
    "SELECT * FROM query('SELECT * FROM duckdb_' || 'settings()')",
    "SELECT * FROM query_table('rows')",
    'SHOW threads',
    'SELECT * FROM (SHOW threads)',
    'SELECT 1 UNION ALL SHOW threads',
    'SELECT * FROM (/* a note */ show threads)',
    'SELECT * FROM (-- a note\nshow threads)',
    'SELECT * FROM enable_logging()',
  ])
    assert.throws(() => ask(sql), /^Error: Permission Error: .*own settings/, sql);
  assert.throws(() => sheetSql('SHOW threads', [], 10), /Take out “SHOW”/);
  assert.deepEqual(
    ask("WITH shown AS (SELECT n AS query, 'pg. 4' AS checkpoint FROM rows) SELECT * FROM shown")
      .first,
    [0, 'pg. 4'],
  );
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
    {
      name: 'money',
      urls: ['https://a.example/a.parquet'],
      columns: ['paid'],
      inside: { who: [] },
      bytes: 10,
    },
  ]);
  /* A group inside a list, with every part of it hidden, is left off the list of parts. */
  const nested = catalogOf(file());
  const phone = { name: 'phone', logicalType: 'string' };
  nested.definitions!.money!.properties = [
    {
      name: 'who',
      logicalType: 'array',
      items: {
        name: 'item',
        logicalType: 'object',
        properties: [
          { name: 'home', logicalType: 'object', properties: [phone] },
          { name: 'work', logicalType: 'object', properties: [phone] },
          { name: 'nick', logicalType: 'string' },
        ],
      },
    },
  ];
  const part = (...names: string[]) => [
    { field: 'who' },
    { each: true },
    ...names.map((field) => ({ field })),
  ];
  (nested.catalog.extensions as any)['urn:ddk:catalog:assembly'].disclosedDefinitionPaths.money = [
    [{ field: 'who' }],
    part(),
    part('home'),
    part('work'),
    part('work', 'phone'),
    part('nick'),
  ];
  assert.deepEqual(openTables(nested, binding)[0]!.inside, {
    who: ['[true]', '[true,"work"]', '[true,"work","phone"]', '[true,"nick"]'],
  });
  assert.throws(() => openTables(catalogOf(file({ version: 'v2' })), binding));
  assert.throws(() => openTables(catalogOf(file(), { id: 'urn:other' }), binding));
  assert.throws(() => openTables(catalogOf(file(), { disclosure: 'withheld' }), binding));
  assert.throws(() => openTables(catalogOf(file()), { 'a b': binding.money }));
  assert.throws(() => openTables(catalogOf(file()), {}));
});
