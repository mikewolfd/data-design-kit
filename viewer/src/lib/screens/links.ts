/** Addresses of the screens. Every link keeps the version and catalog copy a reader arrived with. */
export type Place = {
  catalog: string;
  dataset?: string;
  version?: string;
  resource?: string;
  release?: string;
  snapshot?: string;
};
type Screen = 'dataset' | 'table' | 'ask' | 'follow' | 'connections' | 'changes' | 'sources';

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

/** The rows of a table that hold one value in one column. */
export const valueHref = (key: string, column: string, value: string) =>
  screenHref('table', placeOf(key), { find: column, is: value });

/** The address to share: what the page shows, without the marks that sites add to follow a click. */
export function sharedAddress(address: URL): string {
  const shared = new URL(address);
  for (const name of [...shared.searchParams.keys()])
    if (/^(utm_.*|trk|trackingId|lipi|li_fat_id|fbclid|gclid)$/.test(name))
      shared.searchParams.delete(name);
  shared.hash = '';
  return shared.href;
}

/** Where each tab of the old viewer went. */
const newScreens: Record<string, Screen | 'find'> = {
  Overview: 'dataset',
  Data: 'table',
  Search: 'find',
  Connections: 'connections',
  Query: 'ask',
  Evidence: 'sources',
  Activity: 'sources',
  Compare: 'changes',
  Guides: 'ask',
};

/**
 * Links shared before these screens existed began at the front page, or at `/workbench`, `/datamap` or `/ontology`.
 * Each leads to the screen that took its place and keeps every choice that screen understands.
 */
export function oldLinkTarget(query: URLSearchParams, path = '/'): string | undefined {
  const get = (name: string) => query.get(name) ?? '';
  const known = ['catalog', 'dataset', 'tab', 'q', 'view', 'version', 'guide', 'recipe', 'layer'];
  if (path === '/' && !known.some(get)) return undefined;
  const map = /datamap|ontology/.test(get('view') || path) || get('layer');
  const [catalog, dataset] = [get('catalog'), get('dataset')];
  /* A guide now sits below the questions it was written for. */
  const guide = get('guide') && !get('recipe') ? `#${encodeURIComponent(get('guide'))}` : '';
  const screen = map
    ? 'connections'
    : get('recipe') || get('guide')
      ? 'ask'
      : Object.hasOwn(newScreens, get('tab'))
        ? newScreens[get('tab')]!
        : 'dataset';
  if (screen !== 'find' && catalog && dataset && !(guide && screen === 'ask'))
    return screenHref(
      screen,
      {
        catalog,
        dataset,
        version: get('version'),
        resource: get('resource'),
        release: get('release'),
        snapshot: get('snapshot'),
      },
      screen === 'ask' ? { q: get('recipe') } : {},
    );
  if (map) return '/connections';
  if (screen === 'ask') {
    const ask = new URLSearchParams(catalog ? { catalog } : {});
    if (catalog && get('recipe')) ask.set('q', get('recipe'));
    return `/ask${ask.size ? `?${ask}` : ''}${guide}`;
  }
  const find = new URLSearchParams();
  if (get('q')) find.set('q', get('q'));
  if (catalog) find.set('catalog', catalog);
  return `/find${find.size ? `?${find}` : ''}`;
}
