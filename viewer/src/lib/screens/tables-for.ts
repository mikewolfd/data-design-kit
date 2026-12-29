/** Which tables an assistant is told about for a question in words, in every catalog at once. */
import { partly, search, triedAlone, type Match } from '../../../style-guide/src/data/search';
import type { Entry } from '../../../style-guide/src/data/types';

const mostWords = 6;

export type Tables = {
  found: Match[];
  /** The words some table is about, when no table is about all of them. */
  matchedWords: string[];
  /** The words that were looked for one by one. */
  words: string[];
};

/**
 * A table has to match every word, so "insulin bills" finds none, and "county voting equipment" finds only a table
 * that mentions all three in passing. The tables about some of the words are then worth more than that one.
 */
export function tablesFor(entries: Entry[], query: string): Tables {
  const whole = search(entries, query);
  const words = whole.some(({ passing }) => !passing) ? [] : triedAlone(query).slice(0, mostWords);
  const single =
    words.length > 1 ? words.map((word) => ({ word, found: search(entries, word) })) : [];
  if (!single.length) return { found: whole, matchedWords: [], words: [] };
  const about = new Map(
    single.map(({ word, found }) => [
      word,
      new Set(found.filter(({ passing }) => !passing).map(({ entry }) => entry.id)),
    ]),
  );
  const isAbout = (id: string) => words.filter((word) => about.get(word)!.has(id));
  const several = partly(entries, query).filter(({ entry }) => isAbout(entry.id).length > 0);
  const wordsAbout = single.filter(({ word }) => about.get(word)!.size > 0);
  const matched = wordsAbout.length
    ? wordsAbout
    : whole.length
      ? []
      : single.filter(({ found }) => found.length > 0);
  const interleaved = matched
    .flatMap(({ found }) => found.map((match, rank) => ({ match, rank })))
    .sort((a, b) => a.rank - b.rank)
    .map(({ match }) => match);
  const aboutSingle = interleaved.filter(({ passing }) => !passing);
  const passingSingle = interleaved.filter(({ passing }) => passing);
  const seen = new Set<string>();
  return {
    found: [...several, ...aboutSingle, ...whole, ...passingSingle].filter(
      ({ entry }) => !seen.has(entry.id) && seen.add(entry.id),
    ),
    matchedWords: matched.map(({ word }) => word),
    words,
  };
}
