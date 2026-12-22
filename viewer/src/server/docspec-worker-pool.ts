import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fail, ViewerError } from './catalog-store';

/** Time allowed for a worker to start and open its catalog. */
export const WORKER_START_MS = 30_000;
export const MAX_WORKER_STDOUT_LINE = 8 * 1024 * 1024;

/** Single long-lived `docspec owner-worker` child process with serialized JSON-line RPC calls. */
export class DocSpecNativeWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
    }
  >();
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly docspecBinary: string,
    private readonly initParams: Record<string, unknown>,
  ) {}

  private setReferenced(referenced: boolean) {
    if (!this.child) return;
    if (referenced) {
      this.child.ref();
      (this.child.stdout as any)?.ref?.();
      (this.child.stderr as any)?.ref?.();
      (this.child.stdin as any)?.ref?.();
    } else {
      this.child.unref();
      (this.child.stdout as any)?.unref?.();
      (this.child.stderr as any)?.unref?.();
      (this.child.stdin as any)?.unref?.();
    }
  }

  private killChild(reason: Error) {
    const proc = this.child;
    this.child = null;
    this.buffer = '';
    for (const [, waiter] of this.pending) {
      waiter.reject(reason);
    }
    this.pending.clear();
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }, 500);
      timer.unref();
    }
  }

  private async ensureStarted(deadline: number, signal?: AbortSignal): Promise<any> {
    if (this.closed) fail('owner_unavailable', 'DocSpecCatalogOwner is closed.', 503);
    if (this.child) return undefined;

    const proc = spawn(this.docspecBinary, ['owner-worker'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = proc;

    let stderrTail = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
    });
    proc.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      if (this.buffer.length > MAX_WORKER_STDOUT_LINE) {
        this.killChild(
          new ViewerError('adapter_budget', 'Owner worker response exceeded byte cap.', 413),
        );
        return;
      }
      let newlineIdx = this.buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx);
        this.buffer = this.buffer.slice(newlineIdx + 1);
        newlineIdx = this.buffer.indexOf('\n');
        if (!line.trim()) continue;
        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          this.killChild(
            new ViewerError('adapter_transport', 'Malformed JSON from owner worker.', 502),
          );
          return;
        }
        const waiter = this.pending.get(parsed.id);
        if (!waiter) continue;
        this.pending.delete(parsed.id);
        if (parsed.ok) {
          waiter.resolve(parsed.result);
        } else {
          const err = parsed.error ?? {};
          waiter.reject(
            new ViewerError(
              typeof err.code === 'string' ? err.code : 'owner_unavailable',
              typeof err.message === 'string' ? err.message : 'Owner worker error.',
              typeof err.status === 'number' ? err.status : 409,
            ),
          );
        }
      }
    });
    proc.once('error', (err) => {
      this.killChild(
        new ViewerError('owner_unavailable', `Failed to start owner worker: ${err.message}`, 503),
      );
    });
    proc.once('close', (code) => {
      if (this.child === proc) {
        this.killChild(
          new ViewerError(
            'owner_unavailable',
            `Owner worker exited unexpectedly (code ${code})${stderrTail ? `: ${stderrTail.trim()}` : ''}`,
            503,
          ),
        );
      }
    });
    proc.stdin.on('error', () => {});

    const initResult = await this.sendRaw('init', this.initParams, deadline, signal);
    if (this.pending.size === 0) this.setReferenced(false);
    return initResult;
  }

  private sendRaw(
    method: string,
    params: Record<string, unknown>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<any> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new ViewerError('owner_deadline', 'Owner request aborted.', 408),
      );
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return Promise.reject(
        new ViewerError('owner_deadline', 'The owner deadline elapsed before dispatch.', 408),
      );
    }
    const proc = this.child!;
    const id = this.nextId++;
    this.setReferenced(true);

    return new Promise((resolveCall, rejectCall) => {
      const onAbort = () => {
        cleanup();
        const reason =
          signal?.reason ??
          new ViewerError(
            'owner_deadline',
            'Owner request cancelled; worker recycled cleanly.',
            408,
          );
        this.killChild(
          reason instanceof Error ? reason : new ViewerError('owner_deadline', String(reason), 408),
        );
        rejectCall(reason);
      };
      const timer = setTimeout(() => {
        cleanup();
        const timeoutErr = new ViewerError(
          'owner_deadline',
          'The owner deadline elapsed; worker recycled cleanly.',
          408,
        );
        this.killChild(timeoutErr);
        rejectCall(timeoutErr);
      }, Math.max(1, remainingMs));

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          if (this.pending.size === 0) this.setReferenced(false);
          resolveCall(value);
        },
        reject: (err) => {
          cleanup();
          if (this.pending.size === 0) this.setReferenced(false);
          rejectCall(err);
        },
      });

      signal?.addEventListener('abort', onAbort, { once: true });
      proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  async init(deadline = Date.now() + WORKER_START_MS): Promise<any> {
    return this.ensureStarted(deadline);
  }

  call(
    method: string,
    params: Record<string, unknown>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<any> {
    const run = async () => {
      await this.ensureStarted(deadline, signal);
      return this.sendRaw(method, params, deadline, signal);
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.child;
    this.child = null;
    for (const [, waiter] of this.pending) {
      waiter.reject(new ViewerError('owner_unavailable', 'Owner closed.', 503));
    }
    this.pending.clear();
    if (!proc) return;
    proc.ref();
    await new Promise<void>((resolveDone) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
        resolveDone();
      }, 500);
      proc.once('close', () => {
        clearTimeout(killTimer);
        resolveDone();
      });
      try {
        proc.stdin.end();
      } catch {
        proc.kill('SIGTERM');
      }
    });
  }
}

/** Bounded pool of `DocSpecNativeWorker` processes for concurrent owner reads and queries. */
export class DocSpecNativeWorkerPool {
  private slots: Array<{ worker: DocSpecNativeWorker; busy: boolean }> = [];
  private waiters: Array<{
    resolve: (slot: { worker: DocSpecNativeWorker; busy: boolean }) => void;
    reject: (err: Error) => void;
  }> = [];
  private closed = false;
  private readonly maxWorkers: number;

  constructor(
    private readonly binary: string,
    private readonly workerConfig: ConstructorParameters<typeof DocSpecNativeWorker>[1],
    maxConcurrent: number,
  ) {
    this.maxWorkers = Math.max(1, Math.min(16, maxConcurrent));
  }

  async init(deadline = Date.now() + WORKER_START_MS): Promise<any> {
    if (this.closed) fail('owner_unavailable', 'DocSpecCatalogOwner is closed.', 503);
    if (this.slots.length > 0) {
      return await this.slots[0]!.worker.init(deadline);
    }
    const primary = new DocSpecNativeWorker(this.binary, this.workerConfig);
    this.slots.push({ worker: primary, busy: false });
    return await primary.init(deadline);
  }

  private async acquireSlot(
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ worker: DocSpecNativeWorker; busy: boolean }> {
    if (this.closed) fail('owner_unavailable', 'DocSpecCatalogOwner is closed.', 503);
    if (signal?.aborted) throw signal.reason ?? new ViewerError('owner_deadline', 'Cancelled.', 408);
    const idle = this.slots.find((s) => !s.busy);
    if (idle) {
      idle.busy = true;
      return idle;
    }
    if (this.slots.length < this.maxWorkers) {
      const worker = new DocSpecNativeWorker(this.binary, this.workerConfig);
      const slot = { worker, busy: true };
      this.slots.push(slot);
      try {
        await worker.init(deadline);
      } catch (err) {
        const idx = this.slots.indexOf(slot);
        if (idx !== -1) this.slots.splice(idx, 1);
        await worker.close().catch(() => {});
        throw err;
      }
      return slot;
    }
    return await new Promise((resolveSlot, rejectSlot) => {
      const waiter = {
        resolve: (slot: { worker: DocSpecNativeWorker; busy: boolean }) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolveSlot(slot);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          rejectSlot(err);
        },
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        waiter.reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new ViewerError('owner_deadline', 'Cancelled while waiting for owner worker.', 408),
        );
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        waiter.reject(
          new ViewerError('owner_deadline', 'Owner worker pool acquisition timed out.', 408),
        );
      }, Math.max(1, deadline - Date.now()));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private releaseSlot(slot: { worker: DocSpecNativeWorker; busy: boolean }) {
    if (this.closed) {
      slot.busy = false;
      return;
    }
    const next = this.waiters.shift();
    if (next) {
      next.resolve(slot);
    } else {
      slot.busy = false;
    }
  }

  async call(
    method: string,
    params: Record<string, unknown>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<any> {
    const slot = await this.acquireSlot(deadline, signal);
    try {
      return await slot.worker.call(method, params, deadline, signal);
    } finally {
      this.releaseSlot(slot);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const closing = this.waiters.splice(0, this.waiters.length);
    for (const waiter of closing) {
      waiter.reject(new ViewerError('owner_unavailable', 'DocSpecCatalogOwner closed.', 503));
    }
    await Promise.all(this.slots.map((slot) => slot.worker.close().catch(() => {})));
    this.slots.length = 0;
  }
}
