import type { CatalogDataset } from '../domain/types';

/** How a publisher marks a table whose rows only say that one thing goes with another. */
export const LINKING_TAG = 'kind:linking';

/** Only the publisher's tag says so. A name, a layer or the number of links never decides it. */
export const isLinking = (dataset: Pick<CatalogDataset, 'tags' | 'contract'>): boolean =>
  [...(dataset.tags ?? []), ...(dataset.contract?.tags ?? [])].includes(LINKING_TAG);

/** Tables marked as linking tables wait apart from the rest, unless they were asked for by name or nothing else is left. */
export function foldLinking<T>(
  list: T[],
  entryOf: (item: T) => { linking?: boolean },
  asked: (item: T) => boolean,
): { main: T[]; linking: T[] } {
  const linking = list.filter((item) => entryOf(item).linking && !asked(item));
  return linking.length === list.length
    ? { main: list, linking: [] }
    : { main: list.filter((item) => !linking.includes(item)), linking };
}

/** What a linking table is good for, for an assistant that would otherwise count its rows. */
export const linkingUse =
  'This is a linking table: each row only says that one thing goes with another. Join through it to get from one table to the other, and give people the names from those tables, not the IDs here.';

/** What a linking table joins, in words. A table can join the rows of one other table to each other. */
export function joinsWords(ends: string[]): string {
  /* A title can hold “and” or a comma, so quotation marks show where each one ends. */
  const titles = [...new Set(ends)].map((title) => `“${title}”`);
  if (!titles.length) return '';
  if (titles.length === 1)
    return ends.length > 1
      ? `Links entries in ${titles[0]} to each other`
      : `Links to ${titles[0]}`;
  return `Links ${titles.slice(0, -1).join(', ')} and ${titles.at(-1)}`;
}
