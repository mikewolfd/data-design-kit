import assert from 'node:assert/strict';
import test from 'node:test';
import { constants, zstdCompressSync } from 'node:zlib';
import { Decompress } from 'fzstd';
import { parquetReadObjects, parquetSchema, type FileMetaData } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { MAX_PAGE_BYTES, parquetCompressors } from '../../src/server/parquet-compressors';
import { MAX_INFLATED_BYTES, ParquetWindowBudget, readParquetWindow } from '../../src/server/parquet-window';
import { ViewerError } from '../../src/server/shared';

const flatSchema: FileMetaData['schema'] = [
  { name: 'schema', repetition_type: 'REQUIRED', num_children: 1 },
  { name: 'value', type: 'INT32', repetition_type: 'OPTIONAL' },
];
const listSchema: FileMetaData['schema'] = [
  flatSchema[0]!,
  { name: 'items', repetition_type: 'OPTIONAL', converted_type: 'LIST', num_children: 1 },
  { name: 'list', repetition_type: 'REPEATED', num_children: 1 },
  { name: 'element', type: 'INT32', repetition_type: 'REQUIRED' },
];

const i32 = (...values: number[]) => {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => data.writeInt32LE(value, i * 4));
  return data;
};

function varint(value: number): number[] {
  return value < 128 ? [value] : [128 | (value & 127), ...varint(value >>> 7)];
}

function pageBytes(type: number, rawSize: number, body: Buffer, fields: number[]) {
  // Thrift compact PageHeader, followed by the page body.
  return Buffer.concat([Buffer.from([
    0x15, type * 2, 0x15, ...varint(2 * rawSize), 0x15, ...varint(2 * body.length), ...fields, 0, 0,
  ]), body]);
}

function page(version: 1 | 2, reps: number[], defs: number[], values: number[], rawSize?: number) {
  // One bit-packed run of eight entries, with unused slots padded with zeros.
  const repetitions = Buffer.from([3, reps.reduce((word, rep, i) => word | (rep << i), 0)]);
  const definitions = Buffer.from([3, defs.reduce((word, def, i) => word | (def << (i * 2)), 0), 0]);
  const body = Buffer.concat(version === 1
    ? [i32(repetitions.length), repetitions, i32(definitions.length), definitions, i32(...values)]
    : [repetitions, definitions, i32(...values)]);
  return pageBytes(version === 1 ? 0 : 3, rawSize ?? body.length, body, version === 1
    ? [0x2c, 0x15, 2 * reps.length, 0x15, 0, 0x15, 6, 0x15, 6]
    : [0x5c, 0x15, 2 * reps.length, 0x15, 2 * (reps.length - values.length),
        0x15, 2 * reps.filter((r) => r === 0).length, 0x15, 0, 0x15, 2 * definitions.length,
        0x15, 2 * repetitions.length, 0x12]);
}

function flatPage(
  version: 1 | 2, count: number, nulls: number, definitions: Buffer, values: Buffer,
  { zstd = false, dictionary = false, definitionLength = definitions.length } = {},
) {
  const encoding = dictionary ? 16 : 0; // Zigzag-encoded RLE_DICTIONARY or PLAIN
  if (version === 1) {
    const raw = Buffer.concat([i32(definitionLength), definitions, values]);
    return pageBytes(0, raw.length, zstd ? zstdCompressSync(raw) : raw,
      [0x2c, 0x15, ...varint(2 * count), 0x15, encoding, 0x15, 6, 0x15, 6]);
  }
  const body = Buffer.concat([definitions, zstd ? zstdCompressSync(values) : values]);
  return pageBytes(3, definitions.length + values.length, body,
    [0x5c, 0x15, ...varint(2 * count), 0x15, ...varint(2 * nulls), 0x15, ...varint(2 * count),
      0x15, encoding, 0x15, 2 * definitions.length, 0x15, 0, zstd ? 0x11 : 0x12]);
}

function fixture(pages: Buffer[], {
  index, dictionary, flat = false, text = false, zstd = false, rows = 6, remaining = Infinity,
}: { index?: Buffer; dictionary?: Buffer; flat?: boolean; text?: boolean; zstd?: boolean; rows?: number; remaining?: number } = {}) {
  const data = Buffer.concat([Buffer.from('PAR1'), ...(dictionary ? [dictionary] : []), ...pages]);
  const file = index ? Buffer.concat([data, index]) : data;
  const path = flat ? ['value'] : ['items', 'list', 'element'];
  const group: FileMetaData['row_groups'][number] = {
    num_rows: BigInt(rows), total_byte_size: BigInt(data.length - 4),
    columns: [{
      file_offset: 4n,
      ...(index ? { offset_index_offset: BigInt(data.length), offset_index_length: index.length } : {}),
      meta_data: {
        path_in_schema: path, type: text ? 'BYTE_ARRAY' : 'INT32', codec: zstd ? 'ZSTD' : 'UNCOMPRESSED',
        encodings: dictionary ? ['PLAIN', 'RLE', 'RLE_DICTIONARY'] : ['PLAIN', 'RLE'],
        ...(dictionary ? { dictionary_page_offset: 4n } : {}),
        data_page_offset: BigInt(4 + (dictionary?.length ?? 0)), num_values: BigInt(flat ? rows : 8),
        total_compressed_size: BigInt(data.length - 4), total_uncompressed_size: BigInt(data.length - 4),
      },
    }],
  };
  const metadata: FileMetaData = {
    version: 2, num_rows: group.num_rows, row_groups: [group], metadata_length: 0,
    schema: text ? [flatSchema[0]!, { ...flatSchema[1]!, type: 'BYTE_ARRAY', converted_type: 'UTF8' }]
      : flat ? flatSchema : listSchema,
  };
  const ranges: [number, number][] = [];
  const telemetry = { pagesScanned: 0, uncompressedPageBytes: 0 };
  const read = async (start: number, length: number) => {
    ranges.push([start, start + length]);
    return file.subarray(start, start + length);
  };
  const window = (start: number, end: number, only?: Set<number>) => readParquetWindow(
    read, group, parquetSchema(metadata), [path[0]!], start, end, {}, new ParquetWindowBudget(telemetry),
    () => remaining, only,
  );
  const reference = (rowStart: number, rowEnd: number) => parquetReadObjects({
    file: { byteLength: file.length, slice: (start, end) => Uint8Array.from(file.subarray(start, end)).buffer },
    metadata, compressors, rowStart, rowEnd,
  });
  return { window, reference, ranges, telemetry };
}

for (const version of [1, 2] as const) {
  test(`V${version} nested row windows finish lists on following pages and stop before trailing pages`, async () => {
    const p1 = page(version, [0, 0, 0, 1], [0, 1, 2, 2], [10, 11]);
    const p2 = page(version, [1, 0, 0], [2, 2, 1], [12, 20]);
    const p3 = page(version, [0], [2], [30]);
    for (const [start, end, expected] of [
      [0, 3, [null, [], [10, 11, 12]]],
      [2, 4, [[10, 11, 12], [20]]],
      [3, 4, [[20]]],
    ] as const) {
      // The range budget allows the two useful pages, so prefetch must fall back to probes.
      const { window, telemetry, ranges } = fixture([p1, p2, p3], { remaining: p1.length + p2.length });
      assert.deepEqual(await window(start, end), expected.map((items) => ({ items })));
      assert.equal(telemetry.pagesScanned, 2);
      assert.ok(ranges.every(([, stop]) => stop <= 4 + p1.length + p2.length));
      for (let i = 1; i < ranges.length; i++) {
        assert.ok(ranges[i]![0] >= ranges[i - 1]![1], 'page reads must not overlap');
      }
    }
  });
}

test('sparse matches keep complete lists across pages and skip unselected continuations', async () => {
  const first = page(1, [0, 0, 0, 1], [0, 1, 2, 2], [10, 11]);
  const second = page(1, [1, 0, 0, 0], [2, 2, 1, 2], [12, 20, 30]);
  const { window, telemetry } = fixture([first, second]);
  assert.deepEqual(await window(0, 6, new Set([0, 2, 4, 5])),
    [{ items: null }, { items: [10, 11, 12] }, { items: [] }, { items: [30] }]);
  assert.equal(telemetry.pagesScanned, 2);
  assert.deepEqual(await window(1, 4, new Set([1, 3])), [{ items: [] }, { items: [20] }]);
});

test('a small indexless chunk with many pages uses one range read', async () => {
  const pages = Array.from({ length: 40 }, (_, i) => page(1, [0], [2], [i]));
  const { window, ranges, telemetry } = fixture(pages, { rows: pages.length });
  assert.deepEqual(await window(35, 36), [{ items: [35] }]);
  assert.deepEqual(ranges, [[4, 4 + pages.reduce((sum, page) => sum + page.length, 0)]]);
  assert.equal(telemetry.pagesScanned, 37);
});

test('an offset index skips leading data pages for a nonzero nested window', async () => {
  const p1 = page(2, [0, 0, 0], [0, 1, 2], [10]);
  const p2 = page(2, [0, 0, 0], [2, 1, 2], [20, 30]);
  // OffsetIndex.page_locations is a list of two compact PageLocation structs.
  const location = (offset: number, bytes: number, firstRow: number) => [
    0x16, ...varint(offset * 2), 0x15, ...varint(bytes * 2), 0x16, firstRow * 2, 0,
  ];
  const index = Buffer.from([0x19, 0x2c, ...location(4, p1.length, 0),
    ...location(4 + p1.length, p2.length, 3), 0]);
  const { window, ranges, telemetry } = fixture([p1, p2], { index });
  assert.deepEqual(await window(4, 6), [{ items: [] }, { items: [30] }]);
  assert.ok(ranges.every(([start]) => start >= 4 + p1.length));
  assert.equal(telemetry.pagesScanned, 1);

  const gap = page(2, [0], [2], [99]);
  const three = Buffer.from([0x19, 0x3c, ...location(4, p1.length, 0),
    ...location(4 + p1.length, gap.length, 3), ...location(4 + p1.length + gap.length, p2.length, 4), 0]);
  const sparse = fixture([p1, gap, p2], { index: three, rows: 7 });
  assert.deepEqual(await sparse.window(2, 7, new Set([2, 6])), [{ items: [10] }, { items: [30] }]);
  assert.equal(sparse.telemetry.pagesScanned, 2);
});

test('a chunk over 512 KiB reads only the pages needed for the window', async () => {
  const first = flatPage(2, 1, 0, Buffer.from([2, 1]), i32(42));
  const count = 132_000;
  const last = flatPage(2, count, 0, Buffer.from([...varint(count * 2), 1]), Buffer.alloc(count * 4));
  const { window, ranges, telemetry } = fixture([first, last], { flat: true, rows: count + 1 });
  assert.deepEqual(await window(0, 1), [{ value: 42 }]);
  assert.ok(ranges.every(([, stop]) => stop <= 4 + first.length + 4096));
  assert.equal(telemetry.pagesScanned, 1);
});

for (const version of [1, 2] as const) {
  test(`a V${version} page over the uncompressed budget is refused before codec expansion`, async () => {
    const { window, telemetry } = fixture([page(version, [0], [2], [1], MAX_PAGE_BYTES + 1024 * 1024)]);
    await assert.rejects(window(0, 1), { code: 'remote_budget', status: 413 });
    assert.equal(telemetry.uncompressedPageBytes, 0);
  });
}

for (const version of [1, 2] as const) {
  test(`V${version} ZSTD and dictionary pages match parquetReadObjects at a flat optional row offset`, async () => {
    const definitions = Buffer.from([3, 0b1011]); // present, present, null, present
    const dictionaryValues = i32(100, 200);
    const dictionary = pageBytes(2, dictionaryValues.length, zstdCompressSync(dictionaryValues),
      [0x4c, 0x15, 4, 0x15, 0]);
    const dictionaryPage = flatPage(version, 4, 1, definitions, Buffer.from([1, 3, 0b010]),
      { zstd: true, dictionary: true });
    const plainPage = flatPage(version, 4, 1, definitions, i32(300, 400, 500), { zstd: true });
    const { window, reference } = fixture([dictionaryPage, plainPage], { dictionary, flat: true, zstd: true, rows: 8 });
    const expected = [200, null, 100, 300, 400, null].map((value) => ({ value }));
    const actual = await window(1, 7);
    assert.deepEqual(actual, expected);
    assert.deepEqual(actual, await reference(1, 7));
    assert.deepEqual(await window(1, 7, new Set([1, 2, 5, 6])),
      [200, null, 400, null].map((value) => ({ value })));
  });
}

test('a tiny Parquet page with a ZSTD frame claiming almost 2 GiB is refused at the frame header', async () => {
  // 2032 MiB is below fzstd's own window limit and would otherwise reach allocation.
  const frame = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xa0, 0, 0, 0, 0x7f]);
  const planted = pageBytes(0, 8, frame, [0x2c, 0x15, 2, 0x15, 0, 0x15, 6, 0x15, 6]);
  const { window, telemetry } = fixture([planted], { flat: true, zstd: true, rows: 1 });
  await assert.rejects(window(0, 1), (error) => error instanceof ViewerError &&
    error.code === 'remote_budget' && error.status === 413);
  assert.equal(telemetry.pagesScanned, 0);
});

test('the ZSTD codec bounds concatenated, unknown-size, and large-window frames', () => {
  const decode = parquetCompressors.ZSTD!;
  const data = Buffer.alloc(12_000, 0x42);
  const frame = zstdCompressSync(data);
  const unknownSize = zstdCompressSync(data, { params: { [constants.ZSTD_c_contentSizeFlag]: 0 } });
  const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 1, 0, 0, 0, 255]);
  const joined = Buffer.concat([frame, skippable, unknownSize]);
  assert.deepEqual(Buffer.from(decode(joined, 2 * data.length)), Buffer.concat([data, data]));
  const overBudget = { code: 'remote_budget', status: 413 };
  assert.throws(() => decode(Buffer.concat([frame, frame]), 2 * data.length - 1), overBudget);
  assert.throws(() => decode(joined, 2 * data.length - 1), overBudget);
  const largeWindow = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0xff]);
  assert.throws(() => decode(largeWindow, 8), overBudget);
  assert.throws(() => decode(frame, data.length + 1), { code: 'remote_incomplete', status: 409 });
});

test('a Parquet page over the cumulative ZSTD window budget is refused before decoding', async (t) => {
  // An empty standard frame with no content size, a 32 MiB window (0x78) and an empty last block:
  // 3 frames => 96 MiB cumulative window > 2 * MAX_PAGE_BYTES (64 MiB).
  const emptyFrame = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0x78, 1, 0, 0]);
  const raw = Buffer.concat([i32(2), Buffer.from([2, 1]), i32(42)]);
  const body = Buffer.concat([emptyFrame, emptyFrame, emptyFrame, zstdCompressSync(raw)]);
  const page = pageBytes(0, raw.length, body, [0x2c, 0x15, 2, 0x15, 0, 0x15, 6, 0x15, 6]);
  const { window } = fixture([page], { flat: true, zstd: true, rows: 1 });
  const push = t.mock.method(Decompress.prototype, 'push');

  await assert.rejects(window(0, 1), { code: 'remote_budget', status: 413 });
  assert.equal(push.mock.callCount(), 0);
});

test('an unexpected value decode failure is a typed incomplete read', async () => {
  const body = Buffer.concat([i32(2), Buffer.from([2, 1]), i32(42)]);
  // The data-page encoding enum is invalid, so Hyparquet throws a plain Error.
  const malformed = pageBytes(0, body.length, body, [0x2c, 0x15, 2, 0x15, 126, 0x15, 6, 0x15, 6]);
  const { window } = fixture([malformed], { flat: true, rows: 1 });
  await assert.rejects(window(0, 1), (error) => error instanceof ViewerError &&
    error.code === 'remote_incomplete' && error.status === 409);
});

test('a bounded prefix of a large V1 ZSTD plain text page preserves nulls, empty and split values', async () => {
  // The next length prefix straddles the 128 KiB block boundary. The final
  // record exceeds the original page budget and must still refuse on demand.
  const skipped = Buffer.alloc(3 * 128 * 1024 - 12, 97);
  const title = Buffer.from('Virginia – notice');
  const large = Buffer.alloc(MAX_PAGE_BYTES, 120);
  const body = Buffer.concat([i32(skipped.length), skipped, i32(title.length), title, i32(0), i32(large.length), large]);
  const page = flatPage(1, 5, 1, Buffer.from([3, 0b11101]), body, { zstd: true });
  const { window, telemetry } = fixture([page], { flat: true, text: true, zstd: true, rows: 5 });
  const rows = await window(1, 4);
  assert.deepEqual(rows.map(({ value }) => value), [null, 'Virginia – notice', '']);
  assert.ok(telemetry.uncompressedPageBytes > 0 && telemetry.uncompressedPageBytes <= 512 * 1024);
  assert.deepEqual((await window(0, 4)).map(({ value }) => value), [skipped.toString(), null, 'Virginia – notice', '']);
  await assert.rejects(window(4, 5), { code: 'remote_budget', status: 413 });
});

function wideTextFixture(rows: number, definitions: number[], first: Buffer) {
  // Two length-prefixed values, with a 32 MiB second value beyond the prefix.
  const body = Buffer.alloc(8 + first.length + MAX_PAGE_BYTES, 97);
  body.writeInt32LE(first.length);
  body.set(first, 4);
  body.writeInt32LE(MAX_PAGE_BYTES, 4 + first.length);
  const page = flatPage(1, rows, 0, Buffer.from(definitions), body, { zstd: true });
  return fixture([page], { flat: true, text: true, zstd: true, rows });
}

test('wide text rejects invalid definition levels before assigning values to rows', async () => {
  const title = Buffer.from('title');
  const valid = wideTextFixture(3, [2, 0, 4, 1], title);
  assert.deepEqual(await valid.window(0, 1), [{ value: null }]);
  assert.deepEqual(await valid.window(0, 2), [{ value: null }, { value: 'title' }]);
  const invalid = wideTextFixture(3, [2, 2, 4, 1], title);
  await assert.rejects(invalid.window(0, 2), { code: 'remote_incomplete', status: 409 });
  assert.equal(invalid.telemetry.pagesScanned, 0);
});

test('wide text rejects a definition section that swallows the first value', async () => {
  const body = Buffer.alloc(MAX_PAGE_BYTES + 20, 97);
  body.set(Buffer.concat([i32(4), Buffer.from('okay'), i32(4), Buffer.from('next'), i32(MAX_PAGE_BYTES)]));
  const read = (definitionLength: number) => {
    const page = flatPage(1, 3, 0, Buffer.from([6, 1]), body, { zstd: true, definitionLength });
    return fixture([page], { flat: true, text: true, zstd: true, rows: 3 });
  };
  assert.deepEqual(await read(2).window(0, 1), [{ value: 'okay' }]);
  const shifted = read(10);
  await assert.rejects(shifted.window(0, 1), { code: 'remote_incomplete', status: 409 });
  assert.equal(shifted.telemetry.pagesScanned, 0);
});

test('wide text bounds runs to the declared rows and allows a padded final packed block', async () => {
  const text = Buffer.from('okay');
  for (const definitions of [[3, 3], [65, 3, ...Array(31).fill(255)]]) {
    const { window } = wideTextFixture(2, definitions, text);
    assert.deepEqual(await window(0, 1), [{ value: 'okay' }]);
  }
  for (const definitions of [[6, 1], [4, 1, 2, 3], [4, 1, 0], [5, 3, 0], [3], [0, 0, 4, 1]]) {
    const { window, telemetry } = wideTextFixture(2, definitions, text);
    await assert.rejects(window(0, 1), { code: 'remote_incomplete', status: 409 });
    assert.equal(telemetry.pagesScanned, 0);
  }
});

test('selected UTF-8 text rejects malformed bytes and preserves the leading BOM', async () => {
  const malformed = Buffer.from([0xc3, 0x41]);
  const invalid = wideTextFixture(2, [4, 1], malformed);
  await assert.rejects(invalid.window(0, 1), { code: 'remote_incomplete', status: 409 });
  assert.equal(invalid.telemetry.pagesScanned, 0);
  const text = '\uFEFFVirginia';
  const valid = wideTextFixture(2, [4, 1], Buffer.from(text));
  assert.deepEqual(await valid.window(0, 1), [{ value: text }]);

  // The regular reader uses the same parser, only on the requested values.
  const body = Buffer.concat([i32(2), malformed, i32(Buffer.byteLength(text)), Buffer.from(text)]);
  for (const version of [1, 2] as const) {
    const page = flatPage(version, 2, 0, Buffer.from([4, 1]), body);
    const { window } = fixture([page], { flat: true, text: true, rows: 2 });
    await assert.rejects(window(0, 1), { code: 'remote_incomplete', status: 409 });
    assert.deepEqual(await window(1, 2), [{ value: text }]);
  }
});

test('wide text rejects trailing bytes after the last declared value, including all-null pages', async () => {
  for (const level of [1, 0]) {
    const { window, telemetry } = wideTextFixture(1, [2, level], Buffer.from('one row'));
    await assert.rejects(window(0, 1), { code: 'remote_incomplete', status: 409 });
    assert.ok(telemetry.uncompressedPageBytes <= 128 * 1024);
  }
});

test('wide text checks retention once at the length prefix, before buffering a split value', async () => {
  const large = wideTextFixture(2, [4, 1], Buffer.alloc(24 * 1024 * 1024, 97));
  await assert.rejects(large.window(0, 1), { code: 'remote_budget', status: 413 });
  assert.ok(large.telemetry.uncompressedPageBytes <= 128 * 1024,
    `inflated ${large.telemetry.uncompressedPageBytes} bytes before refusing`);

  // Recharging the same value at each block would exhaust the 48 MiB window.
  const text = Buffer.alloc(2 * 1024 * 1024, 98);
  const split = wideTextFixture(2, [4, 1], text);
  assert.deepEqual(await split.window(0, 1), [{ value: text.toString() }]);
  split.telemetry.uncompressedPageBytes = MAX_INFLATED_BYTES - 256 * 1024;
  await assert.rejects(split.window(0, 1), { code: 'remote_budget', status: 413 });
  assert.equal(split.telemetry.uncompressedPageBytes, MAX_INFLATED_BYTES - 128 * 1024);
});

test('large text prefix reads reject unverified ZSTD sizes, windows and truncated blocks before decoding', async (t) => {
  const size = MAX_PAGE_BYTES + 8192;
  const prefix = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const raw = Buffer.concat([i32(2), Buffer.from([2, 1]), i32(1), Buffer.from('A')]);
  const frame = zstdCompressSync(raw);
  const push = t.mock.method(Decompress.prototype, 'push');
  for (const [body, code] of [
    [frame, 'remote_incomplete'],
    // A false large content size on one raw block must not make its first row look valid.
    [Buffer.concat([prefix, Buffer.from([0x80, 0x58]), i32(size), Buffer.from([raw.length * 8 + 1, 0, 0]), raw]),
      'remote_incomplete'],
    [Buffer.concat([prefix, Buffer.from([0xa0]), i32(size), Buffer.from([1, 0, 0])]), 'remote_budget'],
    [Buffer.concat([frame, frame]), 'remote_budget'],
    [frame.subarray(0, -1), 'remote_incomplete'],
  ] as const) {
    const page = pageBytes(0, size, body, [0x2c, 0x15, 2, 0x15, 0, 0x15, 6, 0x15, 6]);
    const { window, telemetry } = fixture([page], { flat: true, text: true, zstd: true, rows: 1 });
    await assert.rejects(window(0, 1), { code });
    assert.equal(telemetry.pagesScanned, 0);
  }
  assert.equal(push.mock.callCount(), 0);
});

test('wide ZSTD PLAIN text page works both for bounded windows and sparse `only` lookups', async () => {
  // Page exceeds MAX_PAGE_BYTES (32 MiB): row 2 is 25 MiB (over half of MAX_WINDOW_BYTES)
  // and row 5 is MAX_PAGE_BYTES. Sparse `only` reads skip unselected rows without retaining them.
  const row0 = Buffer.alloc(128 * 1024, 65);
  const row1 = Buffer.from('first-match');
  const row2 = Buffer.alloc(25 * 1024 * 1024, 120);
  const row4 = Buffer.from('second-match');
  const row5 = Buffer.alloc(MAX_PAGE_BYTES, 122);
  const body = Buffer.concat([
    i32(row0.length), row0,
    i32(row1.length), row1,
    i32(row2.length), row2,
    i32(row4.length), row4,
    i32(row5.length), row5,
  ]);
  const definitions = Buffer.from([3, 0b110111]); // rows 0, 1, 2, 4, 5 present; row 3 null
  const widePage = flatPage(1, 6, 1, definitions, body, { zstd: true });
  const tailPage = flatPage(1, 2, 0, Buffer.from([4, 1]),
    Buffer.concat([i32(5), Buffer.from('row-6'), i32(5), Buffer.from('row-7')]), { zstd: true });

  // 1. Without `only`: bounded prefix reads stop early without inflating trailing rows.
  const prefixRun = fixture([widePage, tailPage], { flat: true, text: true, zstd: true, rows: 8 });
  assert.deepEqual(await prefixRun.window(0, 2), [{ value: row0.toString() }, { value: 'first-match' }]);
  assert.ok(prefixRun.telemetry.uncompressedPageBytes <= 512 * 1024);

  // 2. With `only`: sparse matches across a wide page skip the 25 MiB intermediate row and preserve nulls.
  const sparseRun = fixture([widePage, tailPage], { flat: true, text: true, zstd: true, rows: 8 });
  assert.deepEqual(await sparseRun.window(1, 5, new Set([1, 3, 4])),
    [{ value: 'first-match' }, { value: null }, { value: 'second-match' }]);
  assert.equal(sparseRun.telemetry.pagesScanned, 1);
  assert.ok(sparseRun.telemetry.uncompressedPageBytes < 26 * 1024 * 1024);

  // 3. With `only` selecting only null rows on the wide page: exits immediately after definitions.
  const nullOnlyRun = fixture([widePage, tailPage], { flat: true, text: true, zstd: true, rows: 8 });
  assert.deepEqual(await nullOnlyRun.window(1, 5, new Set([3])), [{ value: null }]);
  assert.ok(nullOnlyRun.telemetry.uncompressedPageBytes <= 128 * 1024);

  // 4. With `only` spanning both the wide page and a following regular page.
  const crossPageRun = fixture([widePage, tailPage], { flat: true, text: true, zstd: true, rows: 8 });
  assert.deepEqual(await crossPageRun.window(1, 8, new Set([1, 4, 7])),
    [{ value: 'first-match' }, { value: 'second-match' }, { value: 'row-7' }]);
  assert.equal(crossPageRun.telemetry.pagesScanned, 2);

  // 5. With `only` targeting the oversized trailing value: still refuses with remote_budget.
  await assert.rejects(sparseRun.window(5, 6, new Set([5])), { code: 'remote_budget', status: 413 });
});

test('truncated V1 level section header (< 4 bytes) is rejected cleanly', async () => {
  const truncated = pageBytes(0, 2, Buffer.from([1, 2]), [0x2c, 0x15, 2, 0x15, 0, 0x15, 6, 0x15, 6]);
  const { window } = fixture([truncated], { flat: true, rows: 1 });
  await assert.rejects(window(0, 1), { code: 'remote_incomplete', message: 'Parquet level section is truncated.', status: 409 });
});

test('an unindexed single-page PLAIN chunk with an unused dictionary skips the dictionary read', async () => {
  const dictionary = pageBytes(2, 4, i32(999), [0x4c, 0x15, 2, 0x15, 0]);
  const plain = flatPage(1, 2, 0, Buffer.from([4, 1]), i32(10, 20));
  const data = Buffer.concat([Buffer.from('PAR1'), dictionary, plain]);
  const dataStart = 4 + dictionary.length;
  const group: FileMetaData['row_groups'][number] = {
    num_rows: 2n,
    total_byte_size: BigInt(data.length - 4),
    columns: [{
      file_offset: 4n,
      meta_data: {
        path_in_schema: ['value'],
        type: 'INT32',
        codec: 'UNCOMPRESSED',
        encodings: ['PLAIN', 'RLE'],
        encoding_stats: [
          { page_type: 'DICTIONARY_PAGE', encoding: 'PLAIN', count: 1 },
          { page_type: 'DATA_PAGE', encoding: 'PLAIN', count: 1 },
        ],
        dictionary_page_offset: 4n,
        data_page_offset: BigInt(dataStart),
        num_values: 2n,
        total_compressed_size: BigInt(data.length - 4),
        total_uncompressed_size: BigInt(data.length - 4),
      },
    }],
  };
  const metadata: FileMetaData = {
    version: 2,
    num_rows: 2n,
    row_groups: [group],
    metadata_length: 0,
    schema: flatSchema,
  };
  const ranges: [number, number][] = [];
  const rows = await readParquetWindow(
    async (start, length) => {
      ranges.push([start, start + length]);
      return data.subarray(start, start + length);
    },
    group,
    parquetSchema(metadata),
    ['value'],
    0,
    2,
    {},
    new ParquetWindowBudget({ pagesScanned: 0, uncompressedPageBytes: 0 }),
  );
  assert.deepEqual(rows, [{ value: 10 }, { value: 20 }]);
  assert.deepEqual(ranges, [[dataStart, data.length]]);
});
