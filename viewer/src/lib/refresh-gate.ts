/** A Worker request can disappear without settling its I/O. Share only retry deadlines. */
export class RefreshGate {
  private constructor(
    private until: number,
    private failures: number,
  ) {}

  /** Each lease is distinct. An abandoned request cannot change a replacement's deadline. */
  static claim(now: number, previous?: RefreshGate): RefreshGate | undefined {
    if (previous && now < previous.until) return;
    return new RefreshGate(now + 30_000, previous?.failures ?? 0);
  }

  failed(now: number) {
    this.until = now + Math.min(30_000, 1000 * 2 ** this.failures);
    this.failures = Math.min(this.failures + 1, 5);
  }
}

export const maxStaleMs = 5 * 60_000;
