import type { Entry } from './types';
import { columnWords } from './words';

export type Match = { entry: Entry; score: number; why?: string };

const stem = (word: string) => word.replace(/(ies)$/, 'y').replace(/([^s])s$/, '$1');
const tokens = (text: string) => text.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean).map(stem);
const small = new Set(['the', 'of', 'and', 'a', 'in', 'for', 'to', 'by', 'on', 'data', 'dataset']);
export const words = (query: string) => {
  const all = tokens(query);
  const useful = all.filter((word) => !small.has(word));
  return useful.length ? useful : all;
};

/** Whether a title has every word that was typed. */
export const named = (entry: Entry, query: string) => { const title = tokens(entry.title); return words(query).every((word) => title.some((item) => item === word || (word.length > 3 && item.startsWith(word)))); };

/** What a title names: "votes" in "House and Senate roll-call votes" and in "Votes by member". */
const subject = (title: string) => tokens(title.split(/[(,:]|\s(?:of|by|for|from|in|per|on|with|to)\s/)[0] ?? '').at(-1);

/** Every word must match the title, the row meaning, the publisher or a column. Titles count most, above all when they name the thing itself. */
export function search(entries: Entry[], query: string): Match[] {
  const wanted = words(query);
  if (!wanted.length) return [];
  const found: Match[] = [];
  for (const entry of entries) {
    const title = tokens(entry.title);
    const row = tokens(entry.row ?? '');
    const publisher = tokens(entry.publisher);
    let score = 0;
    let why: string | undefined;
    const all = wanted.every((word) => {
      const begins = (list: string[]) => list.some((item) => item === word || (word.length > 3 && item.startsWith(word)));
      if (begins(title)) return (score += 10);
      if (begins(row)) return (score += 4);
      if (publisher.includes(word)) return (score += 3);
      const column = entry.columns.find((name) => begins(tokens(name.replaceAll('_', ' '))));
      if (column) {
        why ??= `Has a column named ${columnWords(column)}`;
        return (score += 1);
      }
      return false;
    });
    if (all) found.push({ entry, score: score + (title.length <= wanted.length + 2 ? 2 : 0) + (wanted.includes(subject(entry.title) ?? '') ? 3 : 0) + Math.min(entry.joins, 20) / 10, ...(why ? { why } : {}) });
  }
  return found.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
}
