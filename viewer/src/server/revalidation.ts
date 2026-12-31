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
  private readonly refreshing = new Map<string, Promise<T>>();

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
    // Cold and zero-TTL reads belong to just this caller. All shared refreshes run independently.
    if (!ttl || cached === undefined || checked === undefined) return refresh(false, signal);
    const age = Date.now() - checked;
    if (age >= 0 && age < Math.min(ttl, LIMITS.maxStaleMs)) return cached;
    const background = age >= 0 && age < LIMITS.maxStaleMs;
    let pending = this.refreshing.get(key);
    if (!pending) {
      pending = refresh(background).finally(() => this.refreshing.delete(key));
      this.refreshing.set(key, pending);
      if (background) {
        const safe = pending.catch(() => {});
        waitUntil?.(safe);
      }
    }
    return background ? cached : awaitWithAbort(pending, signal);
  }
}
