/** Values the way a page's front says them: rounded, in words, and short. The Rows page and every download keep them exact. */
import { isExactNumber } from '../../domain/exact';
import { isHash, shortHash } from './hashes';
import {
  blankWords,
  cell,
  groupIn,
  isGroup,
  notMeasured,
  partsText,
  plainName,
  shownText,
  valueText,
  type Row,
} from './rows';

const usual = 2;
const most = 6;
/** Numbers whose every digit counts, because they name something. */
const naming =
  /(^|[_\s.-])(ids?|key|code|number|num|no|version|section|part|paragraph|cite|citation|cfr|usc)$/i;
/** Two decimals of a degree is a kilometre. Five is a metre. */
const placeName = /(^|[_\s.-])(lat|lon|lng|long|latitude|longitude)$/i;

const formats = new Map<number, Intl.NumberFormat>();
function format(decimals: number): Intl.NumberFormat {
  const kept = formats.get(decimals);
  if (kept) return kept;
  const made = new Intl.NumberFormat('en-US', {
    maximumFractionDigits: decimals,
    useGrouping: false,
  });
  formats.set(decimals, made);
  return made;
}

/** A number with this many decimals at most. One too small for them keeps three digits, so it never reads as zero. */
export function roundedNumber(exact: string, decimals = usual): string {
  if (!/[.e]/i.test(exact)) return exact;
  if (/^-?\d+\.\d+$/.test(exact) && exact.length - exact.indexOf('.') - 1 <= decimals) return exact;
  const number = Number(exact);
  const size = Math.abs(number);
  if (!Number.isFinite(number)) return exact;
  if (!size) return /[1-9]/.test(exact.split(/e/i)[0]!) ? exact : '0';
  if (size >= 1e15 || size < 1e-6)
    return String(Number(number.toPrecision(3)).toExponential()).replace('e+', 'e');
  let wanted = size < 0.1 ? Math.max(decimals, Math.ceil(-Math.log10(size)) + 2) : decimals;
  /* The text is rounded, not the number, so a long amount keeps its digits. */
  const say = () => format(wanted).format(exact as `${number}`);
  /* A share just under the whole is not the whole. */
  while (size < 1 && Math.abs(Number(say())) === 1 && wanted < 12) wanted += 1;
  return say();
}

const amountName =
  /(^|[_\s.-])(amount|total|sum|cost|price|paid|spending|spent|income|expenses?|revenue|value|budget|obligations?|outlays?|population|households|votes?|ballots?|voters?|claims|beneficiaries|count|rows|usd|dollars)([_\s.-]|$)/i;
/**
 * Whether a column's numbers are amounts, which are easier to read as 12,970,296,347. A number that names something,
 * such as a provider or a district, never gets commas. Where the name doesn't tell, numbers with cents are amounts, and
 * so are whole ones that differ in length, because the codes of one list are as long as each other.
 */
export function hasAmounts(column: string, texts: string[]): boolean {
  const name = plainName(column);
  if (naming.test(name) || placeName.test(name) || notMeasured.test(name)) return false;
  return (
    amountName.test(name) ||
    texts.some((text) => /\.\d/.test(text)) ||
    (texts.length > 4 && new Set(texts.map((text) => text.replace('-', '').length)).size > 1)
  );
}

/** A number with commas, from five digits up. A shorter one reads well as it is, and may be a year. */
export const withCommas = (text: string): string =>
  /^-?\d{5,}(\.\d+)?$/.test(text)
    ? text.replace(/^(-?\d+)/, (whole) => whole.replace(/\B(?=(\d{3})+$)/g, ','))
    : text;

export const numberText = (value: unknown): string | undefined =>
  isExactNumber(value) ? value.$number : typeof value === 'number' ? String(value) : undefined;

/** How many decimals a column needs. More than two only where two would make most of its different values look the same. */
function decimalsOf(rows: Row[], column: string): number | undefined {
  const name = plainName(column);
  if (naming.test(name)) return undefined;
  if (placeName.test(name)) return 5;
  const texts = new Set(rows.flatMap((row) => numberText(cell(row, column)) ?? []));
  for (let decimals = usual; decimals <= most; decimals += 1) {
    const left = new Set([...texts].map((text) => roundedNumber(text, decimals))).size;
    if (left >= texts.size / 2 && (left > 1 || texts.size < 2)) return decimals;
  }
  return usual;
}

export type Easy = {
  text: string;
  /** The publisher's own value, where the text leaves some of it out. */
  exact?: string;
};

/** How to say the values of one column. The rows say how many decimals it needs. */
export function easyValues(rows: Row[], column: string): (value: unknown) => Easy {
  const decimals = decimalsOf(rows, column);
  const amounts = hasAmounts(
    column,
    rows.flatMap((row) => numberText(cell(row, column)) ?? []),
  );
  return (value) => {
    const number = numberText(value);
    if (number !== undefined) {
      const text = decimals === undefined ? number : roundedNumber(number, decimals);
      const said = amounts ? withCommas(text) : text;
      return text === number ? { text: said } : { text: said, exact: number };
    }
    if (isHash(value)) return { text: shortHash(value), exact: value };
    const group = groupIn(value);
    if (group)
      return {
        text: partsText(group, (item) => {
          const inner = numberText(item);
          return inner === undefined
            ? isHash(item)
              ? shortHash(item)
              : shownText(item)
            : roundedNumber(inner);
        }),
      };
    return { text: shownText(value) };
  };
}
/** Whether a number of these columns loses digits in the rows on show. A shortened code isn't a number. */
export const roundsNumbers = (rows: Row[], shown: Row[], columns: string[]): boolean =>
  columns.some((column) => {
    const say = easyValues(rows, column);
    return shown.some((row) => {
      const { exact } = say(cell(row, column));
      return exact !== undefined && !isHash(exact);
    });
  });
export const easyTexts = (rows: Row[], column: string): ((value: unknown) => string) => {
  const say = easyValues(rows, column);
  return (value) => say(value).text;
};

/** A cell of the Rows page: the value as it is kept, with a list or group as the start of its JSON. */
export function rawText(value: unknown): string {
  if (!isGroup(value) || blankWords(value)) return shownText(value);
  const text = valueText(value);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}
