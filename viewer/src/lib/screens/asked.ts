/** What a question typed in someone's own words could be answered with. It only looks for the same words. It never guesses an answer. */
import { sameFamily, search, words } from '../../../style-guide/src/data/search';
import type { Choices, Plain, PlainId, Question } from './ask';
import type { Entry } from './compact';
import type { Column } from './names';

/** Words that ask, and say nothing about the subject. */
const asking = new Set(
  words(
    `how many much what which who whom whose when where why did does do done was were is are be been
    has have had can could would should will there their they them this that these those it its with from as at or not
    no any all each every per me my i we you your us our show tell list find give get see look know want need like
    most least more less than highest lowest largest smallest biggest greatest top maximum minimum number count
    total row rows table tables value values about over between during since last latest recent new ever high higher low lower large larger small smaller big bigger`,
  ),
);
const mostWords = 12;
export const longestQuestion = 300;

/** The words of a question that say what it is about, each once. */
export const subjectWords = (typed: string): string[] =>
  [...new Set(words(typed))]
    .filter((word) => word.length > 1 && !asking.has(word))
    .slice(0, mostWords);

const has = (list: string[], word: string) => list.some((item) => sameFamily(item, word));

/** `strong` is a match in what the item is about, not only in passing. */
type Found<T> = { item: T; strength: number; strong: boolean }[];
/**
 * Puts the items that share the most telling words first. A word that few items have says more than one that many
 * have. An item needs half of what the known words say, and one of them in its title or in what one row is.
 */
function ranked<T>(wanted: string[], finds: (word: string) => Found<T>): T[] {
  const totals = new Map<T, { covered: number; score: number; strong: boolean }>();
  let known = 0;
  for (const word of wanted) {
    const found = finds(word);
    if (!found.length) continue;
    const says = 1 / Math.log2(1 + found.length);
    /* A word that is only ever met in passing says nothing about which item is meant, so none is held to it. */
    if (found.some(({ strong }) => strong)) known += says;
    for (const { item, strength, strong } of found) {
      const now = totals.get(item) ?? { covered: 0, score: 0, strong: false };
      totals.set(item, {
        covered: now.covered + says,
        score: now.score + says * strength,
        strong: now.strong || strong,
      });
    }
  }
  return [...totals]
    .filter(([, { covered, strong }]) => strong && covered >= known / 2)
    .sort(([, a], [, b]) => b.score - a.score)
    .map(([item]) => item);
}

/** The publishers' questions that ask about the same things, best first. */
export function likeQuestions(typed: string, questions: Question[]): Question[] {
  const texts = questions.map((question) => ({
    question,
    title: words(question.title),
    rest: words(
      [
        question.says,
        question.row,
        ...question.blanks.map((blank) => blank.label),
        ...question.inputs.map((input) => input.title),
      ].join(' '),
    ),
  }));
  return ranked(subjectWords(typed), (word) =>
    texts.flatMap(({ question, title, rest }) => {
      const strength = has(title, word) ? 1 : has(rest, word) ? 0.4 : 0;
      return strength ? [{ item: question, strength, strong: true }] : [];
    }),
  );
}

/** The tables that hold the same things, best first. Each word is looked up the way the Find page does it. */
export function likeTables(typed: string, entries: Entry[]): Entry[] {
  const open = entries.filter((entry) => !entry.kept);
  return ranked(subjectWords(typed), (word) => {
    const found = search(open, word);
    const best = found[0]?.score ?? 1;
    return found.map(({ entry, score }) => ({
      item: entry as Entry,
      strength: score / best,
      strong: has(words(`${entry.title} ${entry.row ?? ''}`), word),
    }));
  });
}

export type Ready = { title: string; with: { q: PlainId } & Choices };

const highest = /\b(most|highest|largest|biggest|greatest|top|maximum|max)\b/i;
const lowest = /\b(least|lowest|smallest|fewest|minimum|min)\b/i;

/** The plain questions about one table whose blanks the typed words already fill. */
export function readyOf(typed: string, plain: Plain): Ready[] {
  const wanted = words(typed);
  /* Every word of a column's name has to be there, so "state" never stands for "state tax". The longest name wins. */
  const named = (columns: Column[]) =>
    columns
      .map((column) => ({ column, parts: words(column.label) }))
      .filter(({ parts }) => parts.length > 0 && parts.every((part) => has(wanted, part)))
      .sort((a, b) => b.parts.length - a.parts.length)
      .map(({ column }) => column);
  const way = highest.test(typed) ? 'highest' : lowest.test(typed) ? 'lowest' : undefined;
  const quoted = /["“]([^"”]{2,80})["”]/.exec(typed)?.[1]?.trim();
  const [text] = plain.texts;
  return [
    ...(way
      ? named(plain.amounts).map(({ name, label }): Ready => ({
          title: `Which rows have the ${way} ${label}?`,
          with: { q: 'most', 'with.column': name, 'with.way': way },
        }))
      : []),
    ...(quoted && text
      ? [
          {
            title: `Which rows mention “${quoted}” in ${text.label}?`,
            with: { q: 'mention' as const, 'with.column': text.name, 'with.text': quoted },
          },
        ]
      : []),
    ...named(plain.counts).map(({ name, label }): Ready => ({
      title: `How many rows are there for each ${label}?`,
      with: { q: 'count', 'with.column': name },
    })),
  ].slice(0, 3);
}
