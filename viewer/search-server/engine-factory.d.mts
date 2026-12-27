import type { SearchGraphWorkerEngine } from './serve';

export interface CreateDdkEngineOptions {
  wasm?: unknown;
  workerOptions?: Record<string, unknown>;
  engineOptions?: Record<string, unknown>;
}

export function createDdkEngine(options?: CreateDdkEngineOptions): SearchGraphWorkerEngine;
