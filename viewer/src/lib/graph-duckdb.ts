import * as duckdb from '@duckdb/duckdb-wasm';
import workerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-base.worker.js?url';
import { pathSQL, type Walk } from './graph-traversal';

// Some browsers evict large files from the HTTP cache immediately. Reuse
// only the versioned, compressed engine within this page, never record data.
let compressedEngine: Blob | undefined;

async function download(signal: AbortSignal) {
  const response = await fetch('/duckdb/' + duckdb.PACKAGE_VERSION + '.bin', {
    signal,
    cache: 'force-cache',
  });
  if (!response.ok || !response.body) throw new Error('Could not download the path engine.');
  return response.blob();
}

export async function openGraph(signal: AbortSignal) {
  signal.throwIfAborted();
  const compressed = compressedEngine ?? (await download(signal));
  signal.throwIfAborted();
  const blob = await new Response(
    compressed.stream().pipeThrough(new DecompressionStream('gzip')),
    {
      headers: { 'Content-Type': 'application/wasm' },
    },
  ).blob();
  signal.throwIfAborted();
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
  const close = () => void db.terminate();
  signal.addEventListener('abort', close, { once: true });
  const url = URL.createObjectURL(blob);
  try {
    await db.instantiate(url);
    compressedEngine = compressed;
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
