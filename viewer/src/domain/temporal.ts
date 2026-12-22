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
