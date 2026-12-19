import { Buffer } from 'node:buffer';
import type { FileMetaData, SchemaElement } from 'hyparquet';
import { readOffsetIndex } from 'hyparquet/src/indexes.js';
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
} from './hyparquet-shards';
import { INITIAL_HEADER_PROBE, ParquetWindowBudget, reader, readParquetWindow } from './parquet-window';
import { LIMITS, ViewerError } from './shared';

// A Worker has 128 MB. Hold page data for at most this much of a page of rows at once.
const WAVE_BYTES = 12 * 1024 * 1024;
const WAVE_GROUPS = 6;
const PARALLEL_FETCHES = 6;
// Return what is ready once this much of the deadline has passed, rather than risk the page.
const PAGE_TIME_SHARE = 1 / 3;
// Without an offset index, pages are found by walking their headers one request at a time. Fetch
// smaller chunks whole. Writers cut pages at about 1 MiB, the fallback where no count is recorded.
const WHOLE_CHUNK_BYTES = 1024 * 1024;
const USUAL_PAGE_BYTES = 1024 * 1024;

export interface RowsAtOptions extends RemoteReadOptions {
  /** Candidate rows in ascending order, counted across the pinned files in catalog order. */
  positions: readonly number[];
  /** Filters the positions already answer. A row that fails one proves the positions wrong. */
  answered: readonly RemoteFilterSpec[];
  /** Set when every candidate matches: `positions` is the page, and this many rows match through it. */
  matched?: number;
  /** Physical types of the key columns the positions were looked up by. */
  keyTypes: ReadonlyMap<string, SchemaElement['type']>;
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

async function eachInParallel<T>(items: readonly T[], run: (item: T) => Promise<unknown>) {
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL_FETCHES }, async () => {
    try {
      while (next < items.length) await run(items[next++]!);
    } catch (error) {
      next = items.length;
      throw error;
    }
  }));
}

/** Where to find `rows`: the byte ranges to fetch, and the requests and bytes it takes in all. */
async function planPages({ file, group }: GroupRows, columns: ReadonlySet<string>, rows: readonly number[]) {
  const spans: ByteSpan[] = [];
  let bytes = 0;
  let requests = 0;
  for (const column of group.columns) {
    const meta = column.meta_data;
    if (!meta || !columns.has(meta.path_in_schema[0]!)) continue;
    const data = Number(meta.data_page_offset);
    const start = Number(meta.dictionary_page_offset || meta.data_page_offset);
    const end = start + Number(meta.total_compressed_size);
    const dataPages = (meta.encoding_stats ?? []).filter((stats) => stats.page_type !== 'DICTIONARY_PAGE');
    const count = (stats: typeof dataPages) => stats.reduce((n, entry) => n + entry.count, 0);
    if (!column.offset_index_offset || !column.offset_index_length) {
      if (end - start <= WHOLE_CHUNK_BYTES) {
        spans.push({ start, end });
      } else {
        const pages = count(dataPages) || Math.ceil(Number(meta.total_uncompressed_size) / USUAL_PAGE_BYTES);
        requests += pages + 2;
        bytes += data - start + Math.ceil((end - data) / pages) * Math.min(rows.length, pages) + pages * INITIAL_HEADER_PROBE;
      }
      continue;
    }
    const index = await file.session.readRange(Number(column.offset_index_offset), column.offset_index_length);
    const pages = readOffsetIndex(reader(index)).page_locations;
    // Writers fall back to plain pages after the dictionary fills, so only the first pages need it.
    const dictionaryPages = count(dataPages.filter((stats) => stats.encoding.endsWith('_DICTIONARY')));
    let page = 0;
    let added = -1;
    for (const row of rows) {
      while (page + 1 < pages.length && Number(pages[page + 1]!.first_row_index) <= row) page++;
      if (page === added) continue;
      if (added < 0 && page < dictionaryPages) spans.push({ start, end: data });
      added = page;
      const at = Number(pages[page]!.offset);
      // Include the window reader's header probe so it never needs another request.
      spans.push({ start: at, end: Math.min(end, at + pages[page]!.compressed_page_size + INITIAL_HEADER_PROBE) });
    }
  }
  const merged = mergeByteSpans(spans);
  for (const { start, end } of merged) bytes += end - start;
  return { spans: merged, bytes, requests: requests + merged.length };
}

/**
 * Read one page of rows by position. It returns the same rows, order and counts as a filtered scan.
 * A page that outgrows its byte, request or time budget holds fewer rows and continues from there.
 * Returns undefined when the positions do not fit the pinned files or a row fails an answered filter.
 */
export async function readRowsAt(
  options: RowsAtOptions, telemetry = newReadTelemetry(),
): Promise<RemoteReadOutput | undefined> {
  checkRequestedColumns(options);
  const { shards, positions, answered, matched } = options;
  const filters = options.filters ?? [];
  const offset = options.offset ?? 0;
  const { limit } = options;
  const started = Date.now();
  const pageUntil = started + (options.deadline - started) * PAGE_TIME_SHARE;
  const windowBudget = new ParquetWindowBudget(telemetry);
  const { maxReq, maxBytes } = readBudget(options);
  const sessions: RangeReaderSession[] = [];
  const requestsLeft = () => maxReq - sessions.reduce((n, session) => n + session.rangeRequests, 0);
  const bytesLeft = () => maxBytes - sessions.reduce((n, session) => n + session.bytesFetched, 0);

  const shardStarts = startsOf(shards.map((shard) => shard.rowCount!));
  const files = new Map<number, OpenFile>();
  let outputColumns = options.columns ?? options.disclosedColumns;
  const open = async (index: number) => {
    const shard = shards[index]!;
    const session = shardSession(shard, options, requestsLeft(), bytesLeft());
    sessions.push(session);
    const { footer, tailBuf } = await openShard(session, shard, telemetry);
    const columns = shardColumns(footer, shard, options);
    if (Number(footer.metadata.num_rows) !== shard.rowCount ||
        answered.some(({ column }) => columns.colByName.get(column)?.element.type !== options.keyTypes.get(column)))
      throw new WrongPositions();
    outputColumns ??= columns.projCols;
    files.set(index, {
      session, tail: tailBuf, footer, columns,
      groupStarts: startsOf(footer.metadata.row_groups.map((group) => Number(group.num_rows))),
    });
  };

  let next = 0;
  /** Group the next candidates by row group, opening only the files that hold them. */
  const nextWave = async () => {
    const needed = new Set<number>();
    for (let i = next; i < positions.length && needed.size < WAVE_GROUPS; i++)
      needed.add(containing(shardStarts, positions[i]!));
    await Promise.all([...needed].filter((index) => !files.has(index)).map(open));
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
        // Skip what a scan would skip, so many candidates never cost more than scanning.
        if (matched === undefined && !rowGroupMatchesStats(group, file.columns.colByName, filters)) {
          ruledOut = group;
          telemetry.rowGroupsPruned++;
          continue;
        }
        if (wave.length === WAVE_GROUPS) break;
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

  // Running out of time still returns the rows already read. A caller that went away gets nothing.
  const canceled = () => options.signal?.aborted && options.signal.reason?.name !== 'TimeoutError';

  const rows: ExactObject[] = [];
  let rowBytes = 0;
  let found = 0;
  let cut = false;

  /** Fetch and decode the leading rows of `groups` that fit the budget. Yields nothing when none do. */
  async function* load(groups: readonly GroupRows[], names: (file: OpenFile) => readonly string[]) {
    const taken: Array<GroupRows & { columns: Set<string>; spans: ByteSpan[] }> = [];
    let bytes = 0;
    let requests = 0;
    const wanted = groups.map((item) => ({ ...item, columns: physical(item.file, names(item.file)) }));
    await Promise.all(wanted.map(({ file: { session }, group, columns }) =>
      prefetchRowGroupSpans(session, group, [...columns], bytesLeft(), session.fileSize, 0)));
    for (const item of wanted) {
      const first = await planPages(item, item.columns, item.rows.slice(0, 1));
      const waveBytes = taken.length ? WAVE_BYTES : Math.max(WAVE_BYTES, first.bytes);
      const fits = (plan: typeof first) => requests + plan.requests <= requestsLeft() &&
        bytes + plan.bytes <= Math.min(waveBytes, bytesLeft());
      let count = item.rows.length;
      let plan = count === 1 ? first : await planPages(item, item.columns, item.rows);
      while (!fits(plan) && count > 1) plan = await planPages(item, item.columns, item.rows.slice(0, count >>= 1));
      // Always try a page's first row. The page must make progress or fail as a scan would.
      if (!fits(plan) && (taken.length || rows.length)) break;
      taken.push({ ...item, rows: item.rows.slice(0, count), spans: plan.spans });
      bytes += plan.bytes;
      requests += plan.requests;
      if (count < item.rows.length) break;
    }
    await eachInParallel(
      taken.flatMap(({ file, spans }) => spans.map((span) => ({ file, span }))),
      ({ file, span }) => file.session.readRange(span.start, span.end - span.start),
    );
    const decoded = taken.map(({ file, group, columns, rows: at }) => readParquetWindow(
      (start, length) => readWindowRange(file.session, file.tail, start, length),
      group, file.footer.rawSchemaTree, [...columns], at[0]!, at.at(-1)! + 1,
      EXACT_PARQUET_PARSERS, windowBudget, bytesLeft, new Set(at),
    ));
    // A later group may fail while an earlier one is still being used.
    for (const cells of decoded) cells.catch(() => {});
    for (const [i, item] of taken.entries()) {
      yield { ...item, cells: await decoded[i]! };
      telemetry.rowGroupsScanned++;
    }
    for (const { file } of taken) file.session.clearDataSpans(file.footer.footerStart);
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
    if (canceled()) throw new ViewerError('read_interrupted', 'Remote read aborted by caller.', 408);
  } catch (error) {
    if (error instanceof WrongPositions) return undefined;
    const failed = unfinishedRead(error, [...(outputColumns ?? [])], telemetry);
    if (!rows.length || canceled()) return failed;
    cut = true;
  } finally {
    telemetry.rangeRequests = maxReq - requestsLeft();
    telemetry.bytesFetched = maxBytes - bytesLeft();
  }

  if (options.pointLookup && (matched ?? found) > 1) return ambiguousRead([...(outputColumns ?? [])], 2, telemetry);
  // A scan stops counting one match past the page.
  const totalMatched = Math.min(matched ?? found, offset + limit + 1);
  const hasMore = cut || totalMatched > offset + rows.length;
  return {
    outcome: hasMore ? 'more' : rows.length ? 'complete' : 'exhausted_empty',
    rows,
    columns: [...(outputColumns ?? [])],
    totalMatched,
    hasMore,
    ...(hasMore ? { nextOffset: offset + rows.length } : {}),
    telemetry,
  };
}
