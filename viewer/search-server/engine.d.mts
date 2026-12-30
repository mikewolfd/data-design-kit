import type { Engine, SearchGraphWorkerEngine } from './serve';

export type CatalogRegistryEntry = {
  prefix?: string;
  directoryUrl?: string;
  directory?: Record<string, unknown>;
  audienceScope?: 'public' | 'enclave_private';
  audience_scope?: 'public' | 'enclave_private';
};

export const engine: Engine | SearchGraphWorkerEngine;
export const createEngine:
  | ((options?: {
      catalogRegistry?: Record<string, CatalogRegistryEntry>;
      catalogRootPrefix?: string;
    }) => SearchGraphWorkerEngine)
  | undefined;
