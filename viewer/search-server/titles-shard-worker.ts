/**
 * Thin Cloudflare Worker entrypoint for dedicated `ddk-titles-shard-<N>` isolates.
 * Wires staged `./shard.bin` + `vpack_wasm` into `createTitlesShardWorker` and
 * exports `CachedR2Meta` for managed Workers Cache on immutable whole-object reads.
 *
 * Dependency tier: Cloudflare Workers runtime (staged `./shard.bin`, `./vpack_wasm.js`, `./vpack_wasm_bg.wasm`).
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { createCachedR2MetaHandler, type Env } from './serve';
import {
  createTitlesShardWorker,
  createWasmTitlesShardScorer,
  type TitlesShardScorer,
  type TitlesShardWasmModule,
} from './titles-shard-serve';

export * from './titles-shard-serve';

function loadStagedRuntime(): {
  shardBytes: Uint8Array | ArrayBuffer;
  scorer: TitlesShardScorer | undefined;
} {
  try {
    // Literal optional requires mirror `worker.ts` so `astro check` passes before deploy staging.
    const shardBytes = require('./shard.bin') as Uint8Array | ArrayBuffer;
    const wasmBinary = require('./vpack_wasm_bg.wasm') as BufferSource | WebAssembly.Module;
    const wasmMod = require('./vpack_wasm.js') as TitlesShardWasmModule;
    if (typeof wasmMod.initSync === 'function') {
      wasmMod.initSync({ module: wasmBinary });
    }
    return { shardBytes, scorer: createWasmTitlesShardScorer(wasmMod) };
  } catch {
    return { shardBytes: new Uint8Array(0), scorer: undefined };
  }
}

const cachedR2MetaFetch = createCachedR2MetaHandler();

export class CachedR2Meta extends WorkerEntrypoint<Env> {
  fetch(request: Request): Promise<Response> {
    return cachedR2MetaFetch(request, this.env);
  }
}

const runtime = loadStagedRuntime();

export default createTitlesShardWorker({
  shardBytes: runtime.shardBytes,
  scorer: runtime.scorer,
});
