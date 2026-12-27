#!/usr/bin/env node
/**
 * Copies the allow-listed Cloudflare Worker and WebGPU pure-JS runtime modules
 * (and optional `vpack-wasm-pkg/`) from a `packages/fast-search` checkout into
 * `viewer/search-server/vendor/` and records SHA-256 provenance.
 *
 * Usage:
 *   node sync-fast-search.mjs --from <path-to-packages/fast-search> [--wasm-dir <dir>]
 *   FAST_SEARCH_DIR=<path-to-packages/fast-search> node sync-fast-search.mjs
 *
 * When building `vpack-wasm-pkg/` (`worker-full`) locally for vendoring, pass
 * `--remap-path-prefix="$HOME=/build"` (and `CARGO_HOME=/build/.cargo` if needed)
 * in `RUSTFLAGS` so dependency panic paths never embed local home directories.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR_DIR = join(HERE, 'vendor');

const CLOUDFLARE_WORKER_FILES = [
  'ddk_engine_adapter.mjs',
  'worker.mjs',
  'graph_routes.mjs',
  'resolve_routes.mjs',
  'macro_routes.mjs',
  'r2_range_transport.mjs',
  'exact_fsek2_shards.mjs',
  'strict_json.mjs',
  'fshi_vocab_sidecar.mjs',
  'plane_extras.mjs',
];

const VPACK_WEBGPU_FILES = ['container.js', 'highlight.js', 'range_client.js', 'opfs_cache.js'];

const WASM_PKG_FILES = [
  'vpack_wasm.js',
  'vpack_wasm_bg.wasm',
  'vpack_wasm.d.ts',
  'vpack_wasm_bg.wasm.d.ts',
];

function parseArgs(argv) {
  let fromDir = process.env.FAST_SEARCH_DIR || '';
  let wasmDir = process.env.VPACK_WASM_PKG_DIR || '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--from' && i + 1 < argv.length) {
      fromDir = argv[++i];
    } else if (arg === '--wasm-dir' && i + 1 < argv.length) {
      wasmDir = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (!fromDir) {
    throw new Error('Provide --from <path-to-packages/fast-search> or set FAST_SEARCH_DIR.');
  }
  return { fromDir: resolve(fromDir), wasmDir: wasmDir ? resolve(wasmDir) : '' };
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function gitCommitOf(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

function copyGroup(srcBase, dstBase, relPrefix, files, recorded) {
  mkdirSync(dstBase, { recursive: true });
  for (const name of files) {
    const src = join(srcBase, name);
    const dst = join(dstBase, name);
    if (!existsSync(src)) {
      throw new Error(`Missing source file: ${relPrefix}/${name}`);
    }
    copyFileSync(src, dst);
    recorded[`${relPrefix}/${name}`] = sha256File(dst);
  }
}

const { fromDir, wasmDir } = parseArgs(process.argv.slice(2));
const cfSrc = join(fromDir, 'examples', 'cloudflare-worker');
const webgpuSrc = join(fromDir, 'examples', 'vpack-webgpu');
const cfDst = join(VENDOR_DIR, 'cloudflare-worker');
const webgpuDst = join(VENDOR_DIR, 'vpack-webgpu');
const wasmDst = join(cfDst, 'vpack-wasm-pkg');

const files = {};
copyGroup(cfSrc, cfDst, 'cloudflare-worker', CLOUDFLARE_WORKER_FILES, files);
copyGroup(webgpuSrc, webgpuDst, 'vpack-webgpu', VPACK_WEBGPU_FILES, files);

const resolvedWasmSrc = wasmDir || (existsSync(join(cfSrc, 'vpack-wasm-pkg')) ? join(cfSrc, 'vpack-wasm-pkg') : '');
if (resolvedWasmSrc) {
  copyGroup(
    resolvedWasmSrc,
    wasmDst,
    'cloudflare-worker/vpack-wasm-pkg',
    WASM_PKG_FILES,
    files,
  );
} else if (existsSync(join(wasmDst, 'vpack_wasm_bg.wasm'))) {
  for (const name of WASM_PKG_FILES) {
    const p = join(wasmDst, name);
    if (existsSync(p)) {
      files[`cloudflare-worker/vpack-wasm-pkg/${name}`] = sha256File(p);
    }
  }
}

const provenance = {
  sourceRepo: 'fast-silicon/packages/fast-search',
  sourceCommit: gitCommitOf(fromDir),
  wasmProfile: 'worker-full',
  wasmFeatures: 'sharded,facet-summary,fshi,ux-query,exact-keys,roaring,range-csr',
  files,
};
writeFileSync(join(VENDOR_DIR, 'PROVENANCE.json'), `${JSON.stringify(provenance, null, 2)}\n`);
console.log(
  `Synced ${Object.keys(files).length} files from fast-search (${provenance.sourceCommit.slice(0, 12)}) into viewer/search-server/vendor/.`,
);
