import {
  datasetView,
  findDataset,
  type Asked,
  type DatasetView,
} from '../lib/screens/dataset-view';
import type { CatalogDataset } from '../domain/types';
import { openCatalog, type Opened, type Trouble } from './screens';

export type DatasetPage = Opened & { dataset: CatalogDataset; view: DatasetView };

/** The dataset a page's address names, or the plain reason it can't be shown. */
export async function datasetPage(locals: unknown, url: URL): Promise<DatasetPage | Trouble> {
  const get = (name: string) => url.searchParams.get(name) || undefined;
  const catalog = get('catalog');
  const name = get('dataset');
  if (!catalog || !name)
    return {
      status: 404,
      title: 'This link doesn’t say which dataset',
      says: 'Search for the data you want instead.',
      again: false,
    };
  const opened = await openCatalog(locals, catalog);
  if ('status' in opened) return opened;
  const dataset = findDataset(opened.snapshot, name);
  if (!dataset)
    return {
      status: 404,
      title: 'This catalog has no dataset by that name',
      says: `${opened.snapshot.title} may have renamed or removed it.`,
      again: false,
    };
  const asked: Asked = { catalog, dataset: name };
  for (const key of ['version', 'resource', 'release', 'snapshot'] as const) {
    const value = get(key);
    if (value) asked[key] = value;
  }
  return { ...opened, dataset, view: datasetView(opened.snapshot, dataset, asked, url.origin) };
}
