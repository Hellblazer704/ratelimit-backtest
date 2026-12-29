/**
 * Per-key state that forgets idle keys. A sweep runs only when the map has
 * doubled since the last one, so its cost is spread over the inserts, and it
 * removes only entries that the limiter says behave like a missing key.
 */
export class KeyedState<S> {
  private readonly map = new Map<string, S>();
  private nextSweep = 1024;

  constructor(private readonly isIdle: (state: S, now: number) => boolean) {}

  get size(): number {
    return this.map.size;
  }

  get(key: string): S | undefined {
    return this.map.get(key);
  }

  insert(key: string, state: S, now: number): void {
    if (this.map.size >= this.nextSweep) {
      for (const [k, s] of this.map) if (this.isIdle(s, now)) this.map.delete(k);
      this.nextSweep = Math.max(1024, this.map.size * 2);
    }
    this.map.set(key, state);
  }
}
