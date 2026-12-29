import {
  canonicalNumber,
  decodeExactBinary,
  decodeHexBytes,
  encodeBase64Bytes,
  exactToIntegralBigInt,
  isExactNumber,
  nonFinite,
  validNumber,
} from '../domain/exact';
import { dateText, exactDateDays, parseIsoDateDays, timestampTick } from '../domain/temporal';
import { zipFive } from '../domain/link-rules';
import { textContains, textOrder, type SortAs } from '../domain/order';
import type { FieldPath } from '../domain/types';
import {
  parquetMetadata,
  parquetRead,
  parquetReadObjects,
  parquetSchema,
  type AsyncBuffer,
  type FileMetaData,
  type ParquetParsers,
  type ParquetQueryFilter,
  type SchemaElement,
  type SchemaTree,
} from 'hyparquet';
import { canSkipRowGroup } from 'hyparquet/src/filter.js';
import { readColumnIndex, readOffsetIndex } from 'hyparquet/src/indexes.js';
import { prefetchBloomFilters, prefetchPageIndexes } from 'hyparquet/src/plan.js';
import { getPhysicalColumns } from 'hyparquet/src/schema.js';
import type { PageRanges } from 'hyparquet/src/types.js';
import { parquetCompressors } from './parquet-compressors';
import type { ExactObject, ExactValue } from '../domain/types';
import type { CatalogReadOptions, ObjectByteStorePort } from './ports';
import { ParquetWindowBudget, readParquetWindow, singlePageRange } from './parquet-window';
import { isLoopbackHost, isPrivateHost, plainHost } from './public-host';
import { columnUse, markExactScalar, type ColumnKind } from './read-disclosure';
import { fail, failWithSizes, LIMITS, sha256HexWeb, ViewerError } from './shared';

const asciiDecoder = new TextDecoder('ascii');
const utf8Encoder = new TextEncoder();
const DDK_VIEWER_USER_AGENT = 'ddk-viewer/0.1';

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < len; i++) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff;
  }
  return a.byteLength - b.byteLength;
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(offset, true);
}

export interface RemoteFilterSpec {
  column: string;
  op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'in' | 'contains' | 'zip5';
  value: unknown;
}

export interface RemoteSortSpec {
  column: string;
  direction: 'asc' | 'desc';
  as?: SortAs;
}

export interface RemoteParquetShardInput {
  url: string;
  objectKey?: string;
  byteSize?: number;
  /** Rows the catalog pins for this file. */
  rowCount?: number;
  sha256?: string;
  footerSha256?: string;
  etag?: string;
  partitionValues?: Record<string, string>;
  liveExternal?: boolean;
  /** Require one strong ETag across every request for this file. */
  strongEtag?: boolean;
}

export interface RemoteReadTelemetry {
  rangeRequests: number;
  bytesFetched: number;
  fileBytes: number;
  rowGroupsTotal: number;
  rowGroupsScanned: number;
  rowGroupsPruned: number;
  pagesScanned: number;
  pagesPruned: number;
  uncompressedPageBytes?: number;
  shardsRead: number;
  /** Requests for files opened ahead of their turn that the read then never reached. Not counted above. */
  unusedAhead?: { files: number; rangeRequests: number; bytesFetched: number };
  /** How matching rows were found. `keyIndex.notUsed` says why a fitting index was passed over. */
  accessPath?: 'key-index' | 'scan';
  keyIndex?: { columns: string[]; rangeRequests: number; bytesFetched: number; notUsed?: string };
}

export interface RemoteReadOptions extends CatalogReadOptions {
  shards: readonly RemoteParquetShardInput[];
  objectStore?: ObjectByteStorePort;
  preopened?: {
    session: RangeReaderSession;
    opened: { footer: CachedParquetFooter; tailBuf?: Uint8Array };
  };
  budget?: SharedReadBudget;
  columns?: readonly string[];
  disclosedColumns?: readonly string[];
  allowedPaths?: readonly FieldPath[];
  filters?: readonly RemoteFilterSpec[];
  sort?: readonly RemoteSortSpec[];
  limit: number;
  offset?: number;
  pointLookup?: boolean;
  /**
   * For a filtered, unsorted page: read the files that most likely match first, and return the rows
   * found when time or budget runs out. Such a page has rows and an unfinished outcome.
   */
  findFirst?: boolean;
  /** Stop before reading any values when the footer says the page would be far too large to send. */
  refuseLarge?: boolean;
  deadline: number;
  maxRequests?: number;
  maxBytesFetched?: number;
  allowInsecureHttp?: boolean;
}

export interface RemoteReadOutput {
  fileVersion?: string;
  outcome: 'complete' | 'more' | 'exhausted_empty' | 'ambiguous' | 'incomplete' | 'interrupted';
  rows: ExactObject[];
  columns: string[];
  /** Matches seen before the read stopped. A page that found one match too many stops there, so this is not a count to show. */
  totalMatched: number;
  /** How many rows match in all. Left out when the read stopped before counting them. */
  total?: number;
  hasMore: boolean;
  /** The likely files were read ahead of others, so the rows are not in file order. */
  reordered?: boolean;
  nextOffset?: number;
  telemetry: RemoteReadTelemetry;
  reason?: string;
  errorCode?: string;
}

export function isHttpUrl(location: string): boolean {
  return location.startsWith('http://') || location.startsWith('https://');
}

export function validateRemoteParquetUrl(rawUrl: string, allowInsecureHttp = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail('remote_url', 'Remote Parquet location must be a valid http(s) URL.', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail('remote_url', 'Remote Parquet location requires http(s) scheme.', 400);
  }
  if (parsed.username || parsed.password) {
    fail('remote_url', 'Remote Parquet URL must not embed credentials.', 400);
  }
  const host = plainHost(parsed);
  if (!host) {
    fail('remote_url', 'Remote Parquet URL requires a host.', 400);
  }
  if (isPrivateHost(host)) {
    fail('remote_url', 'Remote Parquet host address is forbidden.', 403);
  }
  const loopback = isLoopbackHost(host);
  if (loopback && !allowInsecureHttp) {
    fail(
      'remote_url',
      'Loopback remote Parquet host is forbidden unless explicitly configured.',
      403,
    );
  }
  if (parsed.protocol === 'http:' && !allowInsecureHttp) {
    fail('remote_url', 'Plain http:// is forbidden unless explicitly configured.', 403);
  }
  return parsed;
}

function normalizeEtag(raw: string): string {
  return raw.trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
}

function formatIfMatchHeader(etag: string): string {
  const trimmed = etag.trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith('"') || trimmed.startsWith('W/') || trimmed === '*') {
    return trimmed;
  }
  return `"${trimmed}"`;
}

// --- Exact Temporal Markers for Hyparquet Custom Parsers ---

class ExactDateDays {
  constructor(readonly days: number) {}
}

class ExactTimestampValue {
  constructor(
    readonly unit: 'ms' | 'us' | 'ns',
    readonly value: bigint,
  ) {}
}

export const EXACT_PARQUET_PARSERS: Partial<ParquetParsers> = {
  dateFromDays: (days: number) => new ExactDateDays(days),
  timestampFromMilliseconds: (millis: bigint) => new ExactTimestampValue('ms', BigInt(millis)),
  timestampFromMicroseconds: (micros: bigint) => new ExactTimestampValue('us', BigInt(micros)),
  timestampFromNanoseconds: (nanos: bigint) => new ExactTimestampValue('ns', BigInt(nanos)),
};

function decodeDecimalBigInt(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  const negative = (bytes[0]! & 0x80) !== 0;
  let val = 0n;
  for (const b of bytes) val = (val << 8n) | BigInt(b);
  if (negative) {
    val -= 1n << BigInt(bytes.length * 8);
  }
  return val;
}

function formatDecimalString(raw: bigint, scale: number): string {
  if (scale <= 0) return raw.toString();
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const digits = abs.toString().padStart(scale + 1, '0');
  const split = digits.length - scale;
  return `${neg ? '-' : ''}${digits.slice(0, split)}.${digits.slice(split)}`;
}

export function isDecimalElement(el: SchemaElement | undefined): boolean {
  if (!el) return false;
  return el.converted_type === 'DECIMAL' || el.logical_type?.type === 'DECIMAL';
}

export function decimalScaleOf(el: SchemaElement | undefined): number {
  if (!el) return 0;
  if (el.logical_type?.type === 'DECIMAL') return el.logical_type.scale;
  return el.scale ?? 0;
}

function isUnsigned(el: SchemaElement | undefined, bits: 32 | 64): boolean {
  const logical = el?.logical_type;
  return (
    el?.converted_type === `UINT_${bits}` ||
    (logical?.type === 'INTEGER' && !logical.isSigned && logical.bitWidth === bits)
  );
}

function isListTree(node: SchemaTree | undefined): boolean {
  if (!node) return false;
  const { element } = node;
  return element.converted_type === 'LIST' || element.logical_type?.type === 'LIST';
}

export function parquetListItem(node: SchemaTree | undefined): SchemaTree | undefined {
  if (!node) return undefined;
  if (!isListTree(node)) return node.element.repetition_type === 'REPEATED' ? node : undefined;
  if (node.children.length === 0) return undefined;
  const first = node.children[0]!;
  // Parquet's legacy LIST layouts use these repeated group names for struct items.
  if (
    first.children.length === 1 &&
    first.element.repetition_type === 'REPEATED' &&
    first.element.name !== 'array' &&
    first.element.name !== node.element.name + '_tuple'
  ) {
    return first.children[0];
  }
  return first;
}

export function isParquetDocument(node: SchemaTree): boolean {
  const { converted_type: converted, logical_type: logical } = node.element;
  return (
    converted === 'JSON' ||
    converted === 'BSON' ||
    logical?.type === 'JSON' ||
    logical?.type === 'BSON'
  );
}

function parquetLeafKind(node: SchemaTree): ColumnKind {
  const { converted_type: converted, logical_type: logical, type } = node.element;
  if (
    node.children.length ||
    isMapTree(node) ||
    isParquetDocument(node) ||
    logical?.type === 'GEOMETRY' ||
    logical?.type === 'GEOGRAPHY'
  )
    return 'composite';
  if (!type || converted === 'INTERVAL') return 'unknown';
  return 'scalar';
}

export function parquetColumnKind(node: SchemaTree | undefined): ColumnKind {
  if (!node) return 'unknown';
  const item = parquetListItem(node);
  if (item) return parquetLeafKind(item) === 'scalar' ? 'scalar-list' : 'composite';
  return parquetLeafKind(node);
}

function isMapTree(node: SchemaTree | undefined): boolean {
  if (!node) return false;
  const { element } = node;
  return (
    element.converted_type === 'MAP' ||
    element.converted_type === 'MAP_KEY_VALUE' ||
    element.logical_type?.type === 'MAP'
  );
}

function mapValueTree(node: SchemaTree | undefined): SchemaTree | undefined {
  if (!node || node.children.length === 0) return undefined;
  const kv = node.children[0];
  if (!kv || kv.children.length < 2) return undefined;
  return kv.children[1];
}

function buildLosslessReadMetadata(meta: FileMetaData): FileMetaData {
  let modified = false;
  const schema = meta.schema.map((el) => {
    if (isDecimalElement(el)) {
      modified = true;
      return {
        ...el,
        converted_type: undefined,
        logical_type: undefined,
      };
    }
    return el;
  });
  return modified ? { ...meta, schema } : meta;
}

/** A filter value finer than its column's unit or scale. It falls after this tick and before the next. */
export class BetweenTicks {
  constructor(readonly after: bigint) {}
}

type ComparableValue = bigint | number | string | boolean | Uint8Array | BetweenTicks | null;

export function toExactAndComparable(
  raw: unknown,
  node: SchemaTree | undefined,
  depth = 0,
): { exact: ExactValue; comp: ComparableValue } {
  if (depth > 48) {
    fail('adapter_budget', 'Remote Parquet nested structure exceeds depth limit.', 413);
  }
  if (raw === null || raw === undefined) {
    return { exact: null, comp: null };
  }
  const el = node?.element;
  if (isDecimalElement(el)) {
    const scale = decimalScaleOf(el);
    const rawInt =
      typeof raw === 'bigint'
        ? raw
        : typeof raw === 'number'
          ? BigInt(Math.trunc(raw))
          : raw instanceof Uint8Array
            ? decodeDecimalBigInt(raw)
            : BigInt(String(raw));
    const formatted = formatDecimalString(rawInt, scale);
    return { exact: { $number: formatted }, comp: rawInt };
  }
  if (raw instanceof ExactDateDays) {
    const days = BigInt(raw.days);
    return {
      exact: markExactScalar({ type: 'date', days: { $number: days.toString() } }),
      comp: days,
    };
  }
  if (raw instanceof ExactTimestampValue) {
    return {
      exact: markExactScalar({
        type: 'timestamp',
        unit: raw.unit,
        value: { $number: raw.value.toString() },
      }),
      comp: raw.value,
    };
  }
  if (raw instanceof Date) {
    const ms = BigInt(raw.getTime());
    return {
      exact: markExactScalar({ type: 'timestamp', unit: 'ms', value: { $number: ms.toString() } }),
      comp: ms,
    };
  }
  if (typeof raw === 'boolean') return { exact: raw, comp: raw };
  if (typeof raw === 'string') return { exact: raw, comp: raw };
  if (typeof raw === 'bigint') {
    // The Parquet library leaves unsigned values signed in some pages and in statistics.
    const whole = raw < 0n && isUnsigned(el, 64) ? BigInt.asUintN(64, raw) : raw;
    return { exact: { $number: whole.toString() }, comp: whole };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { exact: markExactScalar(nonFinite(raw)), comp: raw };
    const whole = raw < 0 && isUnsigned(el, 32) ? raw + 2 ** 32 : raw;
    const lexeme = Object.is(whole, -0) ? '-0' : String(whole);
    return { exact: { $number: lexeme }, comp: whole };
  }
  if (raw instanceof Uint8Array) {
    const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return {
      exact: markExactScalar({
        type: 'binary',
        encoding: 'base64',
        value: encodeBase64Bytes(view),
      }),
      comp: view,
    };
  }
  if (Array.isArray(raw) || (ArrayBuffer.isView(raw) && !(raw instanceof DataView))) {
    const arr = Array.isArray(raw) ? raw : Array.from(raw as unknown as ArrayLike<unknown>);
    const itemNode = isListTree(node) ? parquetListItem(node) : node?.children[0];
    const converted = arr.map((item) => toExactAndComparable(item, itemNode, depth + 1).exact);
    return { exact: converted, comp: null };
  }
  if (typeof raw === 'object') {
    const isMap = isMapTree(node);
    const valNode = isMap ? mapValueTree(node) : undefined;
    const entries = Object.entries(raw as Record<string, unknown>).map(([key, val]) => {
      const childNode = isMap ? valNode : node?.children.find((c) => c.element.name === key);
      return [key, toExactAndComparable(val, childNode, depth + 1).exact] as [string, ExactValue];
    });
    const exactObj: ExactValue = entries.some(([k]) => k === '$number' || k === '$object')
      ? { $object: entries }
      : Object.fromEntries(entries);
    return { exact: exactObj, comp: null };
  }
  return { exact: String(raw), comp: String(raw) };
}

/** A filter value for a text column. A date is compared as it is written, `YYYY-MM-DD`. */
function filterText(value: unknown): string {
  const text = dateText(value);
  if (text !== null && typeof text === 'object')
    fail('invalid_parameters', 'A text column needs a text filter value.', 400);
  return String(text);
}

/** True or false, also when it was typed. Any other value is refused, because text such as "false" would count as true. */
function filterBoolean(el: SchemaElement, value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 'false') return value === 'true';
  fail('invalid_parameters', `Invalid true or false filter value for ${el.name}.`, 400);
}

/** The unit of a timestamp column. */
export function timestampUnit({
  type,
  logical_type: logical,
  converted_type: converted,
}: SchemaElement) {
  if (logical?.type === 'TIMESTAMP')
    return logical.unit === 'MILLIS' ? 'ms' : logical.unit === 'MICROS' ? 'us' : 'ns';
  return converted === 'TIMESTAMP_MILLIS'
    ? 'ms'
    : converted === 'TIMESTAMP_MICROS'
      ? 'us'
      : type === 'INT96'
        ? 'ns'
        : undefined;
}

const RFC2822_MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function parseRfc2822UtcMs(text: string): number | undefined {
  const m =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+(GMT|UTC|[+-]\d{4})$/i.exec(
      text,
    );
  if (!m) return undefined;
  const [, dayStr, monStr, yearStr, hhStr, mmStr, ssStr = '00', zoneStr] = m;
  const [y, mo, d] = [Number(yearStr), RFC2822_MONTHS[monStr!.toLowerCase()]!, Number(dayStr)];
  const [hh, mm, ss] = [Number(hhStr), Number(mmStr), Number(ssStr)];
  if (d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return undefined;
  let offsetMins = 0;
  if (zoneStr && !/^(?:GMT|UTC)$/i.test(zoneStr)) {
    const absH = Number(zoneStr.slice(1, 3));
    const offM = Number(zoneStr.slice(3, 5));
    if (absH > 23 || offM > 59) return undefined;
    offsetMins = (zoneStr.startsWith('-') ? -1 : 1) * (absH * 60 + offM);
  }
  const dt = new Date(Date.UTC(y, mo, d, 0, 0, 0));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo || dt.getUTCDate() !== d)
    return undefined;
  return dt.getTime() + ((hh * 60 + mm - offsetMins) * 60 + ss) * 1000;
}

/** Read a filter value as the type its column is compared in. Accepts every form the readers return. */
export function parseFilterComparable(
  node: SchemaTree | undefined,
  rawVal: unknown,
): ComparableValue {
  if (rawVal === null || rawVal === undefined) return null;
  let val = rawVal;
  if (typeof val === 'object' && val !== null && '$number' in val) {
    val = (val as { $number: string }).$number;
  }
  // Partition values are text.
  if (!node) return filterText(val);
  const el = node.element;
  if (isDecimalElement(el)) {
    const scale = decimalScaleOf(el);
    const text = String(val).trim();
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(validNumber(text) ? canonicalNumber(text) : text);
    if (!m) fail('invalid_parameters', `Invalid decimal filter value for ${el.name}.`, 400);
    const [, sign, whole, digits = ''] = m;
    const scaled = BigInt(`${sign}${whole}${digits.padEnd(scale, '0').slice(0, scale)}`);
    if (!/[1-9]/.test(digits.slice(scale))) return scaled;
    return new BetweenTicks(sign ? scaled - 1n : scaled);
  }
  if (el.converted_type === 'DATE' || el.logical_type?.type === 'DATE') {
    const integral = exactDateDays(val) ?? exactToIntegralBigInt(val);
    if (integral !== undefined) return integral;
    const text = String(val).trim();
    const days = parseIsoDateDays(text);
    if (days === undefined)
      fail('invalid_parameters', `Invalid date filter value for ${el.name}.`, 400);
    return BigInt(days);
  }
  const tsUnit = timestampUnit(el);
  if (tsUnit) {
    const integral = exactToIntegralBigInt(val);
    if (integral !== undefined) return integral;
    const at = timestampTick(val, tsUnit);
    if (at) return at.exact ? at.tick : new BetweenTicks(at.tick);
    const rfcMs = typeof val === 'string' ? parseRfc2822UtcMs(val.trim()) : undefined;
    if (rfcMs === undefined || !Number.isFinite(rfcMs)) {
      fail('invalid_parameters', `Invalid timestamp filter value for ${el.name}.`, 400);
    }
    const ms = BigInt(rfcMs);
    if (tsUnit === 'ms') return ms;
    if (tsUnit === 'us') return ms * 1000n;
    return ms * 1_000_000n;
  }
  if (el.type === 'BOOLEAN') return filterBoolean(el, val);
  if (el.type === 'INT32') {
    const integral = exactToIntegralBigInt(val);
    const [low, high] = isUnsigned(el, 32) ? [0n, 4294967295n] : [-2147483648n, 2147483647n];
    if (integral === undefined || integral < low || integral > high) {
      fail('invalid_parameters', `Invalid integer filter value for ${el.name}.`, 400);
    }
    return Number(integral);
  }
  if (el.type === 'INT64') {
    const integral = exactToIntegralBigInt(val);
    const [low, high] = isUnsigned(el, 64)
      ? [0n, 18446744073709551615n]
      : [-9223372036854775808n, 9223372036854775807n];
    if (integral === undefined || integral < low || integral > high) {
      fail('invalid_parameters', `Invalid integer filter value for ${el.name}.`, 400);
    }
    return integral;
  }
  if (el.type === 'FLOAT' || el.type === 'DOUBLE') {
    const raw = isExactNumber(val) ? val.$number : val;
    if (
      typeof raw === 'boolean' ||
      (typeof raw === 'string' && !raw.trim()) ||
      (typeof raw !== 'number' && typeof raw !== 'string')
    ) {
      fail('invalid_parameters', `Invalid numeric filter value for ${el.name}.`, 400);
    }
    const n = Number(raw);
    if (!Number.isFinite(n))
      fail('invalid_parameters', `Invalid numeric filter value for ${el.name}.`, 400);
    return n;
  }
  if (el.type === 'BYTE_ARRAY' || el.type === 'FIXED_LEN_BYTE_ARRAY') {
    const isStr =
      el.converted_type === 'UTF8' ||
      el.logical_type?.type === 'STRING' ||
      el.converted_type === 'ENUM';
    if (isStr) return filterText(val);
    const exact = decodeExactBinary(val);
    if (exact) return exact;
    if (typeof val !== 'string')
      fail('invalid_parameters', `Invalid binary filter value for ${el.name}.`, 400);
    if (el.type === 'FIXED_LEN_BYTE_ARRAY' && val.length === 2 * (el.type_length ?? 0)) {
      const hex = decodeHexBytes(val);
      if (hex) return hex;
    }
    return utf8Encoder.encode(val);
  }
  return String(val);
}

function compareValues(
  a: Exclude<ComparableValue, null>,
  b: Exclude<ComparableValue, null>,
): number {
  if (b instanceof BetweenTicks)
    return a instanceof BetweenTicks ? 0 : (a as bigint) <= b.after ? -1 : 1;
  if (a instanceof BetweenTicks) return -compareValues(b, a);
  if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'number' && typeof b === 'number') {
    // NaN sorts after every number, so an order never depends on where it was found.
    if (Number.isNaN(a) || Number.isNaN(b))
      return Number(Number.isNaN(a)) - Number(Number.isNaN(b));
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'bigint' && typeof b === 'number') {
    const nb = BigInt(Math.trunc(b));
    if (a !== nb) return a < nb ? -1 : 1;
    const diff = Number(a) - b;
    return diff < 0 ? -1 : diff > 0 ? 1 : 0;
  }
  if (typeof a === 'number' && typeof b === 'bigint') return -compareValues(b, a);
  if (typeof a === 'boolean' && typeof b === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
  if (a instanceof Uint8Array && b instanceof Uint8Array) return compareBytes(a, b);
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Whether a column holds text, by what its file says. A partition label has no node and is always text. */
export const isTextColumn = ({ children, element: el }: SchemaTree): boolean =>
  children.length === 0 &&
  el.type === 'BYTE_ARRAY' &&
  (el.converted_type === 'UTF8' ||
    el.logical_type?.type === 'STRING' ||
    el.converted_type === 'ENUM');

export function scalarMatchesFilter(
  node: SchemaTree | undefined,
  comp: ComparableValue,
  filter: RemoteFilterSpec,
): boolean {
  if (filter.op === 'in') {
    const arr = Array.isArray(filter.value) ? filter.value : [];
    return arr.some((item) => {
      const target = parseFilterComparable(node, item);
      return comp === null ? target === null : target !== null && compareValues(comp, target) === 0;
    });
  }
  if (filter.op === 'contains') return typeof comp === 'string' && textContains(comp, filter.value);
  if (filter.op === 'zip5') return zipFive(comp) === filter.value;
  const target = parseFilterComparable(node, filter.value);
  if (comp === null) {
    if (filter.op === 'eq') return target === null;
    if (filter.op === 'ne') return target !== null;
    return false;
  }
  if (target === null) return filter.op === 'ne';
  // NaN is no amount: it is different from every number and neither above nor below one.
  if (typeof comp === 'number' && Number.isNaN(comp)) return filter.op === 'ne';
  const cmp = compareValues(comp, target);
  if (filter.op === 'eq') return cmp === 0;
  if (filter.op === 'ne') return cmp !== 0;
  if (filter.op === 'lt') return cmp < 0;
  if (filter.op === 'lte') return cmp <= 0;
  if (filter.op === 'gt') return cmp > 0;
  if (filter.op === 'gte') return cmp >= 0;
  return true;
}

function toHyparquetPushdownValue(
  node: SchemaTree,
  rawVal: unknown,
): string | number | bigint | boolean | null | undefined {
  if (rawVal === null) return null;
  if (rawVal === undefined) return undefined;
  if (node.children.length > 0) return undefined;
  const el = node.element;
  if (
    isDecimalElement(el) ||
    isUnsigned(el, 32) ||
    isUnsigned(el, 64) ||
    el.converted_type === 'DATE' ||
    el.logical_type?.type === 'DATE' ||
    el.converted_type === 'TIMESTAMP_MILLIS' ||
    el.converted_type === 'TIMESTAMP_MICROS' ||
    el.logical_type?.type === 'TIMESTAMP'
  ) {
    return undefined;
  }
  let val = rawVal;
  if (typeof val === 'object' && val !== null && '$number' in val) {
    val = (val as { $number: string }).$number;
  }
  if (el.type === 'BOOLEAN') return filterBoolean(el, val);
  if (el.type === 'INT64') {
    return exactToIntegralBigInt(val);
  }
  if (el.type === 'INT32' || el.type === 'FLOAT' || el.type === 'DOUBLE') {
    const n = Number(val);
    return Number.isFinite(n) ? n : undefined;
  }
  if (
    el.type === 'BYTE_ARRAY' &&
    (el.converted_type === 'UTF8' ||
      el.logical_type?.type === 'STRING' ||
      el.converted_type === 'ENUM')
  ) {
    return filterText(val);
  }
  return undefined;
}

function extractStatsComparable(
  raw: unknown,
  node: SchemaTree,
  mode: 'utf8' | 'binary' | 'date' | 'timestamp' | 'int' | 'float' | 'boolean',
): Exclude<ComparableValue, null> | null {
  if (raw === undefined || raw === null) return null;
  if (mode === 'utf8') {
    if (typeof raw === 'string') return utf8Encoder.encode(raw);
    if (raw instanceof Uint8Array) return raw;
    return null;
  }
  if (mode === 'binary') {
    return raw instanceof Uint8Array ? raw : null;
  }
  if (mode === 'date') {
    if (raw instanceof ExactDateDays) return BigInt(raw.days);
    if (typeof raw === 'number' && Number.isInteger(raw)) return BigInt(raw);
    if (typeof raw === 'bigint') return raw;
    return null;
  }
  if (mode === 'timestamp') {
    if (raw instanceof ExactTimestampValue) return raw.value;
    if (typeof raw === 'bigint') return raw;
    return null;
  }
  if (mode === 'float') {
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  }
  if (mode === 'boolean') {
    return typeof raw === 'boolean' ? raw : null;
  }
  const comp = toExactAndComparable(raw, node).comp;
  return comp === null ? null : comp;
}

type StatsMode = 'utf8' | 'binary' | 'date' | 'timestamp' | 'int' | 'float' | 'boolean';

function statsModeForNode(node: SchemaTree | undefined): StatsMode | undefined {
  if (!node || node.children.length > 0 || node.element.repetition_type === 'REPEATED')
    return undefined;
  const el = node.element;
  if (isDecimalElement(el)) return undefined;
  if (el.logical_type?.type === 'FLOAT16' || el.logical_type?.type === 'UUID') return undefined;
  const isUtf8 =
    el.type === 'BYTE_ARRAY' &&
    (el.converted_type === 'UTF8' ||
      el.logical_type?.type === 'STRING' ||
      el.converted_type === 'ENUM');
  const isBinary = (el.type === 'FIXED_LEN_BYTE_ARRAY' || el.type === 'BYTE_ARRAY') && !isUtf8;
  const isDate =
    el.type === 'INT32' && (el.converted_type === 'DATE' || el.logical_type?.type === 'DATE');
  const isTimestamp =
    el.type === 'INT64' &&
    (el.converted_type === 'TIMESTAMP_MILLIS' ||
      el.converted_type === 'TIMESTAMP_MICROS' ||
      el.logical_type?.type === 'TIMESTAMP');
  const isInt = (el.type === 'INT32' || el.type === 'INT64') && !isDate && !isTimestamp;
  const isFloat = el.type === 'FLOAT' || el.type === 'DOUBLE';
  const isBool = el.type === 'BOOLEAN';
  return isUtf8
    ? 'utf8'
    : isBinary
      ? 'binary'
      : isDate
        ? 'date'
        : isTimestamp
          ? 'timestamp'
          : isInt
            ? 'int'
            : isFloat
              ? 'float'
              : isBool
                ? 'boolean'
                : undefined;
}

function boundsPurelyMatchEq(
  rawMin: unknown,
  rawMax: unknown,
  nullCount: bigint | undefined,
  node: SchemaTree,
  filter: RemoteFilterSpec,
  exactFlags?: { minExact?: boolean; maxExact?: boolean },
): boolean {
  if (filter.op !== 'eq' || filter.value === null || filter.value === undefined) return false;
  const mode = statsModeForNode(node);
  // Floating-point min/max and null_count exclude NaN (and conflate -0 and +0), so never treat them as pure matches.
  if (!mode || mode === 'float') return false;
  if (nullCount !== undefined) {
    if (BigInt(nullCount) !== 0n) return false;
  } else if (node.element.repetition_type !== 'REQUIRED') {
    return false;
  }
  if (exactFlags?.minExact === false || exactFlags?.maxExact === false) return false;
  if (rawMin === undefined || rawMax === undefined) return false;
  // Guard against lossy UTF-8 replacement decoding in metadata bounds.
  if (
    mode === 'utf8' &&
    ((typeof rawMin === 'string' && rawMin.includes('\uFFFD')) ||
      (typeof rawMax === 'string' && rawMax.includes('\uFFFD')))
  ) {
    return false;
  }
  const mn = extractStatsComparable(rawMin, node, mode);
  const mx = extractStatsComparable(rawMax, node, mode);
  if (mn === null || mx === null) return false;
  const parsed = parseFilterComparable(node, filter.value);
  if (parsed === null || parsed instanceof BetweenTicks) return false;
  const target =
    mode === 'utf8' && typeof parsed === 'string' ? utf8Encoder.encode(parsed) : parsed;
  return compareValues(mn, target) === 0 && compareValues(mx, target) === 0;
}

/**
 * True only when every physical `eq` filter in `filters` provably matches 100% of rows in `rg`
 * (`min_value === max_value === target`, zero nulls, exact non-float bounds). Any missing/mixed/null
 * metadata returns false so callers decode instead of skipping.
 */
export function rowGroupPurelyMatchesEq(
  rg: FileMetaData['row_groups'][number],
  colByName: ReadonlyMap<string, SchemaTree>,
  filters: readonly RemoteFilterSpec[],
): boolean {
  if (filters.length === 0) return false;
  for (const f of filters) {
    if (f.op !== 'eq' || f.value === null || f.value === undefined) return false;
    const node = colByName.get(f.column);
    // Partition-only columns were already verified against every row in the shard before entering the RG loop.
    if (!node) continue;
    const chunk = rg.columns.find(
      (c) =>
        c.meta_data?.path_in_schema?.length === 1 && c.meta_data.path_in_schema[0] === f.column,
    );
    const stats = chunk?.meta_data?.statistics;
    if (!stats) return false;
    if (
      !boundsPurelyMatchEq(stats.min_value, stats.max_value, stats.null_count, node, f, {
        minExact: stats.is_min_value_exact,
        maxExact: stats.is_max_value_exact,
      })
    ) {
      return false;
    }
  }
  return true;
}

interface ColumnPureRanges {
  spans: Array<[number, number]>;
  pageLocations: Array<{ first_row_index: bigint }>;
}

async function columnPureMatchSpans(
  asyncBuf: AsyncBuffer,
  rg: FileMetaData['row_groups'][number],
  rgRows: number,
  node: SchemaTree,
  filter: RemoteFilterSpec,
): Promise<ColumnPureRanges | undefined> {
  const chunk = rg.columns.find(
    (c) =>
      c.meta_data?.path_in_schema?.length === 1 && c.meta_data.path_in_schema[0] === filter.column,
  );
  if (
    !chunk?.column_index_offset ||
    !chunk.column_index_length ||
    !chunk.offset_index_offset ||
    !chunk.offset_index_length
  ) {
    return undefined;
  }
  const colIdxStart = Number(chunk.column_index_offset);
  const offIdxStart = Number(chunk.offset_index_offset);
  const [colIdxBuf, offIdxBuf] = await Promise.all([
    asyncBuf.slice(colIdxStart, colIdxStart + chunk.column_index_length),
    asyncBuf.slice(offIdxStart, offIdxStart + chunk.offset_index_length),
  ]);
  const colIdx = readColumnIndex(
    { view: new DataView(colIdxBuf), offset: 0 },
    node.element,
    EXACT_PARQUET_PARSERS,
  );
  const offIdx = readOffsetIndex({ view: new DataView(offIdxBuf), offset: 0 });
  const locs = offIdx.page_locations;
  const pageCount = locs.length;
  if (
    pageCount === 0 ||
    colIdx.null_pages.length !== pageCount ||
    colIdx.min_values.length !== pageCount ||
    colIdx.max_values.length !== pageCount ||
    (colIdx.null_counts !== undefined && colIdx.null_counts.length !== pageCount)
  ) {
    return undefined;
  }

  const spans: Array<[number, number]> = [];
  let prevEnd = 0;
  for (let p = 0; p < pageCount; p++) {
    const pStart = Number(locs[p]!.first_row_index);
    const pEnd = p + 1 < pageCount ? Number(locs[p + 1]!.first_row_index) : rgRows;
    if (
      !Number.isSafeInteger(pStart) ||
      !Number.isSafeInteger(pEnd) ||
      pStart !== prevEnd ||
      pEnd <= pStart ||
      pEnd > rgRows
    ) {
      return undefined;
    }
    prevEnd = pEnd;
    if (colIdx.null_pages[p]) continue;
    if (
      !boundsPurelyMatchEq(
        colIdx.min_values[p],
        colIdx.max_values[p],
        colIdx.null_counts?.[p],
        node,
        filter,
      )
    ) {
      continue;
    }
    const last = spans.at(-1);
    if (last && last[1] === pStart) last[1] = pEnd;
    else spans.push([pStart, pEnd]);
  }
  return { spans, pageLocations: locs };
}

/**
 * Advance past leading pure-match pages inside a single row group using cached column/offset indexes.
 * Stops at the first non-pure page so mixed pages are always decoded and counted accurately.
 */
async function skipPureMatchPages(
  asyncBuf: AsyncBuffer,
  cand: { rg: FileMetaData['row_groups'][number]; rgRows: number; pageRanges: PageRanges },
  colByName: ReadonlyMap<string, SchemaTree>,
  filters: readonly RemoteFilterSpec[],
  remainingOffset: number,
  limit: number,
): Promise<{ skipped: number; pagesPruned: number; pageRanges: PageRanges }> {
  const physicalFilters = filters.filter((f) => colByName.has(f.column));
  if (physicalFilters.length === 0 || remainingOffset <= 0) {
    return { skipped: 0, pagesPruned: 0, pageRanges: cand.pageRanges };
  }
  const colInfos: ColumnPureRanges[] = [];
  for (const f of physicalFilters) {
    const info = await columnPureMatchSpans(
      asyncBuf,
      cand.rg,
      cand.rgRows,
      colByName.get(f.column)!,
      f,
    );
    if (!info) return { skipped: 0, pagesPruned: 0, pageRanges: cand.pageRanges };
    colInfos.push(info);
  }
  const pureEndAt = (at: number, cap: number): number => {
    let end = cap;
    for (const { spans } of colInfos) {
      const span = spans.find(([s, e]) => s <= at && at < e);
      if (!span) return at;
      if (span[1] < end) end = span[1];
    }
    return end;
  };
  const countFullySkippedPages = (from: number, to: number): number => {
    if (to <= from) return 0;
    let count = 0;
    for (const { pageLocations } of colInfos) {
      for (let p = 0; p < pageLocations.length; p++) {
        const pStart = Number(pageLocations[p]!.first_row_index);
        const pEnd =
          p + 1 < pageLocations.length
            ? Number(pageLocations[p + 1]!.first_row_index)
            : cand.rgRows;
        if (pStart >= from && pEnd <= to) count++;
      }
    }
    return count;
  };

  let skipped = 0;
  let pagesPruned = 0;
  const remaining: PageRanges = [];
  let doneSkipping = false;
  for (const [rStart, rEnd] of cand.pageRanges) {
    if (doneSkipping) {
      remaining.push([rStart, rEnd]);
      continue;
    }
    let cursor = rStart;
    while (cursor < rEnd) {
      const pEnd = pureEndAt(cursor, rEnd);
      if (pEnd <= cursor) {
        doneSkipping = true;
        remaining.push([cursor, rEnd]);
        break;
      }
      const needSkip = remainingOffset - skipped;
      if (needSkip > 0) {
        const take = Math.min(pEnd - cursor, needSkip);
        pagesPruned += countFullySkippedPages(cursor, cursor + take);
        skipped += take;
        cursor += take;
        if (cursor >= rEnd) break;
        if (skipped < remainingOffset) continue;
      }
      doneSkipping = true;
      const cappedEnd = cursor + limit + 1 <= pEnd ? cursor + limit + 1 : rEnd;
      remaining.push([cursor, cappedEnd]);
      if (cappedEnd === rEnd) break;
      return { skipped, pagesPruned, pageRanges: remaining };
    }
  }
  return { skipped, pagesPruned, pageRanges: remaining };
}

export function rowGroupMatchesStats(
  rg: FileMetaData['row_groups'][number],
  colByName: ReadonlyMap<string, SchemaTree>,
  filters: readonly RemoteFilterSpec[],
): boolean {
  if (filters.length === 0) return true;
  const rgNumRows = BigInt(rg.num_rows);
  for (const f of filters) {
    if (f.op === 'ne') continue;
    const node = colByName.get(f.column);
    if (!node || node.children.length > 0) continue;
    const el = node.element;
    if (el.converted_type === 'DECIMAL' || el.logical_type?.type === 'DECIMAL') continue;

    const chunk = rg.columns.find(
      (c) =>
        c.meta_data?.path_in_schema?.length === 1 && c.meta_data.path_in_schema[0] === f.column,
    );
    const stats = chunk?.meta_data?.statistics;
    if (!stats) continue;

    // All-null row group pruning (sound for every scalar type).
    if (stats.null_count !== undefined && BigInt(stats.null_count) === rgNumRows) {
      if (f.op === 'in') {
        if (!Array.isArray(f.value) || f.value.length === 0) return false;
        const targets = f.value.map((item) => parseFilterComparable(node, item));
        if (!targets.some((t) => t === null)) return false;
        continue;
      }
      const target = parseFilterComparable(node, f.value);
      if (f.op === 'eq' && target === null) continue;
      return false;
    }

    const mode = statsModeForNode(node);
    if (!mode) continue;

    // Strictly use Parquet 2.x min_value / max_value (unsigned byte order for UTF8/BINARY,
    // NaN-free bounds for FLOAT/DOUBLE) — never deprecated min / max.
    const rawMin = stats.min_value;
    const rawMax = stats.max_value;
    if (rawMin === undefined || rawMax === undefined) continue;
    const mn = extractStatsComparable(rawMin, node, mode);
    const mx = extractStatsComparable(rawMax, node, mode);
    if (mn === null || mx === null) continue;

    const toStatTarget = (item: unknown): ComparableValue => {
      const parsed = parseFilterComparable(node, item);
      if (parsed === null) return null;
      if (mode === 'utf8') {
        return typeof parsed === 'string' ? utf8Encoder.encode(parsed) : parsed;
      }
      return parsed;
    };

    if (f.op === 'in') {
      if (!Array.isArray(f.value) || f.value.length === 0) return false;
      const targets = f.value.map(toStatTarget);
      const anyCouldMatch = targets.some((t) => {
        if (t === null) return stats.null_count === undefined || BigInt(stats.null_count) > 0n;
        return compareValues(t, mn) >= 0 && compareValues(t, mx) <= 0;
      });
      if (!anyCouldMatch) return false;
      continue;
    }
    const target = toStatTarget(f.value);
    if (target === null) {
      if (f.op === 'eq' && stats.null_count !== undefined && BigInt(stats.null_count) === 0n)
        return false;
      continue;
    }
    if (f.op === 'eq' && (compareValues(target, mn) < 0 || compareValues(target, mx) > 0))
      return false;
    if (f.op === 'gt' && compareValues(mx, target) <= 0) return false;
    if (f.op === 'gte' && compareValues(mx, target) < 0) return false;
    if (f.op === 'lt' && compareValues(mn, target) >= 0) return false;
    if (f.op === 'lte' && compareValues(mn, target) > 0) return false;
  }
  return true;
}

export function buildHyparquetFilter(
  filters: readonly RemoteFilterSpec[],
  colByName: ReadonlyMap<string, SchemaTree>,
): ParquetQueryFilter | undefined {
  const clauses: ParquetQueryFilter[] = [];
  for (const f of filters) {
    const node = colByName.get(f.column);
    // Bounds and Bloom filters say nothing about the middle of a text.
    if (!node || f.op === 'contains' || f.op === 'zip5') continue;
    if (f.op === 'in') {
      if (!Array.isArray(f.value) || f.value.length === 0) continue;
      const converted = f.value.map((item) => toHyparquetPushdownValue(node, item));
      if (converted.some((v) => v === undefined)) continue;
      clauses.push({ [f.column]: { $in: converted } });
      continue;
    }
    // Statistics leave NaN out, so a group whose bounds are both 5 can still hold a row that is not 5.
    if (f.op === 'ne' && /^(FLOAT|DOUBLE)$/.test(node.element.type ?? '')) continue;
    const target = toHyparquetPushdownValue(node, f.value);
    if (target === undefined) continue;
    const opKey: '$eq' | '$ne' | '$lt' | '$lte' | '$gt' | '$gte' =
      f.op === 'eq'
        ? '$eq'
        : f.op === 'ne'
          ? '$ne'
          : f.op === 'lt'
            ? '$lt'
            : f.op === 'lte'
              ? '$lte'
              : f.op === 'gt'
                ? '$gt'
                : '$gte';
    clauses.push({ [f.column]: { [opKey]: target } });
  }
  if (clauses.length === 0) return undefined;
  return clauses.length === 1 ? clauses[0]! : { $and: clauses };
}

// --- Bounded HTTP Range Client with ETag / If-Match & Span Caching ---

export interface RangeReaderSession {
  fileVersion?: string;
  rangeRequests: number;
  bytesFetched: number;
  fileSize: number;
  etag: string;
  rawEtag?: string;
  initTail(): Promise<{ tailBuf: Uint8Array; tailStart: number }>;
  applyCachedEtag?(etag: string, rawEtag?: string): void;
  begin(requestsLeft: number, bytesLeft: number): void;
  readRange(start: number, length: number, cache?: boolean): Promise<Uint8Array>;
  promoteIndexRanges?(): void;
  clearDataSpans(keepFromByte: number): void;
  asAsyncBuffer(): AsyncBuffer;
}

export async function readWindowRange(
  session: RangeReaderSession,
  tail: Uint8Array | undefined,
  start: number,
  length: number,
): Promise<Uint8Array> {
  const bytesBeforeTail = session.fileSize - (tail?.length ?? 0) - start;
  if (!tail || bytesBeforeTail <= 0 || bytesBeforeTail >= length) {
    return session.readRange(start, length, false);
  }
  const prefix = await session.readRange(start, bytesBeforeTail, false);
  const bytes = new Uint8Array(length);
  bytes.set(prefix);
  bytes.set(tail.subarray(0, length - bytesBeforeTail), bytesBeforeTail);
  return bytes;
}

function fileVersionMismatch(): never {
  fail(
    'file_version_mismatch',
    'The live file changed. Reopen the table from the first page.',
    409,
  );
}

/** Atomic request and byte counter shared across concurrent range sessions. */
export class SharedReadBudget {
  rangeRequests = 0;
  bytesFetched = 0;
  pendingBytes = 0;

  constructor(
    public readonly maxRequests: number,
    public readonly maxBytesFetched: number,
  ) {}

  tryAcquire(nextBytes: number, fileLabel: string): void {
    if (this.rangeRequests >= this.maxRequests) {
      fail('remote_budget', `${fileLabel} Range request limit reached.`, 409);
    }
    if (this.bytesFetched + this.pendingBytes + nextBytes > this.maxBytesFetched) {
      fail('remote_budget', `${fileLabel} byte fetch limit reached.`, 413);
    }
    this.rangeRequests++;
    this.pendingBytes += nextBytes;
  }

  release(asked: number, got: number): void {
    this.pendingBytes -= asked;
    this.bytesFetched += got;
  }
}

/** What both kinds of file share: a budget, its counters, and the spans already read. */
abstract class RangeSession implements RangeReaderSession {
  trace?: CatalogReadOptions['trace'];
  role: 'index' | 'source' = 'source';
  private spans: { start: number; endExcl: number; buf: Uint8Array }[] = [];
  private requests: { asked: number; got: number }[] = [];
  private pendingBytes = 0;
  rangeRequests = 0;
  bytesFetched = 0;
  fileSize = 0;
  etag = '';
  rawEtag: string | undefined;

  constructor(
    private readonly kind: 'Remote' | 'Object-store',
    private maxRequests: number,
    protected maxBytesFetched: number,
    protected readonly deadline: number,
    protected readonly signal?: AbortSignal,
    private readonly budget?: SharedReadBudget,
  ) {}

  protected cachedRange?(start: number, length: number): Uint8Array | undefined;
  protected abstract findSize(): Promise<number>;
  protected abstract fetchSpan(
    start: number,
    endExcl: number,
    cache?: boolean,
  ): Promise<Uint8Array>;

  protected async withTimeout<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ctrl = new AbortController();
    // Covers headers and body so a stalling upstream stops at the read deadline.
    const timer = setTimeout(
      () =>
        ctrl.abort(new ViewerError('read_interrupted', `${this.kind} HTTP Range timed out.`, 408)),
      Math.max(50, this.deadline - Date.now()),
    );
    const signal = this.signal ? AbortSignal.any([this.signal, ctrl.signal]) : ctrl.signal;
    try {
      if (signal.aborted) {
        throw ctrl.signal.reason instanceof ViewerError
          ? ctrl.signal.reason
          : new ViewerError('read_interrupted', `${this.kind} read was interrupted.`, 408);
      }
      return await run(signal);
    } catch (error) {
      /* This timer can fire just before the caller's, so a read that it ended has to say so. */
      if (ctrl.signal.aborted && error instanceof ViewerError && error.code === 'read_interrupted')
        throw ctrl.signal.reason;
      if (!(error instanceof ViewerError) && signal.aborted) {
        throw ctrl.signal.reason instanceof ViewerError
          ? ctrl.signal.reason
          : new ViewerError('read_interrupted', `${this.kind} read was interrupted.`, 408);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Read the end of the file. A session opened early already knows the size and holds these bytes. */
  async initTail(): Promise<{ tailBuf: Uint8Array; tailStart: number }> {
    this.fileSize ||= await this.findSize();
    // Compact key indexes put page bounds just before the footer. An extra
    // 8 KiB covers the 67,571-byte suffix in the million-row NPI index.
    const tailLen = Math.min((this.role === 'index' ? 72 : 64) * 1024, this.fileSize);
    const tailStart = this.fileSize - tailLen;
    return { tailBuf: await this.readRange(tailStart, tailLen), tailStart };
  }

  private checkLimits(nextBytes: number) {
    const file = this.kind === 'Remote' ? 'Remote Parquet' : this.kind;
    if (this.signal?.aborted) {
      fail('read_interrupted', `${this.kind} read aborted by caller.`, 408);
    }
    if (Date.now() >= this.deadline) {
      fail('read_interrupted', `${this.kind} read exceeded deadline.`, 408);
    }
    if (this.budget) return;
    if (this.rangeRequests >= this.maxRequests) {
      fail('remote_budget', `${file} Range request limit reached.`, 409);
    }
    if (this.bytesFetched + this.pendingBytes + nextBytes > this.maxBytesFetched) {
      fail('remote_budget', `${file} byte fetch limit reached.`, 413);
    }
  }

  /** Make one request within the budget and count it. */
  protected async request<T>(asked: number, run: () => Promise<T>, start = 0): Promise<T> {
    this.checkLimits(asked);
    if (this.budget) {
      const file = this.kind === 'Remote' ? 'Remote Parquet' : this.kind;
      this.budget.tryAcquire(asked, file);
    }
    const made = { asked, got: 0 };
    this.requests.push(made);
    this.rangeRequests++;
    this.pendingBytes += asked;
    const finish = this.trace?.range(
      this.role,
      this.kind === 'Remote' ? 'http' : 'object',
      start,
      asked,
    );
    let ok = false;
    try {
      const answer = await run();
      ok = true;
      if (answer instanceof Uint8Array) made.got = answer.byteLength;
      this.bytesFetched += made.got;
      return answer;
    } finally {
      finish?.(ok);
      this.pendingBytes -= asked;
      this.budget?.release(asked, made.got);
    }
  }

  /**
   * Start this file's turn with what the whole read has left. Requests made before the turn are
   * counted now, in order, so the read stops exactly where it would have without them.
   */
  begin(requestsLeft: number, bytesLeft: number): void {
    this.maxRequests = Math.max(0, requestsLeft);
    this.maxBytesFetched = Math.max(0, bytesLeft);
    this.rangeRequests = 0;
    this.bytesFetched = 0;
    for (const { asked, got } of this.requests) {
      this.checkLimits(asked);
      this.rangeRequests++;
      this.bytesFetched += got;
    }
  }

  clearDataSpans(keepFromByte: number): void {
    this.spans = this.spans.filter((sp) => sp.start >= keepFromByte);
  }

  async readRange(start: number, length: number, cache = true): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    const endExcl = Math.min(this.fileSize, start + length);
    for (const sp of this.spans) {
      if (sp.start <= start && endExcl <= sp.endExcl) {
        return sp.buf.subarray(start - sp.start, endExcl - sp.start);
      }
    }
    // A shared hit must also satisfy later subranges of this prefetch.
    const buf =
      this.cachedRange?.(start, endExcl - start) ??
      (await this.request(endExcl - start, () => this.fetchSpan(start, endExcl, cache), start));
    if (cache) this.spans.push({ start, endExcl: start + buf.byteLength, buf });
    return buf;
  }

  asAsyncBuffer(): AsyncBuffer {
    const self = this;
    return {
      byteLength: self.fileSize,
      async slice(start: number, end?: number): Promise<ArrayBuffer> {
        const effectiveEnd = end === undefined ? self.fileSize : Math.min(self.fileSize, end);
        const buf = await self.readRange(start, Math.max(0, effectiveEnd - start));
        const out = new ArrayBuffer(buf.byteLength);
        new Uint8Array(out).set(buf);
        return out;
      },
    };
  }
}

// At most 2 MiB per isolate. Only pinned HTTP key indexes participate. A new
// session must first receive a successful range with the same strong ETag.
const indexRanges = new Map<string, Uint8Array>();
const MAX_INDEX_RANGES = 32;
const MAX_INDEX_RANGE_BYTES = 64 * 1024;

function storeIndexRange(key: string, value: Uint8Array): void {
  indexRanges.delete(key);
  indexRanges.set(key, value);
  if (indexRanges.size > MAX_INDEX_RANGES) indexRanges.delete(indexRanges.keys().next().value!);
}

class HttpRangeSession extends RangeSession {
  private indexCacheKey?: string;
  private indexTrusted = false;
  private pendingIndexRanges = new Map<string, Uint8Array>();

  private readonly pinnedEtagNorm: string | undefined;
  fileVersion?: string;
  private ifMatchHeader: string | undefined;

  constructor(
    private readonly url: string,
    private readonly expectedByteSize: number | undefined,
    expectedEtag: string | undefined,
    maxRequests: number,
    maxBytesFetched: number,
    deadline: number,
    signal?: AbortSignal,
    allowInsecureHttp = false,
    private readonly liveFile?: CatalogReadOptions['liveFile'],
    /** Require a strong ETag on the first response, then If-Match on every later one. */
    private readonly strongEtag = liveFile !== undefined,
    budget?: SharedReadBudget,
    private readonly indexDigest?: string,
    private readonly indexFooterSha256?: string,
  ) {
    super('Remote', maxRequests, maxBytesFetched, deadline, signal, budget);
    validateRemoteParquetUrl(url, allowInsecureHttp);
    if (expectedEtag && expectedEtag.trim()) {
      this.pinnedEtagNorm = normalizeEtag(expectedEtag);
      this.ifMatchHeader = formatIfMatchHeader(expectedEtag);
      this.rawEtag = expectedEtag.trim();
      this.etag = this.pinnedEtagNorm;
    }
  }

  applyCachedEtag(etag: string, rawEtag?: string): void {
    if (etag) this.etag = etag;
    const raw = rawEtag?.trim();
    if (raw && !this.rawEtag) this.rawEtag = raw;
    if (this.strongEtag && !this.ifMatchHeader) {
      const candidate =
        raw && !/^W\//i.test(raw) ? raw : etag && !/^W\//i.test(etag) ? etag : undefined;
      if (candidate) this.ifMatchHeader = formatIfMatchHeader(candidate);
    }
  }

  private verifyResponseEtag(resp: Response) {
    const etagHdr = resp.headers.get('etag');
    if (this.strongEtag) {
      if (resp.status === 412) fileVersionMismatch();
      if (!resp.ok) return;
      // If-Match needs a strong validator. Do not normalize a weak tag into one.
      if (!etagHdr || !/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(etagHdr))
        fail('file_version_unavailable', 'The file lacks a strong ETag.', 409);
      if (this.ifMatchHeader && etagHdr !== this.ifMatchHeader) fileVersionMismatch();
      this.ifMatchHeader = etagHdr;
    }
    if (resp.status === 412) {
      fail(
        'upstream_mutated',
        'Remote Parquet shard mutated upstream (HTTP 412 Precondition Failed).',
        412,
      );
    }
    if (etagHdr) {
      const observed = normalizeEtag(etagHdr);
      if (this.pinnedEtagNorm && observed !== this.pinnedEtagNorm) {
        fail('upstream_mutated', 'Remote Parquet ETag disagrees with pinned precondition.', 412);
      }
      if (this.etag && observed !== this.etag) {
        fail('upstream_mutated', 'Remote Parquet ETag mutated across range requests.', 412);
      }
      this.rawEtag = etagHdr;
      this.etag = observed;
    }
  }

  protected override cachedRange(start: number, length: number): Uint8Array | undefined {
    if (
      !this.indexCacheKey ||
      length > MAX_INDEX_RANGE_BYTES ||
      this.signal?.aborted ||
      Date.now() >= this.deadline
    )
      return;
    const key = this.indexCacheKey + start + ':' + length;
    const hit = indexRanges.get(key);
    if (!hit) return;
    indexRanges.delete(key);
    indexRanges.set(key, hit);
    return hit.slice();
  }

  promoteIndexRanges(): void {
    if (!this.indexDigest || !this.strongEtag || this.liveFile) return;
    this.indexTrusted = true;
    for (const [key, value] of this.pendingIndexRanges) storeIndexRange(key, value);
    this.pendingIndexRanges.clear();
  }

  protected async fetchSpan(start: number, endExcl: number, cache = true): Promise<Uint8Array> {
    const bytes = await this.withTimeout((signal) => this.fetchRange(start, endExcl - 1, signal));
    if (this.indexDigest && this.strongEtag && !this.liveFile && this.ifMatchHeader) {
      const cacheKey = (this.indexCacheKey ??=
        JSON.stringify([
          this.url,
          this.fileSize,
          this.indexDigest,
          this.indexFooterSha256 ?? null,
          this.ifMatchHeader,
        ]) + ':');
      if (cache && bytes.length <= MAX_INDEX_RANGE_BYTES) {
        const entryKey = cacheKey + start + ':' + bytes.length;
        if (this.indexTrusted) {
          storeIndexRange(entryKey, bytes.slice());
        } else {
          // Hold until openShard and coversFiles verify this index before promoting to isolate-global cache.
          this.pendingIndexRanges.delete(entryKey);
          this.pendingIndexRanges.set(entryKey, bytes.slice());
          if (this.pendingIndexRanges.size > MAX_INDEX_RANGES) {
            this.pendingIndexRanges.delete(this.pendingIndexRanges.keys().next().value!);
          }
        }
      }
    }
    return bytes;
  }

  private async fetchRange(
    start: number,
    endIncl: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    let resp: Response;
    const headers: Record<string, string> = {
      Range: `bytes=${start}-${endIncl}`,
      'Accept-Encoding': 'identity',
      'User-Agent': DDK_VIEWER_USER_AGENT,
    };
    if (this.ifMatchHeader) {
      headers['If-Match'] = this.ifMatchHeader;
    }
    try {
      resp = await fetch(this.url, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal,
      });
    } catch (err: any) {
      if (err instanceof ViewerError) throw err;
      fail('read_interrupted', `Remote Range request failed: ${err?.message ?? err}`, 502);
    }

    if (resp.status >= 300 && resp.status < 400) {
      fail('remote_url', 'Remote Parquet redirects are refused.', 403);
    }
    this.verifyResponseEtag(resp);

    let arrBuf: ArrayBuffer;
    try {
      arrBuf = await resp.arrayBuffer();
    } catch (err: any) {
      fail('read_interrupted', `Remote Range body interrupted: ${err?.message ?? err}`, 502);
    }
    let body = new Uint8Array(arrBuf);
    let totalSize: number;
    if (resp.status === 206) {
      const cr = resp.headers.get('content-range') ?? '';
      const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/.exec(cr.trim());
      if (m && this.expectedByteSize !== undefined && Number(m[3]) !== this.expectedByteSize) {
        fail('integrity_mismatch', 'Remote Parquet byte size disagrees with catalog pin.', 409);
      }
      if (
        !m ||
        Number(m[1]) !== start ||
        Number(m[2]) !== start + body.length - 1 ||
        body.length !== endIncl - start + 1
      ) {
        fail(
          'remote_incomplete',
          'Remote server returned an invalid or truncated byte range.',
          409,
        );
      }
      totalSize = Number(m[3]);
    } else if (resp.status === 200 && start === 0) {
      totalSize = body.length;
      if (body.length > this.maxBytesFetched) {
        fail('remote_budget', 'Remote full payload exceeds byte budget.', 413);
      }
      body = body.subarray(0, Math.min(body.length, endIncl + 1));
    } else {
      fail('remote_incomplete', `Remote Parquet server returned HTTP ${resp.status}.`, 409);
    }

    if (this.strongEtag && totalSize !== this.fileSize) fileVersionMismatch();
    if (this.expectedByteSize !== undefined && totalSize !== this.expectedByteSize) {
      fail('integrity_mismatch', 'Remote Parquet byte size disagrees with catalog pin.', 409);
    }
    return body;
  }

  protected async findSize(): Promise<number> {
    let total = this.expectedByteSize;
    if (total === undefined) {
      const headHeaders: Record<string, string> = {
        'User-Agent': DDK_VIEWER_USER_AGENT,
        ...(this.liveFile ? { 'Accept-Encoding': 'identity' } : {}),
      };
      if (this.ifMatchHeader) headHeaders['If-Match'] = this.ifMatchHeader;
      total = await this.request(0, async () => {
        const resp = await this.withTimeout((signal) =>
          fetch(this.url, {
            method: 'HEAD',
            headers: headHeaders,
            redirect: 'manual',
            signal,
          }).catch((err: any) => {
            if (err instanceof ViewerError) throw err;
            fail('read_interrupted', `Remote HEAD interrupted: ${err?.message ?? err}`, 502);
          }),
        );
        if (resp.status >= 300 && resp.status < 400) {
          fail('remote_incomplete', 'Remote Parquet redirects are refused.', 409);
        }
        this.verifyResponseEtag(resp);
        if (!resp.ok) {
          fail('remote_incomplete', `Remote HEAD failed with HTTP ${resp.status}.`, 409);
        }
        const cl = resp.headers.get('content-length');
        if (!cl || !/^\d+$/.test(cl) || Number(cl) < 12) {
          fail('remote_incomplete', 'Remote Parquet lacks a valid Content-Length.', 409);
        }
        return Number(cl);
      });
      if (this.liveFile) {
        if (!Number.isSafeInteger(total))
          fail('file_version_unavailable', 'The live file lacks an exact byte size.', 409);
        this.fileVersion = await sha256HexWeb(
          utf8Encoder.encode(JSON.stringify([this.url, this.ifMatchHeader, total])),
        );
        if (
          this.liveFile.expectedVersion !== undefined &&
          this.fileVersion !== this.liveFile.expectedVersion
        )
          fileVersionMismatch();
      }
    }
    if (total < 12) {
      fail('remote_incomplete', 'Remote Parquet is too small.', 409);
    }
    return total;
  }
}

class ObjectStoreRangeSession extends RangeSession {
  private ifMatchRaw: string | undefined;

  constructor(
    private readonly store: ObjectByteStorePort,
    private readonly key: string,
    private readonly expectedByteSize: number | undefined,
    expectedEtag: string | undefined,
    maxRequests: number,
    maxBytesFetched: number,
    deadline: number,
    signal?: AbortSignal,
    budget?: SharedReadBudget,
  ) {
    super('Object-store', maxRequests, maxBytesFetched, deadline, signal, budget);
    if (expectedEtag && expectedEtag.trim()) {
      this.ifMatchRaw = expectedEtag;
      this.rawEtag = expectedEtag;
      this.etag = normalizeEtag(expectedEtag);
    }
  }

  applyCachedEtag(etag: string, rawEtag?: string): void {
    if (etag) this.etag = etag;
    const raw = rawEtag ?? (etag || undefined);
    if (!this.ifMatchRaw && raw && raw.trim()) {
      this.ifMatchRaw = raw;
      this.rawEtag = raw;
    }
  }

  protected async findSize(): Promise<number> {
    let total = this.expectedByteSize;
    if (total === undefined || !this.ifMatchRaw) {
      const meta = await this.request(0, () =>
        this.withTimeout((signal) => this.store.head(this.key, signal)),
      );
      if (meta.etag) {
        const observed = normalizeEtag(meta.etag);
        if (this.etag && observed !== this.etag) {
          fail('upstream_mutated', `R2 object ${this.key} ETag changed since pin.`, 412);
        }
        this.etag = observed;
        this.ifMatchRaw = meta.etag;
        this.rawEtag = meta.etag;
      }
      if (total === undefined) {
        total = meta.size ?? 0;
      } else if (meta.size !== undefined && meta.size !== total) {
        fail(
          'integrity_mismatch',
          'Object-store Parquet byte size disagrees with catalog pin.',
          409,
        );
      }
    }
    if (total < 12) {
      fail('remote_incomplete', `Object-store Parquet ${this.key} is smaller than 12 bytes.`, 409);
    }
    return total;
  }

  protected async fetchSpan(start: number, endExcl: number): Promise<Uint8Array> {
    return this.withTimeout((signal) =>
      this.store.getBytes(this.key, {
        offset: start,
        length: endExcl - start,
        ifMatch: this.ifMatchRaw,
        signal,
      }),
    );
  }
}

// --- Bounded in-memory Parquet footer metadata cache ---

export interface CachedParquetFooter {
  metadata: FileMetaData;
  rawMetadata: FileMetaData;
  schemaTree: SchemaTree;
  rawSchemaTree: SchemaTree;
  footerStart: number;
  footerLen: number;
  footerSha256: string;
  footerTrailerSha256: string;
  fileSha256?: string;
  fileSize: number;
  etag: string;
  rawEtag?: string;
}

const MAX_PARQUET_FOOTER_CACHE_ENTRIES = 64;
// Counted as stored. A parsed footer takes about seven times this.
const MAX_PARQUET_FOOTER_CACHE_BYTES = 8 * 1024 * 1024;
const parquetFooterCache = new Map<string, CachedParquetFooter>();
const latestEtagByUrl = new Map<string, { etag: string; byteSize: number }>();

export function clearParquetFooterCache(): void {
  indexRanges.clear();
  parquetFooterCache.clear();
  latestEtagByUrl.clear();
}

export function getParquetFooterCacheSize(): number {
  return parquetFooterCache.size;
}

function footerCacheKey(url: string, etag: string, byteSize: number): string {
  return `${url}\0${etag}\0${byteSize}`;
}

export function getCachedParquetFooter(
  url: string,
  etag: string,
  byteSize: number,
): CachedParquetFooter | undefined {
  const key = footerCacheKey(url, etag, byteSize);
  const entry = parquetFooterCache.get(key);
  if (entry) {
    parquetFooterCache.delete(key);
    parquetFooterCache.set(key, entry);
  }
  return entry;
}

export function setCachedParquetFooter(
  url: string,
  etag: string,
  byteSize: number,
  entry: CachedParquetFooter,
): void {
  const key = footerCacheKey(url, etag, byteSize);
  parquetFooterCache.delete(key);
  let bytes = entry.footerLen;
  for (const cached of parquetFooterCache.values()) bytes += cached.footerLen;
  for (const [oldest, cached] of parquetFooterCache) {
    if (
      parquetFooterCache.size < MAX_PARQUET_FOOTER_CACHE_ENTRIES &&
      bytes <= MAX_PARQUET_FOOTER_CACHE_BYTES
    )
      break;
    parquetFooterCache.delete(oldest);
    bytes -= cached.footerLen;
    const evictedUrl = oldest.slice(0, oldest.indexOf('\0'));
    const latest = latestEtagByUrl.get(evictedUrl);
    if (latest?.etag === cached.etag && latest.byteSize === cached.fileSize) {
      latestEtagByUrl.delete(evictedUrl);
    }
  }
  parquetFooterCache.set(key, entry);
  latestEtagByUrl.delete(url);
  latestEtagByUrl.set(url, { etag, byteSize });
  while (latestEtagByUrl.size > MAX_PARQUET_FOOTER_CACHE_ENTRIES) {
    latestEtagByUrl.delete(latestEtagByUrl.keys().next().value!);
  }
}

function footerPinMatches(
  expectedFooterSha256: string | undefined,
  footerOnlySha: string,
  footerTrailerSha: string,
): boolean {
  if (!expectedFooterSha256) return true;
  const norm = expectedFooterSha256.trim().toLowerCase();
  return norm === footerOnlySha || norm === footerTrailerSha;
}

function verifyFooterPin(
  expectedFooterSha256: string | undefined,
  footerOnlySha: string,
  footerTrailerSha: string,
): void {
  if (!footerPinMatches(expectedFooterSha256, footerOnlySha, footerTrailerSha)) {
    fail('integrity_mismatch', 'Remote Parquet footerSha256 disagrees with catalog pin.', 409);
  }
}

interface MatchedShardRow {
  shardIdx: number;
  rowIdx: number;
  projected: ExactObject;
  sortComps: ComparableValue[];
}

function compareMatchedRows(
  sort: readonly RemoteSortSpec[],
  a: MatchedShardRow,
  b: MatchedShardRow,
): number {
  for (let i = 0; i < sort.length; i++) {
    const av = a.sortComps[i] ?? null;
    const bv = b.sortComps[i] ?? null;
    if (av === null && bv === null) continue;
    if (av === null) return 1;
    if (bv === null) return -1;
    const cmp = compareValues(av, bv);
    if (cmp !== 0) return sort[i]!.direction === 'desc' ? -cmp : cmp;
  }
  if (a.shardIdx !== b.shardIdx) return a.shardIdx - b.shardIdx;
  return a.rowIdx - b.rowIdx;
}

export interface ByteSpan {
  start: number;
  end: number;
}

const PREFETCH_GAP_BYTES = 65_536;
const PREFETCH_MAX_SPAN_BYTES = 8 * 1024 * 1024;
const PREFETCH_MAX_TOTAL_BYTES = 12 * 1024 * 1024;

export function mergeByteSpans(
  spans: ByteSpan[],
  maxSpanBytes = PREFETCH_MAX_SPAN_BYTES,
): ByteSpan[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ByteSpan[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const cur = merged[merged.length - 1]!;
    const newEnd = Math.max(cur.end, next.end);
    if (next.start - cur.end <= PREFETCH_GAP_BYTES && newEnd - cur.start <= maxSpanBytes) {
      cur.end = newEnd;
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

export async function prefetchRowGroupSpans(
  session: RangeReaderSession,
  rg: FileMetaData['row_groups'][number] | FileMetaData['row_groups'],
  neededCols: readonly string[],
  maxBytesRemaining: number,
  fileSize: number,
  maxDataColBytes?: number,
  maxUnindexedDataColBytes?: number,
  /** Columns whose page bounds are read too, because a filter prunes by them. */
  boundsOf?: ReadonlySet<string>,
): Promise<void> {
  if (fileSize <= 0 || maxBytesRemaining <= 0) return;
  const needed = new Set(neededCols);
  const indexSpans: ByteSpan[] = [];
  const dataSpans: ByteSpan[] = [];

  for (const col of [rg].flat().flatMap((group) => group.columns ?? [])) {
    const rootName = col.meta_data?.path_in_schema?.[0];
    if (!rootName || !needed.has(rootName)) continue;
    const boundsStart = Number(col.column_index_offset ?? 0);
    const boundsLength = Number(col.column_index_length ?? 0);
    if (boundsOf?.has(rootName) && boundsStart > 0 && boundsLength > 0 && !singlePageRange(col))
      indexSpans.push({ start: boundsStart, end: Math.min(fileSize, boundsStart + boundsLength) });
    const offStart = Number(col.offset_index_offset ?? 0);
    const offLen = Number(col.offset_index_length ?? 0);
    const offEnd = Math.min(fileSize, offStart + offLen);
    const hasOffsetIndex =
      Number.isFinite(offStart) &&
      Number.isFinite(offEnd) &&
      offStart > 0 &&
      offLen > 0 &&
      offEnd > offStart;
    if (hasOffsetIndex && !singlePageRange(col)) {
      indexSpans.push({ start: offStart, end: offEnd });
    }
    const meta = col.meta_data;
    if (meta) {
      const dictOff = Number(meta.dictionary_page_offset ?? 0);
      const dataOff = Number(meta.data_page_offset ?? 0);
      const colStart =
        dictOff > 0 && dataOff > 0 ? Math.min(dictOff, dataOff) : dictOff > 0 ? dictOff : dataOff;
      const colSize = Number(meta.total_compressed_size ?? 0);
      const colEnd = Math.min(fileSize, colStart + colSize);
      const colLen = colEnd - colStart;
      // Preserve offset-index page skipping for indexed large columns, while allowing
      // coalesced chunk prefetch of un-indexed large columns (such as one holding whole documents)
      // on a single matched row group to avoid sequential per-page-header Range RTTs.
      const colCap =
        !hasOffsetIndex && maxUnindexedDataColBytes !== undefined
          ? Math.max(maxDataColBytes ?? 0, maxUnindexedDataColBytes)
          : maxDataColBytes;
      if (
        Number.isFinite(colStart) &&
        Number.isFinite(colEnd) &&
        colStart >= 0 &&
        colLen > 0 &&
        (colCap === undefined || colLen <= colCap)
      ) {
        dataSpans.push({ start: colStart, end: colEnd });
      }
    }
  }

  let budget = Math.min(PREFETCH_MAX_TOTAL_BYTES, maxBytesRemaining);
  const planned: ByteSpan[] = [];
  for (const span of [...mergeByteSpans(indexSpans), ...mergeByteSpans(dataSpans)]) {
    const len = span.end - span.start;
    if (len <= 0 || len > PREFETCH_MAX_SPAN_BYTES || len > budget) continue;
    planned.push(span);
    budget -= len;
  }
  // Fetch coalesced spans in bounded parallel batches to minimize sequential Range RTTs.
  const PREFETCH_CONCURRENCY = 6;
  for (let i = 0; i < planned.length; i += PREFETCH_CONCURRENCY) {
    await Promise.all(
      planned
        .slice(i, i + PREFETCH_CONCURRENCY)
        .map((span) => session.readRange(span.start, span.end - span.start)),
    );
  }
}

export function newReadTelemetry(): RemoteReadTelemetry {
  return {
    rangeRequests: 0,
    bytesFetched: 0,
    fileBytes: 0,
    rowGroupsTotal: 0,
    rowGroupsScanned: 0,
    rowGroupsPruned: 0,
    pagesScanned: 0,
    pagesPruned: 0,
    shardsRead: 0,
  };
}

const isUnfinished = (err: unknown): err is ViewerError =>
  err instanceof ViewerError &&
  ['read_interrupted', 'remote_incomplete', 'remote_budget', 'deep_offset_unsupported'].includes(
    err.code,
  );

/** Report a bounded or interrupted read. Anything else is a real error and is rethrown. */
export function unfinishedRead(
  err: unknown,
  columns: string[],
  telemetry: RemoteReadTelemetry,
): RemoteReadOutput {
  if (!isUnfinished(err)) throw err;
  return {
    outcome: err.code === 'read_interrupted' ? 'interrupted' : 'incomplete',
    rows: [],
    columns,
    totalMatched: 0,
    hasMore: false,
    telemetry,
    reason: err.message,
    errorCode: err.code,
  };
}

export function ambiguousRead(
  columns: string[],
  totalMatched: number,
  telemetry: RemoteReadTelemetry,
): RemoteReadOutput {
  return {
    outcome: 'ambiguous',
    rows: [],
    columns,
    totalMatched,
    hasMore: false,
    telemetry,
    reason: 'Compound-key point lookup matched multiple rows.',
  };
}

const looksInside = (filters?: readonly RemoteFilterSpec[]): boolean =>
  Boolean(filters?.some(({ op }) => op === 'contains'));

export function readBudget(options: RemoteReadOptions): { maxReq: number; maxBytes: number } {
  const wholeSort = Boolean(options.sort?.length) && !options.filters?.length;
  const plainSlice = !options.filters?.length && !options.sort?.length;
  /* A search for part of a text reads all of its column, as a sort does. */
  const inside = looksInside(options.filters);
  return {
    // Cloudflare allows a paid Worker 10,000 requests for each one it answers.
    // The part of a column in each row group takes a request of its own, and large files have many hundreds of them.
    maxReq:
      options.maxRequests ??
      (inside ? 3072 : plainSlice || options.sort?.length || options.pointLookup ? 512 : 256),
    maxBytes:
      options.maxBytesFetched ??
      (options.pointLookup ? 48 : wholeSort || inside ? 96 : 32) * 1024 * 1024,
  };
}

export function checkRequestedColumns(options: RemoteReadOptions): void {
  const disclosedSet = options.disclosedColumns ? new Set(options.disclosedColumns) : null;
  if (options.columns) {
    if (options.columns.length === 0) fail('invalid_request', 'columns cannot be empty.');
    if (disclosedSet && options.columns.some((c) => !disclosedSet.has(c))) {
      fail('disclosure_withheld', 'Requested projection includes undisclosed columns.', 403);
    }
  }
  for (const f of options.filters ?? []) {
    if (disclosedSet && !disclosedSet.has(f.column)) {
      fail('disclosure_withheld', `Filter column ${f.column} is withheld.`, 403);
    }
  }
  for (const s of options.sort ?? []) {
    if (disclosedSet && !disclosedSet.has(s.column)) {
      fail('disclosure_withheld', `Sort column ${s.column} is withheld.`, 403);
    }
  }
}

/** Start one file's session with what is left of the whole read's budget. */
export function shardSession(
  shard: RemoteParquetShardInput,
  options: Pick<
    RemoteReadOptions,
    'objectStore' | 'deadline' | 'signal' | 'allowInsecureHttp' | 'liveFile' | 'budget' | 'trace'
  >,
  requestsLeft: number,
  bytesLeft: number,
  role: 'index' | 'source' = 'source',
): RangeReaderSession {
  const byteSize = shard.liveExternal ? undefined : shard.byteSize;
  const etag = shard.liveExternal ? undefined : shard.etag;
  const maxRequests = Math.max(0, requestsLeft);
  const maxBytes = Math.max(0, bytesLeft);
  const session =
    shard.objectKey && options.objectStore
      ? new ObjectStoreRangeSession(
          options.objectStore,
          shard.objectKey,
          byteSize,
          etag,
          maxRequests,
          maxBytes,
          options.deadline,
          options.signal,
          options.budget,
        )
      : new HttpRangeSession(
          shard.url,
          byteSize,
          etag,
          maxRequests,
          maxBytes,
          options.deadline,
          options.signal,
          options.allowInsecureHttp ?? false,
          options.liveFile,
          shard.strongEtag,
          options.budget,
          role === 'index' ? shard.sha256 : undefined,
          role === 'index' ? shard.footerSha256 : undefined,
        );
  session.trace = options.trace;
  session.role = role;
  return session;
}

const footerCacheUrl = (shard: RemoteParquetShardInput) =>
  shard.objectKey ? `r2:${shard.objectKey}` : shard.url;

function cachedShardFooter(shard: RemoteParquetShardInput): CachedParquetFooter | undefined {
  const url = footerCacheUrl(shard);
  const latest = latestEtagByUrl.get(url);
  const byteSize = shard.byteSize ?? latest?.byteSize;
  return byteSize === undefined
    ? undefined
    : getCachedParquetFooter(
        url,
        shard.etag ? normalizeEtag(shard.etag) : (latest?.etag ?? ''),
        byteSize,
      );
}

// A sorted read of up to this many files finds its page from the sort columns alone, then reads the
// other columns of that page only. Each file stays open for the second step, so there is a limit.
const KEYS_FIRST_FILES = 64;
/** The most of one column that is read to sort a whole table, in all and for one row group. */
const SORT_COLUMN_BYTES = 40 * 1024 * 1024;
const SORT_GROUP_BYTES = 12 * 1024 * 1024;
/** The most text of one row group that is unpacked to look inside it, and of all the groups looked at together. */
const INSIDE_GROUP_TEXT = 32 * 1024 * 1024;
/** What may be read to fill in the other columns of a sorted page. Past it, the page has fewer rows. */
const FILL_BYTES = 40 * 1024 * 1024;
/**
 * One instance has one memory for every visitor it serves, so it sorts one large table at a time. A second is turned
 * down at once and never waits, because a request can't safely wait for another one's work. Tables that open sorted
 * by themselves are under these sizes and are never turned down.
 */
const LARGE_SORT_ROWS = 100_000;
const LARGE_SORT_BYTES = 20 * 1024 * 1024;
/**
 * Someone who leaves can keep the end of a sort from running, so its mark lasts only this long. A sort at work
 * renews it with every few row groups.
 */
const LARGE_SORT_MARK = 4000;
let largeSort: { until: number } | undefined;

/** Row groups fetched together, and the most bytes that may wait their turn. */
const GROUPS_AHEAD = 4;
/** A search that sorts its matches reads two small columns of nearly every row group, so more are fetched at once. */
const FOUND_GROUPS_AHEAD = 12;
const FOUND_COLUMN_BYTES = 512 * 1024;
const GROUPS_AHEAD_BYTES = 4 * 1024 * 1024;

/** About how much is read of these columns to get a few rows of one row group. */
function groupReadBytes(
  rg: FileMetaData['row_groups'][number],
  columns: ReadonlySet<string>,
  whole = false,
): number {
  return rg.columns.reduce((sum, { meta_data: meta, offset_index_length: indexed }) => {
    if (!meta || !columns.has(meta.path_in_schema[0]!)) return sum;
    const size = Number(meta.total_compressed_size);
    return sum + (indexed && !whole ? Math.min(size, 512 * 1024) : size);
  }, 0);
}

/** How many of these row groups to fetch together. */
function groupsTogether(sizes: readonly number[], most = GROUPS_AHEAD): number {
  let bytes = 0;
  let count = 0;
  while (count < Math.min(sizes.length, most) && (bytes += sizes[count]!) <= GROUPS_AHEAD_BYTES)
    count++;
  return Math.max(1, count);
}
/** Rows of one row group whose values are held at a time. */
const SORT_ROWS_HELD = 65_536;

// With the file being read, this makes the six connections a Worker may have open. More would queue.
const FILES_AHEAD = 5;
// Hold at most this much of each footer ahead of its turn. A larger one is finished in its turn.
const AHEAD_FOOTER_BYTES = 512 * 1024;

/**
 * Requests the footers of the next files while the current one is read. It holds their bytes only:
 * a parsed footer takes several times its size, so each is parsed in its turn.
 */
class FilesAhead {
  private readonly files = new Map<
    number,
    { session: RangeReaderSession; ready: Promise<boolean> }
  >();
  private readonly stopped = new AbortController();

  constructor(private readonly options: RemoteReadOptions) {}

  /** Keep the files after `current` on their way, within what the whole read has left. */
  start(current: number, requestsLeft: number, bytesLeft: number): void {
    const { shards, signal } = this.options;
    for (let i = current + 1; i < shards.length && i <= current + FILES_AHEAD; i++) {
      const shard = shards[i]!;
      // A live file must be checked when it is read, and a cached footer needs no request.
      if (this.files.has(i) || shard.liveExternal || cachedShardFooter(shard)) continue;
      // Leave room for this file too: at most three requests and half a megabyte or so each.
      const opening = this.files.size + 1;
      if (3 * opening >= requestsLeft || 2 * AHEAD_FOOTER_BYTES * opening >= bytesLeft) return;
      try {
        const session = shardSession(
          shard,
          {
            ...this.options,
            signal: signal ? AbortSignal.any([signal, this.stopped.signal]) : this.stopped.signal,
          },
          requestsLeft,
          bytesLeft,
        );
        this.files.set(i, {
          session,
          ready: this.fetchFooter(session).then(
            () => true,
            () => false,
          ),
        });
      } catch {
        return; // Its turn reports what is wrong with it.
      }
    }
  }

  private async fetchFooter(session: RangeReaderSession): Promise<void> {
    const { tailBuf } = await session.initTail();
    const footerBytes = readUint32LE(tailBuf, tailBuf.length - 8) + 8;
    if (
      footerBytes > tailBuf.length &&
      footerBytes <= Math.min(AHEAD_FOOTER_BYTES, session.fileSize)
    )
      await session.readRange(session.fileSize - footerBytes, footerBytes - tailBuf.length);
  }

  /** The session of a file whose turn has come. One that failed is opened again, to fail in its turn. */
  async take(index: number): Promise<RangeReaderSession | undefined> {
    const file = this.files.get(index);
    if (!file || !(await file.ready)) return undefined;
    this.files.delete(index);
    return file.session;
  }

  /** Cancel what is still on its way and report what was never used. */
  stop(telemetry: RemoteReadTelemetry): void {
    this.stopped.abort();
    if (!this.files.size) return;
    const unused = { files: this.files.size, rangeRequests: 0, bytesFetched: 0 };
    for (const { session } of this.files.values()) {
      unused.rangeRequests += session.rangeRequests;
      unused.bytesFetched += session.bytesFetched;
    }
    telemetry.unusedAhead = unused;
  }
}

/** Read and verify one file's footer, or reuse the cached one for the same pinned version. */
export async function openShard(
  session: RangeReaderSession,
  shard: RemoteParquetShardInput,
  telemetry: RemoteReadTelemetry,
): Promise<{ footer: CachedParquetFooter; tailBuf?: Uint8Array }> {
  const expectedFooterSha256 = shard.liveExternal ? undefined : shard.footerSha256;
  const expectedFileSha256 = shard.liveExternal ? undefined : shard.sha256?.trim().toLowerCase();
  const cacheLookupKey = footerCacheUrl(shard);
  let tailBuf: Uint8Array | undefined;
  let footer: CachedParquetFooter | undefined;
  if (shard.liveExternal) {
    // Run live HEAD (+ tail range) first so upstream edits invalidate stale cached footers.
    ({ tailBuf } = await session.initTail());
    footer = session.etag
      ? getCachedParquetFooter(cacheLookupKey, session.etag, session.fileSize)
      : undefined;
  } else {
    footer = cachedShardFooter(shard);
  }
  if (footer && expectedFileSha256 && footer.fileSize <= 65536) {
    if (!footer.fileSha256) {
      footer = undefined;
    } else if (footer.fileSha256 !== expectedFileSha256) {
      if (!shard.liveExternal && !shard.etag) {
        footer = undefined;
      } else {
        fail('integrity_mismatch', 'Remote Parquet SHA-256 disagrees with catalog pin.', 409);
      }
    }
  }
  if (
    footer &&
    !footerPinMatches(expectedFooterSha256, footer.footerSha256, footer.footerTrailerSha256)
  ) {
    if (!shard.liveExternal && !shard.etag) {
      footer = undefined;
    } else {
      verifyFooterPin(expectedFooterSha256, footer.footerSha256, footer.footerTrailerSha256);
    }
  }

  const opened = (footer: CachedParquetFooter) => {
    telemetry.shardsRead++;
    telemetry.fileBytes += footer.fileSize;
    telemetry.rowGroupsTotal += footer.metadata.row_groups.length;
    return { footer, tailBuf };
  };
  if (footer) {
    verifyFooterPin(expectedFooterSha256, footer.footerSha256, footer.footerTrailerSha256);
    session.fileSize = footer.fileSize;
    session.applyCachedEtag?.(footer.etag, footer.rawEtag);
    if (shard.liveExternal || !shard.etag) session.etag = footer.etag;
    return opened(footer);
  }
  if (!tailBuf) {
    ({ tailBuf } = await session.initTail());
  }
  let fileSha256: string | undefined;
  if (expectedFileSha256 && session.fileSize <= 65536) {
    // Small files fit completely inside the 64 KiB tail preload, so verify full SHA-256 at zero extra I/O cost.
    fileSha256 = await sha256HexWeb(tailBuf);
    if (fileSha256 !== expectedFileSha256) {
      fail('integrity_mismatch', 'Remote Parquet SHA-256 disagrees with catalog pin.', 409);
    }
  }
  if (asciiDecoder.decode(tailBuf.subarray(tailBuf.length - 4)) !== 'PAR1') {
    fail('remote_incomplete', 'Remote file is missing Parquet PAR1 trailer.', 409);
  }
  const footerLen = readUint32LE(tailBuf, tailBuf.length - 8);
  const footerStart = session.fileSize - 8 - footerLen;
  if (footerLen <= 0 || footerStart < 4) {
    fail('remote_incomplete', 'Remote Parquet footer length is invalid.', 409);
  }
  const footerBytes = footerLen + 8;
  let footerAndTrailer = tailBuf.subarray(Math.max(0, tailBuf.length - footerBytes));
  if (footerBytes > tailBuf.length) {
    const prefix = await session.readRange(footerStart, footerBytes - tailBuf.length, false);
    footerAndTrailer = new Uint8Array(footerBytes);
    footerAndTrailer.set(prefix);
    footerAndTrailer.set(tailBuf, prefix.length);
  }
  const footerOnlySha = await sha256HexWeb(footerAndTrailer.subarray(0, footerLen));
  const footerTrailerSha = await sha256HexWeb(footerAndTrailer);
  verifyFooterPin(expectedFooterSha256, footerOnlySha, footerTrailerSha);

  // Another lookup may have parsed this footer while its bytes arrived. Keep one copy.
  const parsed = getCachedParquetFooter(cacheLookupKey, session.etag, session.fileSize);
  if (parsed?.footerSha256 === footerOnlySha) {
    if (fileSha256 && !parsed.fileSha256) parsed.fileSha256 = fileSha256;
    return opened(parsed);
  }
  const metadata = parquetMetadata(footerAndTrailer, { parsers: EXACT_PARQUET_PARSERS });
  const rawMetadata = buildLosslessReadMetadata(metadata);
  const schemaTree = parquetSchema(metadata);
  footer = {
    metadata,
    rawMetadata,
    schemaTree,
    rawSchemaTree: rawMetadata === metadata ? schemaTree : parquetSchema(rawMetadata),
    footerStart,
    footerLen,
    footerSha256: footerOnlySha,
    footerTrailerSha256: footerTrailerSha,
    ...(fileSha256 ? { fileSha256 } : {}),
    fileSize: session.fileSize,
    etag: session.etag,
    ...(session.rawEtag ? { rawEtag: session.rawEtag } : {}),
  };
  if (!shard.liveExternal || session.etag) {
    setCachedParquetFooter(cacheLookupKey, session.etag, session.fileSize, footer);
  }
  return opened(footer);
}

/** Resolve one file's physical and partition columns, refusing unknown or undisclosed predicates. */
export function shardColumns(
  { schemaTree }: CachedParquetFooter,
  shard: RemoteParquetShardInput,
  options: Pick<
    RemoteReadOptions,
    'columns' | 'disclosedColumns' | 'allowedPaths' | 'filters' | 'sort'
  >,
): { colByName: Map<string, SchemaTree>; partitionMap: Map<string, string>; projCols: string[] } {
  const { filters = [], sort = [] } = options;
  const topChildren = schemaTree.children;
  const colByName = new Map<string, SchemaTree>(
    topChildren.map((child) => [child.element.name, child]),
  );
  const partitionEntries = shard.partitionValues
    ? Object.entries(shard.partitionValues).filter(([, v]) => typeof v === 'string')
    : [];
  const partitionMap = new Map<string, string>(partitionEntries);
  const physicalCols = topChildren.map((child) => child.element.name);
  const partitionOnlyCols = [...partitionMap.keys()].filter((col) => !colByName.has(col));
  const allCols = [...physicalCols, ...partitionOnlyCols];
  const hasColumn = (col: string) => colByName.has(col) || partitionMap.has(col);
  const projCols = options.columns
    ? [...new Set(options.columns)]
    : options.disclosedColumns
      ? [...options.disclosedColumns]
      : allCols;

  for (const c of projCols) {
    if (!hasColumn(c)) fail('unknown_column', `Unknown Parquet column ${c}.`, 400);
  }
  for (const f of filters) {
    if (!hasColumn(f.column)) fail('unknown_column', `Unknown filter column ${f.column}.`, 400);
  }
  for (const s of sort) {
    if (!hasColumn(s.column)) fail('unknown_column', `Unknown sort column ${s.column}.`, 400);
  }
  for (const { column, op } of filters) {
    const node = colByName.get(column);
    if (op === 'contains' && node && !isTextColumn(node))
      fail(
        'invalid_filter',
        `${column} does not hold text, so no part of a value can be looked up in it.`,
        400,
      );
  }
  for (const { column } of [...filters, ...sort]) {
    const node = colByName.get(column);
    const kind = node ? parquetColumnKind(node) : 'scalar'; // Catalog partition values are strings.
    if (options.allowedPaths && columnUse(options.allowedPaths, column, kind) !== 'whole') {
      fail('disclosure_refused', 'Filter and sort columns require a fully disclosed value.', 403);
    }
    if (kind !== 'scalar') fail('invalid_filter', 'Filter and sort columns must be scalar.', 400);
  }
  return { colByName, partitionMap, projCols };
}

// The footer gives an average, and the rows of one page can be smaller. Only a page this many times over is refused unread.
const FAR_TOO_LARGE = 8;

function refuseLargePage(
  { row_groups, num_rows }: FileMetaData,
  columns: readonly string[],
  limit: number,
): void {
  const total = Number(num_rows);
  if (!total) return;
  const bytes = new Map<string, number>(columns.map((name) => [name, 0]));
  for (const { columns: chunks } of row_groups)
    for (const { meta_data: meta } of chunks) {
      const name = meta?.path_in_schema[0];
      if (name !== undefined && bytes.has(name))
        bytes.set(name, bytes.get(name)! + Number(meta!.total_uncompressed_size));
    }
  const page =
    ([...bytes.values()].reduce((sum, size) => sum + size, 0) / total) * Math.min(limit, total);
  if (page > LIMITS.resultBytes * FAR_TOO_LARGE)
    failWithSizes(
      Object.fromEntries([...bytes].map(([name, size]) => [name, Math.ceil(size / total)])),
    );
}

// Shares of a find-first read's time once rows are in hand: when it must answer, and how long it looks through
// the less likely files before it judges whether they fit.
const FOUND_TIME = 4 / 5;
const LOOK_ON_TIME = 1 / 3;
/**
 * Shares of the time that a search for part of a text has: how long it looks for rows once it has some, and when it
 * must answer. A browser gives up at the same moment as the reader, so an answer at the very end would be lost.
 */
const INSIDE_LOOK_TIME = 3 / 5;
const INSIDE_ANSWER_TIME = 11 / 15;
/** With no row found there is nothing to fill in, so it can look for longer. */
const INSIDE_NOTHING_TIME = 4 / 5;
/** Row groups whose rows are filled in together after such a search, and the most that is unpacked for them at once. */
const FILL_GROUPS = 4;
const FILL_UNPACKED_BYTES = 12 * 1024 * 1024;

/** About how much is read and unpacked to get a few rows, by the average size of a page in each column. */
function fewRowsBytes(
  rg: FileMetaData['row_groups'][number],
  columns: ReadonlySet<string>,
  rows: number,
) {
  let packed = 0;
  let unpacked = 0;
  for (const { meta_data: meta, offset_index_length: indexed } of rg.columns) {
    if (!meta || !columns.has(meta.path_in_schema[0]!)) continue;
    const pages =
      meta.encoding_stats?.reduce(
        (sum, { page_type: type, count }) =>
          sum + (type === 'DATA_PAGE' || type === 'DATA_PAGE_V2' ? count : 0),
        0,
      ) || 1;
    // The dictionary, where there is one, is read as well.
    const share = indexed ? Math.min(1, (rows + 1) / pages) : 1;
    packed += Number(meta.total_compressed_size) * share;
    // Without a list of its pages, a column is held whole, both as read and unpacked.
    unpacked += Number(meta.total_uncompressed_size) * (indexed ? share : 2);
  }
  return { packed, unpacked };
}

/**
 * Whether a file's partition labels suggest that it holds matches. This only decides which file is
 * read first. A label can disagree with the column inside the file, so it never rules a file out.
 */
function likelyFile(
  { partitionValues }: RemoteParquetShardInput,
  filters: readonly RemoteFilterSpec[],
): boolean {
  const labels = Object.entries(partitionValues ?? {}).filter(
    ([, label]) => typeof label === 'string' && label,
  );
  const labelled = new Map(labels);
  const onLabels = filters.filter(({ column }) => labelled.has(column));
  if (onLabels.length) {
    try {
      return onLabels.every((filter) =>
        scalarMatchesFilter(undefined, labelled.get(filter.column)!, filter),
      );
    } catch {
      return false;
    }
  }
  // An identifier often carries its partition, as in ACF-2007-0125-0012.
  const parts = new Set(
    filters.flatMap(({ op, value }) =>
      op === 'eq' && typeof value === 'string' ? value.split(/[^\p{L}\p{N}]+/u) : [],
    ),
  );
  return labels.some(([, label]) => parts.has(label));
}

export async function queryRemoteParquetShards(
  options: RemoteReadOptions,
): Promise<RemoteReadOutput> {
  if (
    options.liveFile &&
    (options.shards.length !== 1 || !options.shards[0]?.liveExternal || options.shards[0].objectKey)
  )
    fail('invalid_request', 'A file version requires one live HTTP file.');
  let fileVersion: string | undefined;
  const telemetry = newReadTelemetry();
  const filters = options.filters ?? [];
  const sort = options.sort ?? [];
  const offset = options.offset ?? 0;

  checkRequestedColumns(options);

  const findFirst = Boolean(
    options.findFirst && filters.length && !sort.length && !options.pointLookup,
  );
  let likelyFiles = 0;
  let reordered = false;
  let lookUntil = Infinity;
  let lookingOnSince = Infinity;
  const lookTime = options.deadline - Date.now();
  if (findFirst) {
    const likely = options.shards.map((shard) => likelyFile(shard, filters));
    const shards = [true, false].flatMap((first) =>
      options.shards.filter((_, i) => likely[i] === first),
    );
    options = { ...options, shards };
    likelyFiles = likely.filter(Boolean).length;
    reordered = likely.lastIndexOf(true) >= likelyFiles;
    lookUntil = Date.now() + lookTime * FOUND_TIME;
  }

  const matched: MatchedShardRow[] = [];
  let sortedPage: MatchedShardRow[] | undefined;
  let outputColumns: string[] | undefined;
  let earlyExit = false;
  let stopAfterPage = false;
  let totalMatchedSoFar = 0;
  let skippedBeforeWindow = 0;
  const sortedMode = sort.length > 0;
  const unfilteredSliceMode = filters.length === 0 && sort.length === 0 && !options.pointLookup;
  const windowBudget = new ParquetWindowBudget(telemetry);
  const sortTopK = offset + options.limit + 1;
  /** Part of a text can be in nearly every row group, so its rows are found first and only those shown are filled in. */
  const foundFirst = findFirst && looksInside(filters) && options.shards.length <= KEYS_FIRST_FILES;
  const keysFirst =
    foundFirst || (sortedMode && !options.pointLookup && options.shards.length <= KEYS_FIRST_FILES);
  const insideStarted = Date.now();
  const insideLookUntil = insideStarted + lookTime * INSIDE_LOOK_TIME;
  const insideAnswerBy = insideStarted + lookTime * INSIDE_ANSWER_TIME;
  const insideNothingBy = insideStarted + lookTime * INSIDE_NOTHING_TIME;
  /** Why a search for part of a text stopped before the end of the table. */
  let lookedShort: ViewerError | undefined;
  /** How many of the rows found have their columns. */
  let filledIn = 0;
  /** The same few texts often repeat over many rows, so each is read once. */
  const textsRead = new Map<string, string | number | bigint | null>();
  const sortComparable = (
    raw: unknown,
    node: SchemaTree | undefined,
    key: RemoteSortSpec,
  ): ComparableValue => {
    const comp =
      typeof raw === 'string' && !isDecimalElement(node?.element)
        ? raw
        : toExactAndComparable(raw, node).comp;
    if (!key.as || typeof comp !== 'string') return comp;
    /* Another column can hold the same text and read it another way: a year as a number, or as a date. */
    const kept = `${key.as}:${comp}`;
    let read = textsRead.get(kept);
    if (read === undefined) {
      read = textOrder(comp, key.as);
      if (textsRead.size < 20_000) textsRead.set(kept, read);
    }
    return read;
  };
  type OpenFile = Pick<CachedParquetFooter, 'metadata' | 'rawSchemaTree'> &
    ReturnType<typeof shardColumns> & {
      session: RangeReaderSession;
      tailBuf: Uint8Array | undefined;
      footerStart: number;
    };
  const openFiles = new Map<number, OpenFile>();

  const trimSortedCandidates = () => {
    if (sortedMode && matched.length > sortTopK) {
      matched.sort((a, b) => compareMatchedRows(sort, a, b));
      matched.length = sortTopK;
    }
  };

  /** Turn down a column too large to sort, or a second large sort, before any of the column is read. */
  let sortBytes = 0;
  let sortRowsSeen = 0;
  let sortFileBytes = 0;
  /** Turn down a column with too much text to look inside, before any more of it is read. */
  let insideBytes = 0;
  let insideParts = 0;
  const admitInside = (metadata: FileMetaData, columns: ReadonlySet<string>) => {
    for (const { columns: chunks } of metadata.row_groups)
      for (const { meta_data: meta } of chunks) {
        if (!meta || !columns.has(meta.path_in_schema[0]!)) continue;
        const size = Number(meta.total_compressed_size);
        insideBytes += size;
        if (++insideParts > maxReq)
          fail(
            'remote_budget',
            `${meta.path_in_schema[0]} is in too many pieces to look for part of a value in all of it.`,
            413,
          );
        if (
          insideBytes > SORT_COLUMN_BYTES ||
          size > SORT_GROUP_BYTES ||
          Number(meta.total_uncompressed_size) > INSIDE_GROUP_TEXT
        )
          fail(
            'remote_budget',
            `${meta.path_in_schema[0]} holds too much text to look for part of a value in all of it.`,
            413,
          );
      }
  };
  let ownSort: typeof largeSort;
  const admitSort = (metadata: FileMetaData, column: string) => {
    for (const group of metadata.row_groups) {
      const size = Number(
        group.columns.find(({ meta_data }) => meta_data?.path_in_schema[0] === column)?.meta_data
          ?.total_compressed_size ?? 0,
      );
      sortBytes += size;
      sortRowsSeen += Number(group.num_rows);
      sortFileBytes += group.columns.reduce(
        (sum, { meta_data }) => sum + Number(meta_data?.total_compressed_size ?? 0),
        0,
      );
      if (sortBytes > SORT_COLUMN_BYTES || size > SORT_GROUP_BYTES)
        fail(
          'remote_budget',
          `The values of ${column} are too large to sort the whole table by.`,
          413,
        );
    }
    if (ownSort || (sortRowsSeen <= LARGE_SORT_ROWS && sortFileBytes <= LARGE_SORT_BYTES)) return;
    if (largeSort && Date.now() < largeSort.until)
      fail('sort_busy', 'Another large table is being sorted. Try again in a moment.', 503);
    ownSort = largeSort = { until: Date.now() + LARGE_SORT_MARK };
  };
  const stillSorting = () => {
    if (ownSort) ownSort.until = Date.now() + LARGE_SORT_MARK;
  };

  /** Sort some rows of one row group by their one key, a page of values at a time. A row that can't reach the answer is only counted. */
  const sortRows = async (
    file: AsyncBuffer,
    metadata: FileMetaData,
    node: SchemaTree,
    shardIdx: number,
    rowStart: number,
    rowEnd: number,
  ) => {
    const key = sort[0]!;
    const up = key.direction === 'desc' ? -1 : 1;
    let pages = 0;
    await parquetRead({
      file,
      metadata,
      compressors: parquetCompressors,
      utf8: false,
      parsers: EXACT_PARQUET_PARSERS,
      columns: [key.column],
      rowStart,
      rowEnd,
      useOffsetIndex: true,
      onPage: ({ columnData, rowStart: first }) => {
        pages++;
        let last: unknown;
        let comp: ComparableValue = null;
        // A page can reach past the rows that were asked for.
        const from = Math.max(0, rowStart - first);
        const to = Math.min(columnData.length, rowEnd - first);
        for (let at = from; at < to; at++) {
          const raw: unknown = columnData[at];
          if (at === from || raw !== last) comp = sortComparable(raw, node, key);
          last = raw;
          // Rows come in file order, so one that only equals the last row kept comes after it.
          if (
            matched.length >= sortTopK &&
            lastKept !== undefined &&
            (comp === null || (lastKept !== null && compareValues(comp, lastKept) * up >= 0))
          )
            continue;
          matched.push({ shardIdx, rowIdx: first + at, projected: {}, sortComps: [comp] });
          if (matched.length >= Math.max(sortTopK * 2, 256)) {
            trimSortedCandidates();
            lastKept = matched.at(-1)!.sortComps[0]!;
          }
        }
      },
    });
    totalMatchedSoFar += rowEnd - rowStart;
    telemetry.pagesScanned += pages;
  };
  /** The value of the last row kept so far, once there are enough rows to fill the answer. */
  let lastKept: ComparableValue | undefined;

  const { maxReq, maxBytes } = readBudget(options);
  const ahead = new FilesAhead(options);
  let activeSession: RangeReaderSession | undefined;

  /**
   * The rows of a sorted page can each sit in another part of a large file. Keeps as many of them, from the
   * first, as can be filled in without reading too much. The next page starts where this one stops.
   */
  const affordable = (page: MatchedShardRow[]): MatchedShardRow[] => {
    const places = new Map(
      [...openFiles].map(([shardIdx, { metadata, colByName, projCols }]) => {
        let end = 0;
        const needed = new Set(projCols.filter((col) => colByName.has(col)));
        return [
          shardIdx,
          metadata.row_groups.map((rg) => ({
            end: (end += Number(rg.num_rows)),
            bytes: groupReadBytes(rg, needed),
          })),
        ];
      }),
    );
    const seen = new Set<object>();
    let bytes = 0;
    const stop = page.findIndex(({ shardIdx, rowIdx }) => {
      const group = places.get(shardIdx)?.find(({ end }) => rowIdx < end);
      if (!group || seen.has(group)) return false;
      seen.add(group);
      bytes += group.bytes;
      return seen.size > 1 && bytes > FILL_BYTES;
    });
    return stop < 0 ? page : page.slice(0, stop);
  };

  /**
   * Fill in every asked column for the rows that made the page, and count them. A sorted page
   * is filled one row group at a time. The rows of a search for part of a text come from many row groups, so several
   * are read at once, and the page ends where the time or the budget does.
   */
  const fillPage = async (page: MatchedShardRow[]): Promise<void> => {
    for (const [
      shardIdx,
      { session, tailBuf, metadata, rawSchemaTree, colByName, partitionMap, projCols, footerStart },
    ] of openFiles) {
      const wanted = page
        .filter((item) => item.shardIdx === shardIdx)
        .sort((a, b) => a.rowIdx - b.rowIdx);
      if (!wanted.length) continue;
      // The first step already counted this file. Its turn starts again with what is left of the whole budget.
      telemetry.rangeRequests -= session.rangeRequests;
      telemetry.bytesFetched -= session.bytesFetched;
      activeSession = session;
      session.begin(maxReq - telemetry.rangeRequests, maxBytes - telemetry.bytesFetched);
      const bytesLeft = () => maxBytes - telemetry.bytesFetched - session.bytesFetched;
      const physicalCols = projCols.filter((c) => colByName.has(c));
      const needed = new Set(physicalCols);
      let groupStart = 0;
      const groups = metadata.row_groups.flatMap((rg) => {
        const first = groupStart;
        groupStart += Number(rg.num_rows);
        const items = wanted.filter(({ rowIdx }) => rowIdx >= first && rowIdx < groupStart);
        return items.length ? [{ rg, first, items }] : [];
      });
      // The next row groups take about as long as the ones before them.
      let took = 0;
      while (groups.length) {
        const batchStarted = Date.now();
        stillSorting();
        let together = 1;
        if (foundFirst) {
          const sizes = groups
            .slice(0, FILL_GROUPS)
            .map(({ rg, items }) => fewRowsBytes(rg, needed, items.length));
          let { packed, unpacked } = sizes[0]!;
          while (
            together < sizes.length &&
            (unpacked += sizes[together]!.unpacked) <= FILL_UNPACKED_BYTES
          )
            packed += sizes[together++]!.packed;
          const requestsLeft = maxReq - telemetry.rangeRequests - session.rangeRequests;
          const spent =
            batchStarted + took >= insideAnswerBy ||
            packed > bytesLeft() ||
            requestsLeft < together * physicalCols.length * 3;
          if (filledIn && spent) break;
        } else {
          together = groupsTogether(groups.map(({ rg }) => groupReadBytes(rg, needed, true)));
        }
        const batch = groups.splice(0, together);
        if (physicalCols.length)
          await Promise.all(
            batch.map(({ rg }) =>
              prefetchRowGroupSpans(
                session,
                rg,
                physicalCols,
                bytesLeft(),
                session.fileSize,
                256 * 1024,
                8 * 1024 * 1024,
              ),
            ),
          );
        const fillGroup = async ({ rg, first, items }: (typeof batch)[number]) => {
          const start = items[0]!.rowIdx - first;
          const end = items.at(-1)!.rowIdx - first + 1;
          const found = physicalCols.length
            ? await readParquetWindow(
                (from, length) => readWindowRange(session, tailBuf, from, length),
                rg,
                rawSchemaTree,
                physicalCols,
                start,
                end,
                EXACT_PARQUET_PARSERS,
                windowBudget,
                bytesLeft,
                end - start === items.length
                  ? undefined
                  : new Set(items.map(({ rowIdx }) => rowIdx - first)),
              )
            : [];
          items.forEach((item, at) => {
            for (const col of projCols) {
              const node = colByName.get(col);
              item.projected[col] = toExactAndComparable(
                node ? found[at]![col] : partitionMap.get(col),
                node,
              ).exact;
            }
          });
        };
        if (foundFirst) await Promise.all(batch.map(fillGroup));
        else
          for (const group of batch) {
            await fillGroup(group);
            windowBudget.releasePages();
          }
        took = Date.now() - batchStarted;
        filledIn += batch.reduce((sum, { items }) => sum + items.length, 0);
        windowBudget.releasePages();
        session.clearDataSpans(footerStart);
      }
      telemetry.rangeRequests += session.rangeRequests;
      telemetry.bytesFetched += session.bytesFetched;
      activeSession = undefined;
      // Rows are in the order of the files, so the ones filled in are the first ones.
      if (groups.length) break;
    }
  };

  /** Look through the files for rows. A page in the order of the files stops as soon as it is full. */
  const look = async () => {
    for (let shardIdx = 0; shardIdx < options.shards.length; shardIdx++) {
      if (findFirst && shardIdx === likelyFiles) lookingOnSince = Date.now();
      if (findFirst && matched.length) {
        if (foundFirst && Date.now() >= insideLookUntil) {
          lookedShort = new ViewerError(
            'read_interrupted',
            `Looked in ${shardIdx} of ${options.shards.length} files.`,
            408,
          );
          break;
        }
        const now = Date.now();
        const lookedOn = now - lookingOnSince;
        // At the pace so far, the files left would not be done in time.
        const tooMany =
          lookedOn >= lookTime * LOOK_ON_TIME &&
          now + (lookedOn / (shardIdx - likelyFiles)) * (options.shards.length - shardIdx) >
            lookUntil;
        if (now >= lookUntil || tooMany)
          fail('read_interrupted', `Looked in ${shardIdx} of ${options.shards.length} files.`, 408);
      }
      const shard = options.shards[shardIdx]!;
      const [requestsLeft, bytesLeft] = [
        maxReq - telemetry.rangeRequests,
        maxBytes - telemetry.bytesFetched,
      ];
      const preopened = shardIdx === 0 ? options.preopened : undefined;
      // A sorted read or a point lookup needs every file. Other filters may fill the page from the
      // first file, and a plain page knows from each footer whether it needs the next.
      if (!preopened && (sortedMode || options.pointLookup || (filters.length > 0 && shardIdx > 0)))
        ahead.start(shardIdx, requestsLeft, bytesLeft);
      const early = preopened ? undefined : await ahead.take(shardIdx);
      const session =
        preopened?.session ?? early ?? shardSession(shard, options, requestsLeft, bytesLeft);
      activeSession = session;
      early?.begin(requestsLeft, bytesLeft);
      const opened = preopened?.opened ?? (await openShard(session, shard, telemetry));
      if (shard.liveExternal) fileVersion = session.fileVersion;
      const { footer: cachedFooter, tailBuf } = opened;
      const { metadata, rawMetadata, rawSchemaTree } = cachedFooter;
      const { colByName, partitionMap, projCols } = shardColumns(cachedFooter, shard, options);
      if (keysFirst)
        openFiles.set(shardIdx, {
          session,
          tailBuf,
          metadata,
          rawSchemaTree,
          colByName,
          partitionMap,
          projCols,
          footerStart: cachedFooter.footerStart,
        });
      if (!outputColumns) outputColumns = projCols;
      if (options.refuseLarge && (unfilteredSliceMode || (keysFirst && !filters.length)))
        refuseLargePage(metadata, projCols, options.limit);

      // Partition labels are usable only when the footer confirms there is no physical column.
      if (
        filters.some(
          (filter) =>
            !colByName.has(filter.column) &&
            !scalarMatchesFilter(undefined, partitionMap.get(filter.column)!, filter),
        )
      ) {
        telemetry.rangeRequests += session.rangeRequests;
        telemetry.bytesFetched += session.bytesFetched;
        activeSession = undefined;
        telemetry.rowGroupsPruned += metadata.row_groups.length;
        continue;
      }

      const neededCols = [
        ...new Set([
          ...(keysFirst ? [] : projCols),
          ...filters.map((f) => f.column),
          ...sort.map((s) => s.column),
        ]),
      ];
      const physicalNeededCols = neededCols.filter((c) => colByName.has(c));
      const physicalFilterCols = [...new Set(filters.map((f) => f.column))].filter((c) =>
        colByName.has(c),
      );
      const filterColSet = new Set(physicalFilterCols);
      const physicalExtraCols = physicalNeededCols.filter((c) => !filterColSet.has(c));
      const lateMaterialize =
        filters.length > 0 &&
        physicalFilterCols.length > 0 &&
        (keysFirst || (!sortedMode && physicalExtraCols.length > 0));
      const pushdownFilter = buildHyparquetFilter(filters, colByName);
      const canSkipPureMatches =
        !sortedMode &&
        !options.pointLookup &&
        filters.length > 0 &&
        filters.every((f) => {
          if (f.op !== 'eq' || f.value === null || f.value === undefined) return false;
          const node = colByName.get(f.column);
          if (!node) return true;
          const mode = statsModeForNode(node);
          return Boolean(mode && mode !== 'float');
        });
      const asyncBuf = session.asAsyncBuffer();

      const insideCols = new Set(
        filters.filter(({ op }) => op === 'contains').map(({ column }) => column),
      );
      if (insideCols.size) admitInside(metadata, insideCols);
      const insideText = ({ columns }: FileMetaData['row_groups'][number]) =>
        columns.reduce(
          (sum, { meta_data: meta }) =>
            sum +
            (meta && insideCols.has(meta.path_in_schema[0]!)
              ? Number(meta.total_uncompressed_size)
              : 0),
          0,
        );

      if (lateMaterialize) {
        type CandidateRg = {
          rg: FileMetaData['row_groups'][number];
          rgRowStart: number;
          rgRows: number;
          pageRanges?: PageRanges;
        };
        const candidates: CandidateRg[] = [];
        let cursorRow = 0;
        for (let rgIdx = 0; rgIdx < metadata.row_groups.length; rgIdx++) {
          const rg = metadata.row_groups[rgIdx]!;
          const rgRows = Number(rg.num_rows);
          const rgRowStart = cursorRow;
          cursorRow += rgRows;
          if (rgRows <= 0) continue;
          if (!rowGroupMatchesStats(rg, colByName, filters)) {
            telemetry.rowGroupsPruned++;
            continue;
          }
          candidates.push({ rg, rgRowStart, rgRows });
        }

        // Scan candidate row groups in bounded parallel batches.
        // For non-pointLookup reads, probe the first RG solo so limit=1 hits in RG 0 incur zero wasted reads.
        const FILTER_RG_CONCURRENCY = options.pointLookup || insideCols.size ? 6 : 4;
        let candIdx = 0;
        let batchIdx = 0;
        // Where the columns of a sorted search are small, reading them whole takes far fewer requests than finding
        // the right pages of each. Where they are not, only the lists of pages are fetched together.
        const foundCols = new Set(physicalNeededCols);
        const foundBytes = keysFirst
          ? candidates.map(({ rg }) => groupReadBytes(rg, foundCols, true))
          : [];
        const readWhole = foundBytes.reduce((sum, size) => sum + size, 0) <= maxBytes / 2;
        let foundReady = 0;
        // One plain filter column is checked a page of values at a time, without making an object of every row.
        const filterNode =
          (keysFirst || insideCols.size > 0) &&
          physicalFilterCols.length === 1 &&
          filters.every((f) => colByName.has(f.column))
            ? colByName.get(physicalFilterCols[0]!)
            : undefined;
        const oneFilterNode =
          filterNode?.children.length === 0 && filterNode.element.repetition_type !== 'REPEATED'
            ? filterNode
            : undefined;
        /** The same few texts often repeat over many rows, so each is checked once. */
        const textsChecked = new Map<string, boolean>();
        const oneFilterMatches = (raw: unknown): boolean => {
          let ok = typeof raw === 'string' ? textsChecked.get(raw) : undefined;
          if (ok === undefined) {
            const { comp } = toExactAndComparable(raw, oneFilterNode);
            ok = filters.every((f) => scalarMatchesFilter(oneFilterNode, comp, f));
            if (typeof raw === 'string' && raw.length <= 200 && textsChecked.size < 20_000)
              textsChecked.set(raw, ok);
          }
          return ok;
        };
        while (candIdx < candidates.length && !stopAfterPage) {
          // O(1) pure-match skip: bypass entire row groups before `offset` when every `eq` filter
          // provably matches every row (`min_value === max_value === target`, zero nulls).
          while (
            canSkipPureMatches &&
            matched.length === 0 &&
            candIdx < candidates.length &&
            totalMatchedSoFar + candidates[candIdx]!.rgRows <= offset
          ) {
            const cand = candidates[candIdx]!;
            if (!rowGroupPurelyMatchesEq(cand.rg, colByName, filters)) break;
            totalMatchedSoFar += cand.rgRows;
            telemetry.rowGroupsPruned++;
            candIdx++;
          }
          if (candIdx >= candidates.length) break;
          if (foundFirst && Date.now() >= (matched.length ? insideLookUntil : insideNothingBy)) {
            lookedShort = new ViewerError(
              'read_interrupted',
              `Looked in ${candIdx} of ${candidates.length} parts of the file.`,
              408,
            );
            stopAfterPage = true;
            break;
          }
          const batchSize =
            options.pointLookup ||
            sortedMode ||
            (batchIdx > 0 &&
              !(canSkipPureMatches && matched.length === 0 && totalMatchedSoFar <= offset))
              ? FILTER_RG_CONCURRENCY
              : 1;
          if (keysFirst && candIdx >= foundReady) {
            session.clearDataSpans(cachedFooter.footerStart);
            const next = groupsTogether(
              foundBytes.slice(candIdx).map((size) => (readWhole ? size : 0)),
              readWhole ? FOUND_GROUPS_AHEAD : FILTER_RG_CONCURRENCY,
            );
            foundReady = candIdx + next;
            await prefetchRowGroupSpans(
              session,
              candidates.slice(candIdx, foundReady).map(({ rg }) => rg),
              physicalNeededCols,
              maxBytes - telemetry.bytesFetched - session.bytesFetched,
              session.fileSize,
              readWhole ? FOUND_COLUMN_BYTES : 0,
              undefined,
              filterColSet,
            );
          }
          let batch = candidates.slice(
            candIdx,
            Math.min(candIdx + batchSize, keysFirst ? foundReady : Infinity),
          );
          if (insideCols.size) {
            // Text unpacks to many times its size, so groups full of it are not all unpacked at once.
            let text = 0;
            const most = batch.findIndex(
              ({ rg }, at) => (text += insideText(rg)) > INSIDE_GROUP_TEXT && at > 0,
            );
            if (most > 0) batch = batch.slice(0, most);
          }
          candIdx += batch.length;
          batchIdx++;

          // If a single boundary candidate row group is a pure match, jump straight to the remaining
          // offset inside it without fetching bloom/page indexes for skipped rows.
          const pureBoundary =
            canSkipPureMatches &&
            batch.length === 1 &&
            matched.length === 0 &&
            totalMatchedSoFar <= offset &&
            rowGroupPurelyMatchesEq(batch[0]!.rg, colByName, filters);
          if (pureBoundary) {
            const cand = batch[0]!;
            const skipLocal = offset - totalMatchedSoFar;
            totalMatchedSoFar += skipLocal;
            cand.pageRanges = [[skipLocal, Math.min(cand.rgRows, skipLocal + options.limit + 1)]];
          }

          // Indexes describe one row group at a time. Fetch only this batch, keeping
          // absolute file offsets for the reads and batch-local indexes for pruning.
          if (pushdownFilter && !pureBoundary) {
            const groups = batch.map(({ rg }) => rg);
            const columns = groups
              .flatMap((group) => group.columns)
              .filter(
                (c) =>
                  c.meta_data?.path_in_schema.length === 1 &&
                  filterColSet.has(c.meta_data.path_in_schema[0]!),
              );
            const hasBloom = columns.some(
              (c) => c.meta_data?.bloom_filter_offset && c.meta_data.bloom_filter_length,
            );
            // An index cannot narrow a surviving single-page chunk any further.
            const hasIndex = columns.some((c) => {
              const pages = c.meta_data?.encoding_stats?.filter(
                (entry) => entry.page_type === 'DATA_PAGE' || entry.page_type === 'DATA_PAGE_V2',
              );
              return (
                c.column_index_offset &&
                c.column_index_length &&
                c.offset_index_offset &&
                c.offset_index_length &&
                !(pages?.length === 1 && pages[0]!.count === 1)
              );
            });
            const indexOptions = {
              file: asyncBuf,
              metadata: { ...rawMetadata, row_groups: groups },
              filter: pushdownFilter,
            };
            const blooms = hasBloom ? await prefetchBloomFilters(indexOptions) : undefined;
            const pages = hasIndex
              ? await prefetchPageIndexes({
                  ...indexOptions,
                  columns: physicalFilterCols,
                  bloomFiltersByGroup: blooms,
                  parsers: EXACT_PARQUET_PARSERS,
                })
              : undefined;
            if (blooms || pages) {
              const physicalColumns = getPhysicalColumns(rawSchemaTree);
              batch = batch.filter((cand, i) => {
                if (
                  blooms &&
                  canSkipRowGroup({
                    rowGroup: cand.rg,
                    physicalColumns,
                    filter: pushdownFilter,
                    bloomFilters: blooms[i],
                  })
                ) {
                  telemetry.rowGroupsPruned++;
                  return false;
                }
                const ranges = pages?.pageRangesByGroup[i];
                if (!ranges) return true;
                const locations = pages?.pageLocationsByGroup[i] ?? {};
                const pageCount = Object.values(locations).reduce((n, locs) => n + locs.length, 0);
                if (ranges.length === 0) {
                  telemetry.rowGroupsPruned++;
                  telemetry.pagesPruned += pageCount;
                  return false;
                }
                // Estimate pruned pages from the proportion of rows covered.
                const coveredRows = ranges.reduce((n, [a, b]) => n + Math.max(0, b - a), 0);
                if (pageCount && coveredRows < cand.rgRows) {
                  telemetry.pagesPruned += Math.max(
                    1,
                    Math.floor(pageCount * (1 - coveredRows / cand.rgRows)),
                  );
                }
                cand.pageRanges = ranges;
                return true;
              });
            }
            if (
              canSkipPureMatches &&
              batch.length === 1 &&
              matched.length === 0 &&
              totalMatchedSoFar < offset &&
              batch[0]!.pageRanges
            ) {
              const cand = batch[0]!;
              const advanced = await skipPureMatchPages(
                asyncBuf,
                { rg: cand.rg, rgRows: cand.rgRows, pageRanges: cand.pageRanges! },
                colByName,
                filters,
                offset - totalMatchedSoFar,
                options.limit,
              );
              totalMatchedSoFar += advanced.skipped;
              telemetry.pagesPruned += advanced.pagesPruned;
              if (advanced.pageRanges.length === 0) {
                telemetry.rowGroupsPruned++;
                batch = [];
              } else {
                cand.pageRanges = advanced.pageRanges;
              }
            }
          }

          const scannedBatch = await Promise.all(
            batch.map(async (cand) => {
              const ranges: PageRanges = cand.pageRanges ?? [[0, cand.rgRows]];
              // Coalesce multi-column filter chunks (e.g. compound PKs) into fewer Range requests.
              if (!cand.pageRanges && physicalFilterCols.length > 1) {
                await prefetchRowGroupSpans(
                  session,
                  cand.rg,
                  physicalFilterCols,
                  maxBytes - telemetry.bytesFetched - session.bytesFetched,
                  session.fileSize,
                  2 * 1024 * 1024,
                );
              }
              let rgPagesScanned = 0;
              const hits: Array<{
                localIdx: number;
                physicalRowIdx: number;
                filterRow: Record<string, unknown>;
              }> = [];
              for (const [rangeStart, rangeEnd] of ranges) {
                if (oneFilterNode) {
                  const column = physicalFilterCols[0]!;
                  await parquetRead({
                    file: asyncBuf,
                    metadata: rawMetadata,
                    compressors: parquetCompressors,
                    utf8: false,
                    parsers: EXACT_PARQUET_PARSERS,
                    columns: physicalFilterCols,
                    rowStart: cand.rgRowStart + rangeStart,
                    rowEnd: cand.rgRowStart + rangeEnd,
                    useOffsetIndex: rangeStart > 0 || rangeEnd < cand.rgRows,
                    onPage: ({ columnData, rowStart: first }) => {
                      rgPagesScanned++;
                      // A page can reach past the rows that were asked for.
                      const from = Math.max(0, cand.rgRowStart + rangeStart - first);
                      const to = Math.min(columnData.length, cand.rgRowStart + rangeEnd - first);
                      for (let at = from; at < to; at++) {
                        const raw: unknown = columnData[at];
                        if (!oneFilterMatches(raw)) continue;
                        const physicalRowIdx = first + at;
                        hits.push({
                          localIdx: physicalRowIdx - cand.rgRowStart,
                          physicalRowIdx,
                          filterRow: { [column]: raw },
                        });
                      }
                    },
                  });
                  continue;
                }
                const filterRows = await parquetReadObjects({
                  file: asyncBuf,
                  metadata: rawMetadata,
                  compressors: parquetCompressors,
                  utf8: false,
                  parsers: EXACT_PARQUET_PARSERS,
                  columns: physicalFilterCols,
                  rowStart: cand.rgRowStart + rangeStart,
                  rowEnd: cand.rgRowStart + rangeEnd,
                  useOffsetIndex: rangeStart > 0 || rangeEnd < cand.rgRows,
                  onPage: () => {
                    rgPagesScanned++;
                  },
                });
                for (let i = 0; i < filterRows.length; i++) {
                  const filterRow = filterRows[i]!;
                  let rowOk = true;
                  for (const f of filters) {
                    const node = colByName.get(f.column);
                    const rawVal = node ? filterRow[f.column] : partitionMap.get(f.column);
                    const { comp } = toExactAndComparable(rawVal, node);
                    if (!scalarMatchesFilter(node, comp, f)) {
                      rowOk = false;
                      break;
                    }
                  }
                  if (rowOk) {
                    const localIdx = rangeStart + i;
                    hits.push({ localIdx, physicalRowIdx: cand.rgRowStart + localIdx, filterRow });
                  }
                }
              }
              return { cand, rgPagesScanned, hits };
            }),
          );

          // Process batch hits in deterministic ascending row-group order.
          for (const { cand, rgPagesScanned, hits } of scannedBatch) {
            telemetry.rowGroupsScanned++;
            telemetry.pagesScanned += rgPagesScanned;

            const kept: Array<{
              localIdx: number;
              physicalRowIdx: number;
              filterRow: Record<string, unknown>;
            }> = [];
            for (const hit of hits) {
              totalMatchedSoFar++;
              if (sortedMode) {
                kept.push(hit);
              } else if (!options.pointLookup) {
                if (totalMatchedSoFar <= offset) continue;
                if (matched.length + kept.length < options.limit) {
                  kept.push(hit);
                }
                if (
                  matched.length + kept.length >= options.limit &&
                  totalMatchedSoFar > offset + options.limit
                ) {
                  earlyExit = true;
                  stopAfterPage = true;
                  break;
                }
              } else {
                kept.push(hit);
                if (matched.length + kept.length >= 2) {
                  stopAfterPage = true;
                  break;
                }
              }
            }

            if (kept.length > 0) {
              await prefetchRowGroupSpans(
                session,
                cand.rg,
                physicalExtraCols,
                maxBytes - telemetry.bytesFetched - session.bytesFetched,
                session.fileSize,
                256 * 1024,
                8 * 1024 * 1024,
              );
              // Read each column once for all matching rows, even when matches are far apart.
              const localStart = kept[0]!.localIdx;
              const localEnd = kept[kept.length - 1]!.localIdx + 1;
              const extraRows = physicalExtraCols.length
                ? await readParquetWindow(
                    (start, length) => readWindowRange(session, tailBuf, start, length),
                    cand.rg,
                    rawSchemaTree,
                    physicalExtraCols,
                    localStart,
                    localEnd,
                    EXACT_PARQUET_PARSERS,
                    windowBudget,
                    () => maxBytes - telemetry.bytesFetched - session.bytesFetched,
                    localEnd - localStart === kept.length
                      ? undefined
                      : new Set(kept.map((hit) => hit.localIdx)),
                  )
                : [];
              for (let k = 0; k < kept.length; k++) {
                const entry = kept[k]!;
                const merged: Record<string, unknown> = {
                  ...entry.filterRow,
                  ...(extraRows[k] ?? {}),
                };
                const projected: ExactObject = {};
                const raw = (col: string) =>
                  colByName.has(col) ? merged[col] : partitionMap.get(col);
                if (!keysFirst) {
                  for (const pCol of projCols) {
                    projected[pCol] = toExactAndComparable(raw(pCol), colByName.get(pCol)).exact;
                  }
                }
                const sortComps = sort.map((s) =>
                  sortComparable(raw(s.column), colByName.get(s.column), s),
                );
                matched.push({ shardIdx, rowIdx: entry.physicalRowIdx, projected, sortComps });
              }
              if (matched.length >= Math.max(sortTopK * 2, 256)) trimSortedCandidates();
            }
            if (stopAfterPage) break;
          }
          // Release scanned filter-column spans between batches to keep Workers peak heap bounded.
          if (!keysFirst || !readWhole) session.clearDataSpans(cachedFooter.footerStart);
        }

        telemetry.rangeRequests += session.rangeRequests;
        telemetry.bytesFetched += session.bytesFetched;
        activeSession = undefined;
        if (stopAfterPage) break;
        continue;
      }

      const sortColumn =
        keysFirst && filters.length === 0 && sort.length === 1
          ? colByName.get(sort[0]!.column)
          : undefined;
      const sortNode =
        sortColumn?.children.length === 0 && sortColumn.element.repetition_type !== 'REPEATED'
          ? sortColumn
          : undefined;
      if (sortNode) admitSort(metadata, sort[0]!.column);
      const sortNeeds = new Set(physicalNeededCols);
      let groupsReady = 0;
      let rgRowStart = 0;
      for (let rgIdx = 0; rgIdx < metadata.row_groups.length; rgIdx++) {
        const rg = metadata.row_groups[rgIdx]!;
        const rgRows = Number(rg.num_rows);
        const rgRowEnd = rgRowStart + rgRows;
        if (rgRows <= 0) {
          rgRowStart = rgRowEnd;
          continue;
        }

        // O(1) metadata skip: skip whole row groups strictly before `offset` when unfiltered & unsorted,
        // or when every `eq` filter provably matches 100% of rows in the row group.
        if (unfilteredSliceMode && skippedBeforeWindow + rgRows <= offset) {
          skippedBeforeWindow += rgRows;
          totalMatchedSoFar += rgRows;
          telemetry.rowGroupsPruned++;
          rgRowStart = rgRowEnd;
          continue;
        }

        if (filters.length > 0 && !rowGroupMatchesStats(rg, colByName, filters)) {
          telemetry.rowGroupsPruned++;
          rgRowStart = rgRowEnd;
          continue;
        }

        if (
          canSkipPureMatches &&
          matched.length === 0 &&
          totalMatchedSoFar + rgRows <= offset &&
          rowGroupPurelyMatchesEq(rg, colByName, filters)
        ) {
          totalMatchedSoFar += rgRows;
          telemetry.rowGroupsPruned++;
          rgRowStart = rgRowEnd;
          continue;
        }

        const pureBoundary =
          canSkipPureMatches &&
          matched.length === 0 &&
          totalMatchedSoFar <= offset &&
          totalMatchedSoFar + rgRows > offset &&
          rowGroupPurelyMatchesEq(rg, colByName, filters);
        const pureBoundarySkip = pureBoundary ? offset - totalMatchedSoFar : 0;
        if (pureBoundarySkip > 0) {
          totalMatchedSoFar += pureBoundarySkip;
        }
        const startLocalIdx = unfilteredSliceMode
          ? Math.max(0, offset - skippedBeforeWindow)
          : pureBoundarySkip;
        const remainingNeeded = unfilteredSliceMode
          ? Math.max(0, options.limit - matched.length)
          : pureBoundary
            ? options.limit + 1
            : rgRows;
        const effectiveRowStart =
          unfilteredSliceMode || pureBoundary ? rgRowStart + startLocalIdx : rgRowStart;
        const effectiveRowEnd =
          unfilteredSliceMode || pureBoundary
            ? Math.min(rgRowEnd, effectiveRowStart + remainingNeeded)
            : rgRowEnd;

        if (sortNode && rgIdx >= groupsReady) {
          session.clearDataSpans(cachedFooter.footerStart);
          const next = metadata.row_groups.slice(rgIdx, rgIdx + GROUPS_AHEAD);
          const batch = next.slice(
            0,
            groupsTogether(next.map((group) => groupReadBytes(group, sortNeeds, true))),
          );
          groupsReady = rgIdx + batch.length;
          const left = maxBytes - telemetry.bytesFetched - session.bytesFetched;
          stillSorting();
          await prefetchRowGroupSpans(session, batch, physicalNeededCols, left, session.fileSize);
          stillSorting();
        }
        if (
          !sortNode &&
          !unfilteredSliceMode &&
          filters.length === 0 &&
          physicalNeededCols.length > 0
        ) {
          await prefetchRowGroupSpans(
            session,
            rg,
            physicalNeededCols,
            maxBytes - telemetry.bytesFetched - session.bytesFetched,
            session.fileSize,
          );
        }

        if (sortNode) {
          for (let from = rgRowStart; from < rgRowEnd; from += SORT_ROWS_HELD) {
            await sortRows(
              asyncBuf,
              rawMetadata,
              sortNode,
              shardIdx,
              from,
              Math.min(from + SORT_ROWS_HELD, rgRowEnd),
            );
          }
          telemetry.rowGroupsScanned++;
          rgRowStart = rgRowEnd;
          continue;
        }

        let rawRows: Record<string, unknown>[];
        if (physicalNeededCols.length === 0) {
          const rowCount = Math.max(0, effectiveRowEnd - effectiveRowStart);
          if (rowCount === 0) {
            rgRowStart = rgRowEnd;
            continue;
          }
          rawRows = Array.from({ length: rowCount }, () => ({}));
          telemetry.rowGroupsScanned++;
        } else if (unfilteredSliceMode) {
          rawRows = await readParquetWindow(
            (start, length) => readWindowRange(session, tailBuf, start, length),
            rg,
            rawSchemaTree,
            physicalNeededCols,
            startLocalIdx,
            effectiveRowEnd - rgRowStart,
            EXACT_PARQUET_PARSERS,
            windowBudget,
            () => maxBytes - telemetry.bytesFetched - session.bytesFetched,
          );
          telemetry.rowGroupsScanned++;
        } else {
          let rgPagesScanned = 0;
          rawRows = await parquetReadObjects({
            file: asyncBuf,
            metadata: rawMetadata,
            compressors: parquetCompressors,
            utf8: false,
            parsers: EXACT_PARQUET_PARSERS,
            columns: physicalNeededCols,
            ...(pushdownFilter ? { filter: pushdownFilter } : {}),
            rowStart: effectiveRowStart,
            rowEnd: effectiveRowEnd,
            useOffsetIndex: true,
            usePageIndex: true,
            useBloomFilters: true,
            onPage: () => {
              rgPagesScanned++;
            },
          });

          if (rgPagesScanned === 0) {
            telemetry.rowGroupsPruned++;
            rgRowStart = rgRowEnd;
            continue;
          }
          telemetry.rowGroupsScanned++;
          telemetry.pagesScanned += rgPagesScanned;
        }

        if (unfilteredSliceMode) {
          totalMatchedSoFar += startLocalIdx;
          skippedBeforeWindow += startLocalIdx;
        }

        for (let localIdx = 0; localIdx < rawRows.length; localIdx++) {
          const rawRow = rawRows[localIdx]!;
          const physicalRowIdx = effectiveRowStart + localIdx;
          const rowCache = new Map<string, { exact: ExactValue; comp: ComparableValue }>();
          const decodeCol = (colName: string) => {
            let entry = rowCache.get(colName);
            if (!entry) {
              const node = colByName.get(colName);
              const rawVal = node ? rawRow[colName] : partitionMap.get(colName);
              entry = toExactAndComparable(rawVal, node);
              rowCache.set(colName, entry);
            }
            return entry;
          };

          if (filters.length > 0) {
            let rowOk = true;
            for (const f of filters) {
              const { comp } = decodeCol(f.column);
              if (!scalarMatchesFilter(colByName.get(f.column), comp, f)) {
                rowOk = false;
                break;
              }
            }
            if (!rowOk) continue;
          }

          if (unfilteredSliceMode) {
            skippedBeforeWindow++;
          }
          totalMatchedSoFar++;

          // Bounded memory: in unsorted mode, discard matched rows before `offset` and stop once `offset + limit` reached
          if (!sortedMode && !options.pointLookup) {
            if (totalMatchedSoFar <= offset) {
              continue;
            }
            if (matched.length < options.limit) {
              const projected: ExactObject = {};
              for (const pCol of projCols) {
                projected[pCol] = decodeCol(pCol).exact;
              }
              matched.push({ shardIdx, rowIdx: physicalRowIdx, projected, sortComps: [] });
            }
            if (matched.length >= options.limit) {
              if (unfilteredSliceMode) {
                const moreExist =
                  effectiveRowStart + localIdx + 1 < rgRowEnd ||
                  metadata.row_groups.slice(rgIdx + 1).some((r) => Number(r.num_rows) > 0) ||
                  shardIdx + 1 < options.shards.length;
                earlyExit = moreExist;
                stopAfterPage = true;
                break;
              }
              if (totalMatchedSoFar > offset + options.limit) {
                earlyExit = true;
                stopAfterPage = true;
                break;
              }
            }
            continue;
          }

          const projected: ExactObject = {};
          if (!keysFirst) {
            for (const pCol of projCols) {
              projected[pCol] = decodeCol(pCol).exact;
            }
          }
          const sortComps = sort.map((s) => {
            const node = colByName.get(s.column);
            return s.as
              ? sortComparable(node ? rawRow[s.column] : partitionMap.get(s.column), node, s)
              : decodeCol(s.column).comp;
          });
          matched.push({ shardIdx, rowIdx: physicalRowIdx, projected, sortComps });
          if (sortedMode && matched.length >= Math.max(sortTopK * 2, 256)) {
            trimSortedCandidates();
          }
        }
        rgRowStart = rgRowEnd;
        if (stopAfterPage) break;
      }

      telemetry.rangeRequests += session.rangeRequests;
      telemetry.bytesFetched += session.bytesFetched;
      activeSession = undefined;
      if (keysFirst) {
        session.clearDataSpans(cachedFooter.footerStart);
      }
      if (stopAfterPage) break;
    }
  };

  try {
    try {
      await look();
    } catch (err) {
      // Rows found before a search for part of a text failed are still filled in and shown, and then the failure is told.
      if (!foundFirst || !matched.length || options.signal?.aborted || !isUnfinished(err))
        throw err;
      if (activeSession) {
        telemetry.rangeRequests += activeSession.rangeRequests;
        telemetry.bytesFetched += activeSession.bytesFetched;
        activeSession = undefined;
      }
      lookedShort = err;
    }
    if (keysFirst) {
      matched.sort((a, b) => compareMatchedRows(sort, a, b));
      if (foundFirst) {
        // The matches before `offset` were only counted.
        await fillPage(matched);
        if (filledIn < matched.length) {
          // The next page starts with the rows found here that are not filled in.
          matched.length = filledIn;
          earlyExit = true;
        } else if (lookedShort) throw lookedShort;
      } else {
        sortedPage = affordable(matched.slice(offset, offset + options.limit));
        await fillPage(sortedPage);
      }
    }
    if (options.signal?.aborted) fail('read_interrupted', 'Remote read aborted by caller.', 408);
  } catch (err: any) {
    if (activeSession) {
      telemetry.rangeRequests += activeSession.rangeRequests;
      telemetry.bytesFetched += activeSession.bytesFetched;
      activeSession = undefined;
    }
    const unfinished = unfinishedRead(
      err,
      outputColumns ?? [...(options.columns ?? [])],
      telemetry,
    );
    if (foundFirst) matched.length = filledIn;
    if (!findFirst || !matched.length) return unfinished;
    return {
      ...unfinished,
      rows: matched.slice(0, options.limit).map((item) => item.projected),
      totalMatched: totalMatchedSoFar,
      ...(reordered ? { reordered } : {}),
    };
  } finally {
    if (ownSort && largeSort === ownSort) largeSort = undefined;
    ahead.stop(telemetry);
  }

  if (options.pointLookup && totalMatchedSoFar > 1)
    return ambiguousRead(outputColumns ?? [], totalMatchedSoFar, telemetry);

  let rows: ExactObject[];
  let hasMore: boolean;
  if (sortedMode) {
    trimSortedCandidates();
    matched.sort((a, b) => compareMatchedRows(sort, a, b));
    const page = sortedPage ?? matched.slice(offset, offset + options.limit);
    rows = page.map((item) => item.projected);
    hasMore = totalMatchedSoFar > offset + rows.length;
  } else {
    rows = matched.slice(0, options.limit).map((item) => item.projected);
    hasMore = earlyExit || totalMatchedSoFar > offset + rows.length;
  }

  const outcome = rows.length === 0 ? 'exhausted_empty' : hasMore ? 'more' : 'complete';
  return {
    outcome,
    ...(fileVersion ? { fileVersion } : {}),
    rows,
    columns: outputColumns ?? [],
    totalMatched: totalMatchedSoFar,
    // A sorted read, or one that reached the end, has seen every match. Any other stopped at its page.
    ...(sortedMode || !hasMore || (!stopAfterPage && !lookedShort)
      ? { total: totalMatchedSoFar }
      : {}),
    hasMore,
    ...(reordered ? { reordered } : {}),
    ...(hasMore ? { nextOffset: offset + rows.length } : {}),
    telemetry,
  };
}
