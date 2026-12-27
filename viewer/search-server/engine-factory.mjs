/**
 * Dependency-injected factory wiring vendored `fast-search` (`createWorkerHandler` +
 * `createDdkSearchGraphEngine`) to DDK's `SearchGraphWorkerEngine` contract.
 *
 * Kept free of static `.wasm` imports so Node unit tests can inject a loaded WASM
 * module directly while `engine.mjs` supplies Cloudflare's compiled `.wasm` part.
 */
import { createDdkSearchGraphEngine } from './vendor/cloudflare-worker/ddk_engine_adapter.mjs';
import { createWorkerHandler } from './vendor/cloudflare-worker/worker.mjs';

const DEFAULT_MAX_META_ENTRIES = 12;

export function createDdkEngine({ wasm = null, workerOptions = {}, engineOptions = {} } = {}) {
  const maxMetaEntries = engineOptions.maxMetaEntries ?? DEFAULT_MAX_META_ENTRIES;
  const workerHandler =
    engineOptions.workerHandler ??
    createWorkerHandler({
      wasm,
      reuseMeta: true,
      maxMetaEntries,
      ...workerOptions,
    });
  return createDdkSearchGraphEngine({
    wasm,
    workerHandler,
    maxMetaEntries,
    supportsDateRange: false,
    supportsQueryConditionedFacets: false,
    ...engineOptions,
  });
}
