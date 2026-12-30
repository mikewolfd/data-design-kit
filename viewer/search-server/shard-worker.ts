/**
 * Wrangler entrypoint for the private multiplexed shard Worker (`ddk-row-search-shard`).
 * Wires `engine.mjs`'s `shardSearchHandler` into `createMultiplexedShardWorker` (`shard-serve.ts`).
 */
import * as engineMod from './engine.mjs';
import { createMultiplexedShardWorker } from './shard-serve';

export * from './shard-serve';

export default createMultiplexedShardWorker(
  typeof engineMod.shardSearchHandler?.fetch === 'function'
    ? engineMod.shardSearchHandler
    : undefined,
);
