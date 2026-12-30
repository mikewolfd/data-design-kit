/** The Worker that Wrangler deploys: supports both legacy search functions and v2 search/exact-key/graph engines supplied in engine.mjs. */
import * as engineMod from './engine.mjs';
import { searchGraphWorker } from './serve';

export default searchGraphWorker(engineMod.engine, {
  createEngineForEnv:
    typeof engineMod.createEngine === 'function' ? engineMod.createEngine : undefined,
});
