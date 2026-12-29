import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Limiter } from '../src/limiters/types.js';
import { createLimiter, parsePolicy } from '../src/policy.js';

const make = (text: string): Limiter => createLimiter(parsePolicy(text));
const outcomes = (limiter: Limiter, times: number[], key = 'k'): string => times.map((t) => limiter.decide(key, t).outcome[0]).join('');

describe('nginx', () => {
  it('allows one request per interval without a burst', () => {
    expect(outcomes(make('nginx:rate=1r/s'), [0, 999, 1000, 1001, 2000])).toBe('ababa');
  });

  it('truncates per-minute rates to thousandths of a request per second', () => {
    // 1r/m is stored as 16, so a minute drains 0.960 of a request.
    const limiter = make('nginx:rate=1r/m');
    expect(outcomes(limiter, [0, 60_000, 62_499, 62_500])).toBe('abba');
  });

  it('passes, delays and rejects at the delay= and burst= thresholds', () => {
    const limiter = make('nginx:rate=5r/s,burst=12,delay=8');
    const verdicts = Array.from({ length: 14 }, () => limiter.decide('k', 0));
    expect(verdicts.map((v) => v.outcome[0]).join('')).toBe('aaaaaaaaaddddb');
    expect(verdicts[9]).toEqual({ outcome: 'delay', delayMs: 200, excess: 9000 });
    expect(verdicts[13]).toEqual({ outcome: 'block', delayMs: 0, excess: 13_000 });
  });

  it('reports a delay that rounds down to nothing as passed', () => {
    const limiter = make('nginx:rate=1000r/s,burst=2');
    limiter.decide('k', 0);
    expect(limiter.decide('k', 0)).toEqual({ outcome: 'delay', delayMs: 1, excess: 1000 });
    const fast = make('nginx:rate=5000r/s,burst=2');
    fast.decide('k', 0);
    expect(fast.decide('k', 0)).toEqual({ outcome: 'allow', delayMs: 0, excess: 1000 });
  });

  it('treats small steps back in time as no time, and large ones as one millisecond', () => {
    const small = make('nginx:rate=1000r/s,burst=1,nodelay');
    small.decide('k', 100_000);
    expect(small.decide('k', 99_000).excess).toBe(1000);
    const large = make('nginx:rate=1000r/s,burst=1,nodelay');
    large.decide('k', 100_000);
    expect(large.decide('k', 30_000).excess).toBe(0);
  });

  it('forgets a drained key after a minute only when another key is created', () => {
    const quiet = make('nginx:rate=1r/m');
    expect(outcomes(quiet, [0, 62_499])).toBe('ab');
    const busy = make('nginx:rate=1r/m');
    busy.decide('k', 0);
    busy.decide('other', 62_499);
    expect(busy.decide('k', 62_499).outcome).toBe('allow');
  });
});

describe('windows', () => {
  it('aligns fixed windows to the epoch or to the first request', () => {
    expect(outcomes(make('fixed:limit=1,window=1s'), [900, 999, 1000])).toBe('aba');
    expect(outcomes(make('fixed:limit=1,window=1s,align=first'), [900, 1000, 1899, 1900, 1901])).toBe('abbba');
  });

  it('weights the previous window by its overlap', () => {
    const limiter = make('sliding-counter:limit=4,window=1s');
    expect(outcomes(limiter, [0, 0, 0, 0, 0])).toBe('aaaab');
    // 4 * 0.75 + 1 = 4 fits exactly at 1250; one millisecond earlier it does not.
    expect(outcomes(limiter, [1249, 1250, 1250])).toBe('bab');
  });

  it('drops a request from the sliding log exactly one window later', () => {
    expect(outcomes(make('sliding-log:limit=2,window=1s'), [0, 500, 999, 1000, 1499, 1500])).toBe('aababa');
  });

  it('can count blocked requests, which keeps a persistent client blocked', () => {
    const times = [0, 600, 1200, 1800, 2400];
    expect(outcomes(make('sliding-log:limit=1,window=1s'), times)).toBe('ababa');
    expect(outcomes(make('sliding-log:limit=1,window=1s,count=all'), times)).toBe('abbbb');
  });
});

describe('gcra', () => {
  it('allows the burst, then one request per interval', () => {
    expect(outcomes(make('gcra:limit=10,window=1s,burst=3'), [0, 0, 0, 0, 99, 100, 100, 200])).toBe('aaabbaba');
  });
});

/** Request gaps chosen to land on and next to window edges. */
const gaps = fc.array(fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 300 }), fc.constantFrom(999, 1000, 1001, 2000, 61_000)), { maxLength: 300 });
const toTimes = (g: number[], start = 1_700_000_000_000): number[] => g.map((gap) => (start += gap));

describe('properties', () => {
  it('sliding log never allows more than the limit in any window', async () => {
    await fc.assert(
      fc.property(gaps, fc.integer({ min: 1, max: 8 }), (g, limit) => {
        const limiter = make(`sliding-log:limit=${limit},window=1s`);
        const allowed = toTimes(g).filter((t) => limiter.decide('k', t).outcome === 'allow');
        for (let i = limit; i < allowed.length; i++) expect(allowed[i]! - allowed[i - limit]!).toBeGreaterThanOrEqual(1000);
      }),
    );
  });

  it('sliding log agrees with a direct count of remembered requests', async () => {
    await fc.assert(
      fc.property(gaps, fc.integer({ min: 1, max: 8 }), fc.constantFrom('allowed', 'all'), (g, limit, count) => {
        const limiter = make(`sliding-log:limit=${limit},window=1s,count=${count}`);
        const seen: number[] = [];
        for (const t of toTimes(g)) {
          const expected = seen.filter((s) => s > t - 1000).length < limit;
          expect(limiter.decide('k', t).outcome === 'allow').toBe(expected);
          if (expected || count === 'all') seen.push(t);
        }
      }),
    );
  });

  it('GCRA agrees with a token bucket when the interval is a whole number of milliseconds', async () => {
    await fc.assert(
      fc.property(gaps, fc.integer({ min: 1, max: 6 }), (g, burst) => {
        const limiter = make(`gcra:limit=10,window=1s,burst=${burst}`);
        let tokens = burst * 100; // in units of a hundredth of a request; one is added each millisecond
        let last = 0;
        for (const t of toTimes(g)) {
          tokens = Math.min(burst * 100, tokens + (last === 0 ? 0 : t - last));
          last = t;
          const expected = tokens >= 100;
          if (expected) tokens -= 100;
          expect(limiter.decide('k', t).outcome === 'allow').toBe(expected);
        }
      }),
    );
  });

  it('nginx never lets more through than its burst plus its rate', async () => {
    await fc.assert(
      fc.property(gaps, fc.integer({ min: 1, max: 50 }), fc.integer({ min: 0, max: 10 }), (g, rate, burst) => {
        const limiter = make(`nginx:rate=${rate}r/s${burst ? `,burst=${burst}` : ''},nodelay`);
        const times = toTimes(g);
        const allowed = times.filter((t) => limiter.decide('k', t).outcome !== 'block').length;
        const elapsed = times.length ? times.at(-1)! - times[0]! : 0;
        // Truncating the leak can only make nginx stricter, never looser.
        expect(allowed).toBeLessThanOrEqual(burst + 1 + (rate * elapsed) / 1000);
      }),
    );
  });

  it.each(['nginx:rate=5r/s,burst=3,nodelay', 'fixed:limit=3,window=1s,align=first', 'sliding-counter:limit=3,window=1s', 'sliding-log:limit=3,window=1s', 'gcra:limit=3,window=1s'])(
    '%s keeps keys apart',
    async (text) => {
      await fc.assert(
        fc.property(fc.array(fc.tuple(fc.constantFrom('a', 'b'), fc.integer({ min: 0, max: 700 })), { maxLength: 200 }), (steps) => {
          const together = make(text);
          const alone = { a: make(text), b: make(text) };
          let t = 1_700_000_000_000;
          for (const [key, gap] of steps) {
            t += gap;
            expect(together.decide(key as 'a', t)).toEqual(alone[key as 'a' | 'b'].decide(key, t));
          }
        }),
      );
    },
  );

  it('forgetting idle keys never changes a decision', () => {
    for (const text of ['fixed:limit=2,window=1s,align=first', 'sliding-counter:limit=2,window=1s', 'sliding-log:limit=2,window=1s', 'gcra:limit=2,window=1s']) {
      const crowded = make(text);
      const alone = make(text);
      let t = 1_700_000_000_000;
      for (let i = 0; i < 6000; i++) {
        t += i % 7;
        crowded.decide(`filler${i}`, t);
        if (i % 40 === 0) expect(crowded.decide('k', t)).toEqual(alone.decide('k', t));
      }
      expect(crowded.size).toBeLessThan(3000);
    }
  });
});
