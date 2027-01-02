import {
  datasetView,
  findDataset,
  type Asked,
  type DatasetView,
  type JoinEnd,
} from '../lib/screens/dataset-view';
import type { CatalogDataset } from '../domain/types';
import { plainQuestions, questionsOf } from '../lib/screens/ask';
import { guidesOf } from '../lib/screens/guides';
import { placeOf, screenHref } from '../lib/screens/links';
import { displayCatalogLabel } from '../lib/screens/brand-labels';
import { choicesOf } from './changes';
import { compactById, openCatalog, type Opened, type Trouble } from './screens';
import { configuredViewerTheme } from './theme';

export type DatasetPage = Opened & { dataset: CatalogDataset; view: DatasetView };

/** The dataset a page's address names, or the plain reason it can't be shown. */
export async function datasetPage(locals: unknown, url: URL): Promise<DatasetPage | Trouble> {
  const get = (name: string) => url.searchParams.get(name) || undefined;
  const catalog = get('catalog');
  const name = get('dataset');
  if (!catalog || !name)
    return {
      status: 404,
      title: 'This link doesn’t say which table',
      says: 'Search for the data you want instead.',
      again: false,
    };
  const opened = await openCatalog(locals, catalog);
  if ('status' in opened) return opened;
  const dataset = findDataset(opened.snapshot, name);
  const theme = await configuredViewerTheme(locals);
  if (!dataset)
    return {
      status: 404,
      title: `${displayCatalogLabel(opened.snapshot.title, theme.display)} has no table by that name`,
      says: 'It may have been renamed or removed.',
      again: false,
    };
  const asked: Asked = { catalog, dataset: name };
  for (const key of ['version', 'resource', 'release', 'snapshot'] as const) {
    const value = get(key);
    if (value) asked[key] = value;
  }
  const view = datasetView(opened.snapshot, dataset, asked, url.origin, theme.display);
  if (view.joins) view.joins = await titledEnds(opened, view.joins);
  return { ...opened, dataset, view };
}

/** A catalog knows only the stored names of tables elsewhere, so their catalogs give the titles. */
async function titledEnds({ container, snapshot }: Opened, ends: JoinEnd[], budgetMs = 1200) {
  const externals = [
    ...new Set(
      ends.flatMap((end) => {
        const catalog = end.key && placeOf(end.key).catalog;
        return catalog && catalog !== snapshot.id ? [catalog] : [];
      }),
    ),
  ];
  if (!externals.length) return ends;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), budgetMs);
  });
  try {
    const loaded = new Map(
      await Promise.all(
        externals.map(
          async (catalog) =>
            [
              catalog,
              await Promise.race([compactById(container, catalog).catch(() => undefined), late]),
            ] as const,
        ),
      ),
    );
    return ends.map((end) => {
      const catalog = end.key && placeOf(end.key).catalog;
      const title = catalog
        ? loaded.get(catalog)?.entries.find(({ id }) => id === end.key)?.title
        : undefined;
      return title ? { ...end, title } : end;
    });
  } finally {
    clearTimeout(timer);
  }
}

/** The tables a column leads to, by the titles their own pages have. */
export async function titledLeads(page: DatasetPage): Promise<DatasetView['leads']> {
  const leads = Object.entries(page.view.leads);
  const titled = await titledEnds(
    page,
    leads.map(([column, lead]) => ({ columns: [column], ...lead })),
  );
  return Object.fromEntries(
    leads.map(([column, { key }], at) => [column, { key, title: titled[at]!.title }]),
  );
}

/** The places a dataset has. A page with nothing to show is left out of the bar, not greyed out. */
export async function placesOf(page: DatasetPage): Promise<[string, string][]> {
  const { view, snapshot } = page;
  const { place } = view;
  const asks =
    questionsOf(snapshot, place.dataset).length > 0 ||
    plainQuestions(snapshot, view) !== undefined ||
    guidesOf(snapshot, place.dataset).length > 0;
  const changes = (await choicesOf(page)).choices.length > 0;
  const places: [string, string][] = [['About', screenHref('dataset', place)]];
  if (view.read) places.push(['Rows', screenHref('table', place)]);
  if (asks) places.push(['Ask', screenHref('ask', place)]);
  places.push(['Connections', screenHref('connections', place)]);
  if (changes) places.push(['Changes', screenHref('changes', place)]);
  places.push(['Sources', screenHref('sources', place)]);
  return places;
}
