import { limits } from '../../search-server/rows';
import { LIMITS, readBoundedBody } from './shared';

export type IndexFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Bound both headers and body even when a service binding ignores cancellation. */
export async function fetchIndex(
  reach: IndexFetch,
  url: string,
  init: RequestInit,
  caller?: AbortSignal,
  timeoutMs: number = LIMITS.rowSearchMs,
  options?: { readConflictBody?: boolean },
) {
  caller?.throwIfAborted();
  const timeout = new AbortController();
  const signal = caller ? AbortSignal.any([caller, timeout.signal]) : timeout.signal;
  const timer = setTimeout(
    () => timeout.abort(new DOMException('Index request timed out.', 'TimeoutError')),
    timeoutMs,
  );
  let stop: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  async function read() {
    const response = await reach(url, { ...init, signal });
    try {
      signal.throwIfAborted();
      // A refusal or stale pin is authoritative even if the error body never arrives.
      // Older workers also have no capabilities resource.
      const skipBody =
        response.status === 403 ||
        response.status === 413 ||
        (response.status === 409 && !options?.readConflictBody) ||
        (init.method === 'GET' && (response.status === 404 || response.status === 405));
      if (skipBody) return { response, text: '' };
      const bytes = await readBoundedBody(response.body, limits.answerBytes, signal);
      return { response, text: new TextDecoder().decode(bytes) };
    } finally {
      // Also discard responses arriving after the caller has stopped waiting.
      // readBoundedBody cancels its own reader while it holds the stream lock.
      if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    }
  }
  try {
    return await Promise.race([read(), aborted]);
  } finally {
    clearTimeout(timer);
    if (stop) signal.removeEventListener('abort', stop);
  }
}
