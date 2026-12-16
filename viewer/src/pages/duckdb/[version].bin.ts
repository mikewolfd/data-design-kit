import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import pkg from '../../../package.json';

// Keep the optional engine on the viewer's own origin. The uncompressed
// module exceeds Cloudflare's per-asset limit. The client inflates it once.
export const prerender = true;
export const getStaticPaths = () => [
  { params: { version: pkg.dependencies['@duckdb/duckdb-wasm'] } },
];

export function GET() {
  const file = createRequire(import.meta.url).resolve('@duckdb/duckdb-wasm/dist/duckdb-base.wasm');
  return new Response(new Uint8Array(gzipSync(readFileSync(file))), {
    headers: { 'Content-Type': 'application/octet-stream' },
  });
}
