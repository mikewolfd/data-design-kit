import live from './live.json';
import type { CatalogFile, Dataset, Join } from './types';

/* Copied from the six public catalogs on the day in `read`. The older captures in fixtures/ don't say who made the values, and these do.
   Kept apart from the other catalogs, so the counts on the rest of the guide stay true. */
export const liveDatasets = live.datasets as Dataset[];
export const liveJoins: Join[] = live.joins;
const totals: Record<string, number> = live.totals;
const joinCounts: Record<string, number> = live.joinCounts;
export const liveTotal = Object.values(totals).reduce((sum, n) => sum + n, 0);

const slug = (publisher: string) => `live-${publisher.toLowerCase().replace(/\W+/g, '-')}`;
/** Every live catalog, with the few datasets this guide needs from it. A search page built on these can only show the search it was copied for. */
export const livePlaces = Object.entries(totals).map(([publisher, datasets]) => ({
  publisher,
  datasets,
  file: `catalog-${slug(publisher)}.json`,
}));
export const liveFiles: { slug: string; file: CatalogFile }[] = Object.keys(totals).map(
  (publisher) => ({
    slug: slug(publisher),
    file: {
      publisher,
      entries: liveDatasets
        .filter((item) => item.publisher === publisher && item.id in joinCounts)
        .map(({ columns, ...item }) => ({
          ...item,
          columns: columns.map((column) => column.name),
          joins: joinCounts[item.id] ?? 0,
        })),
    },
  }),
);
