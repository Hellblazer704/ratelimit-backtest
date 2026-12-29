import type { Limiter, Verdict } from './types.js';

export interface NginxOptions {
  /** The number in `rate=10r/s`. */
  rate: number;
  /** "s" for r/s, "m" for r/m. */
  per: 's' | 'm';
  /** `burst=`, in requests. Zero when absent. */
  burst: number;
  /** `delay=`, in requests; Infinity for `nodelay`; zero when absent. */
  delay: number;
}

/** What nginx stores for each key. */
export interface NginxNode {
  excess: number;
  last: number;
}

interface QueuedNode extends NginxNode {
  key: string;
  /** Neighbours in the queue: used more recently, and less recently. */
  newer: QueuedNode | undefined;
  older: QueuedNode | undefined;
}

/**
 * nginx's limit_req, following ngx_http_limit_req_module.c (release 1.28.0)
 * for a single zone:
 *
 * - The rate is held as an integer number of thousandths of a request per
 *   second, so 100r/m becomes 1666 and 1r/m becomes 16 (0.96 requests a minute).
 * - `rate * ms / 1000` truncates, so slow leaks are lost between close requests.
 * - A key's first request always has an excess of zero.
 * - A rejected request leaves the stored excess and time untouched.
 * - Creating a key first drops up to two of the least recently used keys, if
 *   they were idle for a minute and have fully drained. That is observable: a
 *   dropped key starts again as a new one.
 */
export class NginxLimitReq implements Limiter {
  readonly rate: number;
  private readonly burst: number;
  private readonly delay: number;
  private readonly nodes = new Map<string, QueuedNode>();
  private newest: QueuedNode | undefined;
  private oldest: QueuedNode | undefined;

  constructor(options: NginxOptions) {
    this.rate = Math.floor((options.rate * 1000) / (options.per === 'm' ? 60 : 1));
    this.burst = options.burst * 1000;
    this.delay = options.delay * 1000;
  }

  get size(): number {
    return this.nodes.size;
  }

  decide(key: string, now: number): Verdict {
    const node = this.nodes.get(key);
    if (node === undefined) {
      this.expire(now);
      const added: QueuedNode = { excess: 0, last: now, key, newer: undefined, older: undefined };
      this.nodes.set(key, added);
      this.link(added);
      return { outcome: 'allow', delayMs: 0, excess: 0 };
    }
    if (node !== this.newest) {
      this.unlink(node);
      this.link(node);
    }
    return this.update(node, now);
  }

  /** Decides a request for a key that nginx already knows, and updates the key. */
  update(node: NginxNode, now: number): Verdict {
    let ms = now - node.last;
    if (ms < -60_000) ms = 1;
    else if (ms < 0) ms = 0;

    const excess = Math.max(0, node.excess - Math.floor((this.rate * ms) / 1000) + 1000);
    if (excess > this.burst) return { outcome: 'block', delayMs: 0, excess };

    node.excess = excess;
    if (ms !== 0) node.last = now;

    if (excess <= this.delay) return { outcome: 'allow', delayMs: 0, excess };
    const delayMs = Math.floor(((excess - this.delay) * 1000) / this.rate);
    // nginx reports PASSED when the computed delay rounds down to zero.
    return { outcome: delayMs === 0 ? 'allow' : 'delay', delayMs, excess };
  }

  /** ngx_http_limit_req_expire(ctx, 1) */
  private expire(now: number): void {
    for (let removed = 0; removed < 2 && this.oldest !== undefined; removed++) {
      const node = this.oldest;
      const ms = Math.abs(now - node.last);
      if (ms < 60_000) return;
      if (node.excess - Math.floor((this.rate * ms) / 1000) > 0) return;
      this.unlink(node);
      this.nodes.delete(node.key);
    }
  }

  private link(node: QueuedNode): void {
    node.older = this.newest;
    node.newer = undefined;
    if (this.newest) this.newest.newer = node;
    else this.oldest = node;
    this.newest = node;
  }

  private unlink(node: QueuedNode): void {
    if (node.newer) node.newer.older = node.older;
    else this.newest = node.older;
    if (node.older) node.older.newer = node.newer;
    else this.oldest = node.newer;
  }
}
