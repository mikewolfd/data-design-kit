/** Works a question out in the reader's own browser, from the publisher's files. Nothing here runs on the server. */
import type { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import type { ExactObject, ExactValue } from '../../domain/types';
import engineUrl from 'virtual:duckdb-engine';
import workerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-base.worker.js?url';
import {
  answerSql,
  fileList,
  inner,
  lockSql,
  objectFrom,
  tableSql,
  valueFrom,
  type OpenTable,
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
export type Worked = { rows: ExactObject[]; columns: string[]; more: boolean };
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

async function answerFrom(db: AsyncDuckDB, work: Work): Promise<Worked> {
  /* A new database each time, so nothing one question set up is there for the next. Files are read in parts. */
  await db.open({
    filesystem: {
      reliableHeadRequests: true,
      allowFullHTTPReads: false,
      forceFullHTTPReads: false,
    },
  });
  const connection = await db.connect();
  try {
    for (const table of work.tables) {
      const found = names(await connection.query(`DESCRIBE SELECT * FROM ${fileList(table)}`));
      await connection.query(
        tableSql(
          table,
          found.map(({ name }) => name),
        ),
      );
    }
    for (const step of lockSql(work.tables)) await connection.query(step);
    const columns = names(await askOne(connection, `DESCRIBE SELECT * FROM ${inner(work.sql)}`));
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
    return { rows, columns: columns.map(({ name }) => name), more: result.numRows > work.limit };
  } finally {
    await connection.close().catch(() => {});
  }
}

/** One question at a time. A question that is stopped takes its engine with it, because nothing else can interrupt it. */
export async function workOut(work: Work): Promise<Worked> {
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
    clock = setTimeout(() => stop(new Stopped('time')), mostTime);
    reads.onmessage = ({ data }) => {
      read += Number(data) || 0;
      work.onRead(read);
      if (read > work.most) stop(new Stopped('size'));
    };
  });
  try {
    return await Promise.race([answerFrom(db, work), stopped]);
  } finally {
    clearTimeout(clock);
    reads.onmessage = null;
    work.signal.removeEventListener('abort', leave);
  }
}
