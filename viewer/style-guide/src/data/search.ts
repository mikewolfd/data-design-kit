import { statesIn, withoutStates, type State, type StateColumn } from './places';
import type { Entry } from './types';
import { columnWords } from './words';

export type Match = {
  entry: Entry;
  score: number;
  why?: string;
  /** Not about what was typed: a word was only met in the description or in a column's name, or the state is only one of the values in a column. */
  passing?: boolean;
  /** The table says nothing about the state that was typed, but this column holds states. */
  within?: { state: State; column: StateColumn };
};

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

/** Words a question is built from. On their own they say nothing about data. */
export const askingWords = new Set('about all any are as at be been between can did do does each from had has have how i is it its many me much my show than that their there these this those was were what when where which who whom whose why will with'.split(' '));
/** The words that say what a search is about: "voted" and "bill" in "Who voted for a bill?". */
const subjectOf = (query: string) => {
  const all = words(query);
  const telling = all.filter((word) => !askingWords.has(word));
  return telling.length ? telling : all;
};

/** The words a search looks for, each once and as its reader typed it: "Votes", where the search itself looks for "vote". */
export const typedWords = (query: string): string[] => {
  const typed = new Map<string, string>();
  for (const part of query.split(/[^A-Za-z0-9.]+/)) {
    const [word] = tokens(part);
    if (word && !typed.has(word)) typed.set(word, part.replace(/^\.+/, '').replace(/([^.]{2})\.+$/, '$1'));
  }
  return [...new Set(words(query))].map((word) => typed.get(word) ?? word);
};

/** What a search asks for besides a state, as typed: "evictions" in "How many evictions are there in New Mexico?". Nothing when its words were apart. */
export function topicOf(query: string): string | undefined {
  const states = new Set(statesIn(query).flatMap(({ name }) => tokens(name)));
  const said = typedWords(query).filter((word) => !askingWords.has(word.toLowerCase()) && !tokens(word).some((item) => states.has(item)));
  const topic = said.join(' ');
  return topic && query.toLowerCase().includes(topic.toLowerCase()) ? topic : undefined;
}
/** Each thing a search asks for, to try alone. A state's name stays in one piece. */
export const triedAlone = (query: string): string[] => {
  const states = statesIn(query);
  const inNames = new Set(states.flatMap(({ name }) => tokens(name)));
  return [...typedWords(query).filter((word) => !askingWords.has(word.toLowerCase()) && !tokens(word).some((item) => inNames.has(item))), ...states.map(({ name }) => name)];
};

/** Endings one word takes in its different forms: vote, voter, voting. */
const forms = new Set(['e', 'ed', 'er', 'or', 'ing']);
/** Endings only a longer word can lose and still mean the same: legislator, legislation, legislative. */
const longForms = new Set([...forms, 'ion', 'ation', 'ate', 'ive', 'ison', 'ory', 'ee', 'ist']);
/** Endings that need the whole word in front of them: Congress and congressional, but not general and generation. */
const added = new Set(['ed', 'er', 'or', 'ing', 'ion', 'ist', 'al', 'ial', 'ional', 'ment', 'ship']);

/** Words that end like another form of a word and mean something else: "housing" is homes, never the House. */
const apart = new Set(['house housing', 'form former', 'post postal', 'done donor', 'state statement', 'point pointer', 'unit united']);

/** Whether two words are forms of one word, such as "congressional" and "Congress". */
export function sameFamily(one: string, other: string): boolean {
  if (one.slice(0, 3) !== other.slice(0, 3) || apart.has([one, other].sort().join(' '))) return false;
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

/** Words and phrases that mean the same to an ordinary reader. Only add ones a reader would swap without a second thought. */
const sameMeaning = [
  ['legislator', 'lawmaker', 'congressman', 'congresswoman', 'member of Congress'],
  ['donation', 'contribution'],
  ['donor', 'contributor'],
  ['spending', 'expense', 'expenditure', 'disbursement'],
  ['nonprofit', 'charity', 'tax-exempt'],
  ['lawsuit', 'litigation'],
  ['law', 'statute'],
  ['doctor', 'physician'],
  ['tech', 'technology'],
  ['salary', 'pay'],
  ['senator', 'member of Congress'],
  ['representative', 'member of Congress'],
  ['election result', 'election return'],
  ['voting machine', 'voting equipment'],
  ['public law', 'law passed by Congress'],
  ['campaign finance', 'campaign money', 'campaign contribution', 'campaign donation', 'political contribution', 'political donation'],
].map((group) => group.map((phrase) => words(phrase)));

/** What was typed, cut into the words and phrases that are looked for one by one, each with the other ways to say it. */
type Part = { words: string[]; others: string[][] };
/* Only the listed words count, because "legislation" is no member of Congress. */
function partsOf(wanted: string[]): Part[] {
  const parts: Part[] = [];
  for (let at = 0; at < wanted.length; ) {
    const phrases = sameMeaning.flat().filter((phrase) => phrase.every((word, place) => wanted[at + place] === word));
    const size = Math.max(1, ...phrases.map((phrase) => phrase.length));
    const typed = wanted.slice(at, at + size);
    const said = typed.join(' ');
    parts.push({ words: typed, others: sameMeaning.flatMap((group) => { const ways = group.map((phrase) => phrase.join(' ')); return ways.includes(said) ? group.filter((_, place) => ways[place] !== said) : []; }) });
    at += size;
  }
  return parts;
}

/** Whether a typed word may be the start of a longer one that was never finished, such as "approp". "Bank" is no start of "bankruptcy", nor "media" of "median". */
const begins = (item: string, word: string) => word.length > 4 && item.length > word.length + 2 && item.startsWith(word);

/** How well a list of words has the one that was typed: 1 for the word, less for another form of it or a longer word that begins with it, 0 for neither. */
const fit = (list: string[], word: string) => (list.includes(word) ? 1 : list.some((item) => sameFamily(item, word)) ? 0.8 : list.some((item) => begins(item, word)) ? 0.5 : 0);

/** Shown text cut into pieces, with every piece that is a typed word, or a form of one, set apart. Those are the odd ones. */
export function marked(text: string, query: string): string[] {
  /* "New" in a title is no part of New Mexico. */
  const states = statesIn(query);
  const wanted = (states.length && !statesIn(text).some((state) => states.includes(state)) ? tokens(withoutStates(query)) : words(query)).filter((word) => word.length > 2 && !small.has(word) && !askingWords.has(word));
  const pieces = [''];
  for (const piece of text.split(/([a-z0-9]+)/i)) {
    const typed = tokens(piece).some((item) => wanted.some((word) => fit([item], word) > 0));
    if (typed) pieces.push(piece, '');
    else pieces[pieces.length - 1] += piece;
  }
  return pieces;
}

/** The name the publisher stores a dataset under, such as "daily-readings" in "weather/daily-readings". */
const storedName = (entry: Entry) => entry.id.slice(entry.id.indexOf('/') + 1);
/** Whether a title was only made from a name, because the publisher gave none. */
const isMade = (entry: Entry) => entry.madeFrom !== undefined && entry.title === columnWords(entry.madeFrom);
/** The names a dataset goes by. A made title is one of them, and can differ from the name it is stored under. */
const namesOf = (entry: Entry) => [storedName(entry), ...(isMade(entry) ? [entry.madeFrom!, entry.title] : [])].map(tokens);
/** Whether every word of one of its names was typed, and nothing else. */
const isStoredName = (entry: Entry, wanted: string[]) => namesOf(entry).some((name) => name.length === wanted.length && wanted.every((word) => fit(name, word)) && name.every((item) => fit(wanted, item)));

/** Whether a dataset was asked for by name: its title has every word that was typed, or they are its stored name. */
export const named = (entry: Entry, query: string) => { const wanted = subjectOf(query); const title = tokens(entry.title); return wanted.every((word) => fit(title, word)) || isStoredName(entry, wanted); };

/** What a title names: "votes" in "House and Senate roll-call votes" and in "Votes by member", and both in "Bills and resolutions in Congress". */
const subjects = (title: string) => (title.split(/[(,:]|\s(?:of|by|for|from|in|per|on|with|to)\s/)[0] ?? '').split(/\sand\s/).flatMap((part) => tokens(part).slice(-1));

/** Every word must match the title, the stored name, the row meaning, the publisher, the description or a column, or a word that means the same must. Titles count most, above all when they name the thing itself. A state can also be a value in a column of states. */
export function search(entries: Entry[], query: string): Match[] {
  const places = statesIn(query);
  const rest = places.length ? withoutStates(query) : query;
  /* "Data in New Mexico" asks for the state alone. */
  const only = places.length > 0 && tokens(rest).every((word) => small.has(word) || askingWords.has(word));
  const wanted = only ? [] : subjectOf(rest);
  const parts = partsOf(wanted);
  if (!parts.length && !places.length) return [];
  const found: Match[] = [];
  const meant: Match[] = [];
  /* The lowest score of a table that has every typed word in its title, name or row meaning. */
  let floor = Infinity;
  for (const entry of entries) {
    /* A title made from the stored name was never written for readers, so its words count only as a name's. */
    const made = isMade(entry);
    const title = made ? [] : tokens(entry.title);
    const name = namesOf(entry).flat();
    const row = tokens(entry.row ?? '');
    const publisher = tokens(entry.publisher);
    const also = (entry.also ?? []).flatMap(tokens);
    const byName = !places.length && isStoredName(entry, wanted);
    let about: string[] | undefined;
    let score = 0;
    let why: string | undefined;
    let swapped = false;
    let passing = false;
    let within: Match['within'];
    /** What one word adds from the places that say what a table is about. */
    const strong = (word: string): { adds: number; why?: string } => {
      const inTitle = fit(title, word);
      if (inTitle) return { adds: 10 * inTitle };
      const inName = fit(name, word);
      if (inName) return { adds: (byName ? 10 : 7) * inName, ...(made ? {} : { why: `Stored under the name ${storedName(entry)}` }) };
      const inAlso = fit(also, word);
      if (inAlso) return { adds: 6 * inAlso, why: 'Its publisher also calls it by that name' };
      const inRow = fit(row, word);
      if (inRow) return { adds: 4 * inRow };
      return { adds: publisher.includes(word) ? 3 : 0 };
    };
    /** What one word adds where it is only met in passing. */
    const weak = (word: string): { adds: number; why?: string } => {
      about ??= tokens(entry.about ?? '');
      const inAbout = fit(about, word);
      if (inAbout) return { adds: 2 * inAbout, why: 'Mentioned in its description' };
      const column = entry.columns.find((item) => fit(tokens(item.replaceAll('_', ' ')), word));
      const named = column ?? entry.columnsAlso?.find(({ name }) => fit(tokens(name), word))?.column;
      return named ? { adds: 1, why: `Has a column named ${columnWords(named)}` } : { adds: 0 };
    };
    const all = parts.every(({ words: typed, others }) => {
      const sure = typed.map(strong);
      if (sure.every(({ adds }) => adds)) {
        for (const one of sure) { score += one.adds; why ??= one.why; }
        return true;
      }
      const means = (list: string[]) => others.some((phrase) => phrase.every((word) => list.includes(word)));
      /* Below the word itself in a title or row, above most passing mentions in a description or a column. */
      const swap = means(title) || means(name) ? 2.5 : means(row) ? 2.2 : 0;
      if (swap) {
        swapped = true;
        why = `Uses ${typed.length > 1 ? 'words' : 'a word'} with the same meaning`;
        /* A whole phrase in a title says more than one of its words there and the other in passing. */
        return (score += typed.length > 1 ? 2.6 * swap * typed.length : swap);
      }
      const met = typed.map((word, at) => (sure[at]!.adds ? sure[at]! : weak(word)));
      if (met.every(({ adds }) => adds)) {
        passing = true;
        for (const one of met) { score += one.adds; if (!swapped) why ??= one.why; }
        return true;
      }
      about ??= tokens(entry.about ?? '');
      if (means(about)) {
        swapped = true;
        passing = true;
        why = 'Its description uses a word with the same meaning';
        return (score += 0.5 * typed.length);
      }
      return false;
    });
    if (!all) continue;
    const here = places.every((state) => {
      const names = (text = '') => statesIn(text).includes(state);
      if (!made && names(entry.title)) return (score += 10);
      if (namesOf(entry).some((item) => names(item.join(' ')))) return (score += 7);
      if (names(entry.row)) return (score += 4);
      const column = entry.states?.[0];
      /* A table that names other states is about those, whatever its column could hold. */
      const said = `${entry.title} ${storedName(entry)} ${entry.row ?? ''} ${entry.about ?? ''}`;
      const others = !/\b(?:50|all|every) states?\b/i.test(said) && statesIn(said).some((other) => !places.includes(other));
      passing = true;
      if (names(entry.about)) {
        if (!swapped) why ??= 'Mentioned in its description';
        return (score += 2);
      }
      if (!column || others) return false;
      within = { state, column };
      /* A table that counts by place says more about one state than a list of addresses does. */
      const byPlace = title.some((word) => /^(state|county|district)$/.test(word)) ? 1.5 : 0;
      return (score += 1 + byPlace + (made ? 0 : 1) + (/^state/i.test(column.column) ? 0.5 : 0));
    });
    if (!here) continue;
    const match = { entry, ...(why ? { why } : {}), ...(passing ? { passing } : {}), ...(within ? { within } : {}) };
    /* The extra points are for tables called what was typed, so a word that only means the same earns none. */
    if (swapped) {
      meant.push({ ...match, score: score + Math.min(entry.joins, 20) / 50 });
      continue;
    }
    if (parts.length) {
      if (!made && title.length <= wanted.length + 2) score += 2;
      if (!made && subjects(entry.title).some((subject) => wanted.some((word) => sameFamily(subject, word)))) score += 3;
      if (byName) score += 4;
    }
    score += Math.min(entry.joins, 20) / (within ? 50 : 10);
    if (!passing) floor = Math.min(floor, score);
    found.push({ ...match, score });
  }
  /* They move down together, so none passes a table that uses the typed words themselves. */
  const down = Math.max(0, Math.max(...meant.map((match) => match.score)) - floor + 0.01);
  for (const match of meant) found.push({ ...match, score: match.score - down });
  return found.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
}

/** For when nothing has every word: the tables with at least two of the things typed, best first. A word few tables use counts for more. One word alone brings up too much that has nothing to do with the search. */
export function partly(entries: Entry[], query: string): Match[] {
  const near = new Map<string, { match: Match; score: number; met: number }>();
  for (const word of triedAlone(query)) {
    const having = search(entries, word);
    const rare = Math.log(1 + entries.length / (1 + having.length));
    for (const match of having) {
      const one = near.get(match.entry.id) ?? { match, score: 0, met: 0 };
      const score = one.score + rare * (match.passing ? 0.4 : 1) * (1 + match.score / 20);
      near.set(match.entry.id, { ...one, score, met: one.met + 1 });
    }
  }
  return [...near.values()]
    .filter(({ met }) => met > 1)
    .map(({ match: { entry }, score }) => ({ entry, score }))
    .sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
}
