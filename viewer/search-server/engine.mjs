/**
 * Default Cloudflare Workers `SearchGraphWorkerEngine` entrypoint backed by
 * vendored `fast-search` (`vpack-wasm` worker-full + R2 byte-range transport).
 *
 * Cloudflare Workers provides a pre-compiled `WebAssembly.Module` for static `.wasm`
 * imports, so `wasm.initSync({ module: wasmModule })` runs synchronously without
 * runtime `WebAssembly.compile` or top-level `await`.
 */
import * as wasm from './vendor/cloudflare-worker/vpack-wasm-pkg/vpack_wasm.js';
import wasmModule from './vendor/cloudflare-worker/vpack-wasm-pkg/vpack_wasm_bg.wasm';
import { createDdkEngine } from './engine-factory.mjs';

wasm.initSync({ module: wasmModule });

export const engine = createDdkEngine({ wasm });
