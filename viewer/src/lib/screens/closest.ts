/** What Find offers when no table has every word that was typed. */
import { partly, type Match } from '../../../style-guide/src/data/search';
import type { Entry } from './compact';

/** Few enough to look through when none of them may be right. */
export const closestShown = 5;

export type Closest = { by: 'meaning' | 'words'; matches: Match[] };

/** Tables that people look for. Linking tables, records of how data was made and older copies are not. */
export const canBeClosest = (entry: Entry): boolean =>
  !entry.linking && !entry.kept && entry.role !== 'evidence';

/** Tables close in meaning, best first, when the site can look for them and finds some. Otherwise those with some of the words. */
export function closest(entries: Entry[], query: string, meant: string[] = []): Closest {
  const offered = new Map(entries.filter(canBeClosest).map((entry) => [entry.id, entry] as const));
  const close = meant.flatMap((id) => {
    const entry = offered.get(id);
    return entry ? [{ entry, score: 0 }] : [];
  });
  return {
    by: close.length ? 'meaning' : 'words',
    matches: (close.length ? close : partly([...offered.values()], query)).slice(0, closestShown),
  };
}

export const closestSays: Record<Closest['by'], string> = {
  meaning:
    'None has every word you typed. These look closest in meaning, so check what each one holds.',
  words: 'None has every word you typed. These have some of them.',
};
