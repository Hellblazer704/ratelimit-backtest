export type Outcome = 'allow' | 'delay' | 'block';

export interface Verdict {
  readonly outcome: Outcome;
  /** How long nginx would hold the request. Zero unless the outcome is "delay". */
  readonly delayMs: number;
  /** nginx's excess in thousandths of a request; undefined for other limiters. */
  readonly excess?: number;
}

export interface Limiter {
  /**
   * Decides one request. `now` is in whole milliseconds. Every limiter except
   * nginx expects it never to go backwards for a given instance.
   */
  decide(key: string, now: number): Verdict;
  /** Keys currently held in memory. */
  readonly size: number;
}

export const ALLOW: Verdict = Object.freeze({ outcome: 'allow', delayMs: 0 });
export const BLOCK: Verdict = Object.freeze({ outcome: 'block', delayMs: 0 });
