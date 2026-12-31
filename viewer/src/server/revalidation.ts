import { LIMITS } from './shared';

export type WaitUntil = (work: Promise<unknown>) => void;

// Keep the execution context on a request-specific view, never on the shared isolate service.
export function forBackgroundWork<T extends object>(service: T, waitUntil?: WaitUntil): T {
  return waitUntil ? Object.create(service, { waitUntil: { value: waitUntil } }) : service;
}

/** Only a validated result enters the caller's cache. A failed refresh never extends its lifetime. */
export class Revalidation<T> {
  private readonly refreshing = new Map<string, Promise<T>>();

  async read(
    key: string,
    cached: T | undefined,
    checked: number | undefined,
    ttl: number,
    refresh: (background: boolean) => Promise<T>,
    waitUntil?: WaitUntil,
  ): Promise<T> {
    if (!ttl || cached === undefined || checked === undefined) return refresh(false);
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
    return background ? cached : pending;
  }
}
