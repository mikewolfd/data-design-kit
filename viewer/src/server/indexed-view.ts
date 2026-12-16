import { isObject } from '../domain/exact';
import type { ExactBinding } from '../domain/types';
import { queryRemoteParquetShards } from './hyparquet-shards';
import type { ObjectByteStorePort } from './ports';
import { fail, LIMITS, sha256HexWeb } from './shared';

export type IndexedFile = {
  location: string;
  sha256?: string;
  byteSize?: number;
  etag?: string;
  partitionValues?: Record<string, string>;
};
export type IndexedSource = Partial<IndexedFile> & {
  binding: ExactBinding;
  catalogSha256: string;
  members?: IndexedFile[];
};
export type JoinSide = {
  catalog: string;
  dataset: string;
  fields: string[];
  when: [string, string][];
  columns: Record<string, string>;
  select: string[] | null;
};

type Index = {
  view: string;
  recipe: string;
  sources: Record<string, IndexedSource>;
  digests: Record<string, string | string[]>;
  join?: { id: string; nulls: string; source: JoinSide; target: JoinSide };
  ends?: string[];
  group?: number;
  byteSize: number;
  sha256: string;
  footerSha256: string;
  blocks: string[];
  rows: number;
  ranges: Record<string, [number, number]>;
};

const BLOCK = 65536;
const sha = /^[0-9a-f]{64}$/;
const invalid = () => fail('integrity_mismatch', 'The range index could not be verified.', 409);

// Match the builder's compact, sorted JSON even for numeric-looking keys.
function compact(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(compact).join(',') + ']';
  if (!isObject(value)) return JSON.stringify(value);
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + compact(value[k]))
      .join(',') +
    '}'
  );
}

export async function openIndex(
  store: ObjectByteStorePort,
  view: string,
  recipe: string,
  signal: AbortSignal,
) {
  const prefix = `ddk-indexes/${view}/`;
  const bytes = await store.getBytes(prefix + 'current.json', { maxBytes: 4 << 20, signal });
  const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const index: Index = doc?.index;
  if (
    doc?.schema_version !== 'ddk-range-index-v1' ||
    !isObject(index) ||
    index.view !== view ||
    index.recipe !== recipe ||
    !isObject(index.ranges) ||
    !isObject(index.sources) ||
    !isObject(index.digests) ||
    !Number.isSafeInteger(index.rows) ||
    index.rows < 0 ||
    !Number.isSafeInteger(index.byteSize) ||
    index.byteSize < 12 ||
    !Array.isArray(index.blocks) ||
    index.blocks.length !== Math.ceil(index.byteSize / BLOCK) ||
    typeof index.sha256 !== 'string' ||
    !sha.test(index.sha256) ||
    !sha.test(index.footerSha256) ||
    (await sha256HexWeb(new TextEncoder().encode(compact(index) + '\n'))) !== doc.version
  )
    invalid();
  return { index, version: doc.version as string, objectKey: prefix + index.sha256 + '.parquet' };
}

// The small offset tables often share a block. Fetch it once per page and
// verify the bytes even when the underlying reader has cached its footer.
function checkedBlocks(
  store: ObjectByteStorePort,
  key: string,
  index: Index,
  etag: string,
  signal: AbortSignal,
): ObjectByteStorePort {
  const pending = new Map<number, Promise<Uint8Array>>();
  async function load(i: number) {
    const offset = i * BLOCK;
    const length = Math.min(BLOCK, index.byteSize - offset);
    const bytes = await store.getBytes(key, {
      offset,
      length,
      ifMatch: etag,
      maxBytes: length,
      signal,
    });
    if (bytes.length !== length || (await sha256HexWeb(bytes)) !== index.blocks[i])
      return invalid();
    return bytes;
  }
  return {
    head: async () => ({ size: index.byteSize, etag }),
    async getBytes(_, { offset, length } = {}) {
      if (
        offset === undefined ||
        length === undefined ||
        offset < 0 ||
        length < 0 ||
        offset + length > index.byteSize
      )
        return invalid();
      const result = new Uint8Array(length);
      for (let pos = offset; pos < offset + length;) {
        const i = Math.floor(pos / BLOCK);
        if (!pending.has(i)) pending.set(i, load(i));
        const chunk = await pending.get(i)!;
        const size = Math.min(offset + length - pos, chunk.length - (pos % BLOCK));
        result.set(chunk.subarray(pos % BLOCK, (pos % BLOCK) + size), pos - offset);
        pos += size;
      }
      return result;
    },
  };
}

export async function rangePage(
  objectStore: ObjectByteStorePort,
  { index, version, objectKey }: Awaited<ReturnType<typeof openIndex>>,
  keyColumn: string,
  key: string,
  offset: number,
  expected: string | null,
  signal: AbortSignal,
) {
  if (!Number.isSafeInteger(offset) || offset < 0) fail('invalid_request', 'Invalid page offset.');
  if ((offset || expected !== null) && expected !== version)
    fail('cursor_mismatch', 'The index changed. Reopen the first page.', 409);
  const range = Object.hasOwn(index.ranges, key) ? index.ranges[key] : [0, 0];
  if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger))
    return invalid();
  const [start, total] = range;
  if (start < 0 || total < 0 || start + total > index.rows) return invalid();
  if (offset && offset >= total) fail('invalid_cursor', 'The offset is outside this proceeding.');
  const limit = Math.min(10, total - offset);
  const read = await indexReader(objectStore, { index, version, objectKey }, signal);
  const rows = await read(start + offset, limit);
  if (rows.some((row) => row[keyColumn] !== key)) return invalid();
  // The Parquet reader's hasMore covers the entire file, including the next key.
  return {
    version,
    total,
    offset,
    rows,
    nextOffset: offset + limit < total ? offset + limit : null,
  };
}

export type OpenIndex = Awaited<ReturnType<typeof openIndex>>;

export async function indexReader(
  store: ObjectByteStorePort,
  { index, objectKey }: OpenIndex,
  signal: AbortSignal,
) {
  const { etag, size } = await store.head(objectKey);
  if (!etag || size !== index.byteSize) return invalid();
  const { byteSize, footerSha256 } = index;
  const objectStore = checkedBlocks(store, objectKey, index, etag, signal);
  const deadline = Date.now() + LIMITS.deadlineMs;
  return async (offset: number, limit: number, columns?: string[]) => {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(limit) ||
      offset < 0 ||
      limit < 0 ||
      offset + limit > index.rows
    )
      return invalid();
    if (!limit) return [];
    const result = await queryRemoteParquetShards({
      shards: [{ objectKey, url: objectKey, byteSize, footerSha256, etag }],
      objectStore,
      offset,
      limit,
      columns,
      deadline,
      signal,
    });
    if (!['complete', 'more'].includes(result.outcome) || result.rows.length !== limit)
      fail('index_incomplete', 'The indexed page could not be read in full.', 409);
    return result.rows;
  };
}
