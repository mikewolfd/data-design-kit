import type { Entry } from './types';
import { columnWords } from './words';

export type Match = { entry: Entry; score: number; why?: string };

const stem = (word: string) => !word.endsWith('s') ? word : word.replace(/ies$/, 'y').replace(/(x|ch|sh|ss)es$/, '$1').replace(/([^s])s$/, '$1');
/* A sentence's last word keeps its full stop when split, and "U.S." is the same word as "US". */
const bare = (word: string) => !word.includes('.') ? word : word.replace(/^\.+|\.+$/g, '').replace(/^(?:[a-z]\.)+[a-z]$/, (letters) => letters.replaceAll('.', ''));
const tokens = (text: string) => text.toLowerCase().split(/[^a-z0-9.]+/).map((word) => stem(bare(word))).filter(Boolean);
const small = new Set(['the', 'of', 'and', 'a', 'in', 'for', 'to', 'by', 'on', 'data', 'dataset']);
export const words = (query: string) => {
  const all = tokens(query);
  const useful = all.filter((word) => !small.has(word));
  return useful.length ? useful : all;
};

/** Endings one word takes in its different forms: vote, voter, voting. */
const forms = new Set(['e', 'ed', 'er', 'or', 'ing']);
/** Endings only a longer word can lose and still mean the same: legislator, legislation, legislative. */
const longForms = new Set([...forms, 'ion', 'ation', 'ate', 'ive', 'ison', 'ory', 'ee', 'ist']);
/** Endings that need the whole word in front of them: Congress and congressional, but not general and generation. */
const added = new Set(['ed', 'er', 'or', 'ing', 'ion', 'ist', 'al', 'ial', 'ional', 'ment', 'ship']);

/** Whether two words are forms of one word, such as "congressional" and "Congress". */
export function sameFamily(one: string, other: string): boolean {
  if (one.slice(0, 3) !== other.slice(0, 3)) return false;
  const [short, long] = one.length <= other.length ? [one, other] : [other, one];
  if (short === long) return true;
  if (short.length > 3 && long.startsWith(short) && added.has(long.slice(short.length))) return true;
  let shared = 0;
  while (shared < short.length && short[shared] === long[shared]) shared += 1;
  for (let at = shared; at >= 3; at -= 1) {
    const endings = at >= 5 ? longForms : forms;
    if (endings.has(short.slice(at)) && endings.has(long.slice(at))) return true;
  }
  return false;
}

/** How well a list of words has the one that was typed: 1 for the word or its beginning, less for another form of it, 0 for neither. */
const fit = (list: string[], word: string) =>
  list.some((item) => item === word || (word.length > 3 && item.startsWith(word))) ? 1 : list.some((item) => sameFamily(item, word)) ? 0.8 : 0;

/** Shown text cut into pieces, with every piece that is a typed word, or a form of one, set apart. Those are the odd ones. */
export function marked(text: string, query: string): string[] {
  const wanted = words(query).filter((word) => word.length > 2);
  const pieces = [''];
  for (const piece of text.split(/([a-z0-9]+)/i)) {
    const typed = tokens(piece).some((item) => wanted.some((word) => fit([item], word) > 0));
    if (typed) pieces.push(piece, '');
    else pieces[pieces.length - 1] += piece;
  }
  return pieces;
}

/** The name the publisher stores a dataset under, such as "congress-bills" in "spicygov/congress-bills". */
const storedName = (entry: Entry) => entry.id.slice(entry.id.indexOf('/') + 1);
/** Whether every word of the stored name was typed, and nothing else. */
const isStoredName = (entry: Entry, wanted: string[]) => { const name = tokens(storedName(entry)); return name.length === wanted.length && wanted.every((word) => fit(name, word)) && name.every((item) => fit(wanted, item)); };

/** Whether a dataset was asked for by name: its title has every word that was typed, or they are its stored name. */
export const named = (entry: Entry, query: string) => { const wanted = words(query); const title = tokens(entry.title); return wanted.every((word) => fit(title, word)) || isStoredName(entry, wanted); };

/** What a title names: "votes" in "House and Senate roll-call votes" and in "Votes by member", and both in "Bills and resolutions in Congress". */
const subjects = (title: string) => (title.split(/[(,:]|\s(?:of|by|for|from|in|per|on|with|to)\s/)[0] ?? '').split(/\sand\s/).flatMap((part) => tokens(part).slice(-1));

/** Every word must match the title, the stored name, the row meaning, the publisher, the description or a column. Titles count most, above all when they name the thing itself. */
export function search(entries: Entry[], query: string): Match[] {
  const wanted = words(query);
  if (!wanted.length) return [];
  const found: Match[] = [];
  for (const entry of entries) {
    const title = tokens(entry.title);
    const name = tokens(storedName(entry));
    const row = tokens(entry.row ?? '');
    const publisher = tokens(entry.publisher);
    const byName = isStoredName(entry, wanted);
    let about: string[] | undefined;
    let score = 0;
    let why: string | undefined;
    const all = wanted.every((word) => {
      const inTitle = fit(title, word);
      if (inTitle) return (score += 10 * inTitle);
      const inName = fit(name, word);
      if (inName) {
        why ??= `Stored under the name ${storedName(entry)}`;
        return (score += (byName ? 10 : 7) * inName);
      }
      const inRow = fit(row, word);
      if (inRow) return (score += 4 * inRow);
      if (publisher.includes(word)) return (score += 3);
      about ??= tokens(entry.about ?? '');
      const inAbout = fit(about, word);
      if (inAbout) {
        why ??= 'Mentioned in its description';
        return (score += 2 * inAbout);
      }
      const column = entry.columns.find((item) => fit(tokens(item.replaceAll('_', ' ')), word));
      if (column) {
        why ??= `Has a column named ${columnWords(column)}`;
        return (score += 1);
      }
      return false;
    });
    if (!all) continue;
    if (title.length <= wanted.length + 2) score += 2;
    if (subjects(entry.title).some((subject) => wanted.some((word) => sameFamily(subject, word)))) score += 3;
    if (byName) score += 4;
    found.push({ entry, score: score + Math.min(entry.joins, 20) / 10, ...(why ? { why } : {}) });
  }
  return found.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
}
