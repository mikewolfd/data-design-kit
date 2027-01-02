/**
 * Sorts a publisher's words into the ones written for people and the ones written for computers. Nothing is
 * rewritten or dropped: a page shows the first kind and folds the second away, and text for assistants keeps both.
 */
import { traceName } from './hashes';

/** Signs of text that only makes sense beside the files themselves. */
const signs = [
  /\burn:/i,
  /* Fingerprints, such as "a9d2acd1dcfdcf24". */
  /\b(?=[\da-f]*\d)(?=[\da-f]*[a-f])[\da-f]{12,}\b/i,
  /\bSHA-?\d+\b/i,
  /* Stored names, such as "county_fips_2020", and tests on them. */
  /(?<![\w.-])[A-Za-z]\w*_\w+/,
  /\w\s*(==|!=|>=|<=)\s*\S/,
  /\w=(['"]\w|\w+['"]|True|False|None|NULL)/,
  /\bNULL\b|\bNaN\b/,
  /\bowl:\w+/,
  /\b[\w-]+\.(parquet|csv|tsv|tab|json|sqlite\d?|zip|xml|py)\b/i,
  /\b(fail-closed|schema parity|ODCS|schema declarations?|Arrow)\b/i,
  /\bredistribut(?:e|ion)\s+(?:clearance|check|checklist|review|approval)\b/i,
  /\b(?:clearance|internal)\s+checklist\b/i,
  /\b\[[ xX]\]\s+/,
  /\bL\d\b/,
];
/** Whether a sentence is about files, stored names or checks, and not about what the data says. */
export const forComputers = (sentence: string): boolean =>
  signs.some((sign) => sign.test(sentence.replace(/https?:\/\/\S+/g, '')));

/** Words that tell a reader what not to do, what to check first or what isn't there. */
const warnings =
  /\b(must|never|cannot|avoid|unless|beware|caution|exclud\w+|omit\w*|missing|incomplete|understat\w*|overstat\w*|misread|undercount\w*|over-?report\w*|bias\w*|uncertain\w*|suppress\w*|filter|check|inspect|prefer|only|before (?!20|19)\w+ing|(?:do|does|did|is|are|was|were|has|have|should|can|could|may|will)(?: not|n[’']t))\b|\bcan[’']t\b|^not\b|\bnot (?:a|an|the|directly|comparable|covered|included|all|every)\b/i;
/** Whether a sentence could change what someone does with the data. A page never folds one, whatever names it holds. */
export const warnsPeople = (sentence: string): boolean =>
  warnings.test(sentence) || /\bNOT\b/.test(sentence);

/** The points in "U.S.", "v.", "Sec." and "et al." don't end a sentence. */
const between = /(?<=(?<!\b(?:[A-Z]|v|vs|al|No|Sec|Dr|St|e\.g|i\.e))[.!?])\s+(?=["“(]?[A-Z\d])/;
export const sentencesOf = (text: string): string[] =>
  text
    .split(/\n+/)
    .flatMap((line) => line.trim().split(between))
    .filter(Boolean);

export type Sorted = { people: string; computers: string };
/**
 * The sentences for people and the ones for computers, each in the publisher's order. In a warning, or a list of
 * what is left out, a sentence that warns stays with the ones for people.
 */
export function sortWords(text: string, { warning = false } = {}): Sorted {
  const people: string[] = [];
  const computers: string[] = [];
  for (const sentence of sentencesOf(text))
    (forComputers(sentence) && !(warning && warnsPeople(sentence)) ? computers : people).push(
      sentence,
    );
  return { people: people.join(' '), computers: computers.join(' ') };
}

/** Whole sentences from the start of a text, as many as fit. The first always comes, however long it is. */
export function openingOf(text: string, most = 320): string {
  const [first = '', ...rest] = sentencesOf(text);
  let said = first;
  for (const sentence of rest) {
    if (said.length + sentence.length + 1 > most) break;
    said += ` ${sentence}`;
  }
  return said;
}

/** What is left of `text` once the sentences in `said` are taken out. */
export const withoutSaid = (text: string, said: string): string => {
  const known = new Set(sentencesOf(said));
  return sentencesOf(text)
    .filter((sentence) => !known.has(sentence))
    .join(' ');
};

/** What one row is, as a sentence of its own: "One vote held in one chamber." becomes "Each row is one vote…". */
export const eachRow = (meaning: string): string =>
  /^(One|A|An)\s/.test(meaning)
    ? `Each row is ${meaning.charAt(0).toLowerCase()}${meaning.slice(1)}`
    : `Each row: ${meaning}`;

/** A description on a card. “One filing.” says too little by itself, and anything longer already says what it is. */
export const rowSays = (text: string): string =>
  /^One\s(?!row\b)/.test(text) ? eachRow(text) : text;

/** A column that helps a computer follow a row back to its file and tells a reader nothing. */
export const traceColumn = (name: string): boolean =>
  traceName.test(name.replace(/([a-z\d])([A-Z])/g, '$1_$2'));

const squashed = (text: string) => text.toLowerCase().replace(/[^a-z\d]+/g, '');
/** Whether a column's description only repeats its name, as in "polls column 'state_name' (state name; unit/scale: text/code)." */
export function saysNothing(name: string, says: string): boolean {
  const filled = /^\S+ column '([^']+)' \(([^;]*); unit\/scale: [^)]*\)\.?$/.exec(says);
  if (filled) return squashed(filled[1]!) === squashed(filled[2]!);
  return squashed(name) === squashed(says);
}
