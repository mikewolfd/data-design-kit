import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, open, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DataType,
  DateUnit,
  TimeUnit,
  tableFromIPC,
  type Data,
  type Vector,
} from 'apache-arrow';
import {
  exactObjectEntries,
  exactObjectField,
  isExactNumber,
  isObject,
  parseExactData,
  parseMetadata,
  validNumber,
} from '../domain/exact';
import type {
  CatalogAudience,
  CatalogSnapshot,
  EvidenceResult,
  ExactBinding,
  ExactObject,
  ExactValue,
  QueryEngineProvenance,
  QueryResult,
  RecordRef,
} from '../domain/types';
import type {
  OwnerAdapters,
  OwnerEvidenceReader,
  OwnerQuery,
  OwnerReader,
  OwnerSql,
  ReadOutcome,
  StructuredFilterSpec,
  StructuredSortSpec,
} from './access';
import { disclosedDatasetColumns } from './access';
import { fail, LIMITS, sha256, ViewerError, type CatalogRegistration } from './catalog-store';
import {
  isHttpUrl,
  queryRemoteParquetShards,
  type RemoteParquetShardInput,
} from './hyparquet-shards';

/** Backwards-compatible config shape for operator owner JSON files; executes natively via DocSpecNativeWorkerPool. */
export interface LocalSqlConfig {
  python?: string;
  pythonPath?: string[];
  evidenceDirectory?: string;
  maxInputBytes?: number;
  maxMembers?: number;
}

export const DEFAULT_DOCSPEC_SHA256 =
  process.env.DDK_DOCSPEC_SHA256 || 'b7db534f6e2b73afff6c066e3c133cdb212e71f889c76da9e2ee6afa7365bcc2';

function resolveDefaultDocspecBinary(): string {
  const envBin = process.env.DDK_DOCSPEC_BINARY || process.env.DDK_DOCSPEC_BIN;
  if (envBin && existsSync(envBin)) {
    return envBin;
  }
  const platform = process.platform === 'darwin' ? 'darwin' : 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const relativeStore = resolve(process.cwd(), '.cache', 'docspec-runtime', `${platform}-${arch}`, DEFAULT_DOCSPEC_SHA256, 'docspec');
  if (existsSync(relativeStore)) {
    return relativeStore;
  }
  const pathDirs = (process.env.PATH || '').split(delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const cand = resolve(dir, 'docspec');
    if (existsSync(cand)) {
      return cand;
    }
  }
  return envBin || 'docspec';
}

export const DEFAULT_DOCSPEC_BINARY = resolveDefaultDocspecBinary();

/** Native paths sort by UTF-8 bytes, including non-BMP Unicode names. */
export function parquetMemberInventorySha256(inventory: readonly [string, string, number][]): string {
  const ordered = [...inventory].sort((left, right) =>
    Buffer.compare(Buffer.from(left[0], 'utf8'), Buffer.from(right[0], 'utf8')));
  return sha256(JSON.stringify(ordered));
}

const MAX_WORKER_STDOUT_LINE = 8 * 1024 * 1024;
export const MAX_LOCAL_SQL_INPUT_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const DEFAULT_VERIFY_DIGEST_MAX_BYTES = MAX_LOCAL_SQL_INPUT_BYTES;
const FORBIDDEN_EVIDENCE_EXTENSIONS = new Set([
  '.parquet',
  '.arrow',
  '.ipc',
  '.feather',
  '.duckdb',
  '.sqlite',
  '.db',
  '.avro',
  '.orc',
  '.csv',
  '.tsv',
  '.jsonl',
  '.ndjson',
]);

function collectEvidenceRecordUris(node: unknown, out: Set<string>, depth = 0): void {
  if (depth > 48 || !node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectEvidenceRecordUris(item, out, depth + 1);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (
    typeof obj.uri === 'string' &&
    typeof obj.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(obj.sha256)
  ) {
    out.add(evidenceMapKey({ uri: obj.uri, sha256: obj.sha256 }));
  }
  for (const val of Object.values(obj)) {
    collectEvidenceRecordUris(val, out, depth + 1);
  }
}

export interface PinnedParquetShard {
  path: string;
  sha256?: string;
  footerSha256?: string;
  byteSize?: number;
  rowCount?: number;
  rowRange?: [number, number];
  skipRehash?: boolean;
}

export interface DocSpecStartupReceipt {
  verifiedAt: string;
  catalogDirectory: string;
  lockSha256: string;
  docspecBinary: string;
  runtime: string;
  permittedRoots: readonly string[];
  engine?: QueryEngineProvenance;
}

export interface EvidenceMapEntry {
  path: string;
  record: RecordRef;
  scope: string;
}

export interface DocSpecOwnerConfig {
  directory: string;
  lockSha256: string;
  docspecBinary?: string;
  docspecSha256?: string;
  docspecLimits?: Record<string, number>;
  docspecTimeoutSec?: number;
  permittedRoots: readonly string[];
  maxConcurrent?: number;
  verifyDigestMaxBytes?: number;
  supportedDatasetIds?: readonly string[];
  supportedRecipeIds?: readonly string[];
  description?: string;
  enableReader?: boolean;
  enableQuery?: boolean;
  enableSql?: boolean;
  enableEvidence?: boolean;
  wrapQueryLimit?: boolean;
  retainReceiptsDir?: string;
  evidenceAllowlistOnly?: boolean;
  allowInsecureRemoteHttp?: boolean;
  evidenceUriMap?: ReadonlyMap<string, EvidenceMapEntry>;
  resolveReadShards?: (input: {
    snapshot: CatalogSnapshot;
    binding: ExactBinding;
    deadline: number;
    signal: AbortSignal;
  }) => Promise<{
    shards: PinnedParquetShard[];
    extraDetails?: Record<string, unknown>;
  }>;
}

export interface DocSpecCatalogOwner extends OwnerAdapters {
  readonly startup: DocSpecStartupReceipt;
  close(): Promise<void>;
}

export interface OperatorCatalogOwnerEntry {
  id: string;
  catalogId?: string;
  pairedLocalCatalogId?: string;
  navigationLabel?: string;
  navigationDescription?: string;
  exampleData?: 'synthetic' | 'authored';
  directory: string;
  lockSha256: string;
  pairedLocalDirectory?: string;
  pairedLocalLockSha256?: string;
  docspecBinary?: string;
  docspecSha256?: string;
  docspecLimits?: Record<string, number>;
  permittedRoots?: string[];
  supportedDatasetIds?: string[];
  supportedRecipeIds?: string[];
  description?: string;
  enableEvidence?: boolean;
  enablePublicOwner?: boolean;
  allowInsecureRemoteHttp?: boolean;
  maxConcurrent?: number;
  localSql?: LocalSqlConfig;
  retainReceiptsDir?: string;
}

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
    if (typeof item === 'bigint' || typeof item === 'number') {
      const lexeme = typeof item === 'number' && Object.is(item, -0) ? '-0' : String(item);
      if (!validNumber(lexeme))
        fail(
          'owner_unsupported_type',
          'The owner page contains a non-finite or unsupported number.',
          422,
        );
      return { $number: lexeme };
    }
    if (item instanceof Uint8Array)
      return { type: 'binary', encoding: 'base64', value: Buffer.from(item).toString('base64') };
    if (Array.isArray(item)) return item.map((child) => visit(child, depth + 1));
    if (item && typeof item === 'object') {
      if (guards.isDateValue?.(item))
        return { type: 'date', days: visit(item.days, depth + 1) };
      if (guards.isTimestampValue?.(item))
        return { type: 'timestamp', unit: item.unit, value: visit(item.value, depth + 1) };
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

export const evidenceMapKey = (record: RecordRef): string =>
  `${record.uri}\0${record.sha256 ?? ''}`;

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
    return { type: 'timestamp', unit: unitName, value: { $number: raw.toString() } };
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
    if (!Number.isFinite(num)) {
      fail('owner_unsupported_type', 'Arrow IPC contains a non-finite float value.', 422);
    }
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
    return { type: 'date', days: { $number: String(days) } };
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
    return {
      type: 'binary',
      encoding: 'base64',
      value: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
    };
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

function extractAnswerRows(answer: any): {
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

/** Read and hash only the Parquet footer bytes of a local file without scanning row-group payloads. */
export async function readLocalParquetFooterSha256(
  filePath: string,
  knownByteSize?: number,
): Promise<{ footerSha256: string; footerTrailerSha256: string; byteSize: number }> {
  const fh = await open(filePath, 'r');
  try {
    const size = knownByteSize ?? (await fh.stat()).size;
    if (size < 12) {
      fail('integrity_mismatch', 'Local Parquet file is too small to contain a valid footer.', 409);
    }
    const trailer = Buffer.allocUnsafe(8);
    const { bytesRead: tRead } = await fh.read(trailer, 0, 8, size - 8);
    if (tRead !== 8 || trailer.subarray(4, 8).toString('ascii') !== 'PAR1') {
      fail('integrity_mismatch', 'Local Parquet file is missing PAR1 trailer.', 409);
    }
    const footerLen = trailer.readUInt32LE(0);
    const footerStart = size - 8 - footerLen;
    if (footerLen <= 0 || footerStart < 4 || footerLen > 64 * 1024 * 1024) {
      fail('integrity_mismatch', 'Local Parquet footer length is invalid.', 409);
    }
    const buf = Buffer.allocUnsafe(footerLen + 8);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, footerStart + offset);
      if (bytesRead <= 0) {
        fail('integrity_mismatch', 'Truncated read while verifying local Parquet footer.', 409);
      }
      offset += bytesRead;
    }
    return {
      footerSha256: sha256(buf.subarray(0, footerLen)),
      footerTrailerSha256: sha256(buf),
      byteSize: size,
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

async function verifyLocalParquetFooterPin(
  filePath: string,
  byteSize: number | undefined,
  expectedFooterSha256: string,
): Promise<void> {
  const norm = expectedFooterSha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(norm)) {
    fail('integrity_mismatch', 'Pinned Parquet footerSha256 must be a 64-hex digest.', 409);
  }
  const actual = await readLocalParquetFooterSha256(filePath, byteSize);
  if (norm !== actual.footerSha256 && norm !== actual.footerTrailerSha256) {
    fail('integrity_mismatch', 'Parquet footer bytes differ from pinned footerSha256.', 409);
  }
}

function isWithinRoots(resolvedPath: string, roots: readonly string[]): boolean {
  return roots.some((root) => resolvedPath === root || resolvedPath.startsWith(root + sep));
}

async function resolvePermittedFile(
  rawLocationOrPath: string,
  catalogDirectory: string,
  permittedRoots: readonly string[],
): Promise<string> {
  let candidate: string;
  if (rawLocationOrPath.startsWith('file://')) {
    let parsed: URL;
    try {
      parsed = new URL(rawLocationOrPath);
    } catch {
      fail('binding_mismatch', 'Invalid file:// location URI in catalog representation.', 409);
    }
    if (parsed.protocol !== 'file:' || (parsed.hostname && parsed.hostname !== 'localhost'))
      fail('binding_mismatch', 'Only local file:// representation locations are supported.', 409);
    candidate = fileURLToPath(parsed);
  } else if (isAbsolute(rawLocationOrPath)) {
    candidate = rawLocationOrPath;
  } else {
    candidate = resolve(catalogDirectory, rawLocationOrPath);
  }
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    fail('evidence_refused', 'Referenced local file does not exist.', 404);
  }
  if (!isWithinRoots(real, permittedRoots))
    fail('evidence_refused', 'Referenced file is outside configured permittedRoots.', 409);
  const info = await stat(real);
  if (!info.isFile())
    fail('evidence_refused', 'Referenced path is not a regular file.', 409);
  return real;
}

export async function readBoundedBytes(
  path: string,
  deadline: number,
  signal?: AbortSignal,
  cap = LIMITS.fileBytes,
): Promise<Buffer> {
  if (signal?.aborted) throw signal.reason ?? new ViewerError('deadline', 'Cancelled.', 408);
  if (Date.now() >= deadline) fail('owner_deadline', 'The owner read deadline elapsed.', 408);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, Math.max(1, deadline - Date.now()));
  const chunks: Buffer[] = [];
  let count = 0;
  try {
    for await (const part of createReadStream(path, {
      highWaterMark: 64 * 1024,
      signal: controller.signal,
    })) {
      const bytes = part as Buffer;
      count += bytes.length;
      if (count > cap)
        fail('evidence_budget', 'The selected owner evidence exceeds its byte budget.', 413);
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, count);
  } catch (error: any) {
    if (signal?.aborted) throw signal.reason ?? new ViewerError('deadline', 'Cancelled.', 408);
    if (controller.signal.aborted || Date.now() >= deadline)
      fail('owner_deadline', 'The owner read deadline elapsed.', 408);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function quoteSqlIdent(ident: string): string {
  if (!ident || ident.includes('\0') || ident.length > 256) {
    fail('invalid_request', `Invalid SQL identifier: ${ident}`, 400);
  }
  return `"${ident.replaceAll('"', '""')}"`;
}

function toSqlLiteral(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string') {
    if (value.includes('\0')) fail('invalid_filter', 'Filter strings must not contain NUL bytes.');
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (isExactNumber(value)) return value.$number;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  fail('invalid_filter', 'Unsupported SQL literal filter value.', 400);
}

function buildLocalStructuredReadSql(options: {
  tableAlias: string;
  columns?: readonly string[];
  filters?: readonly StructuredFilterSpec[];
  sort?: readonly StructuredSortSpec[];
  limit: number;
  offset: number;
  pointLookup?: boolean;
}): { sql: string; fetchLimit: number } {
  const selectCols =
    options.columns && options.columns.length > 0
      ? options.columns.map(quoteSqlIdent).join(', ')
      : '*';
  const whereClauses: string[] = [];
  for (const flt of options.filters ?? []) {
    const col = quoteSqlIdent(flt.column);
    if (flt.value === null && (flt.op === 'eq' || flt.op === 'ne')) {
      whereClauses.push(flt.op === 'eq' ? `${col} IS NULL` : `${col} IS NOT NULL`);
      continue;
    }
    if (flt.op === 'in') {
      const vals = Array.isArray(flt.value) ? flt.value : [];
      if (vals.length === 0) {
        whereClauses.push('1 = 0');
      } else {
        whereClauses.push(`${col} IN (${vals.map(toSqlLiteral).join(', ')})`);
      }
      continue;
    }
    const sqlOp =
      flt.op === 'eq'
        ? '='
        : flt.op === 'ne'
          ? '<>'
          : flt.op === 'lt'
            ? '<'
            : flt.op === 'lte'
              ? '<='
              : flt.op === 'gt'
                ? '>'
                : '>=';
    whereClauses.push(`${col} ${sqlOp} ${toSqlLiteral(flt.value)}`);
  }
  const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(' AND ')}` : '';
  const orderParts: string[] = [];
  const usedCols = new Set<string>();
  for (const s of options.sort ?? []) {
    orderParts.push(`${quoteSqlIdent(s.column)} ${s.direction.toUpperCase()}`);
    usedCols.add(s.column);
  }
  if (orderParts.length > 0 && options.columns && options.columns.length <= 32) {
    for (const c of options.columns) {
      if (!usedCols.has(c)) orderParts.push(`${quoteSqlIdent(c)} ASC NULLS LAST`);
    }
  }
  const orderSql = orderParts.length > 0 ? ` ORDER BY ${orderParts.join(', ')}` : '';
  const fetchLimit = options.pointLookup ? 2 : options.limit;
  const sqlFetch = options.pointLookup ? 2 : options.limit + 1;
  const offsetSql = !options.pointLookup && options.offset > 0 ? ` OFFSET ${options.offset}` : '';
  return {
    sql: `SELECT ${selectCols} FROM ${quoteSqlIdent(options.tableAlias)}${whereSql}${orderSql} LIMIT ${sqlFetch}${offsetSql}`,
    fetchLimit,
  };
}

interface LockPinRecord {
  sha256?: string;
  footerSha256?: string;
  byteSize?: number;
  identities: Set<string>;
}

interface ShardCacheEntry {
  statsKey: string;
  dirMtimes: Array<{ path: string; mtimeMs: number }>;
  shards: PinnedParquetShard[];
  admitted: boolean;
}

class DocSpecNativeWorkerPool {
  private slots: Array<{ worker: DocSpecNativeWorker; busy: boolean }> = [];
  private waiters: Array<{
    resolve: (slot: { worker: DocSpecNativeWorker; busy: boolean }) => void;
    reject: (err: Error) => void;
  }> = [];
  private closed = false;
  private readonly maxWorkers: number;

  constructor(
    private readonly binary: string,
    private readonly workerConfig: ConstructorParameters<typeof DocSpecNativeWorker>[1],
    maxConcurrent: number,
  ) {
    this.maxWorkers = Math.max(1, Math.min(16, maxConcurrent));
  }

  async init(deadline = Date.now() + 30_000): Promise<any> {
    if (this.closed) fail('owner_unavailable', 'DocSpecCatalogOwner is closed.', 503);
    if (this.slots.length > 0) {
      return await this.slots[0]!.worker.init(deadline);
    }
    const primary = new DocSpecNativeWorker(this.binary, this.workerConfig);
    this.slots.push({ worker: primary, busy: false });
    return await primary.init(deadline);
  }

  private async acquireSlot(
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ worker: DocSpecNativeWorker; busy: boolean }> {
    if (this.closed) fail('owner_unavailable', 'DocSpecCatalogOwner is closed.', 503);
    if (signal?.aborted) throw signal.reason ?? new ViewerError('owner_deadline', 'Cancelled.', 408);
    const idle = this.slots.find((s) => !s.busy);
    if (idle) {
      idle.busy = true;
      return idle;
    }
    if (this.slots.length < this.maxWorkers) {
      const worker = new DocSpecNativeWorker(this.binary, this.workerConfig);
      const slot = { worker, busy: true };
      this.slots.push(slot);
      try {
        await worker.init(deadline);
      } catch (err) {
        const idx = this.slots.indexOf(slot);
        if (idx !== -1) this.slots.splice(idx, 1);
        await worker.close().catch(() => {});
        throw err;
      }
      return slot;
    }
    return await new Promise((resolveSlot, rejectSlot) => {
      const waiter = {
        resolve: (slot: { worker: DocSpecNativeWorker; busy: boolean }) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolveSlot(slot);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          rejectSlot(err);
        },
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        waiter.reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new ViewerError('owner_deadline', 'Cancelled while waiting for owner worker.', 408),
        );
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        waiter.reject(
          new ViewerError('owner_deadline', 'Owner worker pool acquisition timed out.', 408),
        );
      }, Math.max(1, deadline - Date.now()));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private releaseSlot(slot: { worker: DocSpecNativeWorker; busy: boolean }) {
    if (this.closed) {
      slot.busy = false;
      return;
    }
    const next = this.waiters.shift();
    if (next) {
      next.resolve(slot);
    } else {
      slot.busy = false;
    }
  }

  async call(
    method: string,
    params: Record<string, unknown>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<any> {
    const slot = await this.acquireSlot(deadline, signal);
    try {
      return await slot.worker.call(method, params, deadline, signal);
    } finally {
      this.releaseSlot(slot);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const closing = this.waiters.splice(0, this.waiters.length);
    for (const waiter of closing) {
      waiter.reject(new ViewerError('owner_unavailable', 'DocSpecCatalogOwner closed.', 503));
    }
    await Promise.all(this.slots.map((slot) => slot.worker.close().catch(() => {})));
    this.slots.length = 0;
  }
}

function publicSafeRecord(
  record: RecordRef | undefined,
  audience: 'public' | 'local',
): RecordRef | undefined {
  if (!record) return undefined;
  if (audience === 'public' && typeof record.uri === 'string' && record.uri.startsWith('file://') && record.sha256) {
    return { uri: `urn:sha256:${record.sha256}`, sha256: record.sha256 };
  }
  return record;
}

async function walkParquetTree(
  rootReal: string,
  currentDir: string,
  permittedRoots: readonly string[],
  out: Array<{ absPath: string; relPosix: string; mtimeMs: number; size: number }>,
  dirMtimes?: Array<{ path: string; mtimeMs: number }>,
): Promise<void> {
  if (dirMtimes) {
    const curStat = await stat(currentDir);
    dirMtimes.push({ path: currentDir, mtimeMs: curStat.mtimeMs });
  }
  const dir = await opendir(currentDir);
  try {
    for await (const entry of dir) {
      if (entry.name.startsWith('.')) continue;
      const joined = resolve(currentDir, entry.name);
      if (entry.isSymbolicLink() || (await lstat(joined)).isSymbolicLink()) {
        fail('integrity_mismatch', 'Symbolic link member is not permitted in Parquet directory.', 409);
      }
      let realEntry: string;
      try {
        realEntry = await realpath(joined);
      } catch {
        fail('integrity_mismatch', 'Broken symlink or unreadable member in Parquet directory.', 409);
      }
      if (!isWithinRoots(realEntry, [rootReal]) || !isWithinRoots(realEntry, permittedRoots)) {
        fail('integrity_mismatch', 'Parquet directory member escapes permitted directory boundary.', 409);
      }
      const st = await stat(realEntry);
      if (st.isDirectory()) {
        await walkParquetTree(rootReal, realEntry, permittedRoots, out, dirMtimes);
      } else if (st.isFile()) {
        const prefixLen = rootReal.endsWith(sep) ? rootReal.length : rootReal.length + 1;
        const relPosix = realEntry.slice(prefixLen).split(sep).join('/');
        out.push({ absPath: realEntry, relPosix, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  } finally {
    await dir.close().catch(() => {});
  }
}

type ResolvedVersionInput =
  | {
      kind: 'local';
      shards: PinnedParquetShard[];
      admitted: boolean;
      recordUri?: string;
    }
  | {
      kind: 'remote';
      remoteShards: RemoteParquetShardInput[];
      admitted: boolean;
    };

async function resolveVersionInputCached(options: {
  snapshot: CatalogSnapshot;
  binding: ExactBinding;
  lockSha256: string;
  lockPinsByPath: ReadonlyMap<string, LockPinRecord>;
  catalogDirectory: string;
  permittedRoots: readonly string[];
  shardCache: Map<string, ShardCacheEntry>;
  allowInsecureRemoteHttp?: boolean;
}): Promise<ResolvedVersionInput> {
  const { snapshot, binding, lockSha256, lockPinsByPath, catalogDirectory, permittedRoots, shardCache } =
    options;
  const version = snapshot.catalog.versions.find((v) => v.id === binding.versionId);
  const representation = snapshot.catalog.representations.find((r) => r.id === binding.representationId);
  if (!version || !representation || representation.version !== version.id) {
    fail('binding_mismatch', 'Version or representation is absent from catalog.', 409);
  }
  if (version.referenceDisclosure === 'withheld') {
    fail('binding_mismatch', 'Version reference is withheld and cannot be resolved.', 409);
  }
  if (representation.availability !== 'available' || version.retention !== 'present') {
    fail('binding_mismatch', 'Version or representation is not available for data reading.', 409);
  }

  const rawLoc = representation.location;
  const rawMembers = Array.isArray((representation as any).members)
    ? ((representation as any).members as Array<Record<string, any> | string>)
    : [];
  const remoteLoc = typeof rawLoc === 'string' && isHttpUrl(rawLoc);
  const memberUrls = rawMembers
    .map((m) => (typeof m === 'string' ? m : m?.location ?? m?.path))
    .filter((u): u is string => typeof u === 'string');
  const hasRemoteMember = memberUrls.some((u) => isHttpUrl(u));

  if (remoteLoc || hasRemoteMember) {
    if (memberUrls.length > 0 && !memberUrls.every((u) => isHttpUrl(u))) {
      fail('binding_mismatch', 'Remote representation cannot mix http(s) and local members.', 409);
    }
    const repFooterSha =
      typeof (representation as any).footerSha256 === 'string'
        ? ((representation as any).footerSha256 as string)
        : isObject(version.reference?.value) &&
            typeof exactObjectField(version.reference.value, 'footerSha256') === 'string'
          ? (exactObjectField(version.reference.value, 'footerSha256') as string)
          : undefined;
    const repEtag =
      typeof (representation as any).etag === 'string'
        ? ((representation as any).etag as string)
        : isObject(version.reference?.value) &&
            typeof exactObjectField(version.reference.value, 'etag') === 'string'
          ? (exactObjectField(version.reference.value, 'etag') as string)
          : undefined;
    const remoteShards: RemoteParquetShardInput[] =
      rawMembers.length > 0
        ? rawMembers.map((m) => {
            if (typeof m === 'string') return { url: m };
            const u = typeof m.location === 'string' ? m.location : String(m.path ?? '');
            return {
              url: u,
              ...(typeof m.byteSize === 'number' ? { byteSize: m.byteSize } : {}),
              ...(typeof m.sha256 === 'string' ? { sha256: m.sha256 } : {}),
              ...(typeof m.footerSha256 === 'string' ? { footerSha256: m.footerSha256 } : {}),
              ...(typeof m.etag === 'string' ? { etag: m.etag } : {}),
            };
          })
        : [
            {
              url: String(rawLoc),
              ...(typeof representation.byteSize === 'number' ? { byteSize: representation.byteSize } : {}),
              ...(repFooterSha ? { footerSha256: repFooterSha } : {}),
              ...(repEtag ? { etag: repEtag } : {}),
            },
          ];
    return { kind: 'remote', remoteShards, admitted: false };
  }

  if (typeof rawLoc !== 'string' || !rawLoc) {
    fail('binding_mismatch', 'Representation location is missing.', 409);
  }

  const cacheKey = `${version.id}\0${representation.id}\0${lockSha256}`;
  const cached = shardCache.get(cacheKey);
  if (cached) {
    let stillFresh = true;
    try {
      for (const dm of cached.dirMtimes) {
        const dStat = await stat(dm.path);
        if (!dStat.isDirectory() || dStat.mtimeMs !== dm.mtimeMs) {
          stillFresh = false;
          break;
        }
      }
      if (stillFresh) {
        const stats = await Promise.all(cached.shards.map((s) => stat(s.path)));
        const currentKey = stats
          .map((st, idx) => `${cached.shards[idx]!.path}:${st.mtimeMs}:${st.size}`)
          .join('|');
        if (currentKey === cached.statsKey) {
          return {
            kind: 'local',
            shards: cached.shards,
            admitted: cached.admitted,
          };
        }
      }
    } catch {
      stillFresh = false;
    }
    shardCache.delete(cacheKey);
  }

  let candidate: string;
  if (rawLoc.startsWith('file://')) {
    const parsed = new URL(rawLoc);
    if (parsed.protocol !== 'file:' || (parsed.hostname && parsed.hostname !== 'localhost')) {
      fail('binding_mismatch', 'Unsupported file URI host in representation.', 409);
    }
    candidate = fileURLToPath(parsed);
  } else if (isAbsolute(rawLoc)) {
    candidate = rawLoc;
  } else {
    candidate = resolve(catalogDirectory, rawLoc);
  }

  let realLoc: string;
  try {
    realLoc = await realpath(candidate);
  } catch {
    fail('evidence_refused', 'Referenced local Parquet path does not exist.', 404);
  }
  if (!isWithinRoots(realLoc, permittedRoots)) {
    fail('evidence_refused', 'Referenced Parquet path is outside configured permittedRoots.', 409);
  }
  const locStat = await stat(realLoc);

  const shards: PinnedParquetShard[] = [];
  const dirMtimes: Array<{ path: string; mtimeMs: number }> = [];
  const statsParts: string[] = [];

  if (locStat.isFile()) {
    const pin = lockPinsByPath.get(realLoc);
    const refObj = isObject(version.reference?.value) ? version.reference.value : undefined;
    const refVal =
      version.reference?.scheme === 'urn:ddk:version:local-file-sha256' ? refObj : undefined;
    const rawVerSha = refVal ? exactObjectField(refVal, 'sha256') : undefined;
    const verSha = typeof rawVerSha === 'string' ? rawVerSha : undefined;
    const rawFooterSha =
      pin?.footerSha256 ??
      (refObj && typeof exactObjectField(refObj, 'footerSha256') === 'string'
        ? (exactObjectField(refObj, 'footerSha256') as string)
        : typeof (representation as any).footerSha256 === 'string'
          ? ((representation as any).footerSha256 as string)
          : undefined);
    const rawVerLoc = (refVal ?? refObj) ? exactObjectField((refVal ?? refObj)!, 'location') : undefined;
    if (typeof rawVerLoc === 'string' && !isHttpUrl(rawVerLoc)) {
      const resolvedRefLoc = await resolvePermittedFile(rawVerLoc, catalogDirectory, permittedRoots);
      if (resolvedRefLoc !== realLoc) {
        fail(
          'binding_mismatch',
          'Representation location disagrees with version.reference location.',
          409,
        );
      }
    }
    const expectedSha = pin?.sha256 ?? verSha;
    if (!expectedSha && !rawFooterSha) {
      fail('integrity_mismatch', 'Parquet file lacks a pinned SHA-256 or footerSha256 in catalog or lock.', 409);
    }
    const expectedSize =
      pin?.byteSize ??
      (typeof representation.byteSize === 'number' ? representation.byteSize : undefined);
    if (expectedSize !== undefined && expectedSize !== locStat.size) {
      fail('integrity_mismatch', 'Parquet file byteSize disagrees with catalog pin.', 409);
    }
    if (rawFooterSha) {
      await verifyLocalParquetFooterPin(realLoc, locStat.size, rawFooterSha);
    }
    shards.push({
      path: realLoc,
      ...(expectedSha ? { sha256: expectedSha } : {}),
      ...(rawFooterSha ? { footerSha256: rawFooterSha } : {}),
      byteSize: locStat.size,
      ...(typeof representation.rowCount === 'number'
        ? { rowCount: representation.rowCount, rowRange: [0, representation.rowCount] as [number, number] }
        : {}),
    });
    statsParts.push(`${realLoc}:${locStat.mtimeMs}:${locStat.size}`);
  } else if (locStat.isDirectory()) {
    const walked: Array<{ absPath: string; relPosix: string; mtimeMs: number; size: number }> = [];
    await walkParquetTree(realLoc, realLoc, permittedRoots, walked, dirMtimes);
    walked.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

    const actualByRel = new Map(walked.map((item) => [item.relPosix, item]));
    if (rawMembers.length > 0) {
      const seenRel = new Set<string>();
      const inventory: [string, string, number][] = [];
      for (const rawM of rawMembers) {
        if (typeof rawM === 'string') {
          fail('binding_mismatch', 'Local directory member must carry sha256 and path.', 409);
        }
        const rawMemPath = String(rawM.path ?? rawM.location ?? '');
        if (!rawMemPath || rawMemPath.startsWith('/') || rawMemPath.includes('..') || rawMemPath.includes('\\')) {
          fail('integrity_mismatch', `Invalid directory member relative path: ${rawMemPath}`, 409);
        }
        if (seenRel.has(rawMemPath)) {
          fail('binding_mismatch', `Duplicate directory member: ${rawMemPath}`, 409);
        }
        seenRel.add(rawMemPath);
        const found = actualByRel.get(rawMemPath);
        if (!found) {
          fail('integrity_mismatch', `Declared directory member is missing: ${rawMemPath}`, 409);
        }
        const mSha = typeof rawM.sha256 === 'string' ? rawM.sha256 : undefined;
        const mFooterSha = typeof rawM.footerSha256 === 'string' ? rawM.footerSha256 : undefined;
        const pin = lockPinsByPath.get(found.absPath);
        const expectedSha = pin?.sha256 ?? mSha;
        const expectedFooterSha = pin?.footerSha256 ?? mFooterSha;
        if ((!expectedSha && !expectedFooterSha) || (mSha && expectedSha && expectedSha !== mSha)) {
          fail('integrity_mismatch', `Directory member digest mismatch for ${rawMemPath}`, 409);
        }
        if (typeof rawM.byteSize === 'number' && rawM.byteSize !== found.size) {
          fail('integrity_mismatch', `Directory member byteSize mismatch for ${rawMemPath}`, 409);
        }
        if (expectedFooterSha) {
          await verifyLocalParquetFooterPin(found.absPath, found.size, expectedFooterSha);
        }
        shards.push({
          path: found.absPath,
          ...(expectedSha ? { sha256: expectedSha } : {}),
          ...(expectedFooterSha ? { footerSha256: expectedFooterSha } : {}),
          byteSize: found.size,
        });
        statsParts.push(`${found.absPath}:${found.mtimeMs}:${found.size}`);
        if (expectedSha) {
          inventory.push([rawMemPath, expectedSha, found.size]);
        }
      }
      const dirVal =
        version.reference?.scheme === 'urn:ddk:version:docspec-parquet-directory-sha256' &&
        isObject(version.reference?.value)
          ? version.reference.value
          : undefined;
      const dirDigest = dirVal ? exactObjectField(dirVal, 'sha256') : undefined;
      if (typeof dirDigest === 'string' && parquetMemberInventorySha256(inventory) !== dirDigest) {
        fail('integrity_mismatch', 'Directory member inventory SHA-256 disagrees with version pin.', 409);
      }
    } else {
      const parquetFiles = walked.filter((w) => extname(w.absPath).toLowerCase() === '.parquet');
      if (parquetFiles.length === 0) {
        fail('binding_mismatch', 'Version directory contains no Parquet files.', 409);
      }
      for (const pf of parquetFiles) {
        const pin = lockPinsByPath.get(pf.absPath);
        if (!pin) {
          fail('integrity_mismatch', `Unpinned shard in version directory: ${pf.relPosix}`, 409);
        }
        if (pin.byteSize !== undefined && pin.byteSize !== pf.size) {
          fail('integrity_mismatch', `Shard byteSize mismatch for ${pf.relPosix}`, 409);
        }
        if (pin.footerSha256) {
          await verifyLocalParquetFooterPin(pf.absPath, pf.size, pin.footerSha256);
        }
        shards.push({
          path: pf.absPath,
          ...(pin.sha256 ? { sha256: pin.sha256 } : {}),
          ...(pin.footerSha256 ? { footerSha256: pin.footerSha256 } : {}),
          byteSize: pf.size,
        });
        statsParts.push(`${pf.absPath}:${pf.mtimeMs}:${pf.size}`);
      }
    }
  } else {
    fail('evidence_refused', 'Representation location is neither a file nor directory.', 409);
  }

  const allPinnedInLock =
    shards.length > 0 &&
    shards.every((s) => {
      const pin = lockPinsByPath.get(s.path);
      if (!pin || pin.sha256 !== s.sha256) return false;
      if (pin.identities.size > 0) {
        return pin.identities.has(version.id) || pin.identities.has(representation.id);
      }
      return true;
    });

  if (shardCache.size >= 1024) {
    const oldest = shardCache.keys().next().value;
    if (oldest !== undefined) shardCache.delete(oldest);
  }
  shardCache.set(cacheKey, {
    statsKey: statsParts.join('|'),
    dirMtimes,
    shards,
    admitted: allPinnedInLock,
  });

  return { kind: 'local', shards, admitted: allPinnedInLock };
}

function decodeQueryParameters(
  parameters: Record<string, ExactValue>,
  schema: Record<string, unknown> | undefined,
): { pyParams: Record<string, unknown>; rawNumericParameters: Record<string, string> } {
  const pyParams: Record<string, unknown> = Object.create(null);
  const rawNumericParameters: Record<string, string> = Object.create(null);
  const props = isObject(schema) && isObject(schema.properties) ? schema.properties : {};
  for (const [key, raw] of Object.entries(parameters)) {
    const propSchema = isObject(props[key]) ? props[key] : undefined;
    const expectedType = propSchema?.type;
    if (isExactNumber(raw)) {
      rawNumericParameters[key] = raw.$number;
      const numeric = Number(raw.$number);
      if (!Number.isFinite(numeric))
        fail('invalid_parameters', `Numeric parameter ${key} exceeds finite bounds.`, 400);
      pyParams[key] =
        expectedType === 'integer' && /^-?(?:0|[1-9]\d*)$/.test(raw.$number)
          ? Number.isSafeInteger(numeric)
            ? numeric
            : Math.trunc(numeric)
          : numeric;
    } else if (typeof raw === 'number') {
      if (!Number.isFinite(raw))
        fail('invalid_parameters', `Parameter ${key} must be finite.`, 400);
      rawNumericParameters[key] = Object.is(raw, -0) ? '-0' : String(raw);
      pyParams[key] = raw;
    } else if (
      typeof raw === 'string' &&
      (expectedType === 'integer' || expectedType === 'number') &&
      validNumber(raw)
    ) {
      rawNumericParameters[key] = raw;
      pyParams[key] = Number(raw);
    } else {
      pyParams[key] = raw;
    }
  }
  return { pyParams, rawNumericParameters };
}

class DocSpecNativeWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
    }
  >();
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly docspecBinary: string,
    private readonly initParams: Record<string, unknown>,
  ) {}

  private setReferenced(referenced: boolean) {
    if (!this.child) return;
    if (referenced) {
      this.child.ref();
      (this.child.stdout as any)?.ref?.();
      (this.child.stderr as any)?.ref?.();
      (this.child.stdin as any)?.ref?.();
    } else {
      this.child.unref();
      (this.child.stdout as any)?.unref?.();
      (this.child.stderr as any)?.unref?.();
      (this.child.stdin as any)?.unref?.();
    }
  }

  private killChild(reason: Error) {
    const proc = this.child;
    this.child = null;
    this.buffer = '';
    for (const [, waiter] of this.pending) {
      waiter.reject(reason);
    }
    this.pending.clear();
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }, 500);
      timer.unref();
    }
  }

  private async ensureStarted(deadline: number, signal?: AbortSignal): Promise<any> {
    if (this.closed) fail('owner_unavailable', 'DocSpecCatalogOwner is closed.', 503);
    if (this.child) return undefined;

    const proc = spawn(this.docspecBinary, ['owner-worker'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = proc;

    let stderrTail = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
    });
    proc.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      if (this.buffer.length > MAX_WORKER_STDOUT_LINE) {
        this.killChild(
          new ViewerError('adapter_budget', 'Owner worker response exceeded byte cap.', 413),
        );
        return;
      }
      let newlineIdx = this.buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx);
        this.buffer = this.buffer.slice(newlineIdx + 1);
        newlineIdx = this.buffer.indexOf('\n');
        if (!line.trim()) continue;
        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          this.killChild(
            new ViewerError('adapter_transport', 'Malformed JSON from owner worker.', 502),
          );
          return;
        }
        const waiter = this.pending.get(parsed.id);
        if (!waiter) continue;
        this.pending.delete(parsed.id);
        if (parsed.ok) {
          waiter.resolve(parsed.result);
        } else {
          const err = parsed.error ?? {};
          waiter.reject(
            new ViewerError(
              typeof err.code === 'string' ? err.code : 'owner_unavailable',
              typeof err.message === 'string' ? err.message : 'Owner worker error.',
              typeof err.status === 'number' ? err.status : 409,
            ),
          );
        }
      }
    });
    proc.once('error', (err) => {
      this.killChild(
        new ViewerError('owner_unavailable', `Failed to start owner worker: ${err.message}`, 503),
      );
    });
    proc.once('close', (code) => {
      if (this.child === proc) {
        this.killChild(
          new ViewerError(
            'owner_unavailable',
            `Owner worker exited unexpectedly (code ${code})${stderrTail ? `: ${stderrTail.trim()}` : ''}`,
            503,
          ),
        );
      }
    });
    proc.stdin.on('error', () => {});

    const initResult = await this.sendRaw('init', this.initParams, deadline, signal);
    if (this.pending.size === 0) this.setReferenced(false);
    return initResult;
  }

  private sendRaw(
    method: string,
    params: Record<string, unknown>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<any> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new ViewerError('owner_deadline', 'Owner request aborted.', 408),
      );
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return Promise.reject(
        new ViewerError('owner_deadline', 'The owner deadline elapsed before dispatch.', 408),
      );
    }
    const proc = this.child!;
    const id = this.nextId++;
    this.setReferenced(true);

    return new Promise((resolveCall, rejectCall) => {
      const onAbort = () => {
        cleanup();
        const reason =
          signal?.reason ??
          new ViewerError(
            'owner_deadline',
            'Owner request cancelled; worker recycled cleanly.',
            408,
          );
        this.killChild(
          reason instanceof Error ? reason : new ViewerError('owner_deadline', String(reason), 408),
        );
        rejectCall(reason);
      };
      const timer = setTimeout(() => {
        cleanup();
        const timeoutErr = new ViewerError(
          'owner_deadline',
          'The owner deadline elapsed; worker recycled cleanly.',
          408,
        );
        this.killChild(timeoutErr);
        rejectCall(timeoutErr);
      }, Math.max(1, remainingMs));

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          if (this.pending.size === 0) this.setReferenced(false);
          resolveCall(value);
        },
        reject: (err) => {
          cleanup();
          if (this.pending.size === 0) this.setReferenced(false);
          rejectCall(err);
        },
      });

      signal?.addEventListener('abort', onAbort, { once: true });
      proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  async init(deadline = Date.now() + 30_000): Promise<any> {
    return this.ensureStarted(deadline);
  }

  call(
    method: string,
    params: Record<string, unknown>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<any> {
    const run = async () => {
      await this.ensureStarted(deadline, signal);
      return this.sendRaw(method, params, deadline, signal);
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.child;
    this.child = null;
    for (const [, waiter] of this.pending) {
      waiter.reject(new ViewerError('owner_unavailable', 'Owner closed.', 503));
    }
    this.pending.clear();
    if (!proc) return;
    proc.ref();
    await new Promise<void>((resolveDone) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
        resolveDone();
      }, 500);
      proc.once('close', () => {
        clearTimeout(killTimer);
        resolveDone();
      });
      try {
        proc.stdin.end();
      } catch {
        proc.kill('SIGTERM');
      }
    });
  }
}

/**
 * Create a generic, startup-pinned DDK catalog owner adapter backed by native Rust
 * `docspec owner-worker` Parquet row-group pagination and DataFusion SQL recipe execution.
 */
export async function createDocSpecCatalogOwner(
  config: DocSpecOwnerConfig,
): Promise<DocSpecCatalogOwner> {
  if (!config || typeof config.directory !== 'string' || !isAbsolute(config.directory))
    fail('invalid_registration', 'DocSpecCatalogOwner directory must be an absolute path.');
  if (!/^[a-f0-9]{64}$/.test(config.lockSha256))
    fail('invalid_registration', 'DocSpecCatalogOwner requires a 64-hex lockSha256.');
  const rawDocspecBinary =
    config.docspecBinary ??
    process.env.DDK_VIEWER_DOCSPEC_BINARY ??
    process.env.DDK_DOCSPEC_BIN ??
    process.env.DDK_DOCSPEC_BINARY ??
    DEFAULT_DOCSPEC_BINARY;
  if (typeof rawDocspecBinary !== 'string' || !isAbsolute(rawDocspecBinary))
    fail('invalid_registration', 'DocSpecCatalogOwner docspecBinary must be an absolute path.');
  if (!Array.isArray(config.permittedRoots) || config.permittedRoots.length === 0)
    fail('invalid_registration', 'DocSpecCatalogOwner requires non-empty permittedRoots.');
  if (config.docspecSha256 !== undefined && !/^[a-f0-9]{64}$/.test(config.docspecSha256))
    fail('invalid_registration', 'docspecSha256 must be a 64-hex SHA-256 digest.');

  let catalogDirectory: string;
  try {
    catalogDirectory = await realpath(config.directory);
  } catch {
    fail('invalid_registration', `Catalog directory does not exist: ${config.directory}`);
  }
  const docspecResolved = resolve(rawDocspecBinary);
  try {
    const binStat = await stat(docspecResolved);
    if (!binStat.isFile()) throw new Error('not a file');
  } catch {
    fail(
      'owner_unavailable',
      `Configured DocSpec executable not found: ${rawDocspecBinary}`,
      503,
    );
  }

  const permittedRoots: string[] = [];
  for (const rawRoot of config.permittedRoots) {
    if (typeof rawRoot !== 'string' || !isAbsolute(rawRoot))
      fail('invalid_registration', 'Every permittedRoot must be an absolute directory path.');
    let realRoot: string;
    try {
      realRoot = await realpath(rawRoot);
    } catch {
      fail('invalid_registration', `Permitted root does not exist: ${rawRoot}`);
    }
    const rootStat = await stat(realRoot);
    if (!rootStat.isDirectory())
      fail('invalid_registration', `Permitted root is not a directory: ${rawRoot}`);
    if (!permittedRoots.includes(realRoot)) permittedRoots.push(realRoot);
  }
  if (!isWithinRoots(catalogDirectory, permittedRoots)) {
    permittedRoots.push(catalogDirectory);
  }

  let retainReceiptsDirReal: string | undefined;
  if (config.retainReceiptsDir) {
    const absRetain = resolve(config.retainReceiptsDir);
    const { mkdir, mkdtemp } = await import('node:fs/promises');
    await mkdir(absRetain, { recursive: true });
    // Native receipt names are worker-local counters. A fresh directory preserves older bytes
    // across owner restarts without broadening the current owner's evidence allowlist.
    retainReceiptsDirReal = await realpath(await mkdtemp(resolve(absRetain, 'owner-')));
    if (!isWithinRoots(retainReceiptsDirReal, permittedRoots)) {
      permittedRoots.push(retainReceiptsDirReal);
    }
  }

  const catalogPath = resolve(catalogDirectory, 'catalog.ddk.json');
  const reportPath = resolve(catalogDirectory, 'catalog.report.json');
  const lockPath = resolve(catalogDirectory, 'catalog.lock.json');
  const lockBytes = await readBoundedBytes(lockPath, Date.now() + 5000, undefined, LIMITS.lockBytes);
  if (sha256(lockBytes) !== config.lockSha256)
    fail('integrity_mismatch', 'The catalog.lock.json digest differs from lockSha256.', 409);

  const catalogAllowlistUris = new Set<string>();
  const lockMetadata = parseMetadata(lockBytes.toString('utf8'));
  const outputPins = lockMetadata.extensions?.['urn:ddk:catalog:output-set'] ?? [];
  for (const metaPath of [catalogPath, reportPath]) {
    const metaBytes = await readBoundedBytes(metaPath, Date.now() + 5000, undefined, LIMITS.fileBytes).catch(
      () => null,
    );
    if (metaBytes) {
      try {
        const name = metaPath === catalogPath ? 'catalog.ddk.json' : 'catalog.report.json';
        const pin = outputPins.find((row: any) => row.path === name);
        if (!pin || sha256(metaBytes) !== pin.sha256)
          fail('integrity_mismatch', 'Evidence metadata differs from its catalog lock.', 409);
        const metadata = parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(metaBytes));
        collectEvidenceRecordUris(
          metadata,
          catalogAllowlistUris,
        );
        if (metaPath === catalogPath) {
          for (const source of metadata.sources ?? []) {
            const content = source.content;
            if (content?.scheme === 'urn:ddk:version:local-file-sha256' &&
                typeof content.value?.location === 'string' && content.value.location.startsWith('file://') &&
                typeof content.value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(content.value.sha256))
              catalogAllowlistUris.add(evidenceMapKey({ uri: content.value.location, sha256: content.value.sha256 }));
          }
        }
      } catch (error) {
        if (error instanceof ViewerError) throw error;
        fail('invalid_registration', 'Evidence metadata could not be read safely.', 409);
      }
    }
  }

  const poolConcurrency = config.maxConcurrent ?? 4;
  const workerPool = new DocSpecNativeWorkerPool(
    docspecResolved,
    {
      catalogPath,
      lockPath,
      expectedLockSha256: config.lockSha256,
      docspecBinary: docspecResolved,
      ...(config.docspecSha256 ? { docspecSha256: config.docspecSha256 } : {}),
      ...(config.docspecLimits ? { docspecLimits: config.docspecLimits } : {}),
      ...(config.docspecTimeoutSec ? { docspecTimeoutSec: config.docspecTimeoutSec } : {}),
      permittedRoots,
      ...(retainReceiptsDirReal ? { retainReceiptsDir: retainReceiptsDirReal } : {}),
    },
    poolConcurrency,
  );

  // Startup-once verification of catalog lock + DocSpec native Rust binary SHA-256
  const initInfo = await workerPool.init(Date.now() + 30_000);
  const startup: DocSpecStartupReceipt = Object.freeze({
    verifiedAt: new Date().toISOString(),
    catalogDirectory,
    lockSha256: config.lockSha256,
    docspecBinary: docspecResolved,
    runtime: typeof initInfo.runtime === 'string' ? initInfo.runtime : 'docspec-native-rust',
    permittedRoots: Object.freeze([...permittedRoots]),
    ...(initInfo.engine ? { engine: Object.freeze({ ...initInfo.engine }) } : {}),
  });

  const lockPinsByPath = new Map<string, LockPinRecord>();
  for (const row of [...outputPins, ...(lockMetadata.files ?? [])]) {
    if (!row || typeof row !== 'object') continue;
    const rawP = typeof row.path === 'string' ? row.path : undefined;
    const sha =
      typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.sha256) ? row.sha256 : undefined;
    const footerSha =
      typeof row.footerSha256 === 'string' && /^[a-f0-9]{64}$/.test(row.footerSha256)
        ? row.footerSha256
        : undefined;
    if (!rawP || (!sha && !footerSha)) continue;
    const cand = isAbsolute(rawP) ? rawP : resolve(catalogDirectory, rawP);
    let realP: string;
    try {
      realP = await realpath(cand);
    } catch {
      continue;
    }
    const existing = lockPinsByPath.get(realP);
    const bs = typeof row.byteSize === 'number' ? row.byteSize : undefined;
    const ident = typeof row.identity === 'string' ? row.identity : undefined;
    if (existing) {
      if ((sha && existing.sha256 && existing.sha256 !== sha) ||
          (footerSha && existing.footerSha256 && existing.footerSha256 !== footerSha)) {
        lockPinsByPath.delete(realP);
        continue;
      }
      if (!existing.sha256 && sha) existing.sha256 = sha;
      if (!existing.footerSha256 && footerSha) existing.footerSha256 = footerSha;
      if (existing.byteSize === undefined && bs !== undefined) existing.byteSize = bs;
      if (ident) existing.identities.add(ident);
    } else {
      const identities = new Set<string>();
      if (ident) identities.add(ident);
      lockPinsByPath.set(realP, {
        ...(sha ? { sha256: sha } : {}),
        ...(footerSha ? { footerSha256: footerSha } : {}),
        byteSize: bs,
        identities,
      });
    }
  }
  const shardCache = new Map<string, ShardCacheEntry>();

  const maxConcurrent = config.maxConcurrent ?? 4;
  const maxDispatch = Math.max(maxConcurrent, 32);
  const verifyDigestMaxBytes = config.verifyDigestMaxBytes ?? DEFAULT_VERIFY_DIGEST_MAX_BYTES;
  let activeCalls = 0;
  let closed = false;
  const dynamicEvidence = new Map<string, EvidenceMapEntry>();

  async function withConcurrency<T>(fn: () => Promise<T>): Promise<T> {
    if (closed) fail('owner_unavailable', 'DocSpecCatalogOwner has been closed.', 503);
    if (activeCalls >= maxDispatch)
      fail('owner_busy', 'Maximum concurrent DocSpecCatalogOwner requests reached.', 503);
    activeCalls++;
    try {
      return await fn();
    } finally {
      activeCalls--;
    }
  }

  function toWorkerShard(shard: PinnedParquetShard): PinnedParquetShard {
    const pin = lockPinsByPath.get(shard.path);
    if (!shard.footerSha256 || pin?.footerSha256 === shard.footerSha256) {
      return shard;
    }
    const { footerSha256: _omitFooter, ...rest } = shard;
    return rest;
  }

  function verifySnapshotIdentity(snapshot: CatalogSnapshot) {
    if (snapshot.identity.lockSha256 !== config.lockSha256)
      fail('integrity_mismatch', 'Snapshot lockSha256 differs from startup-pinned owner.', 409);
  }

  const enableReader = config.enableReader ?? true;
  const enableQuery = config.enableQuery ?? Boolean(docspecResolved);
  const enableSql = config.enableSql ?? Boolean(docspecResolved);
  const enableEvidence = config.enableEvidence ?? true;

  const reader: OwnerReader | undefined = enableReader
    ? {
        ...(config.supportedDatasetIds ? { supportedDatasetIds: config.supportedDatasetIds } : {}),
        supportsStructuredRead: true,
        description:
          config.description ??
          'Read bounded Parquet slices from startup-verified local or public remote catalog representations.',
        async read({
          snapshot,
          binding,
          offset,
          limit,
          columns,
          filters,
          sort,
          pointLookup,
          deadline,
          signal,
        }) {
          if (signal.aborted)
            throw signal.reason ?? new ViewerError('owner_deadline', 'Cancelled.', 408);
          if (Date.now() >= deadline)
            fail('owner_deadline', 'The owner read deadline elapsed.', 408);
          verifySnapshotIdentity(snapshot);
          if (
            config.supportedDatasetIds &&
            !config.supportedDatasetIds.includes(binding.datasetId)
          )
            fail('native_scope_refused', 'Dataset is outside configured owner scope.', 409);

          return withConcurrency(async () => {
            if (config.resolveReadShards) {
              const resolved = await config.resolveReadShards({
                snapshot,
                binding,
                deadline,
                signal,
              });
              for (const shard of resolved.shards) {
                if (shard.footerSha256) {
                  await verifyLocalParquetFooterPin(shard.path, shard.byteSize, shard.footerSha256);
                }
              }
              const resolvedAdmitted =
                resolved.shards.length > 0 &&
                resolved.shards.every((s) => {
                  const pin = lockPinsByPath.get(s.path);
                  return Boolean(pin && (!s.sha256 || !pin.sha256 || pin.sha256 === s.sha256));
                });
              const page = await workerPool.call(
                'read_page',
                {
                  shards: resolved.shards.map(toWorkerShard),
                  offset,
                  limit,
                  admittedVersion: resolvedAdmitted,
                  verifyDigestMaxBytes,
                  versionId: binding.versionId,
                },
                deadline,
                signal,
              );
              const details = encodeExactOwnerValue({
                kind: 'owner-page',
                scope:
                  'Response-bound Parquet slice metadata; not a managed candidate acceptance or publication claim.',
                consumed: binding,
                offset,
                totalRows: page.total,
                rowPositions: page.rowPositions,
                shardCount: resolved.shards.length,
                shards: resolved.shards.map((shard) => ({
                  uri:
                    snapshot.audience === 'public'
                      ? shard.sha256
                        ? `urn:sha256:${shard.sha256}`
                        : 'urn:ddk:shard'
                      : pathToFileURL(shard.path).href,
                  ...(shard.sha256 ? { sha256: shard.sha256 } : {}),
                  ...(shard.byteSize !== undefined ? { byteSize: shard.byteSize } : {}),
                  ...(shard.rowCount !== undefined ? { rowCount: shard.rowCount } : {}),
                  ...(shard.rowRange ? { rowRange: shard.rowRange } : {}),
                })),
                schema: page.schema,
                ...(resolved.extraDetails ?? {}),
              }) as ExactObject;
              const rows = page.rows as ExactObject[];
              if (Buffer.byteLength(JSON.stringify({ rows, details })) > LIMITS.resultBytes)
                fail(
                  'result_budget',
                  'The page and read details exceed the viewer response byte budget.',
                  413,
                );
              return {
                rows,
                rowPositions: page.rowPositions as number[],
                rowOrder: 'source-row',
                total: page.total as number,
                hasMore: page.hasMore as boolean,
                consumed: { ...binding },
                details,
              };
            }

            const resolved = await resolveVersionInputCached({
              snapshot,
              binding,
              lockSha256: config.lockSha256,
              lockPinsByPath,
              catalogDirectory,
              permittedRoots,
              shardCache,
              allowInsecureRemoteHttp: config.allowInsecureRemoteHttp,
            });
            if (resolved.kind === 'remote') {
              const disclosedCols = disclosedDatasetColumns(snapshot, binding.datasetId);
              const remoteOut = await queryRemoteParquetShards({
                shards: resolved.remoteShards,
                columns,
                disclosedColumns: disclosedCols,
                filters,
                sort,
                limit,
                offset,
                pointLookup,
                deadline,
                signal,
                allowInsecureHttp: config.allowInsecureRemoteHttp,
              });
              return {
                rows: remoteOut.rows,
                rowPositions: remoteOut.rows.map((_, idx) => offset + idx),
                rowOrder: sort?.length ? ('query-result' as const) : ('source-row' as const),
                ...(remoteOut.outcome === 'more' ||
                remoteOut.outcome === 'complete' ||
                remoteOut.outcome === 'exhausted_empty'
                  ? { total: remoteOut.totalMatched, hasMore: remoteOut.hasMore }
                  : {}),
                outcome: remoteOut.outcome,
                ...(remoteOut.reason ? { reason: remoteOut.reason } : {}),
                consumed: { ...binding },
                details: encodeExactOwnerValue({
                  outcome: remoteOut.outcome,
                  telemetry: remoteOut.telemetry,
                }) as ExactObject,
              };
            }

            if (
              columns ||
              (filters && filters.length > 0) ||
              (sort && sort.length > 0) ||
              pointLookup
            ) {
              const ds = snapshot.catalog.datasets.find(
                (d) => d.id === binding.datasetId || d.alias === binding.datasetId,
              );
              const tableAlias = ds?.alias ?? binding.datasetId;
              const disclosedCols = disclosedDatasetColumns(snapshot, binding.datasetId);
              const { sql, fetchLimit } = buildLocalStructuredReadSql({
                tableAlias,
                columns: columns ?? disclosedCols,
                filters,
                sort,
                limit,
                offset,
                pointLookup,
              });
              const sqlResp = await workerPool.call(
                'run_sql',
                {
                  sql,
                  limit: fetchLimit,
                  wrapLimit: false,
                  admittedVersion: resolved.admitted,
                  inputs: {
                    [tableAlias]: {
                      versionId: binding.versionId,
                      admittedVersion: resolved.admitted,
                      shards: resolved.shards.map(toWorkerShard),
                      ...(disclosedCols ? { columns: disclosedCols } : {}),
                    },
                  },
                },
                deadline,
                signal,
              );
              const { rows: decodedRows } = extractAnswerRows(sqlResp);
              if (pointLookup && decodedRows.length > 1) {
                return {
                  rows: [],
                  rowPositions: [],
                  total: decodedRows.length,
                  hasMore: false,
                  outcome: 'ambiguous' as ReadOutcome,
                  reason: 'Point lookup matched multiple candidate rows.',
                  consumed: { ...binding },
                };
              }
              const hasMore = Boolean(sqlResp?.hasMore);
              const outcome: ReadOutcome =
                decodedRows.length === 0 ? 'exhausted_empty' : hasMore ? 'more' : 'complete';
              return {
                rows: decodedRows,
                rowPositions: decodedRows.map((_, idx) => offset + idx),
                rowOrder: sort?.length ? ('query-result' as const) : ('source-row' as const),
                hasMore,
                ...(!hasMore ? { total: offset + decodedRows.length } : {}),
                outcome,
                consumed: { ...binding },
                details: encodeExactOwnerValue({
                  kind: 'owner-structured-read',
                  outcome,
                  ...(sqlResp?.engine ? { engine: sqlResp.engine } : {}),
                }) as ExactObject,
              };
            }

            const page = await workerPool.call(
              'read_page',
              {
                shards: resolved.shards.map(toWorkerShard),
                offset,
                limit,
                verifyDigestMaxBytes,
                admittedVersion: resolved.admitted,
                versionId: binding.versionId,
              },
              deadline,
              signal,
            );

            const details = encodeExactOwnerValue({
              kind: 'owner-page',
              scope:
                'Response-bound Parquet slice metadata; not a managed candidate acceptance or publication claim.',
              consumed: binding,
              offset,
              totalRows: page.total,
              rowPositions: page.rowPositions,
              shardCount: resolved.shards.length,
              shards: resolved.shards.map((shard) => ({
                uri:
                  snapshot.audience === 'public'
                    ? shard.sha256
                      ? `urn:sha256:${shard.sha256}`
                      : 'urn:ddk:shard'
                    : pathToFileURL(shard.path).href,
                ...(shard.sha256 ? { sha256: shard.sha256 } : {}),
                ...(shard.byteSize !== undefined ? { byteSize: shard.byteSize } : {}),
                ...(shard.rowCount !== undefined ? { rowCount: shard.rowCount } : {}),
                ...(shard.rowRange ? { rowRange: shard.rowRange } : {}),
              })),
              schema: page.schema,
            }) as ExactObject;

            const rows = page.rows as ExactObject[];
            if (Buffer.byteLength(JSON.stringify({ rows, details })) > LIMITS.resultBytes)
              fail(
                'result_budget',
                'The page and read details exceed the viewer response byte budget.',
                413,
              );

            return {
              rows,
              rowPositions: page.rowPositions as number[],
              rowOrder: 'source-row',
              total: page.total as number,
              hasMore: page.hasMore as boolean,
              consumed: { ...binding },
              details,
            };
          });
        },
      }
    : undefined;

  const query: OwnerQuery | undefined = enableQuery
    ? {
        ...(config.supportedRecipeIds ? { supportedRecipeIds: config.supportedRecipeIds } : {}),
        description:
          config.description ??
          'Execute checked catalog SQL recipes through startup-pinned DocSpec runtime.',
        async query({ snapshot, recipeId, bindings, parameters, sql, limit, deadline, signal }) {
          if (signal.aborted)
            throw signal.reason ?? new ViewerError('owner_deadline', 'Cancelled.', 408);
          if (Date.now() >= deadline)
            fail('owner_deadline', 'The owner query deadline elapsed.', 408);
          verifySnapshotIdentity(snapshot);
          if (config.supportedRecipeIds && !config.supportedRecipeIds.includes(recipeId))
            fail('native_scope_refused', 'Recipe is outside configured owner scope.', 409);

          const recipe = snapshot.catalog.recipes.find((row) => row.id === recipeId);
          if (!recipe)
            fail('unknown_recipe', 'Recipe is absent from the selected catalog.', 404);
          const expectedCompanion = snapshot.catalog.files.find(
            (file) => file.role === 'recipe' && file.path === recipe.sql,
          );
          const actualSqlSha = sha256(sql);
          if (!expectedCompanion || expectedCompanion.sha256 !== actualSqlSha)
            fail(
              'native_scope_refused',
              'Supplied SQL bytes differ from the pinned catalog recipe companion.',
              409,
            );

          return withConcurrency(async () => {
            const inputNames = Object.keys(bindings).sort();
            const resolvedInputs: Record<
              string,
              {
                versionId: string;
                admittedVersion: boolean;
                path?: string;
                sha256?: string;
                byteSize?: number;
                shards?: PinnedParquetShard[];
              }
            > = Object.create(null);
            const versionsMap: Record<string, string> = Object.create(null);
            let sharedReleaseId: string | undefined;
            let allAdmitted = true;
            for (const name of inputNames) {
              const binding = bindings[name];
              if (binding.releaseId !== undefined) {
                if (sharedReleaseId !== undefined && sharedReleaseId !== binding.releaseId)
                  fail('release_mismatch', 'Conflicting releaseIds across recipe inputs.', 409);
                sharedReleaseId = binding.releaseId;
              }
              const resolved = await resolveVersionInputCached({
                snapshot,
                binding,
                lockSha256: config.lockSha256,
                lockPinsByPath,
                catalogDirectory,
                permittedRoots,
                shardCache,
                allowInsecureRemoteHttp: config.allowInsecureRemoteHttp,
              });
              if (resolved.kind === 'remote') {
                fail(
                  'native_scope_refused',
                  `DocSpec recipe input ${name} requires local Parquet bindings.`,
                  409,
                );
              }
              if (!resolved.admitted) allAdmitted = false;
              const single = resolved.shards.length === 1 ? resolved.shards[0] : undefined;
              resolvedInputs[name] = single
                ? {
                    versionId: binding.versionId,
                    admittedVersion: resolved.admitted,
                    path: single.path,
                    ...(single.sha256 ? { sha256: single.sha256 } : {}),
                    ...(single.byteSize !== undefined ? { byteSize: single.byteSize } : {}),
                  }
                : {
                    versionId: binding.versionId,
                    admittedVersion: resolved.admitted,
                    shards: resolved.shards,
                  };
              versionsMap[name] = binding.versionId;
            }
            if (
              sharedReleaseId !== undefined &&
              Object.values(bindings).some((b) => b.releaseId !== sharedReleaseId)
            )
              fail(
                'release_mismatch',
                'Every recipe input must bind the same release when releaseId is supplied.',
                409,
              );

            const { pyParams, rawNumericParameters } = decodeQueryParameters(
              parameters,
              recipe.parameters,
            );

            const answer = await workerPool.call(
              'run_query',
              {
                recipeId,
                expectedSqlSha256: actualSqlSha,
                ...(sharedReleaseId !== undefined
                  ? { releaseId: sharedReleaseId }
                  : { versions: versionsMap }),
                inputs: resolvedInputs,
                parameters: pyParams,
                rawNumericParameters,
                admittedVersion: allAdmitted,
                limit,
                wrapLimit: config.wrapQueryLimit ?? true,
                verifyDigestMaxBytes,
              },
              deadline,
              signal,
            );

            let retainedRecord: RecordRef | undefined;
            if (answer.record?.path && answer.record?.sha256) {
              const rawUri = pathToFileURL(answer.record.path).href;
              const publicRef = publicSafeRecord(
                { uri: rawUri, sha256: answer.record.sha256 },
                snapshot.audience,
              )!;
              retainedRecord = publicRef;
              dynamicEvidence.set(evidenceMapKey(retainedRecord), {
                path: answer.record.path,
                record: retainedRecord,
                scope: 'new-consumer-read',
              });
            }

            const { rows, columns, rowPositions } = extractAnswerRows(answer);
            const consumedBindings: Record<string, ExactBinding> = {};
            for (const name of inputNames) {
              consumedBindings[name] = { ...bindings[name] };
            }
            const hasMore = Boolean(answer.hasMore);
            return {
              status: 'ok',
              bindings: consumedBindings,
              rows,
              columns,
              returned: rows.length,
              ...(typeof answer.total === 'number' ? { total: answer.total } : {}),
              hasMore,
              continuation: hasMore ? 'more' : 'complete',
              rowPositions,
              rowOrder: 'query-result',
              transport: 'ddk-exact-json-v1',
              execution: {
                kind: 'owner',
                recipeId,
                sqlSha256: answer.sqlSha256 as string,
                inputs: inputNames,
                contextualRelationships: recipe.contextualRelationships ?? [],
                ...(answer.engine ? { engine: answer.engine as QueryEngineProvenance } : {}),
                consumedBindings,
                ...(typeof answer.elapsedMs === 'number' ? { elapsedMs: answer.elapsedMs } : {}),
                ...(retainedRecord ? { record: retainedRecord } : {}),
              },
            } satisfies QueryResult;
          });
        },
      }
    : undefined;

  const sqlAdapter: OwnerSql | undefined = enableSql
    ? {
        async query({
          snapshot,
          bindings,
          columnsByBinding,
          explain,
          sql,
          limit,
          deadline,
          signal,
        }) {
          if (signal.aborted)
            throw signal.reason ?? new ViewerError('owner_deadline', 'Cancelled.', 408);
          if (Date.now() >= deadline)
            fail('owner_deadline', 'The owner SQL deadline elapsed.', 408);
          verifySnapshotIdentity(snapshot);

          return withConcurrency(async () => {
            const sqlText = Buffer.from(sql).toString('utf8');
            const inputNames = Object.keys(bindings).sort();
            const resolvedInputs: Record<
              string,
              {
                versionId: string;
                admittedVersion: boolean;
                shards: PinnedParquetShard[];
                columns?: string[];
              }
            > = Object.create(null);
            let allAdmitted = true;
            for (const name of inputNames) {
              const binding = bindings[name];
              const resolved = await resolveVersionInputCached({
                snapshot,
                binding,
                lockSha256: config.lockSha256,
                lockPinsByPath,
                catalogDirectory,
                permittedRoots,
                shardCache,
                allowInsecureRemoteHttp: config.allowInsecureRemoteHttp,
              });
              if (resolved.kind === 'remote') {
                fail(
                  'native_scope_refused',
                  `Ad-hoc SQL input ${name} requires local Parquet bindings.`,
                  409,
                );
              }
              if (!resolved.admitted) allAdmitted = false;
              const cols = columnsByBinding?.[name] ?? disclosedDatasetColumns(snapshot, binding.datasetId);
              if (cols !== undefined && cols.length === 0) {
                fail('disclosure_refused', `Dataset ${name} has no disclosed columns for SQL.`, 403);
              }
              resolvedInputs[name] = {
                versionId: binding.versionId,
                admittedVersion: resolved.admitted,
                shards: resolved.shards.map(toWorkerShard),
                ...(cols ? { columns: cols } : {}),
              };
            }

            const answer = await workerPool.call(
              'run_sql',
              {
                sql: sqlText,
                inputs: resolvedInputs,
                admittedVersion: allAdmitted,
                limit,
                wrapLimit: config.wrapQueryLimit ?? true,
                explain: Boolean(explain),
                verifyDigestMaxBytes,
              },
              deadline,
              signal,
            );

            let retainedRecord: RecordRef | undefined;
            if (answer.record?.path && answer.record?.sha256) {
              const rawUri = pathToFileURL(answer.record.path).href;
              retainedRecord = publicSafeRecord(
                { uri: rawUri, sha256: answer.record.sha256 },
                snapshot.audience,
              )!;
              dynamicEvidence.set(evidenceMapKey(retainedRecord), {
                path: answer.record.path,
                record: retainedRecord,
                scope: 'new-consumer-read',
              });
            }

            const { rows, columns, rowPositions } = extractAnswerRows(answer);
            const consumedBindings: Record<string, ExactBinding> = {};
            for (const name of inputNames) {
              consumedBindings[name] = { ...bindings[name] };
            }
            const hasMore = Boolean(answer.hasMore);
            const expectedRawSqlSha = sha256(sql);
            const cleanNormalizedSql = sqlText.trim().replace(/;+\s*$/, '').trim();
            if (
              typeof answer.sqlSha256 === 'string' &&
              answer.sqlSha256 !== sha256(Buffer.from(cleanNormalizedSql, 'utf8')) &&
              answer.sqlSha256 !== expectedRawSqlSha
            ) {
              fail('adapter_receipt', 'SQL receipt digest does not match supplied SQL query.', 409);
            }
            return {
              status: 'ok',
              bindings: consumedBindings,
              rows,
              columns,
              returned: rows.length,
              ...(typeof answer.total === 'number' ? { total: answer.total } : {}),
              hasMore,
              continuation: hasMore ? 'more' : 'complete',
              rowPositions,
              rowOrder: 'query-result',
              transport: 'ddk-exact-json-v1',
              ...(Array.isArray(answer.plan) ? { plan: answer.plan as string[] } : {}),
              execution: {
                kind: 'owner',
                recipeId: '__sql__',
                sqlSha256: expectedRawSqlSha,
                inputs: inputNames,
                contextualRelationships: [],
                ...(answer.engine ? { engine: answer.engine as QueryEngineProvenance } : {}),
                consumedBindings,
                ...(typeof answer.elapsedMs === 'number' ? { elapsedMs: answer.elapsedMs } : {}),
                ...(retainedRecord ? { record: retainedRecord } : {}),
              },
            };
          });
        },
      }
    : undefined;

  const evidence: OwnerEvidenceReader | undefined = enableEvidence
    ? async ({ record, deadline, signal }): Promise<EvidenceResult> => {
        if (!isObject(record) || typeof record.uri !== 'string' || typeof record.sha256 !== 'string')
          fail('evidence_refused', 'An exact evidence URI and SHA-256 digest are required.', 400);
        if (!/^[a-f0-9]{64}$/.test(record.sha256))
          fail('evidence_refused', 'Evidence SHA-256 must be a 64-character hex digest.', 400);

        const mapped =
          dynamicEvidence.get(evidenceMapKey(record)) ??
          config.evidenceUriMap?.get(evidenceMapKey(record));
        const allowlistOnly = config.evidenceAllowlistOnly ?? true;
        const inCatalogAllowlist = !config.evidenceUriMap && catalogAllowlistUris.has(evidenceMapKey(record));

        if (!mapped && allowlistOnly && !inCatalogAllowlist) {
          if ([...catalogAllowlistUris].some(pin => pin.startsWith(`${record.uri}\0`)))
            fail('integrity_mismatch', 'The requested evidence digest differs from its catalog pin.', 409);
          fail(
            'evidence_refused',
            'This record is outside the configured evidence allowlist.',
            404,
          );
        }

        let targetPath: string;
        let scope = mapped?.scope ?? 'owner-evidence';
        if (mapped) {
          targetPath = await resolvePermittedFile(mapped.path, catalogDirectory, permittedRoots);
        } else {
          if (!record.uri.startsWith('file://'))
            fail('evidence_refused', 'Evidence URI must use file:// scheme.', 404);
          targetPath = await resolvePermittedFile(record.uri, catalogDirectory, permittedRoots);
        }

        const ext = extname(targetPath).toLowerCase();
        if (FORBIDDEN_EVIDENCE_EXTENSIONS.has(ext))
          fail('evidence_refused', 'Binary dataset payloads cannot be read via evidence API.', 409);

        const bytes = await readBoundedBytes(targetPath, deadline, signal, LIMITS.fileBytes);
        if (sha256(bytes) !== record.sha256)
          fail('integrity_mismatch', 'The evidence file bytes differ from record.sha256.', 409);

        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          fail('evidence_refused', 'Evidence file is not valid UTF-8 text or JSON.', 422);
        }

        let document: ExactObject;
        if (ext === '.xml') {
          document = { xml: text } as ExactObject;
        } else if (
          ext === '.txt' ||
          ext === '.log' ||
          ext === '.md' ||
          ext === '.html' ||
          ext === '.htm' ||
          ext === '.xhtml' ||
          ext === '.yaml' ||
          ext === '.yml'
        ) {
          document = { text } as ExactObject;
        } else if (ext === '.json') {
          try {
            document = parseExactData(text) as ExactObject;
          } catch (error) {
            if (error instanceof ViewerError) throw error;
            fail('evidence_refused', 'Evidence file is not valid UTF-8 text or JSON.', 422);
          }
        } else {
          try {
            document = parseExactData(text) as ExactObject;
          } catch (error) {
            if (error instanceof ViewerError) throw error;
            document = (text.trimStart().startsWith('<') ? { xml: text } : { text }) as ExactObject;
          }
        }

        return {
          record: { uri: record.uri, sha256: record.sha256 },
          document,
          scope,
        };
      }
    : undefined;

  return {
    startup,
    ...(reader ? { reader } : {}),
    ...(query ? { query } : {}),
    ...(sqlAdapter ? { sql: sqlAdapter } : {}),
    ...(evidence ? { evidence } : {}),
    close: () => {
      closed = true;
      return workerPool.close();
    },
  };
}

/** Load an operator-supplied DDK_VIEWER_OWNER_CONFIG JSON file and resolve registrations + owners. */
export async function loadOperatorOwnerConfig(
  configPath: string,
  audience: CatalogAudience,
): Promise<{
  registrations: CatalogRegistration[];
  owners: Map<string, DocSpecCatalogOwner>;
  unavailableOwners: Map<string, ViewerError>;
}> {
  const resolvedConfigPath = resolve(configPath);
  const info = await stat(resolvedConfigPath).catch(() => null);
  if (!info || !info.isFile())
    fail('invalid_registration', `DDK_VIEWER_OWNER_CONFIG file not found: ${resolvedConfigPath}`);
  if (info.size > 1024 * 1024)
    fail('invalid_registration', 'DDK_VIEWER_OWNER_CONFIG exceeds 1 MiB.', 413);

  const rawText = await readFile(resolvedConfigPath, 'utf8');
  const parsed = parseMetadata(rawText);
  const rawEntries: unknown[] = Array.isArray(parsed)
    ? parsed
    : isObject(parsed) && Array.isArray(parsed.catalogs)
      ? parsed.catalogs
      : fail(
          'invalid_registration',
          'DDK_VIEWER_OWNER_CONFIG must be an array or { catalogs: [...] }.',
        );

  const registrations: CatalogRegistration[] = [];
  const owners = new Map<string, DocSpecCatalogOwner>();
  const unavailableOwners = new Map<string, ViewerError>();
  const seenIds = new Set<string>();

  for (const item of rawEntries) {
    if (!isObject(item) || typeof item.id !== 'string' || !item.id.trim())
      fail('invalid_registration', 'Each owner config entry requires a non-empty string id.');
    const entry = item as unknown as OperatorCatalogOwnerEntry;
    if (entry.retainReceiptsDir !== undefined &&
      (typeof entry.retainReceiptsDir !== 'string' || !isAbsolute(entry.retainReceiptsDir)))
      fail('invalid_registration', 'retainReceiptsDir must be an absolute directory path.');
    if (seenIds.has(entry.id))
      fail('invalid_registration', `Duplicate catalog id in owner config: ${entry.id}`);
    seenIds.add(entry.id);

    const usePairedLocal =
      audience === 'local' &&
      typeof entry.pairedLocalDirectory === 'string' &&
      typeof entry.pairedLocalLockSha256 === 'string';

    const selectedDir = resolve(
      usePairedLocal ? entry.pairedLocalDirectory! : entry.directory,
    );
    const selectedLockSha = usePairedLocal ? entry.pairedLocalLockSha256! : entry.lockSha256;

    if (!/^[a-f0-9]{64}$/.test(selectedLockSha))
      fail('invalid_registration', `Entry ${entry.id} requires a 64-hex lockSha256.`);

    if (entry.permittedRoots !== undefined) {
      if (
        !Array.isArray(entry.permittedRoots) ||
        entry.permittedRoots.some((r) => typeof r !== 'string' || !isAbsolute(r))
      )
        fail('invalid_registration', 'Every permittedRoot must be an absolute directory path.');
    }

    if (entry.docspecSha256 !== undefined && !/^[a-f0-9]{64}$/.test(entry.docspecSha256))
      fail('invalid_registration', 'docspecSha256 must be a 64-hex SHA-256 digest.');

    if (entry.docspecBinary !== undefined && (typeof entry.docspecBinary !== 'string' || !isAbsolute(entry.docspecBinary)))
      fail('invalid_registration', 'DocSpecCatalogOwner docspecBinary must be an absolute path.');

    if (entry.localSql) {
      for (const val of [
        entry.localSql.python,
        entry.localSql.evidenceDirectory,
        ...(entry.localSql.pythonPath ?? []),
      ]) {
        if (val !== undefined && (typeof val !== 'string' || !isAbsolute(val))) {
          fail('invalid_registration', 'Local SQL placement requires absolute operator paths.');
        }
      }
      if (
        entry.localSql.maxInputBytes !== undefined &&
        (!Number.isSafeInteger(entry.localSql.maxInputBytes) ||
          entry.localSql.maxInputBytes < 1 ||
          entry.localSql.maxInputBytes > MAX_LOCAL_SQL_INPUT_BYTES)
      ) {
        fail('invalid_registration', 'Local SQL maxInputBytes must be between 1 and 4 GiB.');
      }
    }

    let selectedCatalogId = usePairedLocal
      ? (entry.pairedLocalCatalogId ?? entry.catalogId)
      : entry.catalogId;
    if (!selectedCatalogId) {
      const catBytes = await readBoundedBytes(
        resolve(selectedDir, 'catalog.ddk.json'),
        Date.now() + 3000,
        undefined,
        LIMITS.fileBytes,
      ).catch(() => null);
      if (catBytes) {
        try {
          const catHeader = parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(catBytes));
          if (isObject(catHeader) && typeof catHeader.id === 'string' && catHeader.id) {
            selectedCatalogId = catHeader.id;
          }
        } catch {}
      }
    }

    registrations.push({
      id: entry.id,
      ...(selectedCatalogId ? { catalogId: selectedCatalogId } : {}),
      ...(entry.navigationLabel ? { navigationLabel: entry.navigationLabel } : {}),
      ...(entry.navigationDescription ? { navigationDescription: entry.navigationDescription } : {}),
      ...(entry.exampleData ? { exampleData: entry.exampleData } : {}),
      mode: 'application',
      directory: selectedDir,
      lockSha256: selectedLockSha,
    });

    const resolvedEntryBinary = entry.docspecBinary
      ? resolve(entry.docspecBinary)
      : resolve(
          process.env.DDK_VIEWER_DOCSPEC_BINARY ??
            process.env.DDK_DOCSPEC_BIN ??
            process.env.DDK_DOCSPEC_BINARY ??
            DEFAULT_DOCSPEC_BINARY,
        );
    let attachPublicOwner = false;
    if (audience === 'public') {
      if (entry.enablePublicOwner === true) {
        attachPublicOwner = true;
      } else if (entry.pairedLocalDirectory === undefined) {
        try {
          const catBytes = await readBoundedBytes(
            resolve(selectedDir, 'catalog.ddk.json'),
            Date.now() + 3000,
            undefined,
            LIMITS.fileBytes,
          );
          const catMeta = parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(catBytes));
          const vers = Array.isArray(catMeta?.versions) ? catMeta.versions : [];
          const reps = Array.isArray(catMeta?.representations) ? catMeta.representations : [];
          const nonWithheldVers = new Set(
            vers
              .filter(
                (v: any) =>
                  v &&
                  typeof v.id === 'string' &&
                  v.referenceDisclosure !== 'withheld' &&
                  v.retention === 'present',
              )
              .map((v: any) => v.id as string),
          );
          const hasDisclosedAvailable = reps.some((r: any) => {
            if (!r || r.availability !== 'available' || !nonWithheldVers.has(r.version)) {
              return false;
            }
            const loc = String(r.location ?? '');
            return (
              isHttpUrl(loc) ||
              ((loc.startsWith('file://') || isAbsolute(loc) || loc.endsWith('.parquet')) &&
                Boolean(entry.permittedRoots?.length))
            );
          });
          if (hasDisclosedAvailable) {
            attachPublicOwner = true;
          }
        } catch {}
      }
    }

    if ((audience === 'local' && (entry.permittedRoots?.length || entry.localSql)) || attachPublicOwner) {
      let owner: DocSpecCatalogOwner | undefined;
      try {
        const ownerRoots =
          entry.permittedRoots && entry.permittedRoots.length > 0
            ? entry.permittedRoots.map((r) => resolve(r))
            : [selectedDir];
        owner = await createDocSpecCatalogOwner({
          directory: selectedDir,
          lockSha256: selectedLockSha,
          docspecBinary: resolvedEntryBinary,
          ...(entry.docspecSha256 ? { docspecSha256: entry.docspecSha256 } : {}),
          ...(entry.docspecLimits ? { docspecLimits: entry.docspecLimits } : {}),
          ...(entry.maxConcurrent !== undefined ? { maxConcurrent: entry.maxConcurrent } : {}),
          ...(entry.localSql?.maxInputBytes !== undefined
            ? { verifyDigestMaxBytes: entry.localSql.maxInputBytes }
            : {}),
          ...(entry.allowInsecureRemoteHttp !== undefined
            ? { allowInsecureRemoteHttp: entry.allowInsecureRemoteHttp }
            : {}),
          permittedRoots: ownerRoots,
          ...(entry.supportedDatasetIds ? { supportedDatasetIds: entry.supportedDatasetIds } : {}),
          ...(entry.supportedRecipeIds ? { supportedRecipeIds: entry.supportedRecipeIds } : {}),
          ...(entry.description ? { description: entry.description } : {}),
          enableEvidence: entry.enableEvidence ?? true,
          ...(entry.retainReceiptsDir ? { retainReceiptsDir: entry.retainReceiptsDir } : {}),
        });
        owners.set(entry.id, owner);
      } catch (error: any) {
        if (owner) {
          await owner.close().catch(() => {});
        }
        unavailableOwners.set(
          entry.id,
          error instanceof ViewerError
            ? error
            : new ViewerError('owner_unavailable', String(error?.message ?? error), 503),
        );
      }
    }
  }

  return { registrations, owners, unavailableOwners };
}
