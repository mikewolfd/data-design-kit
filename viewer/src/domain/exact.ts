import { isLosslessNumber, LosslessNumber, parse, stringify } from 'lossless-json';
import { visit } from 'jsonc-parser';
import type { EscapedObject, ExactNumber, ExactValue } from './types';

const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const JSON_INTEGER = /^-?(?:0|[1-9]\d*)$/;
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
export const isObject = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const isExactNumber = (value: unknown): value is ExactNumber =>
  isObject(value) &&
  typeof value.$number === 'string' &&
  Object.keys(value).length === 1 &&
  validNumber(value.$number);
/** NaN and the infinities have no JSON number, so they travel by name and are never read as a number or as text. */
export type NonFinite = { type: 'float'; value: 'NaN' | 'Infinity' | '-Infinity' };
export const nonFinite = (value: number): NonFinite => ({
  type: 'float',
  value: String(value) as NonFinite['value'],
});
export const isNonFinite = (value: unknown): value is NonFinite =>
  isObject(value) &&
  value.type === 'float' &&
  /^(NaN|-?Infinity)$/.test(String(value.value)) &&
  Object.keys(value).length === 2;
export const isEscapedObject = (value: unknown): value is EscapedObject =>
  isObject(value) &&
  // Checked before the keys are listed: every cell read asks this of its whole row.
  Array.isArray(value.$object) &&
  Object.keys(value).length === 1 &&
  value.$object.every(
    (entry: unknown) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string',
  );
export const exactObjectEntries = (value: Record<string, any>): [string, any][] =>
  isEscapedObject(value) ? value.$object : Object.entries(value);
export const exactObjectField = (value: Record<string, any>, name: string): any =>
  isEscapedObject(value)
    ? value.$object.find((entry) => entry[0] === name)?.[1]
    : Object.hasOwn(value, name)
      ? value[name]
      : undefined;
export function validNumber(value: string): boolean {
  if (value.length > 1024 || !JSON_NUMBER.test(value)) return false;
  const exponent = value.match(/[eE]([+-]?\d+)$/)?.[1];
  return !exponent || (exponent.length < 6 && Math.abs(Number(exponent)) <= 1000);
}

/** Numeric lexemes remain exact. Literal source tag objects use an escaped entry list. */
function parseSafe(text: string, mode: 'data' | 'request'): any {
  const parsed = parse(text, null, {
    onDuplicateKey: ({ key }) => {
      throw new Error(`Duplicate JSON key: ${key}`);
    },
  });
  let nodes = 0;
  const visit = (value: any, depth: number): any => {
    if (++nodes > 300_000 || depth > 48)
      throw new Error('JSON structure exceeds the supported budget.');
    if (isLosslessNumber(value)) {
      if (!validNumber(value.value))
        throw new Error('Numeric value exceeds the exact-value budget.');
      if (mode !== 'data') {
        const canonical = canonicalNumber(value.value);
        if (JSON_INTEGER.test(canonical)) {
          const numeric = Number(canonical);
          if (Number.isSafeInteger(numeric) && String(numeric) === canonical) return numeric;
        }
      }
      return { $number: value.value };
    }
    if (typeof value === 'string' && value.length > 1_000_000)
      throw new Error('JSON string exceeds the supported budget.');
    if (Array.isArray(value)) return value.map((item) => visit(item, depth + 1));
    if (isObject(value)) {
      const keys = Object.keys(value);
      if (mode === 'request' && keys.some((key) => FORBIDDEN.has(key)))
        throw new Error('Unsafe JSON object key.');
      if (mode === 'request' && '$number' in value) {
        if (!isExactNumber(value)) throw new Error('Invalid exact number transport value.');
        return { $number: value.$number };
      }
      if (mode !== 'request' && keys.some((key) => key === '$number' || key === '$object'))
        return { $object: keys.map((key) => [key, visit(value[key], depth + 1)]) };
      const result = Object.create(null);
      for (const key of keys) result[key] = visit(value[key], depth + 1);
      return result;
    }
    return value;
  };
  return visit(parsed, 0);
}
export const parseExactData = (text: string): ExactValue => parseSafe(text, 'data');
export const parseRequest = (text: string): any => parseSafe(text, 'request');

/** Build the final metadata tree directly, using source text for exact numbers. */
export function parseMetadata(text: string): any {
  const containers: Array<Record<string, unknown> | unknown[]> = [];
  let result: unknown;
  let key = '';
  let nodes = 0;
  function append(value: unknown) {
    if (++nodes > 2_000_000 || containers.length > 48)
      throw new Error('JSON structure exceeds the supported budget.');
    const parent = containers.at(-1);
    if (Array.isArray(parent)) parent.push(value);
    else if (parent) parent[key] = value;
    else result = value;
  }
  function open(value: Record<string, unknown> | unknown[]) {
    append(value);
    containers.push(value);
  }
  visit(text, {
    onObjectBegin: () => open(Object.create(null)),
    onObjectProperty(property) {
      if (Object.hasOwn(containers.at(-1)!, property))
        throw new Error(`Duplicate JSON key: ${property}`);
      key = property;
    },
    onObjectEnd() {
      const value = containers.pop() as Record<string, unknown>;
      if (Object.hasOwn(value, '$number') || Object.hasOwn(value, '$object')) {
        const entries = Object.entries(value);
        for (const [name] of entries) delete value[name];
        value.$object = entries;
      }
    },
    onArrayBegin: () => open([]),
    onArrayEnd: () => { containers.pop(); },
    onLiteralValue(value: unknown, offset, length) {
      if (typeof value === 'number') {
        const source = text.slice(offset, offset + length);
        if (!validNumber(source)) throw new Error('Numeric value exceeds the exact-value budget.');
        if (!Number.isSafeInteger(value) || !JSON_INTEGER.test(source))
          value = { $number: source };
      } else if (typeof value === 'string' && value.length > 4_000_000) {
        throw new Error('JSON string exceeds the supported budget.');
      }
      append(value);
    },
    onError(_code, offset) {
      throw new SyntaxError(`Invalid JSON at position ${offset}`);
    },
  }, { disallowComments: true });
  return result;
}

export function exactStringify(value: unknown, space: number | string = 2, canonicalNumbers = false): string {
  const decode = (item: any): any => {
    if (isExactNumber(item)) {
      return new LosslessNumber(canonicalNumbers ? canonicalNumber(item.$number) : item.$number);
    }
    if (Array.isArray(item)) return item.map(decode);
    if (isObject(item))
      return Object.fromEntries(
        exactObjectEntries(item).map(([key, child]) => [key, decode(child)]),
      );
    return item;
  };
  return stringify(decode(value), null, space) ?? 'null';
}
export function formatExactValue(value: unknown): string {
  if (isExactNumber(value)) return value.$number;
  if (typeof value === 'string') return value;
  if (value === undefined) return '(missing)';
  return exactStringify(value, 0);
}

function parts(value: string): [bigint, number] {
  if (!validNumber(value)) throw new Error('Invalid exact numeric value.');
  const [mantissa, exponent = '0'] = value.toLowerCase().split('e');
  const fraction = mantissa.split('.')[1]?.length ?? 0;
  return [BigInt(mantissa.replace('.', '')), Number(exponent) - fraction];
}
export function canonicalNumber(value: string): string {
  const [coefficient, exponent] = parts(value);
  if (coefficient === 0n) return '0';
  const sign = coefficient < 0n ? '-' : '';
  const digits = (coefficient < 0n ? -coefficient : coefficient).toString();
  if (exponent >= 0) return sign + digits + '0'.repeat(exponent);
  const padded = digits.padStart(1 - exponent, '0');
  const fraction = padded.slice(exponent).replace(/0+$/, '');
  return sign + padded.slice(0, exponent) + (fraction ? '.' + fraction : '');
}

/**
 * Convert an integer JSON number, bigint, exact-number transport object, or numeric string
 * (including integral decimal or exponent spellings such as `100031.0` or `1e5`) to BigInt.
 */
export function exactToIntegralBigInt(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return undefined;
    if (Number.isSafeInteger(value)) return BigInt(value);
    const canonical = canonicalNumber(String(value));
    return JSON_INTEGER.test(canonical) ? BigInt(canonical) : undefined;
  }
  const text = isExactNumber(value)
    ? value.$number
    : typeof value === 'string'
      ? value.trim()
      : undefined;
  if (text === undefined || !validNumber(text)) return undefined;
  const canonical = canonicalNumber(text);
  return JSON_INTEGER.test(canonical) ? BigInt(canonical) : undefined;
}

/**
 * Normalize an integer JSON request parameter (`limit`, `offset`, `page`) when supplied
 * as either a JS safe integer or an integral exact-number transport object (`10.0`, `1e1`).
 */
export function exactSafeInteger(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : undefined;
  }
  if (!isExactNumber(value)) return undefined;
  const canonical = canonicalNumber(value.$number);
  if (!JSON_INTEGER.test(canonical)) return undefined;
  const num = Number(canonical);
  return Number.isSafeInteger(num) && String(num) === canonical ? num : undefined;
}

/** Decimal comparison uses integer arithmetic; values never pass through a float. */
export function compareExactNumbers(left: string, right: string): -1 | 0 | 1 {
  const [a, ae] = parts(left),
    [b, be] = parts(right),
    base = Math.min(ae, be);
  const x = a * 10n ** BigInt(ae - base),
    y = b * 10n ** BigInt(be - base);
  return x < y ? -1 : x > y ? 1 : 0;
}
export function exactEqual(left: unknown, right: unknown): boolean {
  if (isExactNumber(left) && isExactNumber(right))
    return compareExactNumbers(left.$number, right.$number) === 0;
  if (typeof left !== typeof right || left === null || right === null) return left === right;
  if (Array.isArray(left) && Array.isArray(right))
    return (
      left.length === right.length && left.every((item, index) => exactEqual(item, right[index]))
    );
  if (isObject(left) && isObject(right)) {
    const a = Object.keys(left).sort(),
      b = Object.keys(right).sort();
    return (
      a.length === b.length &&
      a.every((key, index) => key === b[index] && exactEqual(left[key], right[key]))
    );
  }
  return left === right;
}

export function isBinaryField(
  field: { logicalType?: string; physicalType?: string; items?: unknown },
): boolean {
  const physical = (field.physicalType ?? '').trim();
  if (/\[\]$/.test(physical) || field.logicalType === 'array' || field.items !== undefined) {
    return false;
  }
  return field.logicalType === 'binary' ||
    /^(?:fixed\[|(?:fixed_size_)?binary\b|(?:bytes|bytea|blob|varbinary)$)/i.test(physical);
}

export function decodeExactBinary(value: unknown): Uint8Array | undefined {
  if (!isObject(value) || Object.keys(value).length !== 3 || value.type !== 'binary' ||
      value.encoding !== 'base64' || typeof value.value !== 'string') return undefined;
  try {
    const decoded = atob(value.value);
    if (btoa(decoded) === value.value) return Uint8Array.from(decoded, (ch) => ch.charCodeAt(0));
  } catch {
    // Invalid base64 is not an exact binary scalar.
  }
  return undefined;
}

export function decodeHexBytes(value: string): Uint8Array | undefined {
  if (!/^(?:[0-9a-fA-F]{2})+(?![\s\S])/.test(value)) return undefined;
  return Uint8Array.from(value.match(/../g)!, (pair) => Number.parseInt(pair, 16));
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}
