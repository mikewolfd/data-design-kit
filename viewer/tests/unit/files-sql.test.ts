/** The DuckDB SQL in the copied prompt has to run on the DuckDB a person already has. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { filesSql, oneTableSql, tablesSql } from '../../src/lib/screens/files-sql';

test('a JSON value that is compared stands in brackets, which DuckDB 1.x needs', () => {
  const address = 'https://data.example/api/catalogs/one?compact=1';
  const files = [1, 2, 3, 4].map((n) => `https://data.example/${n}.parquet`);
  for (const sql of [tablesSql([address]), oneTableSql(), filesSql(files, address, 'one')]) {
    assert.doesNotMatch(sql, /->>\s*'[^']*'\s*(?:[=<>!]|IS\b|IN\b|I?LIKE\b|AND\b|OR\b)/);
    assert.doesNotMatch(sql, /[=<>]\s*\w+->>/);
  }
});
