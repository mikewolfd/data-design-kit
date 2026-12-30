import type { Engine, SearchGraphWorkerEngine } from './serve';

export type CatalogRegistryEntry = {
  prefix?: string;
  directoryUrl?: string;
  directory?: Record<string, unknown>;
  audienceScope?: 'public' | 'enclave_private';
  audience_scope?: 'public' | 'enclave_private';
};

export type CreateDdkEngineOptions = {
  wasm?: unknown;
  workerOptions?: Record<string, unknown>;
  engineOptions?: Record<string, unknown>;
  catalogRegistry?: Record<string, CatalogRegistryEntry>;
  catalogRootPrefix?: string;
};

export type ShardSearchHandler = {
  fetch(request: Request, env: Record<string, unknown>, ctx?: unknown): Promise<Response>;
  dispose(): void;
};

export const engine: Engine | SearchGraphWorkerEngine;
export function createEngine(options?: CreateDdkEngineOptions): SearchGraphWorkerEngine;
export const shardSearchHandler: ShardSearchHandler | undefined;
export function createShardHandler(options?: Record<string, unknown>): ShardSearchHandler;
