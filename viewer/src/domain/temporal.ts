import { exactToIntegralBigInt, isObject } from './exact';

/** Ticks per second of each timestamp unit. */
export const TICKS = { s: 1n, ms: 1_000n, us: 1_000_000n, ns: 1_000_000_000n };
export type TimeUnit = keyof typeof TICKS;

// Text without an offset is UTC. The local reader writes a zoned column in UTC too, and names the
// zone after a space: '2026-03-09T17:00:00 [America/New_York]', or via RFC 9557 offset+zone.
const ISO_INSTANT =
  /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:[.,](\d+))?)?(?:(?:(Z)|([+-]\d\d):?(\d\d))(?:\s*\[[^\]]+\])?| \[[^\]]+\])?)?$/i;

/** Parse `YYYY-MM-DD` strictly by round-tripping UTC calendar fields; returns days since 1970-01-01. */
export function parseIsoDateDays(raw: string): number | undefined {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(raw);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) {
    return undefined;
  }
  return Math.trunc(dt.getTime() / 86_400_000);
}

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const CLOCK = String.raw`(?:,?\s+(\d{1,2}):(\d\d)(?::(\d\d))?\s*([AP]M)?)?`;
const DAY_FIRST = new RegExp(
  String.raw`^(\d{1,2})[-\s]([A-Z]{3,9})\.?[-,\s]\s*(\d{4})${CLOCK}$`,
  'i',
);
const MONTH_FIRST = new RegExp(String.raw`^([A-Z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})${CLOCK}$`, 'i');

/**
 * Milliseconds since 1970 for a date kept as text, with its time of day where it has one: `2026-12-21`,
 * `21-Dec-2026` or `September 30, 2026,  09:29 PM`. A date of numbers alone, such as 3/4/2026, can be read
 * two ways, so it is not read at all. A time without a zone counts as UTC.
 */
export function textTime(text: string): number | undefined {
  if (/^\d{4}-\d{2}(-\d{2})?([T ]\d{2}:\d{2}.*)?$/.test(text)) {
    /* February 30 is not a day, and a browser would quietly read it as March 2. */
    if (/^\d{4}-\d{2}-\d{2}/.test(text) && parseIsoDateDays(text.slice(0, 10)) === undefined)
      return undefined;
    const time = Date.parse(
      /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)
        ? `${text.replace(' ', 'T')}Z`
        : text.replace(' ', 'T'),
    );
    return Number.isNaN(time) ? undefined : time;
  }
  const dayFirst = DAY_FIRST.exec(text);
  const parts = dayFirst ?? MONTH_FIRST.exec(text);
  if (!parts) return undefined;
  const [day, name] = dayFirst ? [parts[1]!, parts[2]!] : [parts[2]!, parts[1]!];
  const word = name.toLowerCase();
  const month = MONTHS.findIndex(
    (full) =>
      word === full || word === full.slice(0, 3) || (word === 'sept' && full === 'september'),
  );
  const days =
    month < 0
      ? undefined
      : parseIsoDateDays(
          `${parts[3]}-${String(month + 1).padStart(2, '0')}-${day.padStart(2, '0')}`,
        );
  if (days === undefined) return undefined;
  const [hour, minute, second] = [
    Number(parts[4] ?? 0),
    Number(parts[5] ?? 0),
    Number(parts[6] ?? 0),
  ];
  const half = parts[7]?.toUpperCase();
  if (minute > 59 || second > 59 || (half ? hour < 1 || hour > 12 : hour > 23)) return undefined;
  const hours = half ? (hour % 12) + (half === 'PM' ? 12 : 0) : hour;
  return days * 86_400_000 + ((hours * 60 + minute) * 60 + second) * 1000;
}

/** Whole days since 1970 in a reader's own date value, such as `{ type: 'date', days }`. */
export function exactDateDays(value: unknown): bigint | undefined {
  return isObject(value) && value.type === 'date' ? exactToIntegralBigInt(value.days) : undefined;
}

/** A reader's own date value as `YYYY-MM-DD`. Anything else is returned as it is. */
export function dateText(value: unknown): unknown {
  const at = Number(exactDateDays(value)) * 86_400_000;
  return Number.isNaN(at) || Math.abs(at) > 8.64e15
    ? value
    : new Date(at).toISOString().split('T')[0];
}

/** A reader's own timestamp in words, with every digit it carries. The reader names no time zone, so neither does this. */
export function timestampText(value: unknown): string | undefined {
  if (!isObject(value)) return undefined;
  const instant = exactInstant(value);
  if (!instant) return undefined;
  const { ticks, perSecond } = instant;
  const rest = ((ticks % perSecond) + perSecond) % perSecond;
  const at = Number((ticks - rest) / perSecond) * 1000;
  if (Math.abs(at) > 8.64e15) return `${ticks} ${value.unit} from 1970`;
  const fraction = String(rest)
    .padStart(String(perSecond).length - 1, '0')
    .replace(/0+$/, '');
  return `${new Date(at).toISOString().split('.')[0]!.replace('T', ' ')}${fraction && `.${fraction}`}`;
}

/** Read a timestamp exactly, as `ticks` of 1/`perSecond` second since 1970. */
function exactInstant(value: unknown): { ticks: bigint; perSecond: bigint } | undefined {
  if (isObject(value)) {
    const ticks = value.type === 'timestamp' ? exactToIntegralBigInt(value.value) : undefined;
    return ticks === undefined || !Object.hasOwn(TICKS, value.unit)
      ? undefined
      : { ticks, perSecond: TICKS[value.unit as TimeUnit] };
  }
  const match = typeof value === 'string' && value.length <= 64 && ISO_INSTANT.exec(value.trim());
  if (!match) return undefined;
  const [, date, hhStr = '00', mmStr = '00', ssStr = '00', fraction = '', , offHStr, offMStr] =
    match;
  const days = parseIsoDateDays(date!);
  if (days === undefined) return undefined;
  const [hh, mm, ss] = [Number(hhStr), Number(mmStr), Number(ssStr)];
  if (hh > 23 || mm > 59 || ss > 59) return undefined;
  let offsetSecs = 0;
  if (offHStr !== undefined && offMStr !== undefined) {
    const absH = Number(offHStr.slice(1));
    const offM = Number(offMStr);
    if (absH > 23 || offM > 59) return undefined;
    const sign = offHStr.startsWith('-') ? -1 : 1;
    offsetSecs = sign * (absH * 3_600 + offM * 60);
  }
  const secs = BigInt(days) * 86_400n + BigInt(hh * 3_600 + mm * 60 + ss - offsetSecs);
  const perSecond = 10n ** BigInt(fraction.length);
  return { ticks: secs * perSecond + BigInt(fraction || 0), perSecond };
}

/** Place a timestamp among the ticks of a unit: the last tick at or before it, and whether it is that tick. */
export function timestampTick(
  value: unknown,
  unit: TimeUnit,
): { tick: bigint; exact: boolean } | undefined {
  const instant = exactInstant(value);
  if (!instant) return undefined;
  const scaled = instant.ticks * TICKS[unit];
  const rest = scaled % instant.perSecond;
  return { tick: scaled / instant.perSecond - (rest < 0n ? 1n : 0n), exact: rest === 0n };
}

/** Whether two values are the same day or the same instant, whatever form each is in. */
export function sameMoment(a: unknown, b: unknown): boolean {
  if (exactDateDays(a) !== undefined || exactDateDays(b) !== undefined) {
    const ta = dateText(a);
    const tb = dateText(b);
    return (typeof ta === 'string' ? ta.trim() : ta) === (typeof tb === 'string' ? tb.trim() : tb);
  }
  const [x, y] = [exactInstant(a), exactInstant(b)];
  return !!x && !!y && x.ticks * y.perSecond === y.ticks * x.perSecond;
}
