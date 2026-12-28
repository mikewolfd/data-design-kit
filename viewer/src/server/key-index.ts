import { isExactNumber, isObject } from '../domain/exact';
import type { Catalog } from '../domain/types';
import {
  newReadTelemetry,
  openShard,
  queryRemoteParquetShards,
  shardSession,
  unfinishedRead,
  type CachedParquetFooter,
  type RangeReaderSession,
  type RemoteFilterSpec,
  type RemoteParquetShardInput,
  type RemoteReadOptions,
  type RemoteReadOutput,
  type RemoteReadTelemetry,
} from './hyparquet-shards';
import type { ObjectByteStorePort } from './ports';
import { positionSource, readRowsAt } from './parquet-positions';
import { isHttpErrorLike, ViewerError } from './shared';

// A catalog release can name key indexes for its datasets. Each is a Parquet file of a dataset's key
// columns and the 0-based position of every row across the dataset's files, sorted by key, then by
// position (`ddk.key_index.v1`).
export const KEY_INDEX_EXT = 'urn:ddk:catalog:key-indexes';
const FOOTER_KEY = 'ddk.key_index.v1';
const ROW_POSITION = '__row_pos';
const SHA256_HEX = /^[a-f0-9]{64}$/;
const UNSEALED_LARGE_INDEX_ERROR = 'ddk.key_index.v1 index over 64 KiB requires footerSha256';
// Finding a key costs a footer and a few pages.
const LOOKUP_BUDGET = { maxRequests: 64, maxBytesFetched: 16 * 1024 * 1024 };
// Shares of the read's own time limit, which a scan alone still gets in full. Finding the key and
// filling a page each stop early enough that the index and then a scan end within the last share.
const FIND_TIME = 1 / 3;
const PAGE_TIME = 1 / 3;
const INDEX_TIME = 1 / 2;
const TOTAL_TIME = 1;
// Candidates that still need sorting or filtering are held in memory at once.
const MAX_CANDIDATES = 10_000;
// Positions that the index answers in full only need sorting, and take little room. The largest ZIP Codes hold tens of
// thousands of campaign payments.
const MAX_SORTED = 200_000;
// The filters that a sorted column answers together: a range, and which of the codes in it are ZIP Codes.
const WITHIN_RANGE = new Set(['gt', 'gte', 'lt', 'lte', 'zip5']);

// Each index and reason is logged once while this process remembers it.
const MAX_LOGGED = 100;
const logged = new Set<string>();

/** Warn that an index was passed over. Never log the key: filters can hold personal identifiers. */
function warnOnce({ url, dataset, columns }: KeyIndex, reason: string | undefined) {
  const entry = `${url} ${reason}`;
  if (logged.has(entry)) return;
  if (logged.size >= MAX_LOGGED) logged.delete(logged.values().next().value!);
  logged.add(entry);
  console.warn('DDK key index not used, scanning', { dataset, columns, reason });
}

/** Scanning is the normal choice for such a key, not a fault of the index. */
class TooManyCandidates extends Error {}

/** The key index opened and verified, but a deep offset exhausted its lookup budget or time. */
class DeepOffsetExhausted extends Error {}

function isLookupBudgetOrTimeout(
  found: RemoteReadOutput,
  timing: { localTimedOut: boolean; callerAborted: boolean },
): boolean {
  if (timing.callerAborted) return false;
  if (found.errorCode === 'remote_budget') return true;
  if (found.errorCode === 'read_interrupted') {
    if (timing.localTimedOut) return true;
    const reason = found.reason ?? '';
    return /exceeded deadline|HTTP Range timed out/i.test(reason);
  }
  return false;
}

function mergeTelemetry(a: RemoteReadTelemetry, b: RemoteReadTelemetry): RemoteReadTelemetry {
  return {
    ...a,
    rangeRequests: a.rangeRequests + b.rangeRequests,
    bytesFetched: a.bytesFetched + b.bytesFetched,
    fileBytes: a.fileBytes + b.fileBytes,
    rowGroupsTotal: a.rowGroupsTotal + b.rowGroupsTotal,
    rowGroupsScanned: a.rowGroupsScanned + b.rowGroupsScanned,
    rowGroupsPruned: a.rowGroupsPruned + b.rowGroupsPruned,
    pagesScanned: a.pagesScanned + b.pagesScanned,
    pagesPruned: a.pagesPruned + b.pagesPruned,
    shardsRead: a.shardsRead + b.shardsRead,
  };
}

export interface KeyIndex {
  dataset: string;
  columns: string[];
  url: string;
  sha256: string;
  byteSize: number;
  rows: number;
  footerSha256?: string;
  etag?: string;
}

const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;

/** Key indexes the catalog release names for a dataset. Malformed entries are ignored. */
export function datasetKeyIndexes(
  { datasets, extensions }: Catalog,
  datasetId: string,
): KeyIndex[] {
  const alias = datasets.find(({ id }) => id === datasetId)?.alias;
  const extension = extensions?.[KEY_INDEX_EXT];
  if (!isObject(extension) || extension.schemaVersion !== 1 || !Array.isArray(extension.indexes))
    return [];
  return extension.indexes.filter(
    (entry): entry is KeyIndex =>
      isObject(entry) &&
      entry.dataset === alias &&
      typeof entry.url === 'string' &&
      typeof entry.sha256 === 'string' &&
      SHA256_HEX.test(entry.sha256) &&
      isCount(entry.byteSize) &&
      isCount(entry.rows) &&
      (entry.footerSha256 === undefined ||
        (typeof entry.footerSha256 === 'string' && SHA256_HEX.test(entry.footerSha256))) &&
      (entry.etag === undefined ||
        (typeof entry.etag === 'string' &&
          entry.etag === entry.etag.trim() &&
          entry.etag.length > 0 &&
          !/^[wW]\//.test(entry.etag))) &&
      Array.isArray(entry.columns) &&
      entry.columns.length > 0 &&
      entry.columns.length <= 8 &&
      new Set(entry.columns).size === entry.columns.length &&
      entry.columns.every((column) => typeof column === 'string' && column !== ROW_POSITION),
  );
}

interface Choice {
  index: KeyIndex;
  /** The equality filters on the index's leading columns, then a range on the column after them. */
  answered: RemoteFilterSpec[];
}

/** The filters on a column that has a lower and an upper bound, so they cover one stretch of a sorted file. */
function boundedRange(filters: RemoteReadOptions['filters'], column: string): RemoteFilterSpec[] {
  const range = (filters ?? []).filter(
    (f) => f.column === column && WITHIN_RANGE.has(f.op) && f.value != null,
  );
  const bounded = (['g', 'l'] as const).every((end) => range.some(({ op }) => op.startsWith(end)));
  return bounded ? range : [];
}

/** Pick the index whose leading columns match the most equality filters, then the one that also narrows a range. */
function chooseIndex(
  indexes: readonly KeyIndex[],
  options: Pick<RemoteReadOptions, 'filters' | 'sort' | 'shards' | 'liveFile'>,
) {
  if (options.sort?.length || options.liveFile) return undefined;
  if (
    !options.shards.every(
      (shard) =>
        !shard.liveExternal &&
        SHA256_HEX.test(shard.sha256 ?? '') &&
        isCount(shard.byteSize) &&
        Number.isSafeInteger(shard.rowCount) &&
        shard.rowCount! >= 0,
    )
  )
    return undefined;
  let best: (Choice & { equal: number }) | undefined;
  for (const index of indexes) {
    const answered: RemoteFilterSpec[] = [];
    let equal = 0;
    for (const column of index.columns) {
      const filter = options.filters?.find(
        (f) => f.column === column && f.op === 'eq' && f.value != null,
      );
      if (!filter) {
        answered.push(...boundedRange(options.filters, column));
        break;
      }
      answered.push(filter);
      equal += 1;
    }
    const gain = equal - (best?.equal ?? 0) || answered.length - (best?.answered.length ?? 0);
    if (gain > 0 || (gain === 0 && best && index.columns.length < best.index.columns.length))
      best = { index, answered, equal };
  }
  return best;
}

function parseFooterFacts(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** The footer records which exact files its positions count. Any difference makes them meaningless. */
function coversFiles(
  { metadata }: CachedParquetFooter,
  index: KeyIndex,
  shards: readonly RemoteParquetShardInput[],
): boolean {
  const columns = metadata.schema.slice(1).map(({ name }) => name);
  const shardRows = shards.reduce((n, shard) => n + shard.rowCount!, 0);
  const metaRows = Number(metadata.num_rows);
  const ddkEntries = (metadata.key_value_metadata ?? []).filter(({ key }) => key === FOOTER_KEY);
  if (ddkEntries.length !== 1 || typeof ddkEntries[0]!.value !== 'string') return false;
  const facts = parseFooterFacts(ddkEntries[0]!.value);
  return (
    isObject(facts) &&
    facts.version === 1 &&
    Array.isArray(facts.members) &&
    JSON.stringify(columns) === JSON.stringify([...index.columns, ROW_POSITION]) &&
    JSON.stringify(facts.columns) === JSON.stringify(index.columns) &&
    [index.rows, facts.rows, metaRows].every((count) => count === shardRows) &&
    facts.members.length === shards.length &&
    facts.members.every(
      (member, i) =>
        isObject(member) &&
        member.sha256 === shards[i]!.sha256 &&
        member.rows === shards[i]!.rowCount &&
        member.byteSize === shards[i]!.byteSize,
    )
  );
}

async function openIndexShard(
  index: KeyIndex,
  options: RemoteReadOptions,
  telemetry: RemoteReadTelemetry,
): Promise<{
  shard: RemoteParquetShardInput;
  session: RangeReaderSession;
  opened: { footer: CachedParquetFooter; tailBuf?: Uint8Array };
  objectStore?: ObjectByteStorePort;
}> {
  const baseShard: RemoteParquetShardInput = {
    url: index.url,
    byteSize: index.byteSize,
    sha256: index.sha256,
    strongEtag: true,
    ...(index.footerSha256 ? { footerSha256: index.footerSha256 } : {}),
    ...(index.etag ? { etag: index.etag } : {}),
  };
  const objectKey = options.objectStore?.objectKeyForUrl?.(index.url);
  const candidates: Array<{ shard: RemoteParquetShardInput; objectStore?: ObjectByteStorePort }> =
    objectKey
      ? [
          { shard: { ...baseShard, objectKey }, objectStore: options.objectStore },
          { shard: baseShard },
        ]
      : [{ shard: baseShard }];

  let lastError: unknown;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const session = shardSession(
      candidate.shard,
      { ...options, objectStore: candidate.objectStore },
      LOOKUP_BUDGET.maxRequests,
      LOOKUP_BUDGET.maxBytesFetched,
      'index',
    );
    try {
      const opened = await openShard(session, candidate.shard, telemetry);
      return { ...candidate, session, opened };
    } catch (error) {
      telemetry.rangeRequests += session.rangeRequests;
      telemetry.bytesFetched += session.bytesFetched;
      lastError = error;
      const missingInStore =
        candidate.objectStore !== undefined &&
        isHttpErrorLike(error) &&
        (error.code === 'object_missing' || error.code === 'r2_unconfigured');
      if (missingInStore && i + 1 < candidates.length) continue;
      throw error;
    }
  }
  throw lastError;
}

/** Find the candidate rows for one page. Throws when the index cannot be trusted or used. */
async function locate(
  { index, answered }: Choice,
  options: RemoteReadOptions,
  telemetry = newReadTelemetry(),
  timing: { localTimeout?: AbortSignal; callerSignal?: AbortSignal } = {},
) {
  if (index.byteSize > 65536 && !index.footerSha256) {
    throw new Error(UNSEALED_LARGE_INDEX_ERROR);
  }
  const { shard, session, opened, objectStore } = await openIndexShard(index, options, telemetry);
  if (!coversFiles(opened.footer, index, options.shards)) {
    telemetry.rangeRequests += session.rangeRequests;
    telemetry.bytesFetched += session.bytesFetched;
    throw new Error('the index was built for other files');
  }
  session.promoteIndexRanges?.();

  const offset = options.offset ?? 0;
  const complete = answered.length === options.filters!.length;
  // Equal full keys are sorted by position, so one page can be read alone. Other candidates
  // are in key order or still need filtering, so take them all.
  const inOrder =
    complete && answered.length === index.columns.length && answered.every(({ op }) => op === 'eq');
  const most = complete ? MAX_SORTED : MAX_CANDIDATES;
  // The single preopened index session owns every lookup request. Count even
  // rejected If-Match reads when a change of version forces a scan.
  let found: RemoteReadOutput;
  try {
    found = await queryRemoteParquetShards({
      shards: [shard],
      objectStore,
      preopened: { session, opened },
      columns: [ROW_POSITION],
      filters: answered,
      offset: inOrder ? offset : 0,
      limit: inOrder ? options.limit : most,
      deadline: options.deadline,
      signal: options.signal,
      allowInsecureHttp: options.allowInsecureHttp,
      ...LOOKUP_BUDGET,
    });
  } finally {
    telemetry.rangeRequests += session.rangeRequests;
    telemetry.bytesFetched += session.bytesFetched;
  }
  if (found.reason) {
    const callerAborted = Boolean(timing.callerSignal?.aborted);
    const localTimedOut =
      !callerAborted && Boolean(timing.localTimeout?.aborted || Date.now() >= options.deadline);
    if (inOrder && offset > 0 && isLookupBudgetOrTimeout(found, { localTimedOut, callerAborted })) {
      throw new DeepOffsetExhausted(
        `Deep offset (${offset}) exceeded the key-index lookup budget or time limit: ${found.reason}`,
      );
    }
    throw new Error(found.reason);
  }
  if (!inOrder && found.hasMore) throw new TooManyCandidates(`the key matches over ${most} rows`);

  let positions = found.rows.map((row) => {
    const pos = row[ROW_POSITION];
    return typeof pos === 'number' ? pos : isExactNumber(pos) ? Number(pos.$number) : Number.NaN;
  });
  if (!inOrder) positions.sort((a, b) => a - b);
  if (
    positions.some(
      (at, i) =>
        !Number.isSafeInteger(at) ||
        at < 0 ||
        at >= index.rows ||
        (i > 0 && at <= positions[i - 1]!),
    )
  )
    throw new Error('the index holds invalid row positions');
  if (complete && !inOrder) positions = positions.slice(offset, offset + options.limit);
  return {
    positions,
    matched: complete ? found.totalMatched : undefined,
    ...(complete && found.total !== undefined ? { total: found.total } : {}),
    keySchema: opened.footer.metadata.schema,
  };
}

type RemoteRowsOptions = Omit<RemoteReadOptions, 'deadline'> & {
  timeoutMs: number;
  keyIndexes: readonly KeyIndex[];
};

/**
 * Read one page of a dataset's rows. Equality filters on the leading columns of a published key
 * index, and a range with two ends on the next one, go straight to the matching rows. Everything
 * else, and any index that is missing, stale or wrong, scans as if there were no index.
 */
export async function queryRemoteRows(options: RemoteRowsOptions): Promise<RemoteReadOutput> {
  const started = Date.now();
  const timeoutMs = Math.max(1, options.timeoutMs);
  /** Run until a share of the time limit has passed since the request began. */
  const until = (share: number): RemoteReadOptions => {
    const deadline = started + timeoutMs * share;
    const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - Date.now())));
    return {
      ...options,
      // A point lookup reads two rows at most, to tell one match from several.
      ...(options.pointLookup ? { offset: 0, limit: 2 } : {}),
      deadline,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    };
  };
  const scan = async () => {
    const used = (Date.now() - started) / timeoutMs;
    const out = await queryRemoteParquetShards(until(Math.min(used + 1, TOTAL_TIME)));
    out.telemetry.accessPath = 'scan';
    return out;
  };
  const choice = chooseIndex(options.keyIndexes, options);
  // An index answers in file order, and so must a scan that takes over between its pages.
  if (choice) options = { ...options, findFirst: false };
  if (!choice) return scan();

  const canceled = () => options.signal?.aborted;
  const lookup = newReadTelemetry();
  const reading = newReadTelemetry();
  let notUsed: string | undefined;
  let expected = false;
  let deepOffsetError: DeepOffsetExhausted | undefined;
  let out: RemoteReadOutput | undefined;
  if (choice.index.byteSize > 65536 && !choice.index.footerSha256) {
    notUsed = UNSEALED_LARGE_INDEX_ERROR;
  } else {
    const readingOptions = until(INDEX_TIME);
    const findDeadline = started + timeoutMs * FIND_TIME;
    const findTimeout = AbortSignal.timeout(Math.max(1, Math.ceil(findDeadline - Date.now())));
    const findOptions: RemoteReadOptions = {
      ...options,
      ...(options.pointLookup ? { offset: 0, limit: 2 } : {}),
      deadline: findDeadline,
      signal: options.signal ? AbortSignal.any([options.signal, findTimeout]) : findTimeout,
    };
    const source = positionSource(readingOptions, reading);
    const located = await locate(choice, findOptions, lookup, {
      localTimeout: findTimeout,
      callerSignal: options.signal,
    }).catch((error) => {
      source.stop();
      if (error instanceof DeepOffsetExhausted) deepOffsetError = error;
      expected = error instanceof TooManyCandidates || error instanceof DeepOffsetExhausted;
      notUsed = isHttpErrorLike(error)
        ? error.code
        : error instanceof Error
          ? error.message
          : String(error);
    });
    if (located) {
      out = await readRowsAt(
        {
          ...readingOptions,
          ...located,
          answered: choice.answered,
          pageUntil: started + timeoutMs * PAGE_TIME,
        },
        reading,
        source,
      );
      if (!out) notUsed = 'the index does not match the data';
      else if (!canceled() && (out.outcome === 'incomplete' || out.outcome === 'interrupted'))
        notUsed = out.reason;
    }
  }
  if (!out || notUsed) {
    if (canceled()) {
      return unfinishedRead(
        new ViewerError('read_interrupted', 'Remote read aborted by caller.', 408),
        [...(options.columns ?? options.disclosedColumns ?? [])],
        mergeTelemetry(lookup, reading),
      );
    }
    if (deepOffsetError) {
      return unfinishedRead(
        new ViewerError('deep_offset_unsupported', deepOffsetError.message, 400),
        [...(options.columns ?? options.disclosedColumns ?? [])],
        {
          ...mergeTelemetry(lookup, reading),
          accessPath: 'key-index',
          keyIndex: {
            columns: choice.index.columns,
            rangeRequests: lookup.rangeRequests,
            bytesFetched: lookup.bytesFetched,
            notUsed: deepOffsetError.message,
          },
        },
      );
    }
    if (!expected) warnOnce(choice.index, notUsed);
    out = await scan();
  }
  for (const { rangeRequests, bytesFetched } of notUsed ? [lookup, reading] : [lookup]) {
    out.telemetry.rangeRequests += rangeRequests;
    out.telemetry.bytesFetched += bytesFetched;
  }
  if (!notUsed) out.telemetry.accessPath = 'key-index';
  out.telemetry.keyIndex = {
    columns: choice.index.columns,
    rangeRequests: lookup.rangeRequests,
    bytesFetched: lookup.bytesFetched,
    ...(notUsed ? { notUsed } : {}),
  };
  return out;
}
