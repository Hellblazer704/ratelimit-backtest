/** Counts indexed by small integers, growing as needed. */
export class Counter {
  private values = new Uint32Array(256);

  add(index: number): void {
    if (index >= this.values.length) {
      const larger = new Uint32Array(Math.max(index + 1, this.values.length * 2));
      larger.set(this.values);
      this.values = larger;
    }
    this.values[index]!++;
  }

  get(index: number): number {
    return this.values[index] ?? 0;
  }
}
