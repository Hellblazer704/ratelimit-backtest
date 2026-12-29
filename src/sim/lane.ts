import type { Limiter, Verdict } from '../limiters/types.js';
import { createLimiter, type Policy } from '../policy.js';
import { Heap } from '../stream/heap.js';
import { Counter } from './counter.js';

/** An assumption about what blocked clients do. Nothing in a log says how they would react. */
export interface RetryModel {
  /** Further tries after the first block. */
  attempts: number;
  /** Wait before the first retry; it doubles each time. */
  delayMs: number;
  /** Each wait is scaled by a random factor from 1 - jitter to 1 + jitter. */
  jitter: number;
}

export interface RetryStats {
  sent: number;
  /** Requests that were blocked at first and got through on a retry. */
  recovered: number;
  /** Requests still blocked after the last retry. */
  gaveUp: number;
}

interface PendingRetry {
  time: number;
  key: string;
  attempt: number;
}

/** One limiter with its own state and counts, fed the whole request stream. */
export class Lane {
  readonly blocked = new Counter();
  readonly delayed = new Counter();
  /** First attempts only; retries are counted separately. */
  readonly totals = { allow: 0, delay: 0, block: 0, unkeyed: 0 };
  readonly retries: RetryStats = { sent: 0, recovered: 0, gaveUp: 0 };
  totalDelayMs = 0;
  maxDelayMs = 0;
  peakKeys = 0;

  private readonly limiter: Limiter;
  private readonly pending = new Heap<PendingRetry>((a, b) => a.time < b.time);
  private now = 0;

  constructor(
    readonly policy: Policy,
    private readonly retry: RetryModel | undefined,
    private readonly random: () => number,
  ) {
    this.limiter = createLimiter(policy);
  }

  offer(clientId: number, key: string, time: number): Verdict | undefined {
    if (key === '') {
      this.totals.unkeyed++;
      return undefined;
    }
    this.runRetries(time);
    const verdict = this.decide(key, time);
    this.totals[verdict.outcome]++;
    if (verdict.outcome === 'block') {
      this.blocked.add(clientId);
      this.schedule(key, 1);
    } else if (verdict.outcome === 'delay') {
      this.delayed.add(clientId);
      this.totalDelayMs += verdict.delayMs;
      this.maxDelayMs = Math.max(this.maxDelayMs, verdict.delayMs);
    }
    return verdict;
  }

  /** Sends the retries still waiting when the log ends. */
  finish(): void {
    this.runRetries(Infinity);
  }

  private decide(key: string, time: number): Verdict {
    this.now = Math.max(this.now, time);
    const verdict = this.limiter.decide(key, this.now);
    if (this.limiter.size > this.peakKeys) this.peakKeys = this.limiter.size;
    return verdict;
  }

  private schedule(key: string, attempt: number): void {
    if (!this.retry) return;
    if (attempt > this.retry.attempts) {
      this.retries.gaveUp++;
      return;
    }
    const factor = 1 + this.retry.jitter * (2 * this.random() - 1);
    const wait = Math.max(1, Math.round(this.retry.delayMs * 2 ** (attempt - 1) * factor));
    this.pending.push({ time: this.now + wait, key, attempt });
  }

  private runRetries(until: number): void {
    for (let next = this.pending.peek(); next && next.time <= until; next = this.pending.peek()) {
      this.pending.pop();
      this.retries.sent++;
      if (this.decide(next.key, next.time).outcome === 'block') this.schedule(next.key, next.attempt + 1);
      else this.retries.recovered++;
    }
  }
}
