import { readFileSync } from 'node:fs';
import { catalogRouteMetadata } from './catalog-routes';
import { resolveEffectiveSearchSources } from '../domain/search-source';
import type { CatalogSnapshot, Website } from '../domain/types';
import { readCatalogIndexOffers } from '../lib/offers';
import { noPicks, readPicks, type Picks } from '../lib/screens/picks';
import { readWebsites } from '../lib/websites';
import { loadImpact } from './impact';
import { impactPins } from './impact-pin';
import type { CatalogReadOptions, CatalogServicePort, SearchEnginePort } from './ports';
import { access, store, unavailableOwners } from './registry';

/** The picks and websites of a federation profile on disk. An operator names the file, so one that can't be read stops the start. */
export const profileChoices = (
  path: string | undefined,
): { picks: Picks; websites: Map<string, Website> } => {
  if (!path) return { picks: noPicks, websites: new Map() };
  const profile = JSON.parse(readFileSync(path, 'utf8')) as { picks?: unknown; websites?: unknown };
  return { picks: readPicks(profile.picks), websites: readWebsites(profile.websites) };
};
const { picks: localPicks, websites: localWebsites } = profileChoices(
  process.env.DDK_VIEWER_FEDERATION_PROFILE?.trim(),
);
const websiteOf = (id: string): { website?: Website } => {
  const website = localWebsites.get(id);
  return website ? { website } : {};
};

export class NodeLocalCatalogService implements CatalogServicePort {
  constructor(private readonly searchEngine?: SearchEnginePort) {}

  picks(): Picks {
    return localPicks;
  }

  verifiedCatalogId(id: string): string | undefined {
    return store.verifiedCatalogId(id);
  }

  async list(signal?: AbortSignal): Promise<{ catalogs: any[]; unavailable: any[] }> {
    const base = await store.list(signal);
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
      catalogs: base.catalogs.map((catalog) => {
        const cached = store.cachedSnapshot(catalog.id);
        const listed = { ...catalog, ...websiteOf(catalog.id) };
        return cached ? { ...listed, ...catalogRouteMetadata(this.withSearch(access.withCapabilities(cached))) } : listed;
      }),
      unavailable: [...unavailableMap.values()],
    };
  }

  async snapshot(id: string, signal?: AbortSignal): Promise<CatalogSnapshot> {
    return this.withSearch(await access.snapshot(id, signal));
  }

  private withSearch(snap: CatalogSnapshot): CatalogSnapshot {
    const catalogOffers = readCatalogIndexOffers(snap.catalog, snap.id);
    const rowSearchUrl = snap.rowSearchUrl ?? catalogOffers.rowSearch?.url;
    const exactKeyUrl = snap.exactKeyUrl ?? catalogOffers.exactKeyIndex?.url;
    const graphIndexUrl = snap.graphIndexUrl ?? catalogOffers.graphIndex?.url;
    const browserGraph = snap.browserGraph ?? catalogOffers.browserGraph;
    const searchEnabled = Boolean(
      rowSearchUrl ||
        (this.searchEngine?.isConfigured() &&
          resolveEffectiveSearchSources(snap, snap.audience).targets.size > 0),
    );
    return {
      ...snap,
      ...websiteOf(snap.id),
      ...(rowSearchUrl ? { rowSearchUrl } : {}),
      ...(exactKeyUrl ? { exactKeyUrl } : {}),
      ...(graphIndexUrl ? { graphIndexUrl } : {}),
      ...(browserGraph ? { browserGraph } : {}),
      capabilities: {
        ...snap.capabilities,
        search: searchEnabled,
        ...(exactKeyUrl ? { exactResolve: true } : {}),
        ...(graphIndexUrl ? { graph: true } : {}),
        rowAction: snap.capabilities.read || snap.capabilities.query,
      },
    };
  }

  async companion(id: string, catalogSha256: string, path: string): Promise<Uint8Array> {
    return await store.companion(id, catalogSha256, path);
  }

  async read(body: unknown, options?: CatalogReadOptions): Promise<unknown> {
    return await access.read(body as any, options);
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
