/** What a row is and what the counts count, for tables read together by one question. */
import type { CatalogSnapshot } from '../../domain/types';
import { countNotes, type Counted } from './counts';
import { datasetView, findDataset, type DatasetView } from './dataset-view';
import { placeOf } from './links';

export const countedOf = ({
  title,
  row,
  columns,
}: Pick<DatasetView, 'title' | 'row' | 'columns'>): Counted => ({
  title,
  ...(row ? { row } : {}),
  counts: countNotes(columns),
});

/** The same for other tables of the catalog, by their keys. */
export const countedBy = (
  snapshot: CatalogSnapshot,
  keys: string[],
  origin: string,
): [string, Counted][] =>
  keys.flatMap((key) => {
    const place = placeOf(key);
    const dataset = findDataset(snapshot, place.dataset);
    return dataset
      ? [[key, countedOf(datasetView(snapshot, dataset, place, origin))] as [string, Counted]]
      : [];
  });
