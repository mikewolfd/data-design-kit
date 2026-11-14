import { gunzipSync, zstdDecompressSync } from 'node:zlib';
import type { ExactObject, ExactValue } from '../domain/types';
import { fail, ViewerError } from './catalog-store';

export interface RemoteFilterSpec {
  column: string;
  op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'in';
  value: unknown;
}

export interface RemoteSortSpec {
  column: string;
  direction: 'asc' | 'desc';
}

export interface RemoteParquetShardInput {
  url: string;
  byteSize?: number;
  sha256?: string;
  etag?: string;
}

export interface RemoteReadTelemetry {
  rangeRequests: number;
  bytesFetched: number;
  fileBytes: number;
  rowGroupsTotal: number;
  rowGroupsScanned: number;
  rowGroupsPruned: number;
  pagesScanned: number;
  pagesPruned: number;
  shardsRead: number;
}

export interface RemoteReadOptions {
  shards: readonly RemoteParquetShardInput[];
  columns?: readonly string[];
  disclosedColumns?: readonly string[];
  filters?: readonly RemoteFilterSpec[];
  sort?: readonly RemoteSortSpec[];
  limit: number;
  offset?: number;
  pointLookup?: boolean;
  deadline: number;
  signal?: AbortSignal;
  maxRequests?: number;
  maxBytesFetched?: number;
  allowInsecureHttp?: boolean;
}

export interface RemoteReadOutput {
  outcome: 'complete' | 'more' | 'exhausted_empty' | 'ambiguous' | 'incomplete' | 'interrupted';
  rows: ExactObject[];
  columns: string[];
  totalMatched: number;
  hasMore: boolean;
  nextOffset?: number;
  telemetry: RemoteReadTelemetry;
  reason?: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isHttpUrl(location: string): boolean {
  return location.startsWith('http://') || location.startsWith('https://');
}

export function validateRemoteParquetUrl(rawUrl: string, allowInsecureHttp = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail('remote_url', 'Remote Parquet location must be a valid http(s) URL.', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail('remote_url', 'Remote Parquet location requires http(s) scheme.', 400);
  }
  if (parsed.username || parsed.password) {
    fail('remote_url', 'Remote Parquet URL must not embed credentials.', 400);
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) {
    fail('remote_url', 'Remote Parquet URL requires a host.', 400);
  }
  if (host.startsWith('169.254.') || host === '0.0.0.0' || host === '::') {
    fail('remote_url', 'Remote Parquet host address is forbidden.', 403);
  }
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(host) && !allowInsecureHttp) {
    fail('remote_url', 'Plain http:// is permitted only for loopback hosts unless configured.', 403);
  }
  return parsed;
}

// --- Thrift Compact Protocol Reader (Parquet FileMetaData, ColumnIndex, OffsetIndex, PageHeader) ---

class CompactReader {
  pos = 0;
  constructor(readonly buf: Buffer) {}

  readByte(): number {
    if (this.pos >= this.buf.length) throw new Error('Unexpected EOF in Parquet Thrift');
    return this.buf[this.pos++]!;
  }

  readVarint(): number {
    let shift = 0;
    let res = 0;
    for (;;) {
      const b = this.readByte();
      res |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return res >>> 0;
      shift += 7;
      if (shift > 35) throw new Error('Varint32 overflow');
    }
  }

  readVarintBig(): bigint {
    let shift = 0n;
    let res = 0n;
    for (;;) {
      const b = BigInt(this.readByte());
      res |= (b & 0x7fn) << shift;
      if ((b & 0x80n) === 0n) return res;
      shift += 7n;
      if (shift > 70n) throw new Error('Varint64 overflow');
    }
  }

  readZigZag32(): number {
    const n = this.readVarint();
    return (n >>> 1) ^ -(n & 1);
  }

  readZigZag64(): number {
    const n = this.readVarintBig();
    const signed = (n >> 1n) ^ -(n & 1n);
    return Number(signed);
  }

  readBinary(): Buffer {
    const len = this.readVarint();
    if (this.pos + len > this.buf.length) throw new Error('Binary field overflows Thrift buffer');
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  readString(): string {
    return this.readBinary().toString('utf8');
  }

  readListHeader(): { elemType: number; count: number } {
    const b = this.readByte();
    const sizeNib = (b >> 4) & 0x0f;
    const elemType = b & 0x0f;
    const count = sizeNib === 0x0f ? this.readVarint() : sizeNib;
    return { elemType, count };
  }

  readStruct(onField: (fieldId: number, type: number) => void): void {
    let lastFieldId = 0;
    for (;;) {
      const b = this.readByte();
      if (b === 0) break;
      const type = b & 0x0f;
      const delta = (b >> 4) & 0x0f;
      const fieldId = delta === 0 ? this.readZigZag32() : lastFieldId + delta;
      lastFieldId = fieldId;
      onField(fieldId, type);
    }
  }

  skipField(type: number): void {
    switch (type) {
      case 1:
      case 2:
        break;
      case 3:
        this.readByte();
        break;
      case 4:
      case 5:
        this.readVarint();
        break;
      case 6:
        this.readVarintBig();
        break;
      case 7:
        if (this.pos + 8 > this.buf.length) throw new Error('Double overflows Thrift buffer');
        this.pos += 8;
        break;
      case 8: {
        const len = this.readVarint();
        if (this.pos + len > this.buf.length) throw new Error('Binary skip overflows buffer');
        this.pos += len;
        break;
      }
      case 9:
      case 10: {
        const { elemType, count } = this.readListHeader();
        const mapped = elemType === 2 ? 1 : elemType;
        for (let i = 0; i < count; i++) this.skipField(mapped);
        break;
      }
      case 11: {
        const count = this.readVarint();
        if (count > 0) {
          const kv = this.readByte();
          const kType = (kv >> 4) & 0x0f;
          const vType = kv & 0x0f;
          for (let i = 0; i < count; i++) {
            this.skipField(kType);
            this.skipField(vType);
          }
        }
        break;
      }
      case 12:
        this.readStruct((_fid, fType) => this.skipField(fType));
        break;
      default:
        throw new Error(`Unsupported Thrift compact wire type ${type}`);
    }
  }
}

interface ParquetSchemaColumn {
  name: string;
  physicalType: number;
  typeLength?: number;
  repetitionType: number;
  convertedType?: number;
  scale?: number;
  precision?: number;
  isString?: boolean;
  isDecimal?: boolean;
  isDate?: boolean;
  timestampUnit?: 'ms' | 'us' | 'ns';
  integerSigned?: boolean;
  integerBitWidth?: number;
}

interface ColumnStatistics {
  minBytes?: Buffer;
  maxBytes?: Buffer;
  nullCount?: number;
}

interface ColumnChunkMeta {
  type: number;
  encodings: number[];
  path: string[];
  codec: number;
  numValues: number;
  totalCompressedSize: number;
  dataPageOffset: number;
  dictionaryPageOffset?: number;
  statistics?: ColumnStatistics;
  offsetIndexOffset?: number;
  offsetIndexLength?: number;
  columnIndexOffset?: number;
  columnIndexLength?: number;
}

interface RowGroupMeta {
  numRows: number;
  columns: ColumnChunkMeta[];
}

interface FileMetaData {
  numRows: number;
  columns: ParquetSchemaColumn[];
  rowGroups: RowGroupMeta[];
}

function parseSchemaElement(r: CompactReader): {
  name: string;
  numChildren: number;
  col?: ParquetSchemaColumn;
} {
  let name = '';
  let numChildren = 0;
  let physicalType: number | undefined;
  let typeLength: number | undefined;
  let repetitionType = 1;
  let convertedType: number | undefined;
  let scale: number | undefined;
  let precision: number | undefined;
  let isString = false;
  let isDecimal = false;
  let isDate = false;
  let timestampUnit: 'ms' | 'us' | 'ns' | undefined;
  let integerSigned: boolean | undefined;
  let integerBitWidth: number | undefined;

  r.readStruct((fid, ftype) => {
    switch (fid) {
      case 1:
        physicalType = r.readZigZag32();
        break;
      case 2:
        typeLength = r.readZigZag32();
        break;
      case 3:
        repetitionType = r.readZigZag32();
        break;
      case 4:
        name = r.readString();
        break;
      case 5:
        numChildren = r.readZigZag32();
        break;
      case 6:
        convertedType = r.readZigZag32();
        if (convertedType === 0) isString = true;
        if (convertedType === 5) isDecimal = true;
        if (convertedType === 6) isDate = true;
        if (convertedType === 9) timestampUnit = 'ms';
        if (convertedType === 10) timestampUnit = 'us';
        break;
      case 7:
        scale = r.readZigZag32();
        break;
      case 8:
        precision = r.readZigZag32();
        break;
      case 10:
        r.readStruct((ltId, ltType) => {
          if (ltId === 1) {
            isString = true;
            r.skipField(ltType);
          } else if (ltId === 5) {
            isDecimal = true;
            r.readStruct((dfId, dfType) => {
              if (dfId === 1) scale = r.readZigZag32();
              else if (dfId === 2) precision = r.readZigZag32();
              else r.skipField(dfType);
            });
          } else if (ltId === 6) {
            isDate = true;
            r.skipField(ltType);
          } else if (ltId === 8) {
            r.readStruct((tfId, tfType) => {
              if (tfId === 2) {
                r.readStruct((uId, uType) => {
                  if (uId === 1) timestampUnit = 'ms';
                  else if (uId === 2) timestampUnit = 'us';
                  else if (uId === 3) timestampUnit = 'ns';
                  r.skipField(uType);
                });
              } else {
                r.skipField(tfType);
              }
            });
          } else if (ltId === 9) {
            r.readStruct((ifId, ifType) => {
              if (ifId === 1) integerBitWidth = r.readByte();
              else if (ifId === 2) integerSigned = ifType === 1;
              else r.skipField(ifType);
            });
          } else {
            r.skipField(ltType);
          }
        });
        break;
      default:
        r.skipField(ftype);
    }
  });

  if (physicalType === undefined) return { name, numChildren };
  return {
    name,
    numChildren,
    col: {
      name,
      physicalType,
      typeLength,
      repetitionType,
      convertedType,
      scale,
      precision,
      isString,
      isDecimal,
      isDate,
      timestampUnit,
      integerSigned,
      integerBitWidth,
    },
  };
}

function parseStatistics(r: CompactReader): ColumnStatistics {
  const stats: ColumnStatistics = {};
  let legacyMin: Buffer | undefined;
  let legacyMax: Buffer | undefined;
  r.readStruct((fid, ftype) => {
    switch (fid) {
      case 1:
        legacyMax = r.readBinary();
        break;
      case 2:
        legacyMin = r.readBinary();
        break;
      case 3:
        stats.nullCount = r.readZigZag64();
        break;
      case 5:
        stats.maxBytes = r.readBinary();
        break;
      case 6:
        stats.minBytes = r.readBinary();
        break;
      default:
        r.skipField(ftype);
    }
  });
  if (stats.minBytes === undefined && legacyMin !== undefined) stats.minBytes = legacyMin;
  if (stats.maxBytes === undefined && legacyMax !== undefined) stats.maxBytes = legacyMax;
  return stats;
}

function parseColumnMetaData(r: CompactReader): {
  type: number;
  encodings: number[];
  path: string[];
  codec: number;
  numValues: number;
  totalCompressedSize: number;
  dataPageOffset: number;
  dictionaryPageOffset?: number;
  statistics?: ColumnStatistics;
} {
  let type = 0;
  const encodings: number[] = [];
  const path: string[] = [];
  let codec = 0;
  let numValues = 0;
  let totalCompressedSize = 0;
  let dataPageOffset = 0;
  let dictionaryPageOffset: number | undefined;
  let statistics: ColumnStatistics | undefined;

  r.readStruct((fid, ftype) => {
    switch (fid) {
      case 1:
        type = r.readZigZag32();
        break;
      case 2: {
        const { count } = r.readListHeader();
        for (let i = 0; i < count; i++) encodings.push(r.readZigZag32());
        break;
      }
      case 3: {
        const { count } = r.readListHeader();
        for (let i = 0; i < count; i++) path.push(r.readString());
        break;
      }
      case 4:
        codec = r.readZigZag32();
        break;
      case 5:
        numValues = r.readZigZag64();
        break;
      case 7:
        totalCompressedSize = r.readZigZag64();
        break;
      case 9:
        dataPageOffset = r.readZigZag64();
        break;
      case 11:
        dictionaryPageOffset = r.readZigZag64();
        break;
      case 12:
        statistics = parseStatistics(r);
        break;
      default:
        r.skipField(ftype);
    }
  });
  return {
    type,
    encodings,
    path,
    codec,
    numValues,
    totalCompressedSize,
    dataPageOffset,
    dictionaryPageOffset,
    statistics,
  };
}

function parseColumnChunk(r: CompactReader): ColumnChunkMeta {
  let meta: Omit<ColumnChunkMeta, 'offsetIndexOffset' | 'offsetIndexLength' | 'columnIndexOffset' | 'columnIndexLength'> = {
    type: 0,
    encodings: [],
    path: [],
    codec: 0,
    numValues: 0,
    totalCompressedSize: 0,
    dataPageOffset: 0,
  };
  let offsetIndexOffset: number | undefined;
  let offsetIndexLength: number | undefined;
  let columnIndexOffset: number | undefined;
  let columnIndexLength: number | undefined;

  r.readStruct((fid, ftype) => {
    switch (fid) {
      case 3:
        meta = parseColumnMetaData(r);
        break;
      case 4:
        offsetIndexOffset = r.readZigZag64();
        break;
      case 5:
        offsetIndexLength = r.readZigZag32();
        break;
      case 6:
        columnIndexOffset = r.readZigZag64();
        break;
      case 7:
        columnIndexLength = r.readZigZag32();
        break;
      default:
        r.skipField(ftype);
    }
  });
  return {
    ...meta,
    offsetIndexOffset,
    offsetIndexLength,
    columnIndexOffset,
    columnIndexLength,
  };
}

function parseFileMetaData(buf: Buffer): FileMetaData {
  const r = new CompactReader(buf);
  let numRows = 0;
  const elements: { name: string; numChildren: number; col?: ParquetSchemaColumn }[] = [];
  const rowGroups: RowGroupMeta[] = [];

  r.readStruct((fid, ftype) => {
    switch (fid) {
      case 2: {
        const { count } = r.readListHeader();
        for (let i = 0; i < count; i++) elements.push(parseSchemaElement(r));
        break;
      }
      case 3:
        numRows = r.readZigZag64();
        break;
      case 4: {
        const { count } = r.readListHeader();
        for (let i = 0; i < count; i++) {
          let rgNumRows = 0;
          const columns: ColumnChunkMeta[] = [];
          r.readStruct((rfid, rftype) => {
            if (rfid === 1) {
              const lc = r.readListHeader().count;
              for (let c = 0; c < lc; c++) columns.push(parseColumnChunk(r));
            } else if (rfid === 3) {
              rgNumRows = r.readZigZag64();
            } else {
              r.skipField(rftype);
            }
          });
          rowGroups.push({ numRows: rgNumRows, columns });
        }
        break;
      }
      default:
        r.skipField(ftype);
    }
  });

  // Extract flat top-level leaf columns (supporting standard relational tables cleanly)
  const columns: ParquetSchemaColumn[] = [];
  for (let i = 1; i < elements.length; i++) {
    const el = elements[i]!;
    if (el.numChildren > 0 || !el.col) {
      fail('remote_unsupported_schema', 'Remote Parquet lookup requires flat non-nested columns.', 422);
    }
    columns.push(el.col);
  }
  return { numRows, columns, rowGroups };
}

interface ColumnIndexMeta {
  nullPages: boolean[];
  minValues: Buffer[];
  maxValues: Buffer[];
}

function parseColumnIndex(buf: Buffer): ColumnIndexMeta {
  const r = new CompactReader(buf);
  const nullPages: boolean[] = [];
  const minValues: Buffer[] = [];
  const maxValues: Buffer[] = [];
  r.readStruct((fid, ftype) => {
    if (fid === 1) {
      const { count } = r.readListHeader();
      for (let i = 0; i < count; i++) nullPages.push(r.readByte() === 1);
    } else if (fid === 2) {
      const { count } = r.readListHeader();
      for (let i = 0; i < count; i++) minValues.push(r.readBinary());
    } else if (fid === 3) {
      const { count } = r.readListHeader();
      for (let i = 0; i < count; i++) maxValues.push(r.readBinary());
    } else {
      r.skipField(ftype);
    }
  });
  return { nullPages, minValues, maxValues };
}

interface PageLocation {
  offset: number;
  compressedPageSize: number;
  firstRowIndex: number;
}

function parseOffsetIndex(buf: Buffer): PageLocation[] {
  const r = new CompactReader(buf);
  const locs: PageLocation[] = [];
  r.readStruct((fid, ftype) => {
    if (fid === 1) {
      const { count } = r.readListHeader();
      for (let i = 0; i < count; i++) {
        let offset = 0;
        let compressedPageSize = 0;
        let firstRowIndex = 0;
        r.readStruct((pfid, pftype) => {
          if (pfid === 1) offset = r.readZigZag64();
          else if (pfid === 2) compressedPageSize = r.readZigZag32();
          else if (pfid === 3) firstRowIndex = r.readZigZag64();
          else r.skipField(pftype);
        });
        locs.push({ offset, compressedPageSize, firstRowIndex });
      }
    } else {
      r.skipField(ftype);
    }
  });
  return locs;
}

interface ParsedPageHeader {
  type: number;
  uncompressedSize: number;
  compressedSize: number;
  numValues: number;
  encoding: number;
  defLevelsByteLen?: number;
  repLevelsByteLen?: number;
  isCompressedV2?: boolean;
  headerLength: number;
}

function parsePageHeader(buf: Buffer, offset = 0): ParsedPageHeader {
  const r = new CompactReader(buf);
  r.pos = offset;
  let type = 0;
  let uncompressedSize = 0;
  let compressedSize = 0;
  let numValues = 0;
  let encoding = 0;
  let defLevelsByteLen: number | undefined;
  let repLevelsByteLen: number | undefined;
  let isCompressedV2: boolean | undefined;

  r.readStruct((fid, ftype) => {
    switch (fid) {
      case 1:
        type = r.readZigZag32();
        break;
      case 2:
        uncompressedSize = r.readZigZag32();
        break;
      case 3:
        compressedSize = r.readZigZag32();
        break;
      case 5:
        r.readStruct((dfid, dftype) => {
          if (dfid === 1) numValues = r.readZigZag32();
          else if (dfid === 2) encoding = r.readZigZag32();
          else r.skipField(dftype);
        });
        break;
      case 7:
        r.readStruct((dfid, dftype) => {
          if (dfid === 1) numValues = r.readZigZag32();
          else if (dfid === 2) encoding = r.readZigZag32();
          else r.skipField(dftype);
        });
        break;
      case 8:
        isCompressedV2 = true;
        r.readStruct((dfid, dftype) => {
          if (dfid === 1) numValues = r.readZigZag32();
          else if (dfid === 4) encoding = r.readZigZag32();
          else if (dfid === 5) defLevelsByteLen = r.readZigZag32();
          else if (dfid === 6) repLevelsByteLen = r.readZigZag32();
          else if (dfid === 7) isCompressedV2 = dftype === 1;
          else r.skipField(dftype);
        });
        break;
      default:
        r.skipField(ftype);
    }
  });
  return {
    type,
    uncompressedSize,
    compressedSize,
    numValues,
    encoding,
    defLevelsByteLen,
    repLevelsByteLen,
    isCompressedV2,
    headerLength: r.pos - offset,
  };
}

// --- Pure-TS Snappy Decompression & Codec Dispatch ---

function snappyDecompress(src: Buffer): Buffer {
  let pos = 0;
  let outLen = 0;
  let shift = 0;
  for (;;) {
    if (pos >= src.length) throw new Error('Truncated Snappy header');
    const b = src[pos++]!;
    outLen |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  const dst = Buffer.allocUnsafe(outLen);
  let outPos = 0;
  while (pos < src.length) {
    const tag = src[pos++]!;
    const kind = tag & 0x03;
    if (kind === 0) {
      let litLen = (tag >> 2) + 1;
      if (litLen > 60) {
        const extraBytes = litLen - 60;
        litLen = 0;
        for (let i = 0; i < extraBytes; i++) {
          litLen |= (src[pos++] ?? 0) << (8 * i);
        }
        litLen += 1;
      }
      src.copy(dst, outPos, pos, pos + litLen);
      pos += litLen;
      outPos += litLen;
    } else {
      let len: number;
      let off: number;
      if (kind === 1) {
        len = ((tag >> 2) & 0x07) + 4;
        off = ((tag >> 5) << 8) | src[pos++]!;
      } else if (kind === 2) {
        len = (tag >> 2) + 1;
        off = src.readUInt16LE(pos);
        pos += 2;
      } else {
        len = (tag >> 2) + 1;
        off = src.readUInt32LE(pos);
        pos += 4;
      }
      if (off <= 0 || outPos - off < 0) throw new Error('Invalid Snappy copy offset');
      for (let i = 0; i < len; i++) {
        dst[outPos] = dst[outPos - off]!;
        outPos++;
      }
    }
  }
  if (outPos !== outLen) throw new Error('Snappy decompressed length mismatch');
  return dst;
}

function decompressPage(codec: number, payload: Buffer, _uncompressedSize: number): Buffer {
  switch (codec) {
    case 0:
      return payload;
    case 1:
      return snappyDecompress(payload);
    case 2:
      return gunzipSync(payload);
    case 6:
      return zstdDecompressSync(payload);
    default:
      throw new Error(`Unsupported Parquet compression codec ${codec}`);
  }
}

// --- RLE / Bit-Packed Hybrid & Parquet Value Decoders ---

function readRleBitPackedHybrid(buf: Buffer, start: number, end: number, bitWidth: number, count: number): number[] {
  const out = new Array<number>(count);
  if (bitWidth === 0) {
    out.fill(0);
    return out;
  }
  let pos = start;
  let idx = 0;
  const byteWidth = Math.ceil(bitWidth / 8);
  const mask = (1 << bitWidth) - 1;

  while (idx < count && pos < end) {
    let header = 0;
    let shift = 0;
    for (;;) {
      const b = buf[pos++]!;
      header |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    if ((header & 1) === 0) {
      const runLen = header >>> 1;
      let val = 0;
      for (let i = 0; i < byteWidth; i++) {
        val |= (buf[pos++] ?? 0) << (8 * i);
      }
      val &= mask;
      for (let k = 0; k < runLen && idx < count; k++) out[idx++] = val;
    } else {
      const numGroups = header >>> 1;
      const totalPacked = numGroups * 8;
      let bitAcc = 0;
      let bitCnt = 0;
      const totalBytes = Math.ceil((totalPacked * bitWidth) / 8);
      const endByte = Math.min(end, pos + totalBytes);
      let emitted = 0;
      while (emitted < totalPacked && idx < count) {
        while (bitCnt < bitWidth && pos < endByte) {
          bitAcc |= buf[pos++]! << bitCnt;
          bitCnt += 8;
        }
        if (bitCnt < bitWidth) break;
        out[idx++] = bitAcc & mask;
        bitAcc >>>= bitWidth;
        bitCnt -= bitWidth;
        emitted++;
      }
      pos = endByte;
    }
  }
  while (idx < count) out[idx++] = 0;
  return out;
}

function decodeDecimalBigInt(bytes: Buffer): bigint {
  if (bytes.length === 0) return 0n;
  const negative = (bytes[0]! & 0x80) !== 0;
  let val = 0n;
  for (const b of bytes) val = (val << 8n) | BigInt(b);
  if (negative) {
    val -= 1n << BigInt(bytes.length * 8);
  }
  return val;
}

function formatDecimalString(raw: bigint, scale: number): string {
  if (scale <= 0) return raw.toString();
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const digits = abs.toString().padStart(scale + 1, '0');
  const split = digits.length - scale;
  return `${neg ? '-' : ''}${digits.slice(0, split)}.${digits.slice(split)}`;
}

type RawScalar = bigint | number | boolean | string | Buffer;

function decodePlainScalar(col: ParquetSchemaColumn, buf: Buffer, pos: number, fixedLen?: number): { val: RawScalar; next: number } {
  switch (col.physicalType) {
    case 1:
      return { val: buf.readInt32LE(pos), next: pos + 4 };
    case 2:
      return { val: buf.readBigInt64LE(pos), next: pos + 8 };
    case 4:
      return { val: buf.readFloatLE(pos), next: pos + 4 };
    case 5:
      return { val: buf.readDoubleLE(pos), next: pos + 8 };
    case 6: {
      const len = buf.readInt32LE(pos);
      const slice = buf.subarray(pos + 4, pos + 4 + len);
      return { val: col.isString ? slice.toString('utf8') : Buffer.from(slice), next: pos + 4 + len };
    }
    case 7: {
      const len = fixedLen ?? col.typeLength ?? 0;
      const slice = buf.subarray(pos, pos + len);
      return { val: Buffer.from(slice), next: pos + len };
    }
    default:
      throw new Error(`Unsupported Parquet physical type ${col.physicalType}`);
  }
}

function decodePlainValues(col: ParquetSchemaColumn, buf: Buffer, start: number, count: number): RawScalar[] {
  const out: RawScalar[] = [];
  if (col.physicalType === 0) {
    for (let i = 0; i < count; i++) {
      const b = buf[start + (i >> 3)]!;
      out.push(((b >> (i & 7)) & 1) === 1);
    }
    return out;
  }
  let pos = start;
  for (let i = 0; i < count; i++) {
    const item = decodePlainScalar(col, buf, pos);
    out.push(item.val);
    pos = item.next;
  }
  return out;
}

function rawToExactAndComparable(col: ParquetSchemaColumn, raw: RawScalar | null): { exact: ExactValue; comp: bigint | number | string | boolean | Buffer | null } {
  if (raw === null) return { exact: null, comp: null };
  if (col.isDecimal) {
    const scale = col.scale ?? 0;
    const rawInt =
      typeof raw === 'bigint' ? raw : typeof raw === 'number' ? BigInt(raw) : decodeDecimalBigInt(raw as Buffer);
    const str = formatDecimalString(rawInt, scale);
    return { exact: { $number: str }, comp: rawInt };
  }
  if (col.isDate) {
    const days = BigInt(raw as number);
    return { exact: { type: 'date', days: { $number: days.toString() } }, comp: days };
  }
  if (col.timestampUnit) {
    const val = typeof raw === 'bigint' ? raw : BigInt(raw as number);
    return { exact: { type: 'timestamp', unit: col.timestampUnit, value: { $number: val.toString() } }, comp: val };
  }
  if (typeof raw === 'boolean') return { exact: raw, comp: raw };
  if (typeof raw === 'string') return { exact: raw, comp: raw };
  if (Buffer.isBuffer(raw)) {
    return { exact: { type: 'binary', encoding: 'base64', value: raw.toString('base64') }, comp: raw };
  }
  if (typeof raw === 'bigint') return { exact: { $number: raw.toString() }, comp: raw };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      fail('owner_unsupported_type', 'Remote Parquet contains non-finite float values.', 422);
    }
    const lexeme = Object.is(raw, -0) ? '-0' : String(raw);
    return { exact: { $number: lexeme }, comp: raw };
  }
  return { exact: String(raw), comp: String(raw) };
}

function statBytesToComparable(col: ParquetSchemaColumn, bytes: Buffer): bigint | number | string | boolean | Buffer | null {
  switch (col.physicalType) {
    case 0:
      return bytes[0] !== 0;
    case 1: {
      const v = BigInt(bytes.readInt32LE(0));
      return col.isDecimal ? v : col.isDate ? v : Number(v);
    }
    case 2: {
      const v = bytes.readBigInt64LE(0);
      return v;
    }
    case 4:
      return bytes.readFloatLE(0);
    case 5:
      return bytes.readDoubleLE(0);
    case 6:
      return col.isString ? bytes.toString('utf8') : bytes;
    case 7:
      return col.isDecimal ? decodeDecimalBigInt(bytes) : bytes;
    default:
      return null;
  }
}

function parseFilterComparable(col: ParquetSchemaColumn, rawVal: unknown): bigint | number | string | boolean | Buffer | null {
  if (rawVal === null || rawVal === undefined) return null;
  let val = rawVal;
  if (typeof val === 'object' && val !== null && '$number' in val) {
    val = (val as { $number: string }).$number;
  }
  if (col.isDecimal) {
    const scale = col.scale ?? 0;
    const text = String(val).trim();
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
    if (!m) fail('invalid_parameters', `Invalid decimal filter value for ${col.name}.`, 400);
    const neg = m[1] === '-';
    const whole = m[2]!;
    const frac = (m[3] ?? '').padEnd(scale, '0').slice(0, scale);
    const scaled = BigInt(whole + frac);
    return neg ? -scaled : scaled;
  }
  if (col.isDate) {
    if (typeof val === 'number' || typeof val === 'bigint') return BigInt(val);
    const ms = Date.parse(`${String(val)}T00:00:00Z`);
    if (!Number.isFinite(ms)) fail('invalid_parameters', `Invalid date filter value for ${col.name}.`, 400);
    return BigInt(Math.trunc(ms / 86_400_000));
  }
  if (col.timestampUnit) {
    if (typeof val === 'number' || typeof val === 'bigint') return BigInt(val);
    const text = String(val).trim();
    if (/^-?\d+$/.test(text)) return BigInt(text);
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) fail('invalid_parameters', `Invalid timestamp filter value for ${col.name}.`, 400);
    if (col.timestampUnit === 'ms') return BigInt(ms);
    if (col.timestampUnit === 'us') return BigInt(ms) * 1000n;
    return BigInt(ms) * 1_000_000n;
  }
  if (col.physicalType === 0) return Boolean(val);
  if (col.physicalType === 1) return col.isDecimal || col.isDate ? BigInt(val as any) : Number(val);
  if (col.physicalType === 2) return BigInt(val as any);
  if (col.physicalType === 4 || col.physicalType === 5) return Number(val);
  if (col.physicalType === 6) return col.isString ? String(val) : Buffer.from(String(val));
  return String(val);
}

function compareValues(a: bigint | number | string | boolean | Buffer, b: bigint | number | string | boolean | Buffer): number {
  if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'bigint' && typeof b === 'number') return a < BigInt(Math.trunc(b)) ? -1 : Number(a) < b ? -1 : Number(a) > b ? 1 : 0;
  if (typeof a === 'number' && typeof b === 'bigint') return -compareValues(b, a);
  if (typeof a === 'boolean' && typeof b === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return Buffer.compare(a, b);
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function rangeMayMatchFilter(
  col: ParquetSchemaColumn,
  minBytes: Buffer | undefined,
  maxBytes: Buffer | undefined,
  filter: RemoteFilterSpec,
): boolean {
  if (!minBytes || !maxBytes) return true;
  const mn = statBytesToComparable(col, minBytes);
  const mx = statBytesToComparable(col, maxBytes);
  if (mn === null || mx === null) return true;
  if (filter.op === 'in') {
    const arr = Array.isArray(filter.value) ? filter.value : [];
    return arr.some((item) => {
      const target = parseFilterComparable(col, item);
      return target !== null && compareValues(mn, target) <= 0 && compareValues(target, mx) <= 0;
    });
  }
  const target = parseFilterComparable(col, filter.value);
  if (target === null) return true;
  if (filter.op === 'eq') return compareValues(mn, target) <= 0 && compareValues(target, mx) <= 0;
  if (filter.op === 'gt') return compareValues(mx, target) > 0;
  if (filter.op === 'gte') return compareValues(mx, target) >= 0;
  if (filter.op === 'lt') return compareValues(mn, target) < 0;
  if (filter.op === 'lte') return compareValues(mn, target) <= 0;
  return true;
}

function scalarMatchesFilter(
  col: ParquetSchemaColumn,
  comp: bigint | number | string | boolean | Buffer | null,
  filter: RemoteFilterSpec,
): boolean {
  if (filter.op === 'in') {
    const arr = Array.isArray(filter.value) ? filter.value : [];
    return arr.some((item) => {
      const target = parseFilterComparable(col, item);
      return comp === null ? target === null : target !== null && compareValues(comp, target) === 0;
    });
  }
  const target = parseFilterComparable(col, filter.value);
  if (comp === null) {
    if (filter.op === 'eq') return target === null;
    if (filter.op === 'ne') return target !== null;
    return false;
  }
  if (target === null) return filter.op === 'ne';
  const cmp = compareValues(comp, target);
  if (filter.op === 'eq') return cmp === 0;
  if (filter.op === 'ne') return cmp !== 0;
  if (filter.op === 'lt') return cmp < 0;
  if (filter.op === 'lte') return cmp <= 0;
  if (filter.op === 'gt') return cmp > 0;
  if (filter.op === 'gte') return cmp >= 0;
  return true;
}

// --- Bounded HTTP Range Client with Span Caching ---

class HttpRangeSession {
  private spans: { start: number; endExcl: number; buf: Buffer }[] = [];
  rangeRequests = 0;
  bytesFetched = 0;
  fileSize = 0;
  etag = '';

  constructor(
    private readonly url: string,
    private readonly expectedByteSize: number | undefined,
    private readonly maxRequests: number,
    private readonly maxBytesFetched: number,
    private readonly deadline: number,
    private readonly signal?: AbortSignal,
    allowInsecureHttp = false,
  ) {
    validateRemoteParquetUrl(url, allowInsecureHttp);
  }

  private checkLimits(nextBytes: number) {
    if (this.signal?.aborted) {
      throw new ViewerError('read_interrupted', 'Remote read aborted by caller.', 408);
    }
    if (Date.now() >= this.deadline) {
      throw new ViewerError('read_interrupted', 'Remote read exceeded deadline.', 408);
    }
    if (this.rangeRequests >= this.maxRequests) {
      throw new ViewerError('remote_budget', 'Remote Parquet Range request limit reached.', 409);
    }
    if (this.bytesFetched + nextBytes > this.maxBytesFetched) {
      throw new ViewerError('remote_budget', 'Remote Parquet byte fetch limit reached.', 413);
    }
  }

  private async httpRange(start: number, endIncl: number): Promise<{ body: Buffer; totalSize: number }> {
    const reqLen = endIncl - start + 1;
    this.checkLimits(reqLen);
    this.rangeRequests++;
    let resp: Response;
    const remaining = Math.max(50, this.deadline - Date.now());
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new ViewerError('read_interrupted', 'Remote HTTP Range timed out.', 408)), remaining);
    const onAbort = () => ctrl.abort(this.signal?.reason);
    this.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      resp = await fetch(this.url, {
        method: 'GET',
        headers: {
          Range: `bytes=${start}-${endIncl}`,
          'Accept-Encoding': 'identity',
        },
        redirect: 'manual',
        signal: ctrl.signal,
      });
    } catch (err: any) {
      clearTimeout(timer);
      this.signal?.removeEventListener('abort', onAbort);
      if (err instanceof ViewerError) throw err;
      throw new ViewerError('read_interrupted', `Remote Range request failed: ${err?.message ?? err}`, 502);
    }
    clearTimeout(timer);
    this.signal?.removeEventListener('abort', onAbort);

    if (resp.status >= 300 && resp.status < 400) {
      throw new ViewerError('remote_incomplete', 'Remote Parquet redirects are refused.', 409);
    }
    const etagHdr = resp.headers.get('etag');
    if (etagHdr) {
      this.etag = etagHdr.replace(/^W\//, '').replace(/^"|"$/g, '');
    }
    let arrBuf: ArrayBuffer;
    try {
      arrBuf = await resp.arrayBuffer();
    } catch (err: any) {
      throw new ViewerError('read_interrupted', `Remote Range body interrupted: ${err?.message ?? err}`, 502);
    }
    let body = Buffer.from(arrBuf);
    let totalSize: number;
    if (resp.status === 206) {
      const cr = resp.headers.get('content-range') ?? '';
      const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/.exec(cr.trim());
      if (!m || Number(m[1]) !== start || Number(m[2]) !== start + body.length - 1 || body.length !== reqLen) {
        throw new ViewerError('remote_incomplete', 'Remote server returned an invalid or truncated byte range.', 409);
      }
      totalSize = Number(m[3]);
    } else if (resp.status === 200 && start === 0) {
      totalSize = body.length;
      if (body.length > this.maxBytesFetched) {
        throw new ViewerError('remote_budget', 'Remote full payload exceeds byte budget.', 413);
      }
      body = body.subarray(0, Math.min(body.length, endIncl + 1));
    } else {
      throw new ViewerError('remote_incomplete', `Remote Parquet server returned HTTP ${resp.status}.`, 409);
    }

    if (this.expectedByteSize !== undefined && totalSize !== this.expectedByteSize) {
      throw new ViewerError('integrity_mismatch', 'Remote Parquet byte size disagrees with catalog pin.', 409);
    }
    this.bytesFetched += body.length;
    this.spans.push({ start, endExcl: start + body.length, buf: body });
    return { body, totalSize };
  }

  async initTail(): Promise<Buffer> {
    let total = this.expectedByteSize;
    if (total === undefined) {
      this.checkLimits(0);
      this.rangeRequests++;
      let resp: Response;
      try {
        resp = await fetch(this.url, { method: 'HEAD', redirect: 'manual', signal: this.signal });
      } catch (err: any) {
        throw new ViewerError('read_interrupted', `Remote HEAD interrupted: ${err?.message ?? err}`, 502);
      }
      if (!resp.ok) {
        throw new ViewerError('remote_incomplete', `Remote HEAD failed with HTTP ${resp.status}.`, 409);
      }
      const cl = resp.headers.get('content-length');
      if (!cl || !/^\d+$/.test(cl) || Number(cl) < 12) {
        throw new ViewerError('remote_incomplete', 'Remote Parquet lacks a valid Content-Length.', 409);
      }
      total = Number(cl);
      const headEtag = resp.headers.get('etag');
      if (headEtag) {
        this.etag = headEtag.replace(/^W\//, '').replace(/^"|"$/g, '');
      }
    }
    if (total < 12) {
      throw new ViewerError('remote_incomplete', 'Remote Parquet is too small.', 409);
    }
    this.fileSize = total;
    const tailLen = Math.min(16384, total);
    const { body } = await this.httpRange(total - tailLen, total - 1);
    return body;
  }

  async readRange(start: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    const endExcl = Math.min(this.fileSize, start + length);
    for (const sp of this.spans) {
      if (sp.start <= start && endExcl <= sp.endExcl) {
        return sp.buf.subarray(start - sp.start, endExcl - sp.start);
      }
    }
    const { body } = await this.httpRange(start, endExcl - 1);
    return body;
  }
}

function decodeColumnChunkWithCodec(
  col: ParquetSchemaColumn,
  codec: number,
  dictBuf: Buffer | null,
  dataSegments: { buf: Buffer; firstRowIndex: number }[],
  totalRowsInRg: number,
): Map<number, RawScalar | null> {
  let dictionary: RawScalar[] | null = null;
  if (dictBuf) {
    const hdr = parsePageHeader(dictBuf, 0);
    if (hdr.type === 2) {
      const raw = dictBuf.subarray(hdr.headerLength, hdr.headerLength + hdr.compressedSize);
      const payload = decompressPage(codec, raw, hdr.uncompressedSize);
      dictionary = decodePlainValues(col, payload, 0, hdr.numValues);
    }
  }

  const out = new Map<number, RawScalar | null>();
  for (const seg of dataSegments) {
    let pos = 0;
    let rowCursor = seg.firstRowIndex;
    while (pos < seg.buf.length && rowCursor < totalRowsInRg) {
      const hdr = parsePageHeader(seg.buf, pos);
      const payloadStart = pos + hdr.headerLength;
      const payloadEnd = payloadStart + hdr.compressedSize;
      pos = payloadEnd;
      if (hdr.type === 2) {
        const payload = decompressPage(codec, seg.buf.subarray(payloadStart, payloadEnd), hdr.uncompressedSize);
        dictionary = decodePlainValues(col, payload, 0, hdr.numValues);
        continue;
      }
      if (hdr.type !== 0 && hdr.type !== 3) continue;

      let decompressed: Buffer;
      let valOffset = 0;
      let defLevels: number[];

      if (hdr.type === 0) {
        decompressed = decompressPage(codec, seg.buf.subarray(payloadStart, payloadEnd), hdr.uncompressedSize);
        if (col.repetitionType === 0) {
          defLevels = new Array<number>(hdr.numValues).fill(1);
        } else {
          const defLen = decompressed.readUInt32LE(0);
          defLevels = readRleBitPackedHybrid(decompressed, 4, 4 + defLen, 1, hdr.numValues);
          valOffset = 4 + defLen;
        }
      } else {
        const repLen = hdr.repLevelsByteLen ?? 0;
        const defLen = hdr.defLevelsByteLen ?? 0;
        const rawPage = seg.buf.subarray(payloadStart, payloadEnd);
        if (col.repetitionType === 0) {
          defLevels = new Array<number>(hdr.numValues).fill(1);
        } else {
          defLevels = readRleBitPackedHybrid(rawPage, repLen, repLen + defLen, 1, hdr.numValues);
        }
        const compBody = rawPage.subarray(repLen + defLen);
        decompressed = hdr.isCompressedV2 === false ? compBody : decompressPage(codec, compBody, hdr.uncompressedSize - repLen - defLen);
        valOffset = 0;
      }

      const presentCount = defLevels.reduce((acc, d) => acc + (d > 0 ? 1 : 0), 0);
      let decodedPresent: RawScalar[];
      if (hdr.encoding === 0) {
        decodedPresent = decodePlainValues(col, decompressed, valOffset, presentCount);
      } else if (hdr.encoding === 2 || hdr.encoding === 8) {
        if (!dictionary) throw new Error('Dictionary page missing before dictionary-encoded data page');
        const bitWidth = decompressed[valOffset]!;
        const indices = readRleBitPackedHybrid(decompressed, valOffset + 1, decompressed.length, bitWidth, presentCount);
        decodedPresent = indices.map((idx) => dictionary![idx]!);
      } else if (hdr.encoding === 3 && col.physicalType === 0) {
        const rleLen = decompressed.readUInt32LE(valOffset);
        const bits = readRleBitPackedHybrid(decompressed, valOffset + 4, valOffset + 4 + rleLen, 1, presentCount);
        decodedPresent = bits.map((b) => b !== 0);
      } else {
        throw new Error(`Unsupported Parquet page encoding ${hdr.encoding}`);
      }

      let pIdx = 0;
      for (let i = 0; i < hdr.numValues && rowCursor < totalRowsInRg; i++) {
        out.set(rowCursor++, defLevels[i]! > 0 ? decodedPresent[pIdx++]! : null);
      }
    }
  }
  return out;
}

// --- Bounded in-memory Parquet footer metadata cache ---

export interface CachedParquetFooter {
  fileMeta: FileMetaData;
  footerStart: number;
  footerLen: number;
  fileSize: number;
  etag: string;
  columnIndices: Map<string, ColumnIndexMeta>;
  offsetIndices: Map<string, PageLocation[]>;
}

const MAX_PARQUET_FOOTER_CACHE_ENTRIES = 64;
const parquetFooterCache = new Map<string, CachedParquetFooter>();
const latestEtagByUrl = new Map<string, { etag: string; byteSize: number }>();

export function clearParquetFooterCache(): void {
  parquetFooterCache.clear();
  latestEtagByUrl.clear();
}

export function getParquetFooterCacheSize(): number {
  return parquetFooterCache.size;
}

function footerCacheKey(url: string, etag: string, byteSize: number): string {
  return `${url}\0${etag}\0${byteSize}`;
}

export function getCachedParquetFooter(url: string, etag: string, byteSize: number): CachedParquetFooter | undefined {
  const key = footerCacheKey(url, etag, byteSize);
  const entry = parquetFooterCache.get(key);
  if (entry) {
    parquetFooterCache.delete(key);
    parquetFooterCache.set(key, entry);
  }
  return entry;
}

export function setCachedParquetFooter(url: string, etag: string, byteSize: number, entry: CachedParquetFooter): void {
  const key = footerCacheKey(url, etag, byteSize);
  if (parquetFooterCache.size >= MAX_PARQUET_FOOTER_CACHE_ENTRIES) {
    const oldest = parquetFooterCache.keys().next().value;
    if (oldest !== undefined) parquetFooterCache.delete(oldest);
  }
  parquetFooterCache.set(key, entry);
  latestEtagByUrl.set(url, { etag, byteSize });
}

export async function queryRemoteParquetShards(options: RemoteReadOptions): Promise<RemoteReadOutput> {
  const telemetry: RemoteReadTelemetry = {
    rangeRequests: 0,
    bytesFetched: 0,
    fileBytes: 0,
    rowGroupsTotal: 0,
    rowGroupsScanned: 0,
    rowGroupsPruned: 0,
    pagesScanned: 0,
    pagesPruned: 0,
    shardsRead: 0,
  };
  const filters = options.filters ?? [];
  const sort = options.sort ?? [];
  const disclosedSet = options.disclosedColumns ? new Set(options.disclosedColumns) : null;

  if (options.columns) {
    if (options.columns.length === 0) fail('invalid_request', 'columns cannot be empty.');
    if (disclosedSet && options.columns.some((c) => !disclosedSet.has(c))) {
      fail('disclosure_withheld', 'Requested projection includes undisclosed columns.', 403);
    }
  }
  for (const f of filters) {
    if (disclosedSet && !disclosedSet.has(f.column)) {
      fail('disclosure_withheld', `Filter column ${f.column} is withheld.`, 403);
    }
  }
  for (const s of sort) {
    if (disclosedSet && !disclosedSet.has(s.column)) {
      fail('disclosure_withheld', `Sort column ${s.column} is withheld.`, 403);
    }
  }

  const matched: {
    shardIdx: number;
    rowIdx: number;
    projected: ExactObject;
    sortComps: (bigint | number | string | boolean | Buffer | null)[];
  }[] = [];
  let outputColumns: string[] | undefined;
  let earlyExit = false;

  const maxReq = options.maxRequests ?? 64;
  const maxBytes = options.maxBytesFetched ?? 16 * 1024 * 1024;

  try {
    for (let shardIdx = 0; shardIdx < options.shards.length; shardIdx++) {
      const shard = options.shards[shardIdx]!;
      const session = new HttpRangeSession(
        shard.url,
        shard.byteSize,
        Math.max(1, maxReq - telemetry.rangeRequests),
        Math.max(1, maxBytes - telemetry.bytesFetched),
        options.deadline,
        options.signal,
        options.allowInsecureHttp ?? false,
      );

      // Check bounded in-memory Parquet footer metadata cache keyed by (url, etag, byteSize)
      const candidateEtag = shard.etag ?? latestEtagByUrl.get(shard.url)?.etag ?? '';
      const candidateByteSize = shard.byteSize ?? latestEtagByUrl.get(shard.url)?.byteSize;
      let cachedFooter =
        candidateByteSize !== undefined
          ? getCachedParquetFooter(shard.url, candidateEtag, candidateByteSize)
          : undefined;

      let fileMeta: FileMetaData;
      let footerStart: number;

      if (cachedFooter) {
        session.fileSize = cachedFooter.fileSize;
        session.etag = cachedFooter.etag;
        telemetry.fileBytes += cachedFooter.fileSize;
        telemetry.shardsRead++;
        telemetry.rowGroupsTotal += cachedFooter.fileMeta.rowGroups.length;
        fileMeta = cachedFooter.fileMeta;
        footerStart = cachedFooter.footerStart;
      } else {
        const tailBuf = await session.initTail();
        telemetry.fileBytes += session.fileSize;
        if (tailBuf.subarray(tailBuf.length - 4).toString('ascii') !== 'PAR1') {
          throw new ViewerError('remote_incomplete', 'Remote file is missing Parquet PAR1 trailer.', 409);
        }
        const footerLen = tailBuf.readUInt32LE(tailBuf.length - 8);
        footerStart = session.fileSize - 8 - footerLen;
        if (footerLen <= 0 || footerStart < 4) {
          throw new ViewerError('remote_incomplete', 'Remote Parquet footer length is invalid.', 409);
        }
        const footerBuf = await session.readRange(footerStart, footerLen);
        fileMeta = parseFileMetaData(footerBuf);
        telemetry.shardsRead++;
        telemetry.rowGroupsTotal += fileMeta.rowGroups.length;

        cachedFooter = {
          fileMeta,
          footerStart,
          footerLen,
          fileSize: session.fileSize,
          etag: session.etag,
          columnIndices: new Map(),
          offsetIndices: new Map(),
        };
        setCachedParquetFooter(shard.url, session.etag, session.fileSize, cachedFooter);
      }

      const colIndexByName = new Map(fileMeta.columns.map((c, idx) => [c.name, idx]));
      const allCols = fileMeta.columns.map((c) => c.name);
      const projCols = options.columns
        ? [...new Set(options.columns)]
        : options.disclosedColumns
          ? [...options.disclosedColumns]
          : allCols;
      for (const c of projCols) {
        if (!colIndexByName.has(c)) fail('unknown_column', `Unknown Parquet column ${c}.`, 400);
      }
      for (const f of filters) {
        if (!colIndexByName.has(f.column)) fail('unknown_column', `Unknown filter column ${f.column}.`, 400);
      }
      for (const s of sort) {
        if (!colIndexByName.has(s.column)) fail('unknown_column', `Unknown sort column ${s.column}.`, 400);
      }
      if (!outputColumns) outputColumns = projCols;

      const neededCols = [...new Set([...projCols, ...filters.map((f) => f.column), ...sort.map((s) => s.column)])];

      for (let rgIdx = 0; rgIdx < fileMeta.rowGroups.length; rgIdx++) {
        const rg = fileMeta.rowGroups[rgIdx]!;
        const rgSurvives = filters.every((f) => {
          const ci = colIndexByName.get(f.column)!;
          const stats = rg.columns[ci]?.statistics;
          return rangeMayMatchFilter(fileMeta.columns[ci]!, stats?.minBytes, stats?.maxBytes, f);
        });
        if (!rgSurvives) {
          telemetry.rowGroupsPruned++;
          continue;
        }
        telemetry.rowGroupsScanned++;

        // Page-index pruning if filter + needed columns expose OffsetIndex & ColumnIndex
        let survivingRowIntervals: { startRow: number; endRow: number }[] | null = null;
        const canPagePrune =
          filters.length > 0 &&
          filters.every((f) => {
            const cm = rg.columns[colIndexByName.get(f.column)!]!;
            return cm.columnIndexOffset !== undefined && cm.offsetIndexOffset !== undefined;
          }) &&
          neededCols.every((c) => rg.columns[colIndexByName.get(c)!]!.offsetIndexOffset !== undefined);

        const offsetIndexCache = new Map<string, PageLocation[]>();

        if (canPagePrune) {
          let allowedPages: boolean[] | null = null;
          let filterPageLocs: PageLocation[] | undefined;

          for (const f of filters) {
            const cIdx = colIndexByName.get(f.column)!;
            const colMeta = fileMeta.columns[cIdx]!;
            const chunkMeta = rg.columns[cIdx]!;
            const ciKey = `${rgIdx}:${cIdx}:${chunkMeta.columnIndexOffset}:${chunkMeta.columnIndexLength}`;
            let ciMeta = cachedFooter?.columnIndices.get(ciKey);
            if (!ciMeta) {
              const ciBuf = await session.readRange(chunkMeta.columnIndexOffset!, chunkMeta.columnIndexLength!);
              ciMeta = parseColumnIndex(ciBuf);
              cachedFooter?.columnIndices.set(ciKey, ciMeta);
            }
            if (!filterPageLocs) {
              const oiKey = `${rgIdx}:${cIdx}:${chunkMeta.offsetIndexOffset}:${chunkMeta.offsetIndexLength}`;
              filterPageLocs = cachedFooter?.offsetIndices.get(oiKey);
              if (!filterPageLocs) {
                const oiBuf = await session.readRange(chunkMeta.offsetIndexOffset!, chunkMeta.offsetIndexLength!);
                filterPageLocs = parseOffsetIndex(oiBuf);
                cachedFooter?.offsetIndices.set(oiKey, filterPageLocs);
              }
              offsetIndexCache.set(f.column, filterPageLocs);
            }
            const pageCount = ciMeta.minValues.length;
            if (!allowedPages) allowedPages = new Array<boolean>(pageCount).fill(true);
            for (let p = 0; p < pageCount && p < allowedPages.length; p++) {
              if (!allowedPages[p]) continue;
              if (ciMeta.nullPages[p]) {
                allowedPages[p] = false;
                continue;
              }
              if (!rangeMayMatchFilter(colMeta, ciMeta.minValues[p], ciMeta.maxValues[p], f)) {
                allowedPages[p] = false;
              }
            }
          }

          if (allowedPages && filterPageLocs && filterPageLocs.length === allowedPages.length) {
            survivingRowIntervals = [];
            for (let p = 0; p < allowedPages.length; p++) {
              if (allowedPages[p]) {
                telemetry.pagesScanned++;
                const startRow = filterPageLocs[p]!.firstRowIndex;
                const endRow =
                  p + 1 < filterPageLocs.length ? filterPageLocs[p + 1]!.firstRowIndex : rg.numRows;
                survivingRowIntervals.push({ startRow, endRow });
              } else {
                telemetry.pagesPruned++;
              }
            }
            if (survivingRowIntervals.length === 0) continue;
          }
        }

        const colValues = new Map<string, Map<number, RawScalar | null>>();
        for (const colName of neededCols) {
          const cIdx = colIndexByName.get(colName)!;
          const colMeta = fileMeta.columns[cIdx]!;
          const chunkMeta = rg.columns[cIdx]!;
          const hasDict = chunkMeta.dictionaryPageOffset !== undefined && chunkMeta.dictionaryPageOffset > 0;
          const dictStart = hasDict ? chunkMeta.dictionaryPageOffset! : undefined;

          if (survivingRowIntervals && chunkMeta.offsetIndexOffset !== undefined) {
            let locs = offsetIndexCache.get(colName);
            if (!locs) {
              const oiKey = `${rgIdx}:${cIdx}:${chunkMeta.offsetIndexOffset}:${chunkMeta.offsetIndexLength}`;
              locs = cachedFooter?.offsetIndices.get(oiKey);
              if (!locs) {
                const oiBuf = await session.readRange(chunkMeta.offsetIndexOffset!, chunkMeta.offsetIndexLength!);
                locs = parseOffsetIndex(oiBuf);
                cachedFooter?.offsetIndices.set(oiKey, locs);
              }
            }
            let dictBuf: Buffer | null = null;
            if (dictStart !== undefined) {
              const dictLen = Math.max(0, (locs[0]?.offset ?? chunkMeta.dataPageOffset) - dictStart);
              if (dictLen > 0) dictBuf = await session.readRange(dictStart, dictLen);
            }
            const segs: { buf: Buffer; firstRowIndex: number }[] = [];
            for (let p = 0; p < locs.length; p++) {
              const pStart = locs[p]!.firstRowIndex;
              const pEnd = p + 1 < locs.length ? locs[p + 1]!.firstRowIndex : rg.numRows;
              const overlaps = survivingRowIntervals.some((iv) => pStart < iv.endRow && pEnd > iv.startRow);
              if (!overlaps) continue;
              const buf = await session.readRange(locs[p]!.offset, locs[p]!.compressedPageSize);
              segs.push({ buf, firstRowIndex: pStart });
            }
            colValues.set(colName, decodeColumnChunkWithCodec(colMeta, chunkMeta.codec, dictBuf, segs, rg.numRows));
          } else {
            telemetry.pagesScanned++;
            const chunkStart =
              dictStart !== undefined ? Math.min(dictStart, chunkMeta.dataPageOffset) : chunkMeta.dataPageOffset;
            const chunkEnd = Math.min(chunkStart + chunkMeta.totalCompressedSize, footerStart);
            const fullChunk = await session.readRange(chunkStart, Math.max(0, chunkEnd - chunkStart));
            colValues.set(
              colName,
              decodeColumnChunkWithCodec(
                colMeta,
                chunkMeta.codec,
                null,
                [{ buf: fullChunk, firstRowIndex: 0 }],
                rg.numRows,
              ),
            );
          }
        }

        const candidateRowIds = survivingRowIntervals
          ? survivingRowIntervals.flatMap((iv) =>
              Array.from({ length: iv.endRow - iv.startRow }, (_, i) => iv.startRow + i),
            )
          : Array.from({ length: rg.numRows }, (_, i) => i);

        for (const rIdx of candidateRowIds) {
          let rowOk = true;
          for (const f of filters) {
            const cIdx = colIndexByName.get(f.column)!;
            const colMeta = fileMeta.columns[cIdx]!;
            const rawCell = colValues.get(f.column)?.get(rIdx) ?? null;
            const { comp } = rawToExactAndComparable(colMeta, rawCell);
            if (!scalarMatchesFilter(colMeta, comp, f)) {
              rowOk = false;
              break;
            }
          }
          if (!rowOk) continue;

          const projected: ExactObject = {};
          for (const pCol of projCols) {
            const cIdx = colIndexByName.get(pCol)!;
            const { exact } = rawToExactAndComparable(
              fileMeta.columns[cIdx]!,
              colValues.get(pCol)?.get(rIdx) ?? null,
            );
            projected[pCol] = exact;
          }
          const sortComps = sort.map((s) => {
            const cIdx = colIndexByName.get(s.column)!;
            return rawToExactAndComparable(fileMeta.columns[cIdx]!, colValues.get(s.column)?.get(rIdx) ?? null).comp;
          });
          matched.push({ shardIdx, rowIdx: rIdx, projected, sortComps });

          if (sort.length === 0 && !options.pointLookup && matched.length >= (options.offset ?? 0) + options.limit) {
            earlyExit = true;
            break;
          }
        }
        if (earlyExit) break;
      }

      telemetry.rangeRequests += session.rangeRequests;
      telemetry.bytesFetched += session.bytesFetched;
      if (earlyExit) break;
    }
  } catch (err: any) {
    if (err instanceof ViewerError && (err.code === 'read_interrupted' || err.code === 'remote_incomplete' || err.code === 'remote_budget')) {
      const outcome = err.code === 'read_interrupted' ? 'interrupted' : 'incomplete';
      return {
        outcome,
        rows: [],
        columns: outputColumns ?? [...(options.columns ?? [])],
        totalMatched: 0,
        hasMore: false,
        telemetry,
        reason: err.message,
      };
    }
    throw err;
  }

  if (options.pointLookup && matched.length > 1) {
    return {
      outcome: 'ambiguous',
      rows: [],
      columns: outputColumns ?? [],
      totalMatched: matched.length,
      hasMore: false,
      telemetry,
      reason: 'Compound-key point lookup matched multiple rows.',
    };
  }

  if (sort.length > 0) {
    matched.sort((a, b) => {
      for (let i = 0; i < sort.length; i++) {
        const av = a.sortComps[i] ?? null;
        const bv = b.sortComps[i] ?? null;
        if (av === null && bv === null) continue;
        if (av === null) return 1;
        if (bv === null) return -1;
        const cmp = compareValues(av, bv);
        if (cmp !== 0) return sort[i]!.direction === 'desc' ? -cmp : cmp;
      }
      if (a.shardIdx !== b.shardIdx) return a.shardIdx - b.shardIdx;
      return a.rowIdx - b.rowIdx;
    });
  }

  const offset = options.offset ?? 0;
  const page = matched.slice(offset, offset + options.limit);
  const rows = page.map((item) => item.projected);
  const hasMore = earlyExit || offset + page.length < matched.length;
  const outcome = page.length === 0 ? 'exhausted_empty' : hasMore ? 'more' : 'complete';
  return {
    outcome,
    rows,
    columns: outputColumns ?? [],
    totalMatched: matched.length,
    hasMore,
    ...(hasMore ? { nextOffset: offset + page.length } : {}),
    telemetry,
  };
}
