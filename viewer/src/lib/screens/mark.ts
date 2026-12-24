/** Finds the words a link points at inside a long value, so the page can open at them. */

/** Longer than a sentence is a passage to read, not words to look for. */
const longestMark = 200;
/** What is shown on each side of the words when the whole value is too long to show. */
const around = 600;

/** The words in a row's address that a reader was sent to see. */
export const markAsked = (text: string | null): string | undefined =>
  text?.trim().slice(0, longestMark) || undefined;

/** Where the words start and end. Capitals and line breaks don't matter, because publishers wrap text differently. */
export function findMark(text: string, mark: string): [number, number] | undefined {
  const parts = mark.split(/\s+/).filter(Boolean);
  if (!parts.length) return undefined;
  const words = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const found = new RegExp(words.join('\\s+'), 'iu').exec(text);
  return found ? [found.index, found.index + found[0].length] : undefined;
}

export type Marked = { before: string; words: string; after: string };
/** The text around the words, or all of it. An ellipsis stands where text was left out. */
export function markedText(text: string, [from, to]: [number, number], whole: boolean): Marked {
  const start = whole || from <= around ? 0 : from - around;
  const end = whole || text.length - to <= around ? text.length : to + around;
  return {
    before: `${start ? '…' : ''}${text.slice(start, from)}`,
    words: text.slice(from, to),
    after: `${text.slice(to, end)}${end < text.length ? '…' : ''}`,
  };
}
