import * as duckdb from '@duckdb/duckdb-wasm';
import workerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-base.worker.js?url';
import { pathSQL, type Walk } from './graph-traversal';

export async function openGraph(signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await fetch('/duckdb/' + duckdb.PACKAGE_VERSION + '.bin', {
    signal,
    cache: 'force-cache',
  });
  if (!response.ok || !response.body) throw new Error('Could not download the path engine.');
  const blob = await new Response(response.body.pipeThrough(new DecompressionStream('gzip')), {
    headers: { 'Content-Type': 'application/wasm' },
  }).blob();
  signal.throwIfAborted();
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
  const close = () => void db.terminate();
  signal.addEventListener('abort', close, { once: true });
  const url = URL.createObjectURL(blob);
  try {
    await db.instantiate(url);
    const version = await db.getVersion();
    const conn = await db.connect();
    const walk: Walk = async (arcs, start, depth) => {
      signal.throwIfAborted();
      if (!arcs.length) return [];
      const table = await conn.query(pathSQL(arcs, start, depth));
      return table.toArray().map((row) => String(row.route).split(',').map(Number));
    };
    return { version, walk };
  } catch (error) {
    signal.removeEventListener('abort', close);
    if (!signal.aborted) close();
    throw error;
  } finally {
    URL.revokeObjectURL(url);
  }
}
