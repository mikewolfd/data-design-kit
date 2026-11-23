import type { CatalogSnapshot } from '../domain/types';
import { loadImpact } from './impact';
import { impactPins } from './impact-pin';
import type { CatalogServicePort, SearchEnginePort } from './ports';
import { access, store, unavailableOwners } from './registry';

export class NodeLocalCatalogService implements CatalogServicePort {
  constructor(private readonly searchEngine?: SearchEnginePort) {}

  async list(): Promise<{ catalogs: any[]; unavailable: any[] }> {
    const base = await store.list();
    const unavailableMap = new Map<string, { id: string; code: string; reason: string }>();
    for (const item of base.unavailable ?? []) {
      unavailableMap.set(item.id, item);
    }
    for (const [id, err] of unavailableOwners) {
      if (!unavailableMap.has(id)) {
        unavailableMap.set(id, { id, code: err.code, reason: err.message });
      }
    }
    return {
      catalogs: base.catalogs,
      unavailable: [...unavailableMap.values()],
    };
  }

  async snapshot(id: string): Promise<CatalogSnapshot> {
    const snap = await access.snapshot(id);
    if (!this.searchEngine?.isConfigured()) {
      return snap;
    }
    return {
      ...snap,
      capabilities: {
        ...snap.capabilities,
        search: true,
      },
    };
  }

  async companion(id: string, catalogSha256: string, path: string): Promise<Uint8Array> {
    return await store.companion(id, catalogSha256, path);
  }

  async read(body: unknown): Promise<unknown> {
    return await access.read(body as any);
  }

  async query(body: unknown): Promise<unknown> {
    return await access.query(body as any);
  }

  async sql(body: unknown): Promise<unknown> {
    return await access.sql(body as any);
  }

  async evidence(body: unknown): Promise<unknown> {
    return await access.evidence(body as any);
  }

  async impact(catalogId: string, catalogSha256: string): Promise<unknown> {
    return await loadImpact(store, impactPins, catalogId, catalogSha256);
  }

  async rowAction(body: unknown): Promise<unknown> {
    return await access.rowAction(body as any);
  }
}

export function createNodeCatalogService(searchEngine?: SearchEnginePort): CatalogServicePort {
  return new NodeLocalCatalogService(searchEngine);
}
