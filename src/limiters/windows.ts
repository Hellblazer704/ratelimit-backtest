import { KeyedState } from './keyed-state.js';
import { ALLOW, BLOCK, type Limiter, type Verdict } from './types.js';

export interface FixedWindowOptions {
  limit: number;
  windowMs: number;
  /**
   * "epoch": windows start at multiples of the window length (the window number is part of the key).
   * "first": a window starts at a key's first request. Limiters that do this with
   * INCR and PEXPIRE can differ from this one in the exact millisecond a window
   * ends, where Redis itself may or may not have deleted the key.
   */
  align: 'epoch' | 'first';
}

/** Matches redis/fixed-window.lua. */
export class FixedWindow implements Limiter {
  private readonly states: KeyedState<{ start: number; count: number }>;

  constructor(private readonly options: FixedWindowOptions) {
    this.states = new KeyedState((s, now) => this.expired(s.start, now));
  }

  get size(): number {
    return this.states.size;
  }

  decide(key: string, now: number): Verdict {
    const { limit, windowMs, align } = this.options;
    let state = this.states.get(key);
    if (state === undefined || this.expired(state.start, now)) {
      const start = align === 'epoch' ? now - (now % windowMs) : now;
      state = { start, count: 0 };
      this.states.insert(key, state, now);
    }
    if (state.count >= limit) return BLOCK;
    state.count++;
    return ALLOW;
  }

  private expired(start: number, now: number): boolean {
    return now >= start + this.options.windowMs;
  }
}

export interface SlidingCounterOptions {
  limit: number;
  windowMs: number;
  /** Whether blocked requests also use up the limit. */
  count: 'allowed' | 'all';
  /**
   * "exact" compares the weighted sum without rounding.
   * "upstash" floors the previous window's share, in the same floating-point
   * steps as @upstash/ratelimit.
   */
  weighting: 'exact' | 'upstash';
}

/** Two epoch-aligned counters, with the older one weighted by its overlap. Matches redis/sliding-counter.lua. */
export class SlidingWindowCounter implements Limiter {
  private readonly states: KeyedState<{ index: number; current: number; previous: number }>;

  constructor(private readonly options: SlidingCounterOptions) {
    this.states = new KeyedState((s, now) => Math.floor(now / options.windowMs) - s.index > 1);
  }

  get size(): number {
    return this.states.size;
  }

  decide(key: string, now: number): Verdict {
    const { limit, windowMs, count, weighting } = this.options;
    const index = Math.floor(now / windowMs);
    let state = this.states.get(key);
    if (state === undefined) {
      state = { index, current: 0, previous: 0 };
      this.states.insert(key, state, now);
    } else if (state.index !== index) {
      state.previous = state.index === index - 1 ? state.current : 0;
      state.current = 0;
      state.index = index;
    }
    const elapsed = now % windowMs;
    const blocked =
      weighting === 'upstash'
        ? Math.floor((1 - elapsed / windowMs) * state.previous) + state.current >= limit
        : state.previous * (windowMs - elapsed) + (state.current + 1) * windowMs > limit * windowMs;
    if (!blocked || count === 'all') state.current++;
    return blocked ? BLOCK : ALLOW;
  }
}

export interface SlidingLogOptions {
  limit: number;
  windowMs: number;
  /** Whether blocked requests also use up the limit. */
  count: 'allowed' | 'all';
}

/** Remembers request times. A request exactly one window old no longer counts. Matches redis/sliding-log.lua. */
export class SlidingLog implements Limiter {
  /** Each state is a ring of the newest `limit` counted times; older ones cannot change a decision. */
  private readonly states: KeyedState<{ times: number[]; next: number }>;

  constructor(private readonly options: SlidingLogOptions) {
    this.states = new KeyedState((s, now) => {
      const { limit, windowMs } = options;
      const newest = s.times[(s.next + limit - 1) % limit];
      return newest === undefined || newest <= now - windowMs;
    });
  }

  get size(): number {
    return this.states.size;
  }

  decide(key: string, now: number): Verdict {
    const { limit, windowMs, count } = this.options;
    let state = this.states.get(key);
    if (state === undefined) {
      state = { times: [], next: 0 };
      this.states.insert(key, state, now);
    }
    // `next` is the slot written `limit` counted requests ago, so if that one
    // is still inside the window, the window is full.
    const oldest = state.times[state.next];
    const blocked = oldest !== undefined && oldest > now - windowMs;
    if (!blocked || count === 'all') {
      state.times[state.next] = now;
      state.next = (state.next + 1) % limit;
    }
    return blocked ? BLOCK : ALLOW;
  }
}
