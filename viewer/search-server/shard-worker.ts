/**
 * Wrangler entrypoint for the private multiplexed shard Worker (`ddk-row-search-shard`).
 * Wires `engine.mjs`'s `shardSearchHandler` into `createMultiplexedShardWorker` (`shard-serve.ts`)
 * and exports `CachedR2Meta` for managed Workers Cache on immutable whole-object reads.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import * as engineMod from './engine.mjs';
import { createCachedR2MetaHandler, type Env } from './serve';
import { createMultiplexedShardWorker } from './shard-serve';

export * from './shard-serve';

const cachedR2MetaFetch = createCachedR2MetaHandler();

export class CachedR2Meta extends WorkerEntrypoint<Env> {
  fetch(request: Request): Promise<Response> {
    return cachedR2MetaFetch(request, this.env);
  }
}

export default createMultiplexedShardWorker(
  typeof engineMod.shardSearchHandler?.fetch === 'function'
    ? engineMod.shardSearchHandler
    : undefined,
);
