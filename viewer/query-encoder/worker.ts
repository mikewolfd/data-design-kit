import { createEncoder, type EncoderEnv } from './encode-core';
import { initSync, Tier1EncoderHandle } from './engine.mjs';
import module from './.engine/vpack_enc_bg.wasm';

// A changed binding or model pin must never inherit a previously admitted model.
const handlers = new WeakMap<EncoderEnv, ReturnType<typeof createEncoder>>();
export default {
  fetch(request: Request, env: EncoderEnv) {
    let handler = handlers.get(env);
    if (!handler) {
      handler = createEncoder(env, {
        async loadWasm() {
          initSync({ module });
          return (bytes) => Tier1EncoderHandle.fromFsq1Bytes(bytes);
        },
        async sha256(bytes) {
          const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
          return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
        },
      });
      handlers.set(env, handler);
    }
    return handler(request);
  },
};
