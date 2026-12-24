import { assembleLists, assembleNested } from 'hyparquet/src/assemble.js';
import { parquetHeader, readPage } from 'hyparquet/src/column.js';
import { convert, convertWithDictionary, DEFAULT_PARSERS } from 'hyparquet/src/convert.js';
import { decompressPage, readDataPage, readDataPageV2 } from 'hyparquet/src/datapage.js';
import { deltaBinaryUnpack } from 'hyparquet/src/delta.js';
import { readRleBitPackedHybrid } from 'hyparquet/src/encoding.js';
import { readOffsetIndex } from 'hyparquet/src/indexes.js';
import { coalesceByteRanges } from 'hyparquet/src/plan.js';
import { getMaxDefinitionLevel, getMaxRepetitionLevel, getTreePath } from 'hyparquet/src/schema.js';
import { readVarInt } from 'hyparquet/src/thrift.js';
import type {
  ColumnChunk, ColumnDecoder, DataReader, DecodedArray, PageHeader, PageLocation, ParquetParsers, SchemaTree,
} from 'hyparquet/src/types.js';
import type { FileMetaData } from 'hyparquet';
import { MAX_PAGE_BYTES, parquetCompressors, readZstdPrefix } from './parquet-compressors';
import { fail, ViewerError } from './shared';

type ReadRange = (start: number, length: number) => Promise<Uint8Array>;

// Bound both codec output and per-entry allocations (RLE can encode many
// values in very few bytes). Track retained values across the entire request.
export const MAX_PAGE_VALUES = 2 * 1024 * 1024;
export const MAX_INFLATED_BYTES = 96 * 1024 * 1024;
export const MAX_WINDOW_BYTES = 48 * 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;
export const INITIAL_HEADER_PROBE = 4096;
const PARALLEL_LEAVES = 6;
const LARGE_LEAF_UNCOMPRESSED_BYTES = 4 * 1024 * 1024;
const SMALL_PAGE_RANGE = 512 * 1024;

function budget(unit: string): never {
  fail('remote_budget', `Parquet ${unit} exceeds the bounded read budget.`, 413);
}

function incomplete(message: string): never {
  fail('remote_incomplete', `Parquet ${message}.`, 409);
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function stringFromBytes(bytes: Uint8Array) {
  if (!bytes) incomplete('text value is missing');
  try {
    return utf8.decode(bytes);
  } catch {
    incomplete('text value is not valid UTF-8');
  }
}

export class ParquetWindowBudget {
  private retainedBytes = 0;
  private letGo = 0;

  constructor(private readonly telemetry: { pagesScanned: number; uncompressedPageBytes?: number }) {}

  checkInflation(bytes: number) {
    const total = (this.telemetry.uncompressedPageBytes ?? 0) + bytes;
    if (bytes > MAX_PAGE_BYTES || total - this.letGo > MAX_INFLATED_BYTES) budget('uncompressed page data');
    return total;
  }

  /** The pages opened so far are no longer held, only the rows kept from them. */
  releasePages() {
    this.letGo = this.telemetry.uncompressedPageBytes ?? 0;
  }

  inflate(bytes: number) {
    this.telemetry.uncompressedPageBytes = this.checkInflation(bytes);
  }

  scanPage() { this.telemetry.pagesScanned++; }

  retain(bytes: number) {
    this.retainedBytes += bytes;
    if (this.retainedBytes > MAX_WINDOW_BYTES) budget('decoded row window');
  }
}

export function reader(bytes: Uint8Array): DataReader {
  return { view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), offset: 0 };
}

// A small chunk with a single data page is already located by the footer. Its
// offset index cannot skip anything, even when the requested row is not first.
export function singlePageRange(column: ColumnChunk) {
  const meta = column.meta_data!;
  const pages = meta.encoding_stats?.filter(({ page_type }) =>
    page_type === 'DATA_PAGE' || page_type === 'DATA_PAGE_V2');
  if (pages?.length !== 1 || pages[0]!.count !== 1) return;
  const chunkStart = Number(meta.dictionary_page_offset || meta.data_page_offset);
  const start = pages[0]!.encoding.endsWith('_DICTIONARY') ? chunkStart : Number(meta.data_page_offset);
  const end = chunkStart + Number(meta.total_compressed_size);
  if (Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) &&
      end > start && end - start <= SMALL_PAGE_RANGE) return { start, end };
}

function pageRange(column: ColumnChunk) {
  const span = singlePageRange(column);
  if (span) return [{ startByte: span.start, endByte: span.end }];
  if (column.offset_index_offset && column.offset_index_length) return [];
  const meta = column.meta_data!;
  const startByte = Number(meta.dictionary_page_offset || meta.data_page_offset);
  const endByte = startByte + Number(meta.total_compressed_size);
  return Number.isSafeInteger(startByte) && startByte >= 0 && Number.isSafeInteger(endByte) &&
    endByte > startByte && endByte - startByte <= SMALL_PAGE_RANGE ? [{ startByte, endByte }] : [];
}

async function readHeader(
  read: ReadRange, start: number, end: number, initial: Uint8Array, initialProbeBytes: number,
) {
  // Reuse any lookahead from the previous page. Start at up to 4 KiB (not 32 B)
  // when fetch budget permits so Thrift page headers with string min/max statistics
  // complete in 1 Range RTT without overshooting tiny tight-budget chunks.
  let bytes = initial.length ? initial : await read(start, Math.min(initialProbeBytes, end - start));
  while (true) {
    const cursor = reader(bytes);
    try {
      const header = parquetHeader(cursor);
      return { header, probe: bytes, headerBytes: cursor.offset };
    } catch (error) {
      const truncated = error instanceof RangeError || (error instanceof Error && (
        error.message === 'thrift struct ended without STOP' || error.message.startsWith('thrift binary length ')
      ));
      if (!truncated) throw error;
      if (start + bytes.length === end) incomplete('page header is truncated');
      if (bytes.length === MAX_HEADER_BYTES) budget('page header');
      const next = new Uint8Array(
        Math.min(Math.max(bytes.length * 2, initialProbeBytes), MAX_HEADER_BYTES, end - start),
      );
      next.set(bytes);
      next.set(await read(start + bytes.length, next.length - bytes.length), bytes.length);
      bytes = next;
    }
  }
}

/** Find a flat column's pages from their headers, through the one that holds `lastRow`. */
export async function walkPages(read: ReadRange, column: ColumnChunk, lastRow: number): Promise<PageLocation[]> {
  const meta = column.meta_data!;
  const end = Number(meta.dictionary_page_offset || meta.data_page_offset) + Number(meta.total_compressed_size);
  const pages: PageLocation[] = [];
  let offset = Number(meta.data_page_offset);
  let row = 0;
  while (offset < end && row <= lastRow) {
    const { header, headerBytes } = await readHeader(read, offset, end, new Uint8Array(), INITIAL_HEADER_PROBE);
    const size = headerBytes + header.compressed_page_size;
    if (!Number.isSafeInteger(size) || size < headerBytes || offset + size > end) incomplete('page size is invalid');
    const rows = (header.data_page_header ?? header.data_page_header_v2)?.num_values;
    if (rows !== undefined) {
      if (!Number.isSafeInteger(rows) || rows < 0) incomplete('page row count is invalid');
      pages.push({ offset: BigInt(offset), compressed_page_size: size, first_row_index: BigInt(row) });
      row += rows;
    }
    offset += size;
  }
  return pages;
}

type LevelArray = Uint8Array | Uint32Array;
const EMPTY_LEVELS = new Uint8Array(0);

// Hyparquet advances to the declared end after filling the output. Verify
// that the runs actually occupy those bytes before using it as a value offset.
function checkOneBitRuns(bytes: Uint8Array, remaining: number) {
  const runs = reader(bytes);
  while (remaining > 0 && runs.offset < bytes.length) {
    const start = runs.offset;
    const header = readVarInt(runs);
    // Even the largest allowed page count needs at most four varint bytes.
    if (header < 2 || runs.offset - start > 4 || runs.offset >= bytes.length) incomplete('level run is invalid');
    const size = header >>> 1;
    if (header & 1) {
      // Packed groups hold eight markers. DuckDB pads its final block to
      // 32 groups, including when the unused bits are nonzero.
      if (size > Math.ceil(remaining / 8) && size !== 32) incomplete('packed level run is too long');
      remaining -= size * 8;
      runs.offset += size;
    } else {
      if (size > remaining || bytes[runs.offset++]! > 1) incomplete('repeated level run is invalid');
      remaining -= size;
    }
  }
  if (remaining > 0 || runs.offset !== bytes.length) incomplete('level section length is invalid');
}

function readLevel(cursor: DataReader, max: number, count: number, length?: number): LevelArray {
  if (!max) return EMPTY_LEVELS;
  if (length === undefined) {
    if (cursor.offset + 4 > cursor.view.byteLength) incomplete('level section is truncated');
    length = cursor.view.getUint32(cursor.offset, true);
    cursor.offset += 4;
  }
  if (length < 0 || cursor.offset + length > cursor.view.byteLength) incomplete('level section is truncated');
  if (max === 1) {
    checkOneBitRuns(new Uint8Array(cursor.view.buffer, cursor.view.byteOffset + cursor.offset, length), count);
  }
  // Compact typed array prevents corrupt RLE runs from growing the buffer and
  // avoids boxing up to 2M level entries into JS arrays on high-row pages.
  const levels: LevelArray = max <= 255 ? new Uint8Array(count) : new Uint32Array(count);
  readRleBitPackedHybrid(cursor, 32 - Math.clz32(max), levels, length);
  return levels;
}

function selectEntries(repetitions: LevelArray, count: number, firstRow: number, start: number, end: number) {
  if (!repetitions.length) {
    return {
      from: Math.max(0, Math.min(count, start - firstRow)),
      to: Math.max(0, Math.min(count, end - firstRow)),
      nextRow: firstRow + count,
      done: firstRow + count >= end,
    };
  }
  let nextRow = firstRow;
  let from = count;
  for (let i = 0; i < count; i++) {
    if (repetitions[i] === 0) nextRow++;
    const row = nextRow - 1;
    if (row >= end) return { from, to: i, nextRow, done: true };
    if (row >= start && from === count) from = i;
  }
  return { from, to: count, nextRow, done: false };
}

// Repeated entries can cross a page boundary. A nonzero first repetition
// continues the preceding row, even when that row was skipped.
function sparseEntries(repetitions: LevelArray, nextRow: number, from: number, to: number, rows: ReadonlySet<number>) {
  const keep = new Uint8Array(to - from);
  let row = nextRow - 1;
  let retained = 0;
  for (let i = 0; i < to; i++) {
    if (!repetitions[i]) row++;
    if (i >= from && rows.has(row)) {
      keep[i - from] = 1;
      retained++;
    }
  }
  return { keep, retained };
}

function selectValues(definitions: LevelArray, max: number, from: number, to: number, count: number, keep?: Uint8Array) {
  if (!definitions.length && !keep) return { first: from, last: to, values: count };
  let values = 0;
  let first = 0;
  let last = 0;
  const positions: number[] | undefined = keep ? [] : undefined;
  for (let i = 0; i < count; i++) {
    if (definitions.length) {
      if (definitions[i]! > max) incomplete('definition level is invalid');
      if (definitions[i] !== max) continue;
    }
    if (positions && keep?.[i - from]) positions.push(values);
    values++;
    if (i < from) first++;
    if (i < to) last++;
  }
  return { first, last, values, positions };
}

function deltaWindow(bytes: Uint8Array, count: number, first: number, last: number, limit: ParquetWindowBudget, positions?: number[]) {
  // Delta prefixes refer to the previous value. Walk the skipped prefix with
  // one reusable buffer, and copy only the values that belong to the window.
  const cursor = reader(bytes);
  const prefixes = new Int32Array(count);
  const suffixes = new Int32Array(count);
  deltaBinaryUnpack(cursor, count, prefixes);
  deltaBinaryUnpack(cursor, count, suffixes);
  const output: Uint8Array[] = [];
  let previous = new Uint8Array(0);
  let previousLength = 0;
  for (let i = 0; i < last; i++) {
    const prefix = prefixes[i]!;
    const suffix = suffixes[i]!;
    const length = prefix + suffix;
    if (prefix < 0 || prefix > previousLength || suffix < 0 || cursor.offset + suffix > bytes.length) {
      incomplete('delta byte array is invalid');
    }
    if (length > MAX_PAGE_BYTES) budget('delta value');
    if (length > previous.length) {
      const grown = new Uint8Array(Math.min(MAX_PAGE_BYTES, Math.max(length, 2 * previous.length)));
      grown.set(previous.subarray(0, prefix));
      previous = grown;
    }
    previous.set(bytes.subarray(cursor.offset, cursor.offset + suffix), prefix);
    previousLength = length;
    cursor.offset += suffix;
    if (positions ? i === positions[output.length] : i >= first) {
      limit.retain(length * 2);
      output.push(previous.slice(0, length));
    }
  }
  return output;
}

// Wide flat text pages may exceed the inflation limit while the requested
// prefix fits easily. Keep only a partial length/value across ZSTD blocks.
function plainTextWindow(
  input: Uint8Array, rawSize: number, count: number, maxDef: number, from: number, to: number,
  limit: ParquetWindowBudget, keep?: Uint8Array,
) {
  let definitions: LevelArray | undefined;
  let first = 0, last = 0, total = 0, stopAt = 0, index = 0;
  let positions: number[] | undefined;
  const values: Uint8Array[] = [];
  let buffer = new Uint8Array(0);
  let used = 0;
  let consumed = 0;
  let remaining = 0;
  let partial: Uint8Array | undefined;
  // Every remaining value needs a length prefix. After the last value there
  // must be no other bytes, even when all rows are null.
  function checkOffset(offset: number, left: number) {
    if (offset + 4 * left > rawSize || (!left && offset !== rawSize)) incomplete('plain text length is invalid');
  }
  readZstdPrefix(input, rawSize, (chunk) => {
    limit.inflate(chunk.length);
    if (remaining) {
      const take = Math.min(remaining, chunk.length);
      partial?.set(chunk.subarray(0, take), partial.length - remaining);
      remaining -= take;
      if (remaining) return false;
      partial = undefined;
      if (index === stopAt) return true;
      chunk = chunk.subarray(take);
      if (!chunk.length) return false;
    }
    if (used + chunk.length > buffer.length) {
      const grown = new Uint8Array(Math.min(MAX_PAGE_BYTES, Math.max(used + chunk.length, buffer.length * 2)));
      grown.set(buffer.subarray(0, used));
      buffer = grown;
    }
    buffer.set(chunk, used);
    used += chunk.length;
    const cursor = reader(buffer.subarray(0, used));
    if (!definitions) {
      if (maxDef && used < 4) return false;
      const levelsEnd = maxDef ? cursor.view.getUint32(0, true) + 4 : 0;
      if (levelsEnd > rawSize) incomplete('definition level length is invalid');
      if (levelsEnd > MAX_PAGE_BYTES) budget('definition levels');
      if (levelsEnd > used) return false;
      definitions = readLevel(reader(buffer.subarray(0, levelsEnd)), maxDef, count);
      cursor.offset = levelsEnd;
      ({ first, last, values: total, positions } = selectValues(definitions, maxDef, from, to, count, keep));
      checkOffset(levelsEnd, total);
      stopAt = positions ? (positions.at(-1) ?? -1) + 1 : last;
      if (first >= stopAt) return true;
    }
    while (index < stopAt && cursor.offset + 4 <= used) {
      const start = cursor.offset + 4;
      const end = start + cursor.view.getUint32(cursor.offset, true);
      checkOffset(consumed + end, total - index - 1);
      if (consumed + end > MAX_PAGE_BYTES) budget('uncompressed page data');
      if (positions ? index === positions[values.length] : index >= first) {
        // Reserve once at the length prefix. Fill a split value directly
        // instead of growing and then copying a second page-sized buffer.
        if (end > used) limit.checkInflation(end - used);
        limit.retain((end - start) * 2);
        const value = new Uint8Array(end - start);
        value.set(buffer.subarray(start, Math.min(end, used)));
        if (end > used) partial = value;
        values.push(value);
      }
      index++;
      cursor.offset = end;
    }
    remaining = Math.max(0, cursor.offset - used);
    if (index === stopAt && !remaining) return true;
    buffer.copyWithin(0, cursor.offset, used);
    consumed += cursor.offset;
    used = Math.max(0, used - cursor.offset);
    return false;
  });
  return { definitions: definitions!, values };
}

async function readLeaf(
  read: ReadRange, column: ColumnChunk, decoder: ColumnDecoder, start: number, end: number,
  limit: ParquetWindowBudget, remainingFetchBytes: () => number, only?: ReadonlySet<number>,
): Promise<DecodedArray> {
  const meta = column.meta_data!;
  const dataOffset = Number(meta.data_page_offset);
  const chunkStart = Number(meta.dictionary_page_offset || meta.data_page_offset);
  const chunkEnd = chunkStart + Number(meta.total_compressed_size);
  let offset = dataOffset;
  let nextRow = 0;

  const hasMatch = (first: number, stop: number) => {
    if (!only) return true;
    for (const row of only) if (row >= first && row < stop) return true;
    return false;
  };
  let indexed: Iterator<PageLocation> | undefined;
  if ((start > 0 || only) && column.offset_index_offset && column.offset_index_length && !singlePageRange(column)) {
    if (column.offset_index_length > MAX_PAGE_BYTES) budget('offset index');
    const index = await read(Number(column.offset_index_offset), column.offset_index_length);
    // An offset index guarantees each page starts at a row boundary.
    const locations = readOffsetIndex(reader(index)).page_locations;
    if (only) {
      indexed = locations.filter((p, i) =>
        hasMatch(Number(p.first_row_index), Number(locations[i + 1]?.first_row_index ?? end))).values();
    } else {
      const page = locations.findLast((p) => Number(p.first_row_index) <= start);
      if (page) {
        offset = Number(page.offset);
        nextRow = Number(page.first_row_index);
      }
    }
  }

  const maxRep = getMaxRepetitionLevel(decoder.schemaPath);
  const maxDef = getMaxDefinitionLevel(decoder.schemaPath);
  // Hyparquet handles the value encodings. Passing only the value stream
  // lets this reader inspect levels and trim the window before conversion.
  const valueDecoder = { ...decoder, schemaPath: [], codec: 'UNCOMPRESSED' as const };
  const output: unknown[] = [];
  let dictionary: DecodedArray | undefined;

  let lookahead: Uint8Array = new Uint8Array();
  const readPageAt = async (at: number, boundary: number, initial: Uint8Array = new Uint8Array()) => {
    const initialProbeBytes = remainingFetchBytes() < INITIAL_HEADER_PROBE ? 32 : INITIAL_HEADER_PROBE;
    const { header, probe, headerBytes } = await readHeader(read, at, boundary, initial, initialProbeBytes);
    const size = header.compressed_page_size;
    const rawSize = header.uncompressed_page_size;
    if (!Number.isSafeInteger(size) || size < 0 || at + headerBytes + size > boundary ||
        !Number.isSafeInteger(rawSize) || rawSize < 0) incomplete('page size is invalid');
    const bodyStart = at + headerBytes;
    return {
      header,
      next: bodyStart + size,
      lookahead: probe.subarray(headerBytes + size),
      async body(from = 0, to = size) {
        if (from < 0 || to < from || to > size) incomplete('page section is invalid');
        if (to - from > MAX_PAGE_BYTES) budget('compressed page');
        const prefix = probe.subarray(headerBytes + from, headerBytes + to);
        if (prefix.length === to - from) return prefix;
        const rest = await read(bodyStart + from + prefix.length, to - from - prefix.length);
        if (!prefix.length) return rest;
        const bytes = new Uint8Array(to - from);
        bytes.set(prefix);
        bytes.set(rest, prefix.length);
        return bytes;
      },
    };
  };

  const readDictionary = async (header: PageHeader, load: () => Promise<Uint8Array>) => {
    const count = header.dictionary_page_header?.num_values;
    if (count === undefined || !Number.isSafeInteger(count) || count < 0) incomplete('dictionary header is invalid');
    if (count > MAX_PAGE_VALUES) budget('dictionary value count');
    limit.inflate(header.uncompressed_page_size);
    limit.scanPage();
    dictionary = readPage(reader(await load()), header, decoder, undefined, undefined, 0).data;
  };

  let dictionaryPage: Awaited<ReturnType<typeof readPageAt>> | undefined;
  while (offset < chunkEnd) {
    if (indexed) {
      const location = indexed.next();
      if (location.done) break;
      offset = Number(location.value.offset);
      nextRow = Number(location.value.first_row_index);
      lookahead = new Uint8Array();
    }
    const page = await readPageAt(offset, chunkEnd, lookahead);
    offset = page.next;
    lookahead = page.lookahead;
    const { header } = page;
    if (header.type === 'DICTIONARY_PAGE') {
      // Defer the dictionary until a selected page uses it.
      dictionaryPage = page;
      continue;
    }
    const v1 = header.data_page_header;
    const v2 = header.data_page_header_v2;
    const data = v1 ?? v2;
    if (!data || !Number.isSafeInteger(data.num_values) || data.num_values < 0) incomplete('data page header is invalid');
    const count = data.num_values;
    if (!maxRep && (nextRow + count <= start || !hasMatch(nextRow, nextRow + count))) {
      nextRow += count;
      continue;
    }
    if (count > MAX_PAGE_VALUES) budget('page value count');

    if (header.uncompressed_page_size > MAX_PAGE_BYTES && header.uncompressed_page_size <= MAX_INFLATED_BYTES &&
        v1?.encoding === 'PLAIN' && v1.definition_level_encoding === 'RLE' && decoder.codec === 'ZSTD' &&
        decoder.type === 'BYTE_ARRAY' && decoder.pathInSchema.length === 1 && !maxRep &&
        (decoder.element.converted_type === 'UTF8' || decoder.element.logical_type?.type === 'STRING')) {
      const { from, to, done } = selectEntries(EMPTY_LEVELS, count, nextRow, start, end);
      const { keep, retained } = only && from < to
        ? sparseEntries(EMPTY_LEVELS, nextRow, from, to, only)
        : { keep: undefined, retained: Math.max(0, to - from) };
      if (retained) {
        limit.retain(retained * (24 + 8 * decoder.schemaPath.length));
        const prefix = plainTextWindow(
          await page.body(), header.uncompressed_page_size, count, maxDef, from, to, limit, keep,
        );
        const decoded = convert(prefix.values, decoder);
        limit.scanPage();
        let index = 0;
        for (let i = from; i < to; i++) {
          if (keep && !keep[i - from]) continue;
          output.push(maxDef && prefix.definitions[i] !== maxDef ? null : decoded[index++]);
        }
      }
      if (done) break;
      nextRow += count;
      continue;
    }

    let values: Uint8Array | undefined;
    let levels: DataReader;
    if (v2) {
      const repBytes = v2.repetition_levels_byte_length;
      const defBytes = v2.definition_levels_byte_length;
      const boundary = repBytes + defBytes;
      if (repBytes < 0 || defBytes < 0 || boundary > header.uncompressed_page_size) {
        incomplete('level lengths are invalid');
      }
      levels = reader(await page.body(0, boundary));
    } else {
      limit.inflate(header.uncompressed_page_size);
      const body = decompressPage(await page.body(), header.uncompressed_page_size, decoder.codec, decoder.compressors);
      levels = reader(body);
      values = body;
    }
    limit.scanPage();
    const repetitions = readLevel(levels, maxRep, count, v2?.repetition_levels_byte_length);
    if (v2) levels.offset = v2.repetition_levels_byte_length;
    const selected = selectEntries(repetitions, count, nextRow, start, end);
    const { from, to } = selected;
    const { keep, retained } = only && from < to
      ? sparseEntries(repetitions, nextRow, from, to, only)
      : { keep: undefined, retained: Math.max(0, to - from) };
    nextRow = selected.nextRow;
    if (retained) {
      const definitions = readLevel(levels, maxDef, count, v2?.definition_levels_byte_length);
      limit.retain(retained * (24 + 8 * decoder.schemaPath.length));
      const { first, last, values: numValues, positions } = selectValues(definitions, maxDef, from, to, count, keep);

      let decoded: DecodedArray = [];
      if (positions ? positions.length : last > first) {
        if (v2) {
          limit.inflate(header.uncompressed_page_size);
          const valuesOffset = v2.repetition_levels_byte_length + v2.definition_levels_byte_length;
          const section = await page.body(valuesOffset);
          const size = header.uncompressed_page_size - valuesOffset;
          values = v2.is_compressed ? decompressPage(section, size, decoder.codec, decoder.compressors) : section;
          if (values.length !== size) incomplete('value section length is invalid');
        } else {
          values = values!.subarray(levels.offset);
        }

        const encoding = data.encoding;
        if (encoding === 'DELTA_BYTE_ARRAY') {
          decoded = deltaWindow(values, numValues, first, last, limit, positions);
        } else {
          const pageData = v1
            ? readDataPage(values, { ...v1, num_values: numValues }, valueDecoder)
            : readDataPageV2(values, {
                ...header, uncompressed_page_size: values.length, data_page_header_v2: {
                  ...v2!, num_values: numValues, num_nulls: 0, is_compressed: false,
                  repetition_levels_byte_length: 0, definition_levels_byte_length: 0,
                },
              }, valueDecoder);
          decoded = positions ? positions.map((i) => pageData.dataPage[i]) : pageData.dataPage.slice(first, last);
          if (encoding.endsWith('_DICTIONARY')) {
            if (!dictionary) {
              const dict = dictionaryPage ?? await readPageAt(chunkStart, dataOffset > chunkStart ? dataOffset : chunkEnd);
              if (dict.header.type !== 'DICTIONARY_PAGE') incomplete('dictionary is missing');
              await readDictionary(dict.header, dict.body);
            }
            decoded = convertWithDictionary(decoded, dictionary, encoding, decoder);
          }
          // Copy retained byte arrays so a tiny result cannot pin an entire page.
          if (Array.isArray(decoded)) {
            decoded = decoded.map((value) => {
              if (!(value instanceof Uint8Array)) return value;
              limit.retain(value.length * 2);
              return value.slice();
            });
          }
        }
        decoded = convert(decoded, decoder);
      }

      const levelsForRows = (levels: LevelArray) => {
        const span = levels.subarray(from, to);
        return Array.from(keep ? span.filter((_, i) => keep[i]) : span);
      };
      const assembled = assembleLists(
        output, levelsForRows(definitions), levelsForRows(repetitions),
        decoded, decoder.schemaPath,
      );
      if (assembled !== output) {
        for (const value of assembled) output.push(value);
      }
    }
    if (selected.done) break;
  }

  if (output.length !== (only?.size ?? end - start)) incomplete('column does not cover the requested rows');
  return output;
}

export async function readParquetWindow(
  read: ReadRange, group: FileMetaData['row_groups'][number], tree: SchemaTree,
  columns: readonly string[], start: number, end: number, parsers: Partial<ParquetParsers>,
  limit: ParquetWindowBudget, remainingFetchBytes: () => number = () => Infinity,
  only?: ReadonlySet<number>,
): Promise<Record<string, unknown>[]> {
  try {
    const requested = new Set(columns);
    const allParsers = { ...DEFAULT_PARSERS, stringFromBytes, ...parsers };
    const leaves = group.columns.filter((column) => {
      const root = column.meta_data?.path_in_schema[0];
      return root !== undefined && requested.has(root);
    });
    const data = new Map<string, DecodedArray>();
    // Partition leaves so small columns run in parallel batches while large-uncompressed
    // columns (> 4 MiB, e.g. wide transcript text) decode one at a time to bound peak Workers RAM.
    const smallLeaves = leaves.filter(
      (col) => Number(col.meta_data?.total_uncompressed_size ?? 0) <= LARGE_LEAF_UNCOMPRESSED_BYTES,
    );
    const largeLeaves = leaves.filter(
      (col) => Number(col.meta_data?.total_uncompressed_size ?? 0) > LARGE_LEAF_UNCOMPRESSED_BYTES,
    );
    const leafBatches: ColumnChunk[][] = [];
    for (let i = 0; i < smallLeaves.length; i += PARALLEL_LEAVES) {
      leafBatches.push(smallLeaves.slice(i, i + PARALLEL_LEAVES));
    }
    for (const largeLeaf of largeLeaves) {
      leafBatches.push([largeLeaf]);
    }
    for (const batchCols of leafBatches) {
      const ranges = coalesceByteRanges(batchCols.flatMap(pageRange), 0, SMALL_PAGE_RANGE);
      let remaining = remainingFetchBytes();
      const prefetch = ranges.filter(({ startByte, endByte }) => {
        const length = endByte - startByte;
        if (length > remaining) return false;
        remaining -= length;
        return true;
      });
      const staged = await Promise.all(prefetch.map(async ({ startByte, endByte }) => ({
        startByte, endByte, bytes: await read(startByte, endByte - startByte),
      })));
      const readPageRange: ReadRange = (start, length) => {
        const span = staged.find(({ startByte, endByte }) => startByte <= start && start + length <= endByte);
        return span ? Promise.resolve(span.bytes.subarray(start - span.startByte, start - span.startByte + length))
          : read(start, length);
      };
      const batch = await Promise.allSettled(batchCols.map(async (column) => {
        const { path_in_schema: pathInSchema, codec, type } = column.meta_data!;
        const schemaPath = getTreePath(tree, pathInSchema);
        const element = schemaPath.at(-1)!.element;
        const values = await readLeaf(readPageRange, column, {
          pathInSchema, element, schemaPath, type, codec, parsers: allParsers, compressors: parquetCompressors, utf8: false,
        }, start, end, limit, remainingFetchBytes, only);
        data.set(pathInSchema.join('.'), values);
      }));
      for (const result of batch) {
        if (result.status === 'rejected') throw result.reason;
      }
    }

    const rows: Record<string, unknown>[] = Array.from({ length: only?.size ?? end - start }, () => ({}));
    for (const node of tree.children) {
      const name = node.element.name;
      if (!requested.has(name)) continue;
      if (node.children.length) assembleNested(data, node, allParsers);
      const values = data.get(name);
      if (!values) incomplete('column is missing');
      for (let i = 0; i < rows.length; i++) {
        Object.defineProperty(rows[i], name, { value: values[i], enumerable: true });
      }
    }
    return rows;
  } catch (error) {
    if (error instanceof ViewerError) throw error;
    incomplete('window could not be decoded');
  }
}
