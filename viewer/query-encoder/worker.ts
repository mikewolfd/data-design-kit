import { createEncoderWorker } from './encode-core';
import { initSync, Tier1EncoderHandle } from './engine.mjs';
import module from './.engine/vpack_enc_bg.wasm';

export default createEncoderWorker({
  async loadWasm() {
    initSync({ module });
    return (bytes) => Tier1EncoderHandle.fromFsq1Bytes(bytes);
  },
  async sha256(bytes) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  },
});
