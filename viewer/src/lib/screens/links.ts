/** Addresses of the screens. Every link keeps the version and catalog copy a reader arrived with. */
export type Place = {
  catalog: string;
  dataset?: string;
  version?: string;
  resource?: string;
  release?: string;
  snapshot?: string;
};
type Screen =
  'dataset' | 'table' | 'ask' | 'follow' | 'connections' | 'changes' | 'sources' | 'workbench';

export function screenHref(
  screen: Screen,
  place: Place,
  more: Record<string, string> = {},
): string {
  const query = new URLSearchParams();
  for (const key of ['catalog', 'dataset', 'version', 'resource', 'release', 'snapshot'] as const)
    if (place[key]) query.set(key, place[key]);
  for (const [key, value] of Object.entries(more)) if (value) query.set(key, value);
  return `/${screen}?${query}`;
}

/** Datasets are named across catalogs by catalog and alias. A catalog id never holds a slash. */
export const keyOf = (catalog: string, alias: string) => `${catalog}/${alias}`;
export function placeOf(key: string): { catalog: string; dataset: string } {
  const at = key.indexOf('/');
  return { catalog: key.slice(0, at), dataset: key.slice(at + 1) };
}
export const datasetHref = (key: string) => screenHref('dataset', placeOf(key));

const newScreens: Record<string, Screen> = {
  Overview: 'dataset',
  Data: 'table',
  Connections: 'connections',
  Evidence: 'sources',
};

/** Links shared before these screens existed all began at the front page. Send each to the screen that took its place. */
export function oldLinkTarget(query: URLSearchParams): string | undefined {
  const view = query.get('view');
  const tab = query.get('tab') ?? 'Overview';
  if (
    !['catalog', 'dataset', 'tab', 'q', 'view', 'version', 'guide', 'recipe', 'layer'].some((key) =>
      query.get(key),
    )
  )
    return undefined;
  if (
    view === 'datamap' ||
    view === 'ontology' ||
    query.get('guide') ||
    query.get('recipe') ||
    query.get('layer')
  )
    return `/workbench?${query}`;
  const screen = newScreens[tab];
  if (!screen) return `/workbench?${query}`;
  const catalog = query.get('catalog') ?? '';
  const dataset = query.get('dataset') ?? '';
  if (dataset && catalog)
    return screenHref(screen, {
      catalog,
      dataset,
      version: query.get('version') ?? '',
      resource: query.get('resource') ?? '',
      release: query.get('release') ?? '',
      snapshot: query.get('snapshot') ?? '',
    });
  if (tab !== 'Overview' || query.get('version')) return `/workbench?${query}`;
  const find = new URLSearchParams();
  if (query.get('q')) find.set('q', query.get('q')!);
  if (catalog) find.set('catalog', catalog);
  return `/find${find.size ? `?${find}` : ''}`;
}
