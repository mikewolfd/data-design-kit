/** Answers one question and ends. Each question gets its own process, so nothing is left for the next one. */
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import type { ExactValue } from '../src/domain/types';
import {
  answerSql,
  fileList,
  hintFor,
  inner,
  lockSql,
  objectFrom,
  tableSql,
  valueFrom,
  type Typed,
} from '../src/lib/engine/sql';
import { limits, type Answer, type Question } from './shared';

/** Preparing takes one statement and no more, so SQL that closes our bracket can't add a command of its own. */
async function rowsOf(connection: DuckDBConnection, sql: string) {
  const statement = await connection.prepare(sql);
  return (await statement.runAndReadAll()).getRowsJS() as unknown[][];
}
const columnsOf = async (connection: DuckDBConnection, from: string): Promise<Typed[]> =>
  (await rowsOf(connection, `DESCRIBE SELECT * FROM ${from}`)).map(([name, type]) => ({
    name: String(name),
    type: String(type),
  }));

const exact = (value: unknown, type = ''): ExactValue =>
  Array.isArray(value)
    ? value.map((item) => exact(item))
    : value && typeof value === 'object'
      ? objectFrom(Object.entries(value).map(([name, item]) => [name, exact(item)]))
      : valueFrom(value, type);

export async function answer({ tables, sql, limit }: Question): Promise<Answer> {
  const asked = inner(sql);
  const instance = await DuckDBInstance.create(':memory:', {
    memory_limit: limits.engineMemory,
    threads: '2',
    temp_directory: '',
    autoinstall_known_extensions: 'false',
    ...(process.env.DUCKDB_EXTENSIONS
      ? { extension_directory: process.env.DUCKDB_EXTENSIONS }
      : {}),
  });
  const connection = await instance.connect();
  if (tables.some(({ urls }) => urls.some((url) => url.startsWith('https:'))))
    await connection.run('LOAD httpfs');
  for (const table of tables) {
    const found = await columnsOf(connection, fileList(table));
    await connection.run(tableSql(table, found));
  }
  for (const step of lockSql(tables)) await connection.run(step);
  const columns = await columnsOf(connection, asked);
  const rows = await rowsOf(connection, answerSql(sql, columns, limit));
  return {
    columns: columns.map(({ name }) => name),
    rows: rows
      .slice(0, limit)
      .map((row) => objectFrom(columns.map(({ name, type }, at) => [name, exact(row[at], type)]))),
    more: rows.length > limit,
  };
}

process.once('message', (question: Question) => {
  answer(question)
    .catch((error: unknown) => {
      const says = String(error instanceof Error ? error.message : error);
      const hint = hintFor(says, question.tables);
      return { problem: 'sql' as const, says: says.slice(0, 1000 - hint.length) + hint };
    })
    .then((said) => process.send!(said, () => process.exit(0)));
});
