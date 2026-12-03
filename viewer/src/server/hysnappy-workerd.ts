import { snappyUncompress as hyparquetSnappyUncompress } from 'hyparquet';

export function snappyUncompress(input: Uint8Array, outputLength: number): Uint8Array {
  const out = new Uint8Array(outputLength);
  hyparquetSnappyUncompress(input, out);
  return out;
}

export function snappyUncompressor(): (input: Uint8Array, outputLength: number) => Uint8Array {
  return snappyUncompress;
}
