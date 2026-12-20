import { isObject } from '../domain/exact';
import type { Catalog } from '../domain/types';
import {
  newReadTelemetry,
  openShard,
  queryRemoteParquetShards,
  shardSession,
  type CachedParquetFooter,
  type RemoteFilterSpec,
  type RemoteParquetShardInput,
  type RemoteReadOptions,
  type RemoteReadOutput,
} from './hyparquet-shards';
import { readRowsAt } from './parquet-positions';
import { isHttpErrorLike } from './shared';

// A catalog release can name key indexes for its datasets. Each is a Parquet file of a dataset's key
// columns and the 0-based position of every row across the dataset's files, sorted by key, then by
// position. spicy-regs builds them (src/spicy_regs/key_index.py, format v1).
export const KEY_INDEX_EXT = 'urn:ddk:catalog:key-indexes';
const FOOTER_KEY = 'spicy_regs.key_index.v1';
const ROW_POSITION = '__row_pos';
const SHA256_HEX = /^[a-f0-9]{64}$/;
// Finding a key costs a footer and a few pages.
const LOOKUP_BUDGET = { maxRequests: 64, maxBytesFetched: 16 * 1024 * 1024 };
// Shares of the read's own time limit, which a scan alone still gets in full. Finding the key and
// filling a page each stop early enough that the index and then a scan end within the last share.
const FIND_TIME = 1 / 3;
const PAGE_TIME = 1 / 3;
const INDEX_TIME = 1 / 2;
const TOTAL_TIME = 4 / 3;
// Candidates that still need sorting or filtering are held in memory at once.
const MAX_CANDIDATES = 10_000;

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

export interface KeyIndex {
  dataset: string;
  columns: string[];
  url: string;
  byteSize: number;
  rows: number;
}

const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;

/** Key indexes the catalog release names for a dataset. Malformed entries are ignored. */
export function datasetKeyIndexes({ datasets, extensions }: Catalog, datasetId: string): KeyIndex[] {
  const alias = datasets.find(({ id }) => id === datasetId)?.alias;
  const extension = extensions?.[KEY_INDEX_EXT];
  if (!isObject(extension) || extension.schemaVersion !== 1 || !Array.isArray(extension.indexes)) return [];
  return extension.indexes.filter((entry): entry is KeyIndex =>
    isObject(entry) && entry.dataset === alias && typeof entry.url === 'string' &&
    isCount(entry.byteSize) && isCount(entry.rows) &&
    Array.isArray(entry.columns) && entry.columns.length > 0 && entry.columns.length <= 8 &&
    entry.columns.every((column) => typeof column === 'string' && column !== ROW_POSITION));
}

interface Choice {
  index: KeyIndex;
  /** The equality filters on the index's leading columns. */
  answered: RemoteFilterSpec[];
}

/** Pick the index whose leading columns match the most equality filters. */
function chooseIndex(indexes: readonly KeyIndex[], options: Pick<RemoteReadOptions, 'filters' | 'sort' | 'shards' | 'liveFile'>) {
  if (options.sort?.length || options.liveFile) return undefined;
  if (!options.shards.every((shard) => !shard.liveExternal && SHA256_HEX.test(shard.sha256 ?? '') &&
      isCount(shard.byteSize) && Number.isSafeInteger(shard.rowCount))) return undefined;
  let best: Choice | undefined;
  for (const index of indexes) {
    const answered: RemoteFilterSpec[] = [];
    for (const column of index.columns) {
      const filter = options.filters?.find((f) => f.column === column && f.op === 'eq' && f.value != null);
      if (!filter) break;
      answered.push(filter);
    }
    const gain = answered.length - (best?.answered.length ?? 0);
    if (gain > 0 || (gain === 0 && best && index.columns.length < best.index.columns.length)) best = { index, answered };
  }
  return best;
}

/** The footer records which exact files its positions count. Any difference makes them meaningless. */
function coversFiles({ metadata }: CachedParquetFooter, index: KeyIndex, shards: readonly RemoteParquetShardInput[]) {
  const columns = metadata.schema.slice(1).map(({ name }) => name);
  const facts = JSON.parse(metadata.key_value_metadata?.find(({ key }) => key === FOOTER_KEY)?.value ?? 'null');
  const rows = shards.reduce((n, shard) => n + shard.rowCount!, 0);
  return isObject(facts) && facts.version === 1 && Array.isArray(facts.members) &&
    JSON.stringify(columns) === JSON.stringify([...index.columns, ROW_POSITION]) &&
    JSON.stringify(facts.identity) === JSON.stringify(index.columns) &&
    [index.rows, facts.rows, Number(metadata.num_rows)].every((count) => count === rows) &&
    facts.members.length === shards.length &&
    facts.members.every((member, i) => isObject(member) && member.sha256 === `sha256:${shards[i]!.sha256}` &&
      member.rows === shards[i]!.rowCount && member.byteSize === shards[i]!.byteSize);
}

/** Find the candidate rows for one page. Throws when the index cannot be trusted or used. */
async function locate({ index, answered }: Choice, options: RemoteReadOptions, telemetry = newReadTelemetry()) {
  const shard = { url: index.url, byteSize: index.byteSize, strongEtag: true };
  const session = shardSession(shard, options, LOOKUP_BUDGET.maxRequests, LOOKUP_BUDGET.maxBytesFetched);
  let footer: CachedParquetFooter;
  try {
    ({ footer } = await openShard(session, shard, telemetry));
  } finally {
    telemetry.rangeRequests += session.rangeRequests;
    telemetry.bytesFetched += session.bytesFetched;
  }
  if (!coversFiles(footer, index, options.shards)) throw new Error('the index was built for other files');

  const offset = options.offset ?? 0;
  const complete = answered.length === options.filters!.length;
  // Equal full keys are sorted by position, so one page can be read alone. Other candidates
  // are in key order or still need filtering, so take them all.
  const inOrder = complete && answered.length === index.columns.length;
  const found = await queryRemoteParquetShards({
    shards: [shard],
    columns: [ROW_POSITION],
    filters: answered,
    offset: inOrder ? offset : 0,
    limit: inOrder ? options.limit : MAX_CANDIDATES,
    deadline: options.deadline,
    signal: options.signal,
    allowInsecureHttp: options.allowInsecureHttp,
    ...LOOKUP_BUDGET,
  });
  telemetry.rangeRequests += found.telemetry.rangeRequests;
  telemetry.bytesFetched += found.telemetry.bytesFetched;
  if (found.reason) throw new Error(found.reason);
  if (!inOrder && found.hasMore) throw new TooManyCandidates(`the key matches over ${MAX_CANDIDATES} rows`);

  let positions = found.rows.map((row) => Number((row[ROW_POSITION] as { $number: string }).$number));
  if (!inOrder) positions.sort((a, b) => a - b);
  if (positions.some((at, i) => !Number.isSafeInteger(at) || at < 0 || at >= index.rows || (i > 0 && at <= positions[i - 1]!)))
    throw new Error('the index holds invalid row positions');
  if (complete && !inOrder) positions = positions.slice(offset, offset + options.limit);
  return {
    positions,
    matched: complete ? found.totalMatched : undefined,
    keySchema: footer.metadata.schema,
  };
}

type RemoteRowsOptions = Omit<RemoteReadOptions, 'deadline'> & {
  timeoutMs: number;
  keyIndexes: readonly KeyIndex[];
};

/**
 * Read one page of a dataset's rows. Equality filters on the leading columns of a published key
 * index go straight to the matching rows. Everything else, and any index that is missing, stale or
 * wrong, scans as if there were no index.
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
  if (!choice) return scan();

  const canceled = () => options.signal?.aborted;
  const lookup = newReadTelemetry();
  const reading = newReadTelemetry();
  let notUsed: string | undefined;
  let expected = false;
  let out: RemoteReadOutput | undefined;
  const located = await locate(choice, until(FIND_TIME), lookup).catch((error) => {
    expected = error instanceof TooManyCandidates;
    notUsed = isHttpErrorLike(error) ? error.code : error instanceof Error ? error.message : String(error);
  });
  if (located) {
    out = await readRowsAt({
      ...until(INDEX_TIME), ...located, answered: choice.answered, pageUntil: started + timeoutMs * PAGE_TIME,
    }, reading);
    if (!out) notUsed = 'the index does not match the data';
    else if (!canceled() && (out.outcome === 'incomplete' || out.outcome === 'interrupted')) notUsed = out.reason;
  }
  if (!out || notUsed) {
    if (!expected && !canceled()) warnOnce(choice.index, notUsed);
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
