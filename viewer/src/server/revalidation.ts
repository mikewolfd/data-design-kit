import { RefreshGate } from '../lib/refresh-gate';
import { LIMITS } from './shared';

export type WaitUntil = (work: Promise<unknown>) => void;

// Keep the execution context on a request-specific view, never on the shared isolate service.
export function forBackgroundWork<T extends object>(service: T, waitUntil?: WaitUntil): T {
  return waitUntil ? Object.create(service, { waitUntil: { value: waitUntil } }) : service;
}

/** Cancel one wait without cancelling the underlying operation for other readers. */
export async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    throw signal.reason;
  }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Only a validated result enters the caller's cache. A failed refresh never extends its lifetime. */
export class Revalidation<T> {
  private readonly gates = new Map<string, RefreshGate>();

  async read(
    key: string,
    cached: T | undefined,
    checked: number | undefined,
    ttl: number,
    refresh: (background: boolean, signal?: AbortSignal) => Promise<T>,
    waitUntil?: WaitUntil,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const now = Date.now();
    const age = checked === undefined ? -1 : now - checked;
    if (!ttl || cached === undefined || age < 0 || age >= LIMITS.maxStaleMs) {
      this.gates.delete(key);
      return awaitWithAbort(refresh(false, signal), signal);
    }
    if (age < ttl) return cached;

    const gate = RefreshGate.claim(now, this.gates.get(key));
    if (!gate) return cached;
    this.gates.delete(key);
    if (this.gates.size >= LIMITS.catalogs * 4) this.gates.delete(this.gates.keys().next().value!);
    this.gates.set(key, gate);
    const work = (async () => {
      try {
        await refresh(true);
        if (this.gates.get(key) === gate) this.gates.delete(key);
      } catch {
        gate.failed(Date.now());
      }
    })();
    waitUntil?.(work);
    return cached;
  }
}
