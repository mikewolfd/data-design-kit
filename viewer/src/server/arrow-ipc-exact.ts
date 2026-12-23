import {
  DataType,
  DateUnit,
  TimeUnit,
  tableFromIPC,
  type Data,
  type Vector,
} from 'apache-arrow';
import { exactObjectEntries, isObject, nonFinite, validNumber } from '../domain/exact';
import type {
  ExactBinding,
  ExactObject,
  ExactValue,
  QueryEngineProvenance,
  QueryResult,
  RecordRef,
} from '../domain/types';
import { fail } from './catalog-store';
import { markExactScalar } from './read-disclosure';

export interface TemporalValueGuards {
  isDateValue?: (value: unknown) => boolean;
  isTimestampValue?: (value: unknown) => boolean;
}

/** Encode raw JavaScript/owner values into lossless ddk-exact-json-v1 representation. */
export function encodeExactOwnerValue(
  value: unknown,
  guards: TemporalValueGuards = {},
): ExactValue {
  let nodes = 0;
  const visit = (item: any, depth: number): ExactValue => {
    if (++nodes > 300_000 || depth > 48)
      fail('adapter_budget', 'The owner page exceeds the structure limit.', 413);
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item;
    if (typeof item === 'number' && !Number.isFinite(item)) return markExactScalar(nonFinite(item));
    if (typeof item === 'bigint' || typeof item === 'number') {
      const lexeme = typeof item === 'number' && Object.is(item, -0) ? '-0' : String(item);
      if (!validNumber(lexeme)) {
        fail(
          'owner_unsupported_type',
          'The owner page contains an unsupported number.',
          422,
        );
      }
      return { $number: lexeme };
    }
    if (item instanceof Uint8Array)
      return markExactScalar({ type: 'binary', encoding: 'base64', value: Buffer.from(item).toString('base64') });
    if (Array.isArray(item)) return item.map((child) => visit(child, depth + 1));
    if (item && typeof item === 'object') {
      if (guards.isDateValue?.(item))
        return markExactScalar({ type: 'date', days: visit(item.days, depth + 1) });
      if (guards.isTimestampValue?.(item))
        return markExactScalar({ type: 'timestamp', unit: item.unit, value: visit(item.value, depth + 1) });
      const entries = Object.entries(item).map(
        ([key, child]) => [key, visit(child, depth + 1)] as [string, ExactValue],
      );
      return entries.some(([key]) => key === '$number' || key === '$object')
        ? { $object: entries }
        : Object.fromEntries(entries);
    }
    fail(
      'owner_unsupported_type',
      'The owner page contains a value this viewer cannot preserve.',
      422,
    );
  };
  return visit(value, 0);
}

function arrowDecimalWordsToBigInt(words: Uint32Array): bigint {
  let acc = 0n;
  for (let i = words.length - 1; i >= 0; i--) {
    acc = (acc << 32n) | BigInt(words[i]! >>> 0);
  }
  if (words.length > 0 && (words[words.length - 1]! & 0x80000000) !== 0) {
    acc -= 1n << BigInt(words.length * 32);
  }
  return acc;
}

function formatScaledBigInt(raw: bigint, scale: number): string {
  if (scale <= 0) return raw.toString();
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const digits = abs.toString().padStart(scale + 1, '0');
  const split = digits.length - scale;
  return `${neg ? '-' : ''}${digits.slice(0, split)}.${digits.slice(split)}`;
}

function divModFloor(a: bigint, b: bigint): [bigint, bigint] {
  let q = a / b;
  let r = a % b;
  if (r < 0n) {
    q -= 1n;
    r += b;
  }
  return [q, r];
}

function readRawInt64FromVector(vec: Vector, rowIdx: number): bigint {
  let cursor = 0;
  for (const chunk of vec.data as readonly Data[]) {
    if (rowIdx < cursor + chunk.length) {
      const physical = chunk.offset + (rowIdx - cursor);
      const arr = new BigInt64Array(
        chunk.values.buffer,
        chunk.values.byteOffset,
        chunk.offset + chunk.length,
      );
      return arr[physical]!;
    }
    cursor += chunk.length;
  }
  return BigInt(vec.get(rowIdx) ?? 0);
}

function formatArrowUtcTimestamp(raw: bigint, unit: TimeUnit): string {
  let totalNs: bigint;
  if (unit === TimeUnit.SECOND) totalNs = raw * 1_000_000_000n;
  else if (unit === TimeUnit.MILLISECOND) totalNs = raw * 1_000_000n;
  else if (unit === TimeUnit.MICROSECOND) totalNs = raw * 1_000n;
  else totalNs = raw;

  const [sec, remNs] = divModFloor(totalNs, 1_000_000_000n);
  const isoPrefix = new Date(Number(sec) * 1000).toISOString().slice(0, 19);
  if (remNs === 0n) return `${isoPrefix}Z`;
  if (remNs % 1_000_000n === 0n) {
    return `${isoPrefix}.${String(remNs / 1_000_000n).padStart(3, '0')}Z`;
  }
  if (remNs % 1_000n === 0n) {
    return `${isoPrefix}.${String(remNs / 1_000n).padStart(6, '0')}Z`;
  }
  return `${isoPrefix}.${String(remNs).padStart(9, '0')}Z`;
}

function decodeArrowVectorAt(vec: Vector, rowIdx: number, dtype: any, depth = 0): ExactValue {
  if (depth > 48) {
    fail('adapter_budget', 'Arrow IPC nested value exceeds depth budget.', 413);
  }
  if (!vec.isValid(rowIdx)) return null;
  if (DataType.isNull(dtype)) return null;

  if (DataType.isTimestamp(dtype)) {
    const raw = readRawInt64FromVector(vec, rowIdx);
    const unit = dtype.unit as TimeUnit;
    if (dtype.timezone) {
      return formatArrowUtcTimestamp(raw, unit);
    }
    const unitName =
      unit === TimeUnit.SECOND
        ? 's'
        : unit === TimeUnit.MILLISECOND
          ? 'ms'
          : unit === TimeUnit.MICROSECOND
            ? 'us'
            : 'ns';
    return markExactScalar({ type: 'timestamp', unit: unitName, value: { $number: raw.toString() } });
  }

  if (DataType.isStruct(dtype)) {
    const entries: [string, ExactValue][] = dtype.children.map((field: any, cIdx: number) => {
      const childVec = vec.getChildAt(cIdx);
      return [
        field.name as string,
        childVec ? decodeArrowVectorAt(childVec, rowIdx, field.type, depth + 1) : null,
      ];
    });
    return entries.some(([k]) => k === '$number' || k === '$object')
      ? { $object: entries }
      : Object.fromEntries(entries);
  }

  const val = vec.get(rowIdx);
  if (val === null || val === undefined) return null;

  if (DataType.isBool(dtype)) return Boolean(val);
  if (DataType.isInt(dtype)) {
    return { $number: typeof val === 'bigint' ? val.toString() : String(val) };
  }
  if (DataType.isFloat(dtype)) {
    const num = Number(val);
    if (!Number.isFinite(num)) return markExactScalar(nonFinite(num));
    return { $number: Object.is(num, -0) ? '-0' : String(num) };
  }
  if (DataType.isDecimal(dtype)) {
    const raw =
      val instanceof Uint32Array
        ? arrowDecimalWordsToBigInt(val)
        : typeof val === 'bigint'
          ? val
          : BigInt(String(val));
    return { $number: formatScaledBigInt(raw, dtype.scale ?? 0) };
  }
  if (DataType.isDate(dtype)) {
    const num = Number(val);
    const days =
      dtype.unit === DateUnit.DAY ? Math.round(num / 86_400_000) : Math.trunc(num / 86_400_000);
    return markExactScalar({ type: 'date', days: { $number: String(days) } });
  }
  if (DataType.isUtf8(dtype) || DataType.isLargeUtf8(dtype)) {
    return String(val);
  }
  if (
    DataType.isBinary(dtype) ||
    DataType.isLargeBinary(dtype) ||
    DataType.isFixedSizeBinary(dtype)
  ) {
    const bytes = val instanceof Uint8Array ? val : Buffer.from(val);
    return markExactScalar({
      type: 'binary',
      encoding: 'base64',
      value: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
    });
  }
  if (
    DataType.isList(dtype) ||
    DataType.isLargeList(dtype) ||
    DataType.isFixedSizeList(dtype)
  ) {
    const childVec = val as Vector;
    const itemType = dtype.children[0]?.type;
    const out: ExactValue[] = [];
    for (let i = 0; i < childVec.length; i++) {
      out.push(decodeArrowVectorAt(childVec, i, itemType, depth + 1));
    }
    return out;
  }
  if (DataType.isMap(dtype)) {
    const entryField = dtype.children[0];
    const valType = entryField?.type?.children?.[1]?.type;
    const entries: [string, ExactValue][] = [];
    if (typeof (val as any)[Symbol.iterator] === 'function') {
      for (const [k, v] of val as Iterable<[unknown, unknown]>) {
        entries.push([String(k), encodeExactOwnerValue(v)]);
      }
    } else if (isObject(val)) {
      for (const [k, v] of Object.entries(val)) {
        entries.push([
          k,
          valType && v instanceof Uint32Array && DataType.isDecimal(valType)
            ? { $number: formatScaledBigInt(arrowDecimalWordsToBigInt(v), valType.scale ?? 0) }
            : encodeExactOwnerValue(v),
        ]);
      }
    }
    return entries.some(([k]) => k === '$number' || k === '$object')
      ? { $object: entries }
      : Object.fromEntries(entries);
  }

  return encodeExactOwnerValue(val);
}

/** Decode an Apache Arrow IPC stream or file buffer into lossless ddk-exact-json-v1 rows. */
export function decodeArrowIpcRows(ipcBytes: Uint8Array | ArrayBuffer): {
  rows: ExactObject[];
  columns: string[];
  rowPositions: number[];
} {
  const bytes = ipcBytes instanceof Uint8Array ? ipcBytes : new Uint8Array(ipcBytes);
  const table = tableFromIPC(bytes);
  const fields = table.schema.fields;
  const columns = fields.map((f) => f.name);
  const vectors = fields.map((_, idx) => table.getChildAt(idx)!);
  const rows: ExactObject[] = new Array(table.numRows);
  const rowPositions: number[] = new Array(table.numRows);

  for (let r = 0; r < table.numRows; r++) {
    const entries: [string, ExactValue][] = [];
    for (let c = 0; c < fields.length; c++) {
      entries.push([fields[c]!.name, decodeArrowVectorAt(vectors[c]!, r, fields[c]!.type)]);
    }
    rows[r] = (
      entries.some(([k]) => k === '$number' || k === '$object')
        ? { $object: entries }
        : Object.fromEntries(entries)
    ) as ExactObject;
    rowPositions[r] = r;
  }

  return { rows, columns, rowPositions };
}

/** Decode an Apache Arrow IPC payload directly into a complete viewer QueryResult. */
export function decodeArrowIpcQueryResult(
  ipcBytes: Uint8Array | ArrayBuffer,
  options: {
    bindings: Record<string, ExactBinding>;
    recipeId?: string;
    sqlSha256: string;
    inputs?: string[];
    contextualRelationships?: string[];
    engine?: QueryEngineProvenance;
    elapsedMs?: number;
    record?: RecordRef;
    hasMore?: boolean;
    total?: number;
    plan?: string[];
  },
): QueryResult & { plan?: string[] } {
  const { rows, columns, rowPositions } = decodeArrowIpcRows(ipcBytes);
  const hasMore = Boolean(options.hasMore);
  return {
    status: 'ok',
    bindings: options.bindings,
    rows,
    columns,
    returned: rows.length,
    ...(options.total !== undefined ? { total: options.total } : !hasMore ? { total: rows.length } : {}),
    hasMore,
    continuation: hasMore ? 'more' : 'complete',
    rowPositions,
    rowOrder: 'query-result',
    transport: 'ddk-exact-json-v1',
    ...(options.plan ? { plan: options.plan } : {}),
    execution: {
      kind: 'owner',
      recipeId: options.recipeId ?? '__sql__',
      sqlSha256: options.sqlSha256,
      inputs: options.inputs ?? Object.keys(options.bindings).sort(),
      contextualRelationships: options.contextualRelationships ?? [],
      ...(options.engine ? { engine: options.engine } : {}),
      consumedBindings: options.bindings,
      ...(options.elapsedMs !== undefined ? { elapsedMs: options.elapsedMs } : {}),
      ...(options.record ? { record: options.record } : {}),
    },
  };
}

/** Extract lossless exact rows from a worker response carrying Arrow IPC or inline JSON rows. */
export function extractAnswerRows(answer: any): {
  rows: ExactObject[];
  columns: string[];
  rowPositions: number[];
} {
  if (answer?.ipc instanceof Uint8Array) {
    return decodeArrowIpcRows(answer.ipc);
  }
  const b64 =
    typeof answer?.ipcBase64 === 'string'
      ? answer.ipcBase64
      : typeof answer?.arrowIpcBase64 === 'string'
        ? answer.arrowIpcBase64
        : undefined;
  if (b64) {
    return decodeArrowIpcRows(Buffer.from(b64, 'base64'));
  }
  const rows = Array.isArray(answer?.rows) ? (answer.rows as ExactObject[]) : [];
  const columns = Array.isArray(answer?.columns)
    ? (answer.columns as string[])
    : [...new Set(rows.flatMap((row) => exactObjectEntries(row).map(([key]) => key)))];
  const rowPositions = Array.isArray(answer?.rowPositions)
    ? (answer.rowPositions as number[])
    : rows.map((_, idx) => idx);
  return { rows, columns, rowPositions };
}
