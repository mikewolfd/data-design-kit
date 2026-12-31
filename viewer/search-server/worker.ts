/** Wrangler bundles these optional modules only for staged engines with a block graph. */
import * as engineMod from './engine.mjs';
import { withBlockGraph } from './block-graph';
import { searchGraphWorker } from './serve';

function stagedGraph() {
  try {
    // Literal optional imports let the same entry point bundle a legacy sparse-only engine.
    const { createGraphHandler } = require('./.engine/vendor/cloudflare-worker/graph_routes.mjs');
    // The static engine.mjs import runs initSync with the compiled module before this lookup.
    // Use the same wasm-bindgen module so the graph handler shares that initialized instance.
    const wasm = require('./.engine/vendor/cloudflare-worker/vpack-wasm-pkg/vpack_wasm.js');
    return () => createGraphHandler({ wasm });
  } catch {
    return undefined;
  }
}
const blocks = stagedGraph();
export default searchGraphWorker(withBlockGraph(engineMod.engine, blocks), {
  createEngineForEnv:
    typeof engineMod.createEngine === 'function'
      ? (options) => withBlockGraph(engineMod.createEngine(options), blocks)
      : undefined,
});
