import { Decompress } from 'fzstd';
import type { Compressors } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { ViewerError } from './shared';

// 32 MiB accommodates wide-text pages (e.g. hearing transcripts) while still
// bounding single-page and cumulative ZSTD frame memory safely inside Workers' 128 MiB RAM.
export const MAX_PAGE_BYTES = 32 * 1024 * 1024;

function zstdBudget(): never {
  throw new ViewerError('remote_budget', 'Parquet ZSTD page exceeds the bounded read budget.', 413);
}

function invalidZstd(): never {
  throw new ViewerError('remote_incomplete', 'Parquet ZSTD frame or output length is invalid.', 409);
}

function scanZstdFrames(
  input: Uint8Array,
  remaining: () => number,
  decodeFrame?: (start: number, end: number, frameSize: number | undefined) => void,
): void {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let frameBufferBytes = 0;
  let offset = 0;
  while (offset < input.length) {
    // Read one frame at a time so fzstd cannot allocate from an unchecked header.
    // Frame headers and block boundaries follow RFC 8878 §3.1.
    const start = offset;
    if (offset + 5 > input.length) invalidZstd();
    const magic = view.getUint32(offset, true);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      if (offset + 8 > input.length) invalidZstd();
      offset += 8 + view.getUint32(offset + 4, true);
      if (offset > input.length) invalidZstd();
      continue;
    }
    if (magic !== 0xfd2fb528) invalidZstd();
    const descriptor = input[offset + 4]!;
    if (descriptor & 8) invalidZstd();
    offset += 5;
    const singleSegment = (descriptor & 32) !== 0;
    let windowSize = 0;
    if (!singleSegment) {
      if (offset >= input.length) invalidZstd();
      const window = input[offset++]!;
      const base = 2 ** (10 + (window >> 3));
      windowSize = base + (base / 8) * (window & 7);
    }

    offset += [0, 1, 2, 4][descriptor & 3]!; // ZSTD dictionary ID field
    const sizeFlag = descriptor >> 6;
    const sizeBytes = sizeFlag ? 1 << sizeFlag : Number(singleSegment);
    if (offset + sizeBytes > input.length) invalidZstd();
    let frameSize = sizeBytes === 2 ? 256n : 0n;
    for (let i = 0; i < sizeBytes; i++) {
      frameSize += BigInt(input[offset + i]!) << BigInt(8 * i);
    }
    if (frameSize > BigInt(remaining())) zstdBudget();
    offset += sizeBytes;
    if (singleSegment) windowSize = Number(frameSize);
    if (windowSize > MAX_PAGE_BYTES) zstdBudget();
    // fzstd's streaming decoder uses this window for each standard frame.
    frameBufferBytes += windowSize;
    if (frameBufferBytes > 2 * MAX_PAGE_BYTES) zstdBudget();

    const blockLimit = Math.min(windowSize, 128 * 1024);
    let minOutput = 0, maxOutput = 0;
    let block: number;
    do {
      if (offset + 3 > input.length) invalidZstd();
      block = input[offset]! | (input[offset + 1]! << 8) | (input[offset + 2]! << 16);
      const type = (block >> 1) & 3;
      const size = block >> 3;
      if (type === 3 || size > blockLimit) invalidZstd();
      // Raw and run-length blocks declare exact output. Compressed blocks
      // can contribute at most one block, even when reading only a prefix.
      if (type !== 2) minOutput += size;
      maxOutput += type === 2 ? blockLimit : size;
      offset += 3 + (type === 1 ? 1 : size);
    } while (!(block & 1));
    if (descriptor & 4) offset += 4; // Content checksum
    if (offset > input.length) invalidZstd();
    if (sizeBytes && (frameSize < minOutput || frameSize > maxOutput)) invalidZstd();

    decodeFrame?.(start, offset, sizeBytes ? Number(frameSize) : undefined);
  }
}

// Narrow prefix reads require one frame with a verifiable content size. Check
// every block boundary and the decoder window before starting the stream.
export function readZstdPrefix(
  input: Uint8Array, outputLength: number, consume: (chunk: Uint8Array) => boolean,
) {
  let verified = false;
  scanZstdFrames(input, () => outputLength, (start, end, size) => {
    if (start !== 0 || end !== input.length || size === undefined) zstdBudget();
    if (size !== outputLength) invalidZstd();
    verified = true;
  });
  if (!verified) invalidZstd();
  let written = 0;
  const complete = Symbol();
  try {
    new Decompress((chunk) => {
      written += chunk.length;
      if (written > MAX_PAGE_BYTES) zstdBudget();
      // fzstd pushes blocks synchronously and has no separate stop method.
      if (consume(chunk)) throw complete;
    }).push(input, true);
  } catch (error) {
    if (error === complete) return;
    if (error instanceof ViewerError) throw error;
  }
  invalidZstd();
}

function decompressZstd(input: Uint8Array, outputLength: number): Uint8Array {
  if (!Number.isSafeInteger(outputLength) || outputLength < 0) invalidZstd();
  if (outputLength > MAX_PAGE_BYTES) zstdBudget();

  let output: Uint8Array | undefined;
  let written = 0;
  const remaining = () => outputLength - written;
  // Check the full page budget before handing any frame to fzstd.
  scanZstdFrames(input, remaining);
  scanZstdFrames(input, remaining, (start, end, frameSize) => {
    const bytes = output ??= new Uint8Array(outputLength);
    const frameStart = written;
    // The non-streaming API with a supplied buffer returns the buffer even
    // after a short decode. The streaming API reports actual decoded bytes.
    try {
      new Decompress((chunk) => {
        if (chunk.length > outputLength - written) zstdBudget();
        bytes.set(chunk, written);
        written += chunk.length;
      }).push(input.subarray(start, end), true);
    } catch (error) {
      if (error instanceof ViewerError) throw error;
      invalidZstd();
    }
    if (frameSize !== undefined && written - frameStart !== frameSize) invalidZstd();
  });
  if (written !== outputLength) invalidZstd();
  return output ?? new Uint8Array(0);
}

export const parquetCompressors: Compressors = { ...compressors, ZSTD: decompressZstd };
