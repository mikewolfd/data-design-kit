import { request } from '../../lib/client';
import type { Place } from '../../lib/screens/links';
import type { RowSource } from '../../lib/screens/row-source';

const sources = new Map<string, Promise<RowSource>>();
/** One table's description, asked for once. A failure is forgotten, so trying again really tries. */
export function sourceOf(place: Place & { dataset: string }): Promise<RowSource> {
  const { catalog, ...named } = place;
  const address = `/api/catalogs/${encodeURIComponent(catalog)}/table?${new URLSearchParams(named)}`;
  const kept = sources.get(address);
  if (kept) return kept;
  const asked = request<RowSource>(address, AbortSignal.timeout(20_000));
  sources.set(address, asked);
  asked.catch(() => sources.delete(address));
  return asked;
}
