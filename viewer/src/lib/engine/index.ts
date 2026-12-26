/** Works a question out in the reader's own browser, from the publisher's files. Nothing here runs on the server. */
import type { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import type { ExactObject, ExactValue } from '../../domain/types';
import engineUrl from 'virtual:duckdb-engine';
import workerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-base.worker.js?url';
import { csvLine, sheetMark } from '../screens/rows';
import {
  answerSql,
  fileList,
  inner,
  hintFor,
  lockSql,
  objectFrom,
  sheetName,
  sheetSql,
  sheetValue,
  tableSql,
  valueFrom,
  type OpenTable,
  type Typed,
} from './sql';

/** The question was stopped before it had an answer. */
export class Stopped extends Error {
  constructor(public why: 'size' | 'time') {
    super(why === 'size' ? 'The question read too much.' : 'The question took too long.');
  }
}
export type Work = {
  tables: OpenTable[];
  sql: string;
  limit: number;
  /** The most bytes this question may download. */
  most: number;
  signal: AbortSignal;
  onRead: (bytes: number) => void;
};
export type Worked = { rows: ExactObject[]; columns: string[]; types: string[]; more: boolean };
export const mostTime = 60_000;

/** Unpacked here, because the host takes no file as large as the engine is when it's open. */
async function openEngine(): Promise<string> {
  const response = await fetch(engineUrl);
  if (!response.ok || !response.body) throw new Error('The query engine didn’t download.');
  const open = await new Response(
    response.body.pipeThrough(new DecompressionStream('gzip')),
  ).blob();
  return URL.createObjectURL(new Blob([open], { type: 'application/wasm' }));
}
let opened: Promise<string> | undefined;
type Engine = { db: AsyncDuckDB; reads: BroadcastChannel; end: () => void };
let engine: Promise<Engine> | undefined;

/** The engine reads files inside its worker, where this page can't see how much, so the worker says so. */
const tallied = (channel: string, worker: string) => `
const tell = new BroadcastChannel(${JSON.stringify(channel)});
const send = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.send = function (...sent) {
  this.addEventListener('loadend', () => {
    let size = 0;
    try { size = this.response?.byteLength ?? this.response?.length ?? 0; } catch {}
    tell.postMessage(size);
  });
  return send.apply(this, sent);
};
importScripts(${JSON.stringify(worker)});`;

async function startEngine(): Promise<Engine> {
  opened ??= openEngine();
  opened.catch(() => (opened = undefined));
  const [duckdb, wasm] = await Promise.all([import('@duckdb/duckdb-wasm'), opened]);
  const channel = `ddk-reads-${crypto.randomUUID()}`;
  const script = URL.createObjectURL(
    new Blob([tallied(channel, new URL(workerUrl, location.href).href)], {
      type: 'text/javascript',
    }),
  );
  const worker = new Worker(script);
  const reads = new BroadcastChannel(channel);
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
  const end = () => {
    worker.terminate();
    reads.close();
    URL.revokeObjectURL(script);
  };
  try {
    await db.instantiate(wasm);
  } catch (error) {
    end();
    throw error;
  }
  return { db, reads, end };
}

const names = (table: { toArray(): { toJSON(): Record<string, unknown> }[] }) =>
  table.toArray().map((row) => {
    const { column_name, column_type } = row.toJSON();
    return { name: String(column_name), type: String(column_type) };
  });

/** Preparing takes one statement and no more, so SQL that closes our bracket can't add a command of its own. */
async function askOne(connection: AsyncDuckDBConnection, sql: string) {
  const statement = await connection.prepare(sql);
  try {
    return await statement.query();
  } finally {
    await statement.close().catch(() => {});
  }
}

/** Opens the tables, locks everything else, and hands over the question's columns. */
async function withTables<T>(
  db: AsyncDuckDB,
  work: Work,
  use: (connection: AsyncDuckDBConnection, columns: Typed[]) => Promise<T>,
): Promise<T> {
  const asked = inner(work.sql);
  /*
   * A new database each time, so nothing one question set up is there for the next. Files are read in parts. Firefox
   * answers the first request, for a file's size, from its cache without the part that was asked for. Unless full reads
   * are allowed, the engine then gives up instead of asking again. It reads only files under 1 MB whole, or a file whose
   * server can't send parts.
   */
  await db.open({
    filesystem: {
      reliableHeadRequests: true,
      allowFullHTTPReads: true,
      forceFullHTTPReads: false,
    },
  });
  const connection = await db.connect();
  try {
    for (const table of work.tables) {
      const found = names(await connection.query(`DESCRIBE SELECT * FROM ${fileList(table)}`));
      await connection.query(tableSql(table, found));
    }
    for (const step of lockSql(work.tables)) await connection.query(step);
    return await use(
      connection,
      names(await askOne(connection, `DESCRIBE SELECT * FROM ${asked}`)),
    );
  } catch (error) {
    const says = error instanceof Error ? error.message : '';
    const hint = hintFor(says, work.tables);
    throw hint ? new Error(says + hint) : error;
  } finally {
    await connection.close().catch(() => {});
  }
}

const answerFrom = (db: AsyncDuckDB, work: Work): Promise<Worked> =>
  withTables(db, work, async (connection, columns) => {
    const result = await askOne(connection, answerSql(work.sql, columns, work.limit));
    const read = columns.map(({ type }, at) => ({ type, values: result.getChildAt(at) }));
    const rows = Array.from({ length: Math.min(result.numRows, work.limit) }, (_, at) => {
      return objectFrom(
        read.map(({ type, values }, column): [string, ExactValue] => [
          columns[column]!.name,
          valueFrom(values?.get(at), type),
        ]),
      );
    });
    return {
      rows,
      columns: columns.map(({ name }) => name),
      types: columns.map(({ type }) => type),
      more: result.numRows > work.limit,
    };
  });

/** Runs one piece of work, and ends the engine with it when it's stopped, because nothing else can interrupt it. */
async function watched<T>(
  work: Work,
  longest: number,
  run: (db: AsyncDuckDB) => Promise<T>,
): Promise<T> {
  engine ??= startEngine();
  engine.catch(() => (engine = undefined));
  const { db, reads, end } = await engine;
  work.signal.throwIfAborted();
  let read = 0;
  let clock: ReturnType<typeof setTimeout> | undefined;
  let leave = () => {};
  const stopped = new Promise<never>((_, reject) => {
    const stop = (why: unknown) => {
      engine = undefined;
      end();
      reject(why);
    };
    leave = () => stop(work.signal.reason);
    work.signal.addEventListener('abort', leave, { once: true });
    clock = setTimeout(() => stop(new Stopped('time')), longest);
    reads.onmessage = ({ data }) => {
      read += Number(data) || 0;
      work.onRead(read);
      if (read > work.most) stop(new Stopped('size'));
    };
  });
  /* Work that ends first leaves this promise with no one to hear it. */
  stopped.catch(() => {});
  try {
    return await Promise.race([run(db), stopped]);
  } finally {
    clearTimeout(clock);
    reads.onmessage = null;
    work.signal.removeEventListener('abort', leave);
  }
}

/** One question at a time. */
export const workOut = (work: Work): Promise<Worked> =>
  watched(work, mostTime, (db) => answerFrom(db, work));

/** `why` is set when there are more rows than these: too many for one sheet, or stopped on the way. */
export type Sheet = { file: Blob; rows: number; why?: 'rows' | 'size' | 'time' };
export const mostSheetTime = 600_000;
/** More text than this is too much to keep in a browser. */
const mostText = 500_000_000;

/** Writes every row of an answer as CSV, a few thousand at a time, so none of it waits in the engine's memory. */
export async function makeSheet(work: Work & { onRows: (rows: number) => void }): Promise<Sheet> {
  const parts: Blob[] = [];
  let lines: string[] = [];
  let waiting = 0;
  let written = 0;
  let rows = 0;
  const add = (line: string) => {
    lines.push(line, '\r\n');
    waiting += line.length;
    if (waiting < 4_000_000) return;
    parts.push(new Blob(lines));
    written += waiting;
    lines = [];
    waiting = 0;
  };
  const sheet = (why?: Sheet['why']): Sheet => ({
    file: new Blob([...parts, ...lines], { type: 'text/csv;charset=utf-8' }),
    rows,
    ...(why ? { why } : {}),
  });
  /* The engine is ended in the middle of a row's work, so what arrives after that isn't written. */
  let over = false;
  try {
    return await watched(work, mostSheetTime, (db) =>
      withTables(db, work, async (connection, columns) => {
        const sql = sheetSql(work.sql, columns, work.limit);
        /* Rows can only be sent as they're read without a prepared statement. Preparing it first still refuses a second one. */
        await (await connection.prepare(sql)).close();
        lines = [sheetMark];
        add(csvLine(columns.map(sheetName)));
        for await (const batch of await connection.send(sql, true)) {
          if (over) break;
          const values = columns.map(({ type }, at) => ({ type, from: batch.getChildAt(at) }));
          for (let at = 0; at < batch.numRows; at += 1) {
            if (rows === work.limit) return sheet('rows');
            add(csvLine(values.map(({ type, from }) => sheetValue(from?.get(at), type))));
            rows += 1;
          }
          work.onRows(rows);
          if (written + waiting > mostText) return sheet('size');
        }
        return sheet();
      }),
    );
  } catch (error) {
    if (error instanceof Stopped && rows) return sheet(error.why);
    throw error;
  } finally {
    over = true;
  }
}
