/** Mean and spread of the gaps between a client's requests, without storing them. */
export class GapStats {
  private count = 0;
  private mean = 0;
  private squares = 0;
  private last: number | undefined;

  add(time: number): void {
    if (this.last !== undefined) {
      const gap = time - this.last;
      this.count++;
      const delta = gap - this.mean;
      this.mean += delta / this.count;
      this.squares += delta * (gap - this.mean);
    }
    this.last = time;
  }

  /** Standard deviation divided by the mean; zero when every gap is the same. */
  relativeSpread(): number {
    return this.mean === 0 ? 0 : Math.sqrt(this.squares / this.count) / this.mean;
  }
}

const BITS = 1024;

/** Estimates how many different strings were added, in 128 bytes (linear counting). */
export class DistinctEstimate {
  private bits: Uint32Array | undefined;
  private set = 0;

  add(text: string): void {
    this.bits ??= new Uint32Array(BITS / 32);
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    // FNV-1a mixes its low bits poorly; fold the high ones in.
    hash ^= hash >>> 15;
    const index = (hash >>> 0) % BITS;
    const mask = 1 << (index & 31);
    if ((this.bits[index >> 5]! & mask) !== 0) return;
    this.bits[index >> 5]! |= mask;
    this.set++;
  }

  /** Good to a few percent up to about 2,000 strings; levels off near 7,000. */
  estimate(): number {
    return this.set === BITS ? BITS * Math.log(BITS) : -BITS * Math.log(1 - this.set / BITS);
  }
}
