import { KeyedState } from './keyed-state.js';
import { ALLOW, BLOCK, type Limiter, type Verdict } from './types.js';

export interface GcraOptions {
  limit: number;
  windowMs: number;
  /** How many requests may arrive at once from an idle key. */
  burst: number;
}

/**
 * Generic cell rate algorithm in whole microseconds, which stay exact in a
 * double until the year 2255. The spacing between requests is rounded to a
 * microsecond. Matches redis/gcra.lua.
 */
export class Gcra implements Limiter {
  readonly intervalUs: number;
  private readonly toleranceUs: number;
  private readonly states = new KeyedState<{ tat: number }>((s, now) => s.tat <= now * 1000);

  constructor(options: GcraOptions) {
    this.intervalUs = gcraIntervalUs(options.limit, options.windowMs);
    this.toleranceUs = this.intervalUs * options.burst;
  }

  get size(): number {
    return this.states.size;
  }

  decide(key: string, now: number): Verdict {
    const nowUs = now * 1000;
    const state = this.states.get(key);
    const tat = Math.max(state?.tat ?? nowUs, nowUs) + this.intervalUs;
    if (tat - this.toleranceUs > nowUs) return BLOCK;
    if (state) state.tat = tat;
    else this.states.insert(key, { tat }, now);
    return ALLOW;
  }
}

export function gcraIntervalUs(limit: number, windowMs: number): number {
  return Math.round((windowMs * 1000) / limit);
}
