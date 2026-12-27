import { parquetMetadata, parquetSchema, type SchemaTree } from 'hyparquet';
import { existsSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  decodeExactBinary,
  exactObjectEntries,
  isEscapedObject,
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
  FieldPath,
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
  StructuredFilterOp,
  StructuredFilterSpec,
  StructuredSortSpec,
} from './access';
import { columnUse, disclosedDatasetColumns, disclosedDatasetFieldPaths, markExactScalar } from './read-disclosure';
import { fail, LIMITS, sha256, ViewerError, type CatalogRegistration } from './catalog-store';
import {
  BetweenTicks,
  isHttpUrl,
  isParquetDocument,
  parquetColumnKind,
  parquetListItem,
  decimalScaleOf,
  isDecimalElement,
  parseFilterComparable,
  isTextColumn,
  timestampUnit,
} from './hyparquet-shards';
import { datasetKeyIndexes, queryRemoteRows } from './key-index';
import {
  decodeArrowIpcQueryResult,
  decodeArrowIpcRows,
  encodeExactOwnerValue,
  extractAnswerRows,
  type TemporalValueGuards,
} from './arrow-ipc-exact';
import {
  isWithinRoots,
  parquetMemberInventorySha256,
  readBoundedBytes,
  readLocalParquetFooter,
  readLocalParquetFooterSha256,
  resolvePermittedFile,
  resolveVersionInputCached,
  verifyLocalParquetFooterPin,
  type LockPinRecord,
  type PinnedParquetShard,
  type ShardCacheEntry,
} from './local-shard-pinning';
import {
  DocSpecNativeWorker,
  DocSpecNativeWorkerPool,
  MAX_WORKER_STDOUT_LINE,
  WORKER_START_MS,
} from './docspec-worker-pool';

export {
  decodeArrowIpcQueryResult,
  decodeArrowIpcRows,
  encodeExactOwnerValue,
  type TemporalValueGuards,
};
export {
  parquetMemberInventorySha256,
  readBoundedBytes,
  readLocalParquetFooterSha256,
  type PinnedParquetShard,
};
export { DocSpecNativeWorker, DocSpecNativeWorkerPool, MAX_WORKER_STDOUT_LINE };

async function localParquetSchema(shard: PinnedParquetShard): Promise<SchemaTree> {
  const { bytes } = await readLocalParquetFooter(shard.path, shard.byteSize);
  return parquetSchema(parquetMetadata(bytes));
}

async function checkLocalWholeColumns(
  shards: readonly PinnedParquetShard[], paths: FieldPath[] | undefined, columns: readonly string[],
  scalarOnly = false,
): Promise<SchemaTree | undefined> {
  let first: SchemaTree | undefined;
  for (const shard of shards) {
    const schema = await localParquetSchema(shard);
    first ??= schema;
    for (const column of columns) {
      const field = schema.children.find(({ element }) => element.name === column);
      const kind = parquetColumnKind(field);
      if (paths && columnUse(paths, column, kind) !== 'whole') {
        fail('disclosure_refused', `Column ${column} requires a fully disclosed scalar or scalar array.`, 403);
      }
      if (scalarOnly && kind !== 'scalar') fail('invalid_filter', 'Filter and sort columns must be scalar.', 400);
    }
  }
  return first;
}

/** A reader takes this many rows of one group in one piece, so they cannot change places. */
const ONE_PIECE = 1024;

/** One small group of rows in one file arrives in the publisher's own order, which is kept. */
async function arrivesInOrder(shards: readonly PinnedParquetShard[]): Promise<boolean> {
  if (shards.length !== 1) return false;
  const { bytes } = await readLocalParquetFooter(shards[0]!.path, shards[0]!.byteSize);
  const { row_groups: groups, num_rows: rows } = parquetMetadata(bytes);
  return groups.length <= 1 && Number(rows) <= ONE_PIECE;
}

/** Every disclosed scalar column that all files hold, for a fixed order when a table states no key. */
async function localScalarColumns(
  shards: readonly PinnedParquetShard[],
  paths: FieldPath[] | undefined,
): Promise<string[]> {
  let names: string[] | undefined;
  for (const shard of shards) {
    const scalar = (await localParquetSchema(shard)).children.flatMap((node) => {
      const kind = parquetColumnKind(node);
      const name = node.element.name;
      return kind === 'scalar' && (!paths || columnUse(paths, name, kind) === 'whole') ? [name] : [];
    });
    names = names ? names.filter((name) => scalar.includes(name)) : scalar;
  }
  return names ?? [];
}

// Keep native scalar markers and omit opaque documents the worker emits as strings or bytes.
function normalizePublicOwnerValue(value: ExactValue, schema: SchemaTree): ExactValue | undefined {
  if (isParquetDocument(schema)) return undefined;
  if (Array.isArray(value)) {
    const item = parquetListItem(schema);
    return item ? value.map((child) => normalizePublicOwnerValue(child, item))
      .filter((child) => child !== undefined) : value;
  }
  if (!isObject(value)) return value;
  if (parquetColumnKind(schema) === 'scalar') return markExactScalar(value);

  const entries = exactObjectEntries(value).flatMap(([key, child]) => {
    const field = schema.children.find(({ element }) => element.name === key);
    const normalized = field ? normalizePublicOwnerValue(child, field) : child;
    return normalized === undefined ? [] : [[key, normalized] as [string, ExactValue]];
  });
  return isEscapedObject(value) ? { $object: entries } : Object.fromEntries(entries);
}

/** Backwards-compatible config shape for operator owner JSON files; executes natively via DocSpecNativeWorkerPool. */
export interface LocalSqlConfig {
  python?: string;
  pythonPath?: string[];
  evidenceDirectory?: string;
  maxInputBytes?: number;
  maxMembers?: number;
}

export const DEFAULT_DOCSPEC_SHA256 =
  process.env.DDK_DOCSPEC_SHA256 || '3733c0ee575e8136d06f77258740495870742da0c6f78ba69c113205f2fd1a7c';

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

export const MAX_LOCAL_SQL_INPUT_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
/** Time allowed to read a catalog's own ID and audience at startup. */
const CATALOG_IDENTITY_MS = 3000;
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
  /** Accept custom SQL in public mode. Recipes and record reads do not need it; local mode ignores it. */
  enablePublicSql?: boolean;
  allowInsecureRemoteHttp?: boolean;
  maxConcurrent?: number;
  localSql?: LocalSqlConfig;
  retainReceiptsDir?: string;
}

export const evidenceMapKey = (record: RecordRef): string =>
  `${record.uri}\0${record.sha256 ?? ''}`;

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
  const bytes = decodeExactBinary(value);
  if (bytes) return `X'${Buffer.from(bytes).toString('hex')}'`;
  fail('invalid_filter', 'Unsupported SQL literal filter value.', 400);
}

/** Typed text becomes the kind of value its column holds. The engine would compare 1200.5 with '1200.50' as text. */
function settledLiteral(value: unknown, node: SchemaTree | undefined): string {
  const type = node?.element.type;
  if (type === 'BOOLEAN' || (typeof value === 'string' && /^(INT32|INT64|FLOAT|DOUBLE)$/.test(type ?? '')))
    return String(parseFilterComparable(node, value)).toUpperCase();
  return toSqlLiteral(value);
}

const SQL_OPS = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' };
const ARROW_UNITS = { ms: 'Millisecond', us: 'Microsecond', ns: 'Nanosecond' };

function timestampAdjustedToUtc(el: NonNullable<SchemaTree['element']>): boolean {
  if (el.logical_type?.type === 'TIMESTAMP') return el.logical_type.isAdjustedToUTC;
  return el.converted_type === 'TIMESTAMP_MILLIS' || el.converted_type === 'TIMESTAMP_MICROS';
}

function sqlInClause(col: string, hasNull: boolean, renderedValues: readonly string[]): string {
  if (renderedValues.length > 0 && hasNull) return `(${col} IS NULL OR ${col} IN (${renderedValues.join(', ')}))`;
  if (renderedValues.length > 0) return `${col} IN (${renderedValues.join(', ')})`;
  if (hasNull) return `${col} IS NULL`;
  return '1 = 0';
}

function sqlNeClause(col: string, literalSql: string): string {
  return `(${col} IS NULL OR ${col} <> ${literalSql})`;
}

/**
 * Compare a date, timestamp or decimal column in its own type. The engine would read a bare decimal
 * as a float, read text without an offset as local time in the column's zone, and overflow when it
 * converts far dates.
 */
function typedSql(col: string, { op, value }: { op: Exclude<StructuredFilterOp, 'contains' | 'zip5'>; value: unknown }, node: SchemaTree | undefined) {
  const element = node?.element;
  if (!element) return undefined;
  const unit = timestampUnit(element);
  const scale = decimalScaleOf(element);
  let cast: (tick: unknown) => string;
  if (unit) {
    const tz = timestampAdjustedToUtc(element) ? 'Some("UTC")' : 'None';
    cast = (tick) => {
      if (typeof tick !== 'bigint' || tick < -9223372036854775808n || tick > 9223372036854775807n) {
        fail('invalid_parameters', `Timestamp filter value for ${element.name} exceeds Int64 bounds.`, 400);
      }
      return `arrow_cast(${tick}, 'Timestamp(${ARROW_UNITS[unit]}, ${tz})')`;
    };
  } else if (element.converted_type === 'DATE' || element.logical_type?.type === 'DATE') {
    cast = (tick) => {
      if (typeof tick !== 'bigint' || tick < -2147483648n || tick > 2147483647n) {
        fail('invalid_parameters', `Date filter value for ${element.name} exceeds Date32 bounds.`, 400);
      }
      return `arrow_cast(${tick}, 'Date32')`;
    };
  } else if (isDecimalElement(element)) {
    cast = (tick) => {
      const declaredPrecision =
        element.logical_type?.type === 'DECIMAL'
          ? element.logical_type.precision
          : (element.precision ?? 0);
      const digits = Math.max(declaredPrecision, scale, String(tick).replace('-', '').length);
      if (digits > 76 || scale < 0 || scale > 76) {
        fail('invalid_parameters', `Decimal filter value for ${element.name} exceeds Decimal256 precision.`, 400);
      }
      return `arrow_cast('${tick}e-${scale}', 'Decimal${digits > 38 ? '256(76' : '128(38'}, ${scale})')`;
    };
  } else return undefined;
  if (op === 'in') {
    const ticks = (Array.isArray(value) ? value : []).map((item) => parseFilterComparable(node, item));
    const hasNull = ticks.some((tick) => tick === null);
    const held = ticks.filter((tick) => tick !== null && !(tick instanceof BetweenTicks));
    return sqlInClause(col, hasNull, held.map(cast));
  }
  const tick = parseFilterComparable(node, value);
  if (!(tick instanceof BetweenTicks)) {
    if (tick === null) return op === 'eq' ? `${col} IS NULL` : op === 'ne' ? `${col} IS NOT NULL` : '1 = 0';
    return op === 'ne' ? sqlNeClause(col, cast(tick)) : `${col} ${SQL_OPS[op]} ${cast(tick)}`;
  }
  // No row holds a value finer than the column's unit.
  if (op === 'eq') return '1 = 0';
  if (op === 'ne') return '1 = 1';
  return `${col} ${op.startsWith('lt') ? '<=' : '>'} ${cast(tick.after)}`;
}

/**
 * Pinned `docspec owner-worker` `run_sql` only accepts a SQL string without bind parameters,
 * so structured filter/sort queries must be pre-bound via `quoteSqlIdent` and `toSqlLiteral`.
 */
function buildLocalStructuredReadSql(options: {
  tableAlias: string;
  schema?: SchemaTree;
  columns?: readonly string[];
  filters?: readonly StructuredFilterSpec[];
  sort?: readonly StructuredSortSpec[];
  tieBreakerColumns?: readonly string[];
  /** The order of an unsorted read. The engine promises none for a large table, so pages could repeat or miss a row. */
  fixedOrder?: readonly string[];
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
    if (flt.value === null && flt.op !== 'in') {
      whereClauses.push(flt.op === 'eq' ? `${col} IS NULL` : flt.op === 'ne' ? `${col} IS NOT NULL` : '1 = 0');
      continue;
    }
    const node = options.schema?.children.find(({ element }) => element.name === flt.column);
    if (flt.op === 'contains') {
      if (node && !isTextColumn(node)) fail('invalid_filter', `${flt.column} does not hold text.`, 400);
      whereClauses.push(`strpos(lower(${col}), ${toSqlLiteral(String(flt.value).toLowerCase())}) > 0`);
      continue;
    }
    if (flt.op === 'zip5') {
      whereClauses.push(`regexp_like(CAST(${col} AS VARCHAR), ${toSqlLiteral(`^${String(flt.value)}(-?[0-9]{4})?$`)})`);
      continue;
    }
    const typed = typedSql(col, { ...flt, op: flt.op }, node);
    if (typed) {
      whereClauses.push(typed);
      continue;
    }
    if (flt.op === 'in') {
      const vals = Array.isArray(flt.value) ? flt.value : [];
      const hasNull = vals.some((v) => v === null);
      const nonNull = vals.filter((v) => v !== null).map((v) => settledLiteral(v, node));
      whereClauses.push(sqlInClause(col, hasNull, nonNull));
      continue;
    }
    const literal = settledLiteral(flt.value, node);
    whereClauses.push(flt.op === 'ne' ? sqlNeClause(col, literal) : `${col} ${SQL_OPS[flt.op]} ${literal}`);
  }
  const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(' AND ')}` : '';
  const orderParts = (options.sort ?? []).map((key) =>
    `${quoteSqlIdent(key.column)} ${key.direction.toUpperCase()}`);
  // Prefer a verified whole scalar key tie-breaker for deterministic multi-shard paging (Sol 7);
  // fall back to scan position only on single-shard keyless reads.
  if (orderParts.length > 0) {
    const sortCols = new Set((options.sort ?? []).map((key) => key.column));
    for (const col of options.tieBreakerColumns ?? []) {
      if (!sortCols.has(col)) orderParts.push(`${quoteSqlIdent(col)} ASC`);
    }
    if (!options.tieBreakerColumns?.length) orderParts.push('ROW_NUMBER() OVER ()');
  } else if (!options.pointLookup) {
    orderParts.push(...(options.fixedOrder ?? []).map((col) => `${quoteSqlIdent(col)} ASC`));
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
  const lockBytes = await readBoundedBytes(lockPath, Date.now() + LIMITS.deadlineMs, undefined, LIMITS.lockBytes);
  if (sha256(lockBytes) !== config.lockSha256)
    fail('integrity_mismatch', 'The catalog.lock.json digest differs from lockSha256.', 409);

  const catalogAllowlistUris = new Set<string>();
  const lockMetadata = parseMetadata(lockBytes.toString('utf8'));
  const outputPins = lockMetadata.extensions?.['urn:ddk:catalog:output-set'] ?? [];
  for (const metaPath of [catalogPath, reportPath]) {
    const metaBytes = await readBoundedBytes(metaPath, Date.now() + LIMITS.deadlineMs, undefined, LIMITS.fileBytes).catch(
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
  const initInfo = await workerPool.init(Date.now() + WORKER_START_MS);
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
        supportsStructuredRead: !config.resolveReadShards,
        checksPhysicalPredicateColumns: !config.resolveReadShards,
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
          trace,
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

          const paths = disclosedDatasetFieldPaths(snapshot, binding.datasetId);
          return withConcurrency(async () => {
            if (config.resolveReadShards) {
              if (filters?.length || sort?.length || pointLookup)
                fail('native_scope_refused', 'This shard resolver supports source-order paging only.', 409);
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
                ...(snapshot.audience === 'local' ? { schema: page.schema } : {}),
                ...(resolved.extraDetails
                  ? Object.fromEntries(
                      Object.entries(resolved.extraDetails).filter(
                        ([key]) => snapshot.audience === 'local' || key !== 'schema',
                      ),
                    )
                  : {}),
              }) as ExactObject;
              let rows = page.rows as ExactObject[];
              if (paths && rows.length && resolved.shards[0]) {
                const schema = await localParquetSchema(resolved.shards[0]);
                rows = rows.map((row) => normalizePublicOwnerValue(row, schema) as ExactObject);
              }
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
              const remoteOut = await queryRemoteRows({
                keyIndexes: datasetKeyIndexes(snapshot.catalog, binding.datasetId),
                shards: resolved.remoteShards,
                columns,
                disclosedColumns: disclosedCols && [...disclosedCols],
                allowedPaths: paths,
                filters,
                sort,
                limit,
                offset,
                pointLookup,
                timeoutMs: deadline - Date.now(),
                signal,
                ...(trace ? { trace } : {}),
                allowInsecureHttp: config.allowInsecureRemoteHttp,
              });
              return {
                rows: remoteOut.rows,
                rowPositions: remoteOut.rows.map((_, idx) => offset + idx),
                rowOrder: sort?.length ? ('query-result' as const) : ('source-row' as const),
                ...(remoteOut.outcome === 'more' ||
                remoteOut.outcome === 'complete' ||
                remoteOut.outcome === 'exhausted_empty'
                  ? {
                      hasMore: remoteOut.hasMore,
                      ...(remoteOut.total === undefined ? {} : { total: remoteOut.total }),
                    }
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
              const disclosed = disclosedDatasetColumns(snapshot, binding.datasetId);
              const disclosedCols = disclosed && [...disclosed];
              const predicateColumns = [...new Set([...(filters ?? []), ...(sort ?? [])].map(({ column }) => column))];
              const schema = predicateColumns.length
                ? await checkLocalWholeColumns(resolved.shards, paths, predicateColumns, true) : undefined;
              let tieBreakerColumns: string[] = [];
              if (ds && !pointLookup) {
                const candidateKeys = (snapshot.catalog.identities ?? [])
                  .filter((id) => id.dataset === ds.id && id.kind === 'key')
                  .map((id) =>
                    id.fields.every((part) => !part.virtual && part.path.length === 1 && 'field' in part.path[0])
                      ? id.fields.map((part) => (part.path[0] as { field: string }).field)
                      : [],
                  )
                  .find((cols) => cols.length > 0 && (!disclosedCols || cols.every((c) => disclosedCols.includes(c))));
                if (candidateKeys?.length) {
                  try {
                    await checkLocalWholeColumns(resolved.shards, paths, candidateKeys, true);
                    tieBreakerColumns = candidateKeys;
                  } catch {
                    tieBreakerColumns = [];
                  }
                }
                if (sort?.length && resolved.shards.length > 1 && tieBreakerColumns.length === 0) {
                  fail(
                    'invalid_request',
                    'Multi-shard sorted reads require a disclosed scalar key tie-breaker for stable paging.',
                    400,
                  );
                }
              }
              /* Rows alike in every scalar column can still change places, and those look the same. */
              const fixedOrder = sort?.length || pointLookup || (await arrivesInOrder(resolved.shards)) ? []
                : tieBreakerColumns.length ? tieBreakerColumns : await localScalarColumns(resolved.shards, paths);
              const { sql, fetchLimit } = buildLocalStructuredReadSql({
                tableAlias,
                schema,
                columns: columns ?? disclosedCols,
                filters,
                sort,
                tieBreakerColumns,
                fixedOrder,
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
              let { rows: decodedRows } = extractAnswerRows(sqlResp);
              if (paths && decodedRows.length && resolved.shards[0]) {
                const sourceSchema = schema ?? await localParquetSchema(resolved.shards[0]);
                decodedRows = decodedRows.map((row) => normalizePublicOwnerValue(row, sourceSchema) as ExactObject);
              }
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
                rowOrder: 'query-result' as const,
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
              ...(snapshot.audience === 'local' ? { schema: page.schema } : {}),
            }) as ExactObject;

            let rows = page.rows as ExactObject[];
            if (paths && rows.length && resolved.shards[0]) {
              const schema = await localParquetSchema(resolved.shards[0]);
              rows = rows.map((row) => normalizePublicOwnerValue(row, schema) as ExactObject);
            }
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
              const paths = disclosedDatasetFieldPaths(snapshot, binding.datasetId);
              const disclosed = disclosedDatasetColumns(snapshot, binding.datasetId, true);
              const cols = columnsByBinding?.[name] ?? (disclosed && [...disclosed]);
              if (cols !== undefined && cols.length === 0) {
                fail('disclosure_refused', `Dataset ${name} has no disclosed columns for SQL.`, 403);
              }
              if (paths && cols) await checkLocalWholeColumns(resolved.shards, paths, cols);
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
    if (entry.enablePublicSql !== undefined && typeof entry.enablePublicSql !== 'boolean')
      fail('invalid_registration', 'enablePublicSql must be true or false.');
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
        Date.now() + CATALOG_IDENTITY_MS,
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
            Date.now() + CATALOG_IDENTITY_MS,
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
          ...(audience === 'public' ? { enableSql: entry.enablePublicSql === true } : {}),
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
