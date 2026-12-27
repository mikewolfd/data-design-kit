import { Buffer } from 'node:buffer';
import type { FileMetaData, SchemaElement, SchemaTree } from 'hyparquet';
import { readOffsetIndex } from 'hyparquet/src/indexes.js';
import type { ColumnChunk, PageLocation } from 'hyparquet/src/types.js';
import type { ExactObject } from '../domain/types';
import {
  ambiguousRead,
  checkRequestedColumns,
  EXACT_PARQUET_PARSERS,
  mergeByteSpans,
  newReadTelemetry,
  openShard,
  prefetchRowGroupSpans,
  readBudget,
  readWindowRange,
  rowGroupMatchesStats,
  scalarMatchesFilter,
  SharedReadBudget,
  shardColumns,
  shardSession,
  toExactAndComparable,
  unfinishedRead,
  type ByteSpan,
  type CachedParquetFooter,
  type RangeReaderSession,
  type RemoteFilterSpec,
  type RemoteReadOptions,
  type RemoteReadOutput,
  type RemoteReadTelemetry,
} from './hyparquet-shards';
import { INITIAL_HEADER_PROBE, ParquetWindowBudget, reader, readParquetWindow, singlePageRange, walkPages } from './parquet-window';
import { LIMITS, fail } from './shared';

// A Worker has 128 MB for every request it is serving. Plan up to this many row groups together,
// since finding pages needs little memory. Then hold the pages of few groups at once. One group is
// split only past the larger limit, because its rows share pages that would be fetched again.
const PLAN_GROUPS = 6;
const WAVE_BYTES = 4 * 1024 * 1024;
const GROUP_BYTES = 12 * 1024 * 1024;
const PARALLEL_FETCHES = 6;
// Parsed footers take several times their size. Open files one at a time once footers are this large.
const LARGE_FOOTER_BYTES = 512 * 1024;
// Without an offset index, finding a page means walking the headers before it, one request each.
// That pays off for large chunks of large pages. Fetch other chunks whole.
const WALK_CHUNK_BYTES = 1024 * 1024;
const WALK_PAGE_BYTES = 64 * 1024;
const WHOLE_CHUNK_BYTES = 8 * 1024 * 1024;

export interface RowsAtOptions extends RemoteReadOptions {
  /** Candidate rows in ascending order, counted across the pinned files in catalog order. */
  positions: readonly number[];
  /** Filters the positions already answer. A row that fails one proves the positions wrong. */
  answered: readonly RemoteFilterSpec[];
  /** Set when every candidate matches: `positions` is the page, and this many rows match through it. */
  matched?: number;
  /** How many rows match in all, when the index counted every one. */
  total?: number;
  /** Schema of the index the positions came from. */
  keySchema: readonly SchemaElement[];
  /** Once any row is ready, return the page at this time rather than start on more rows. */
  pageUntil: number;
}

interface OpenFile {
  session: RangeReaderSession;
  tail?: Uint8Array;
  footer: CachedParquetFooter;
  columns: ReturnType<typeof shardColumns>;
  groupStarts: number[];
}

interface GroupRows {
  file: OpenFile;
  group: FileMetaData['row_groups'][number];
  /** Ascending row numbers within the row group. */
  rows: number[];
}

class WrongPositions extends Error {}

const startsOf = (counts: readonly number[]) => {
  let next = 0;
  return counts.map((count) => (next += count) - count);
};
const containing = (starts: readonly number[], row: number) => starts.findLastIndex((start) => start <= row);

function dropRows(groups: readonly GroupRows[], count: number): GroupRows[] {
  return groups.flatMap((item) => {
    const rows = item.rows.slice(count);
    count = Math.max(0, count - item.rows.length);
    return rows.length ? [{ ...item, rows }] : [];
  });
}

async function eachInParallel<T>(
  items: readonly T[],
  run: (item: T) => Promise<unknown>,
  onError?: () => void,
) {
  let next = 0;
  try {
    await Promise.all(Array.from({ length: PARALLEL_FETCHES }, async () => {
      try {
        while (next < items.length) await run(items[next++]!);
      } catch (error) {
        next = items.length;
        throw error;
      }
    }));
  } catch (error) {
    onError?.();
    throw error;
  }
}

/** A key column's full Parquet type. Equal numbers in different units are different values. */
const keyType = ({ type, type_length, converted_type, logical_type, scale }: Partial<SchemaElement> = {}) =>
  JSON.stringify([type, type_length, converted_type, logical_type, scale]);

/** Where a column chunk's bytes are and how to find the pages of a few rows in it. */
export function chunkLayout(column: ColumnChunk, schemaNode?: SchemaTree) {
  const meta = column.meta_data!;
  const data = Number(meta.data_page_offset);
  const start = Number(meta.dictionary_page_offset || meta.data_page_offset);
  const end = start + Number(meta.total_compressed_size);
  let pages = 0;
  let dictionaryPages = 0;
  for (const { page_type, encoding, count } of meta.encoding_stats ?? []) {
    if (page_type === 'DICTIONARY_PAGE') continue;
    pages += count;
    if (encoding.endsWith('_DICTIONARY')) dictionaryPages += count;
  }
  const indexed = !!column.offset_index_offset && !!column.offset_index_length;
  // A repeated or nested column's page header counts values, not rows.
  const flatScalar = meta.path_in_schema.length === 1 &&
    schemaNode?.element.repetition_type !== 'REPEATED' &&
    !(schemaNode && schemaNode.children.length > 0);
  const walk = !indexed && flatScalar &&
    end - start > WALK_CHUNK_BYTES && pages > 0 && (end - data) / pages >= WALK_PAGE_BYTES;
  return { start, data, end, pages, dictionaryPages, indexed, walk };
}

/** A single file is needed even for an empty match, to verify its row count and key type.
 * Start its footer alongside the index. With multiple files, wait for the actual positions. */
export function positionSource(options: RemoteReadOptions, telemetry: RemoteReadTelemetry) {
  checkRequestedColumns(options);
  const { maxReq, maxBytes } = readBudget(options);
  const budget = new SharedReadBudget(maxReq, maxBytes);
  const requestsLeft = () => Math.max(0, maxReq - budget.rangeRequests);
  const bytesLeft = () => Math.max(0, maxBytes - budget.bytesFetched - budget.pendingBytes);
  const readAbort = new AbortController();
  const readSignal = options.signal ? AbortSignal.any([options.signal, readAbort.signal]) : readAbort.signal;
  const open = async (index: number) => {
    const shard = options.shards[index]!;
    const session = shardSession(shard, { ...options, signal: readSignal, budget }, requestsLeft(), bytesLeft());
    return { session, ...await openShard(session, shard, telemetry) };
  };
  const single = options.shards.length === 1 ? open(0) : undefined;
  // The index may fail first. Observe a rejection now and surface it when the reader awaits the file.
  single?.catch(() => {});
  return {
    open: (index: number) => single ?? open(index),
    requestsLeft, bytesLeft, readAbort,
    stop() {
      readAbort.abort();
      telemetry.rangeRequests = budget.rangeRequests;
      telemetry.bytesFetched = budget.bytesFetched;
    },
  };
}

/**
 * Read one page of rows by position. It returns the same rows, order and counts as a filtered scan.
 * A page that outgrows its byte, request or time budget holds fewer rows and continues from there.
 * Returns undefined when the positions do not fit the pinned files or a row fails an answered filter.
 */
export async function readRowsAt(
  options: RowsAtOptions, telemetry = newReadTelemetry(), source = positionSource(options, telemetry),
): Promise<RemoteReadOutput | undefined> {
  const { shards, positions, answered, matched, limit, pageUntil } = options;
  const filters = options.filters ?? [];
  const offset = options.offset ?? 0;
  const windowBudget = new ParquetWindowBudget(telemetry);
  const { requestsLeft, bytesLeft, readAbort } = source;
  const cancelOnReject = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (error) {
      readAbort.abort();
      throw error;
    }
  };

  const shardStarts = startsOf(shards.map((shard) => shard.rowCount!));
  const files = new Map<number, OpenFile>();
  const pagesOf = new Map<ColumnChunk, PageLocation[]>();
  let outputColumns = options.columns ?? options.disclosedColumns;
  const open = async (index: number) => {
    const shard = shards[index]!;
    const { session, footer, tailBuf } = await source.open(index);
    const columns = shardColumns(footer, shard, options);
    if (Number(footer.metadata.num_rows) !== shard.rowCount || answered.some(({ column }) =>
      keyType(columns.colByName.get(column)?.element) !== keyType(options.keySchema.find(({ name }) => name === column))))
      throw new WrongPositions();
    outputColumns ??= columns.projCols;
    files.set(index, {
      session, tail: tailBuf, footer, columns,
      groupStarts: startsOf(footer.metadata.row_groups.map((group) => Number(group.num_rows))),
    });
  };

  let next = 0;
  let checked = false;
  /** Group the next candidates by row group, opening only the files that hold them. */
  const nextWave = async () => {
    const needed = new Set<number>();
    for (let i = next; i < positions.length && needed.size < PLAN_GROUPS; i++)
      needed.add(containing(shardStarts, positions[i]!));
    const [first, ...others] = needed;
    pagesOf.clear();
    for (const [index, { session, footer }] of files) {
      session.clearDataSpans(index < first! ? Infinity : footer.footerStart);
      if (index < first!) files.delete(index);
    }
    if (!files.has(first!)) await open(first!);
    if (files.get(first!)!.footer.footerLen < LARGE_FOOTER_BYTES)
      await cancelOnReject(Promise.all(others.filter((index) => !files.has(index)).map(open)));

    const wave: GroupRows[] = [];
    let ruledOut: GroupRows['group'] | undefined;
    for (; next < positions.length; next++) {
      const index = containing(shardStarts, positions[next]!);
      const file = files.get(index);
      if (!file) break;
      const row = positions[next]! - shardStarts[index]!;
      const at = containing(file.groupStarts, row);
      const group = file.footer.metadata.row_groups[at]!;
      if (group === ruledOut) continue;
      if (wave.at(-1)?.group !== group) {
        if (wave.length === PLAN_GROUPS) break;
        if (!rowGroupMatchesStats(group, file.columns.colByName, answered)) throw new WrongPositions();
        // Skip what a scan would skip, so many candidates never cost more than scanning. Read the
        // first group regardless: an empty answer must rest on at least one row checked.
        if (checked && matched === undefined && !rowGroupMatchesStats(group, file.columns.colByName, filters)) {
          ruledOut = group;
          telemetry.rowGroupsPruned++;
          continue;
        }
        checked = true;
        wave.push({ file, group, rows: [] });
      }
      wave.at(-1)!.rows.push(row - file.groupStarts[at]!);
    }
    return wave;
  };

  const physical = (file: OpenFile, columns: readonly string[]) =>
    new Set(columns.filter((column) => file.columns.colByName.has(column)));
  const neededColumns = (file: OpenFile) => [...file.columns.projCols, ...filters.map(({ column }) => column)];
  const value = (file: OpenFile, cells: Record<string, unknown>, column: string) => {
    const node = file.columns.colByName.get(column);
    return toExactAndComparable(node ? cells[column] : file.columns.partitionMap.get(column), node);
  };
  const passes = (file: OpenFile, cells: Record<string, unknown>, filter: RemoteFilterSpec) =>
    scalarMatchesFilter(file.columns.colByName.get(filter.column), value(file, cells, filter.column).comp, filter);

  const chunksOf = (group: GroupRows['group'], columns: ReadonlySet<string>) =>
    group.columns.filter(({ meta_data: meta }) => meta && columns.has(meta.path_in_schema[0]!));

  /** Find the pages of each column that has an offset index, or whose page headers are worth walking. */
  const findPages = async ({ file: { session, columns: { colByName } }, group, rows }: GroupRows, columns: ReadonlySet<string>) => {
    await prefetchRowGroupSpans(session, group, [...columns], bytesLeft(), session.fileSize, 0);
    await cancelOnReject(Promise.all(chunksOf(group, columns).map(async (column) => {
      const { indexed, walk } = chunkLayout(column, colByName.get(column.meta_data!.path_in_schema[0]!));
      if (pagesOf.has(column) || (indexed && singlePageRange(column))) return;
      if (indexed) {
        const index = await session.readRange(Number(column.offset_index_offset), column.offset_index_length!);
        pagesOf.set(column, readOffsetIndex(reader(index)).page_locations);
      } else if (walk) {
        pagesOf.set(column, await walkPages((start, length) => session.readRange(start, length), column, rows.at(-1)!));
      }
    })));
  };

  /** The byte ranges that hold `rows`. */
  const planPages = (
    group: GroupRows['group'],
    colByName: OpenFile['columns']['colByName'],
    columns: ReadonlySet<string>,
    rows: readonly number[],
  ) => {
    const spans: ByteSpan[] = [];
    for (const column of chunksOf(group, columns)) {
      const { start, data, end, dictionaryPages } = chunkLayout(column, colByName.get(column.meta_data!.path_in_schema[0]!));
      const pages = pagesOf.get(column);
      if (!pages) {
        // The window reader finds its own way through a chunk too large to fetch whole.
        const span = singlePageRange(column) ?? { start, end };
        if (span.end - span.start <= WHOLE_CHUNK_BYTES) spans.push(span);
        continue;
      }
      if (!pages.length) {
        fail('remote_incomplete', 'Parquet column chunk has no page locations for requested rows.', 409);
      }
      let page = 0;
      let added = -1;
      for (const row of rows) {
        while (page + 1 < pages.length && Number(pages[page + 1]!.first_row_index) <= row) page++;
        if (page === added) continue;
        // Writers fall back to plain pages after the dictionary fills, so only the first pages need it.
        if (added < 0 && page < dictionaryPages) spans.push({ start, end: data });
        added = page;
        const at = Number(pages[page]!.offset);
        // Include the window reader's header probe so it never needs another request.
        spans.push({ start: at, end: Math.min(end, at + pages[page]!.compressed_page_size + INITIAL_HEADER_PROBE) });
      }
    }
    const merged = mergeByteSpans(spans);
    return { count: rows.length, spans: merged, bytes: merged.reduce((n, { start, end }) => n + end - start, 0) };
  };

  // Running out of time still returns the rows already read. A caller that went away gets nothing.
  const canceled = () => options.signal?.aborted && options.signal.reason?.name !== 'TimeoutError';

  const rows: ExactObject[] = [];
  let rowBytes = 0;
  let found = 0;
  let cut = false;

  /** Fetch and decode the leading rows of `groups` that fit the budget. Yields nothing when none do. */
  async function* load(groups: readonly GroupRows[], names: (file: OpenFile) => readonly string[]) {
    const wanted: Array<GroupRows & { columns: Set<string> }> = [];
    let headers = 0;
    for (const item of groups) {
      const columns = physical(item.file, names(item.file));
      for (const column of chunksOf(item.group, columns)) {
        const { walk, pages } = chunkLayout(column, item.file.columns.colByName.get(column.meta_data!.path_in_schema[0]!));
        if (walk && !pagesOf.has(column)) headers += pages;
      }
      if (wanted.length && headers > requestsLeft() / 2) break;
      wanted.push({ ...item, columns });
    }
    await cancelOnReject(Promise.all(wanted.map((item) => findPages(item, item.columns))));

    const taken: Array<(typeof wanted)[0] & { spans: ByteSpan[]; pages: { start: number; bytes: Uint8Array }[] }> = [];
    let bytes = 0;
    let requests = 0;
    for (const item of wanted) {
      const plan = (count: number) => planPages(item.group, item.file.columns.colByName, item.columns, item.rows.slice(0, count));
      const limitBytes = Math.min(bytesLeft(), taken.length ? WAVE_BYTES : Math.max(GROUP_BYTES, plan(1).bytes));
      let best = plan(item.rows.length);
      const fits = () => requests + best.spans.length <= requestsLeft() && bytes + best.bytes <= limitBytes;
      while (!fits() && !taken.length && best.count > 1) best = plan(best.count >> 1);
      // Always try a page's first row. The page must make progress or fail as a scan would.
      if (!fits() && (taken.length || rows.length)) break;
      taken.push({ ...item, rows: item.rows.slice(0, best.count), spans: best.spans, pages: [] });
      bytes += best.bytes;
      requests += best.spans.length;
      if (best.count < item.rows.length) break;
    }
    await eachInParallel(
      taken.flatMap((item) => item.spans.map((span) => ({ item, span }))),
      async ({ item, span: { start, end } }) => {
        item.pages.push({ start, bytes: await item.file.session.readRange(start, end - start, false) });
      },
      () => readAbort.abort(),
    );
    for (const item of taken) {
      const { file, group, columns, rows: at, pages } = item;
      const cells = await readParquetWindow(
        async (start, length) => {
          const page = pages.find((held) => held.start <= start && start + length <= held.start + held.bytes.length);
          return page ? page.bytes.subarray(start - page.start, start - page.start + length)
            : readWindowRange(file.session, file.tail, start, length);
        },
        group, file.footer.rawSchemaTree, [...columns], at[0]!, at.at(-1)! + 1,
        EXACT_PARQUET_PARSERS, windowBudget, bytesLeft, new Set(at),
      );
      pages.length = 0;
      telemetry.rowGroupsScanned++;
      yield { file, group, rows: at, cells };
    }
  }

  /** Apply the filters the positions do not answer, keeping the rows that belong on this page. */
  const keepMatches = async (groups: GroupRows[]) => {
    const kept: GroupRows[] = [];
    while (groups.length && !cut) {
      let read = 0;
      for await (const { file, group, rows: at, cells } of load(groups, () => filters.map((f) => f.column))) {
        read += at.length;
        const hits = at.filter((_, i) => {
          if (!answered.every((filter) => passes(file, cells[i]!, filter))) throw new WrongPositions();
          return filters.every((filter) => passes(file, cells[i]!, filter)) &&
            ++found > offset && found <= offset + limit;
        });
        if (hits.length) kept.push({ file, group, rows: hits });
      }
      cut = !read;
      groups = dropRows(groups, read);
    }
    return kept;
  };

  try {
    if (!positions.length) await open(0);
    let pending: GroupRows[] = [];
    while (!cut) {
      if (rows.length && Date.now() > pageUntil) {
        cut = pending.length > 0 || next < positions.length;
        break;
      }
      if (!pending.length) {
        if (next === positions.length || found > offset + limit) break;
        const wave = await nextWave();
        pending = matched === undefined ? await keepMatches(wave) : wave;
        continue;
      }
      let read = 0;
      page: for await (const { file, cells, rows: at } of load(pending, neededColumns)) {
        read += at.length;
        for (const row of cells) {
          if (!filters.every((filter) => passes(file, row, filter))) throw new WrongPositions();
          const projected: ExactObject = {};
          for (const column of file.columns.projCols) projected[column] = value(file, row, column).exact;
          rowBytes += Buffer.byteLength(JSON.stringify(projected)) + 1;
          if (rows.length && rowBytes > LIMITS.rowBytes) {
            cut = true;
            break page;
          }
          rows.push(projected);
        }
      }
      cut ||= !read;
      pending = dropRows(pending, read);
    }
    if (canceled()) fail('read_interrupted', 'Remote read aborted by caller.', 408);
    // One match so far is not an answer while candidates remain unread; two verified rows settle ambiguity.
    if (options.pointLookup && cut && (rows.length < 2 || (matched ?? found) < 2))
      fail('remote_budget', 'The lookup stopped before it could rule out a second match.', 409);
  } catch (error) {
    if (error instanceof WrongPositions) return undefined;
    const failed = unfinishedRead(error, [...(outputColumns ?? [])], telemetry);
    if (!rows.length || canceled() || options.pointLookup) return failed;
    cut = true;
  } finally {
    source.stop();
  }

  if (options.pointLookup && (matched ?? found) > 1) {
    if (rows.length < 2) return undefined;
    return ambiguousRead([...(outputColumns ?? [])], 2, telemetry);
  }
  const hasMore = cut || (matched ?? found) > offset + rows.length;
  const counted = matched === undefined && !cut && next === positions.length;
  const total = options.total ?? (counted || !hasMore ? (matched ?? found) : undefined);
  return {
    outcome: hasMore ? 'more' : rows.length ? 'complete' : 'exhausted_empty',
    rows,
    columns: [...(outputColumns ?? [])],
    // A scan stops counting one match past the page. A page cut short before all its candidates
    // were filtered has no count to give: a total no larger than the page is not reported.
    totalMatched: cut && matched === undefined ? offset + rows.length : Math.min(matched ?? found, offset + limit + 1),
    ...(total === undefined ? {} : { total }),
    hasMore,
    ...(hasMore ? { nextOffset: offset + rows.length } : {}),
    telemetry,
  };
}
