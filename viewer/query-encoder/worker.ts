import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  createEncoderRuntime,
  type CachedEncodeProps,
  type EncoderContext,
  type EncoderEnv,
} from './encode-core';
import { initSync, Tier1EncoderHandle } from './engine.mjs';
import module from './.engine/vpack_enc_bg.wasm';

declare module 'cloudflare:workers' {
  export class WorkerEntrypoint<Env = unknown, Props = unknown> {
    protected readonly ctx: { props: Props; waitUntil?(promise: Promise<unknown>): void };
    protected readonly env: Env;
    constructor(ctx: { props: Props; waitUntil?(promise: Promise<unknown>): void }, env: Env);
    fetch(request: Request): Response | Promise<Response>;
  }
}

let wasmReady = false;

const runtime = createEncoderRuntime({
  async loadWasm() {
    if (!wasmReady) {
      initSync({ module });
      wasmReady = true;
    }
    return (bytes) => Tier1EncoderHandle.fromFsq1Bytes(bytes);
  },
  async sha256(bytes) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  },
});

export class CachedEncode extends WorkerEntrypoint<EncoderEnv, CachedEncodeProps> {
  async fetch(request: Request): Promise<Response> {
    return runtime.cachedEncodeFetch(request, this.env, this.ctx);
  }
}

export default {
  fetch(request: Request, env: EncoderEnv, ctx?: EncoderContext): Promise<Response> {
    return runtime.fetch(request, env, ctx);
  },
};
