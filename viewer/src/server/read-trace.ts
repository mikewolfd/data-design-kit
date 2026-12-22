/** Opt-in timings for one read. Never record keys, URLs, object names or headers. */
type RangeTiming = {
  role: 'index' | 'source';
  via: 'http' | 'object';
  start: number;
  length: number;
  atMs: number;
  ms?: number;
  ok?: boolean;
};

export class ReadTrace {
  private readonly started = performance.now();
  private readonly ranges: RangeTiming[] = [];
  private truncated = 0;
  containerMs?: number;
  catalogMs?: number;

  elapsed(): number {
    return Math.round(performance.now() - this.started);
  }

  range(role: RangeTiming['role'], via: RangeTiming['via'], start: number, length: number) {
    // Bound memory and response header size even for scans with thousands of requests.
    if (this.ranges.length >= 32) {
      this.truncated++;
      return;
    }
    const timing: RangeTiming = { role, via, start, length, atMs: this.elapsed() };
    this.ranges.push(timing);
    return (ok: boolean) => {
      timing.ms = this.elapsed() - timing.atMs;
      timing.ok = ok;
    };
  }

  write(headers: Headers): void {
    const totalMs = this.elapsed();
    headers.set('Server-Timing', `ddk;dur=${totalMs}`);
    headers.set('X-DDK-Range-Timing', JSON.stringify({
      totalMs, containerMs: this.containerMs, catalogMs: this.catalogMs,
      ranges: this.ranges, truncated: this.truncated,
    }));
  }
}
