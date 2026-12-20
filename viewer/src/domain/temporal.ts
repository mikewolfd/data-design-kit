import { exactToIntegralBigInt, isObject } from './exact';

/** Ticks per second of each timestamp unit. */
export const TICKS = { s: 1n, ms: 1_000n, us: 1_000_000n, ns: 1_000_000_000n };
export type TimeUnit = keyof typeof TICKS;

// Text without an offset is UTC. The local reader writes a zoned column in UTC too, and names the
// zone after a space: '2026-03-09T17:00:00 [America/New_York]'.
const ISO_INSTANT =
  /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(?::(\d\d)(?:[.,](\d+))?)?(?:(Z)|([+-]\d\d):?(\d\d)| \[[^\]]+\])?)?$/i;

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
  const [, date, minutes = '00:00', seconds = '00', fraction = '', , hours, rest] = match;
  const millis = Date.parse(`${date}T${minutes}:${seconds}${hours ? `${hours}:${rest}` : 'Z'}`);
  if (!Number.isFinite(millis)) return undefined;
  const perSecond = 10n ** BigInt(fraction.length);
  return { ticks: BigInt(millis / 1000) * perSecond + BigInt(fraction || 0), perSecond };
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
  if (exactDateDays(a) !== undefined || exactDateDays(b) !== undefined)
    return dateText(a) === dateText(b);
  const [x, y] = [exactInstant(a), exactInstant(b)];
  return !!x && !!y && x.ticks * y.perSecond === y.ticks * x.perSecond;
}
