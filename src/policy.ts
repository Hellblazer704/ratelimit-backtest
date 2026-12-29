import { formatDuration, parseDuration } from './duration.js';
import { UsageError } from './errors.js';
import { Gcra, gcraIntervalUs, type GcraOptions } from './limiters/gcra.js';
import { NginxLimitReq, type NginxOptions } from './limiters/nginx.js';
import type { Limiter } from './limiters/types.js';
import {
  FixedWindow,
  SlidingLog,
  SlidingWindowCounter,
  type FixedWindowOptions,
  type SlidingCounterOptions,
  type SlidingLogOptions,
} from './limiters/windows.js';

export type Policy =
  | ({ kind: 'nginx' } & NginxOptions)
  | ({ kind: 'fixed' } & FixedWindowOptions)
  | ({ kind: 'sliding-counter' } & SlidingCounterOptions)
  | ({ kind: 'sliding-log' } & SlidingLogOptions)
  | ({ kind: 'gcra' } & GcraOptions);

export const POLICY_KINDS = ['nginx', 'fixed', 'sliding-counter', 'sliding-log', 'gcra'] as const;

const MAX_COUNT = 1_000_000;

/** Parses "nginx:rate=10r/s,burst=20,nodelay" or "fixed:limit=100,window=60s". */
export function parsePolicy(text: string): Policy {
  const colon = text.indexOf(':');
  const kind = colon < 0 ? text : text.slice(0, colon);
  const params = new Params(text, colon < 0 ? '' : text.slice(colon + 1));
  const policy = build(kind, params, text);
  params.finish();
  return policy;
}

function build(kind: string, params: Params, text: string): Policy {
  switch (kind) {
    case 'nginx': {
      const rate = /^(\d{1,9})r\/([sm])$/.exec(params.required('rate'));
      if (!rate || Number(rate[1]) < 1 || Number(rate[1]) > MAX_COUNT) {
        throw new UsageError(`policy "${text}": rate must look like 10r/s or 30r/m`);
      }
      const nodelay = params.flag('nodelay');
      const delay = params.count('delay', 0);
      if (nodelay && delay > 0) throw new UsageError(`policy "${text}": use either nodelay or delay=, not both`);
      return {
        kind,
        rate: Number(rate[1]),
        per: rate[2] as 's' | 'm',
        burst: params.count('burst', 0),
        delay: nodelay ? Infinity : delay,
      };
    }
    case 'fixed':
      return { kind, ...params.window(), align: params.choice('align', ['epoch', 'first']) };
    case 'sliding-counter': {
      const policy = {
        kind,
        ...params.window(),
        count: params.choice('count', ['allowed', 'all']),
        weighting: params.choice('weighting', ['exact', 'upstash']),
      } as const;
      if (policy.weighting === 'upstash' && policy.count === 'all') {
        throw new UsageError(`policy "${text}": weighting=upstash never counts blocked requests, so count=all does not apply`);
      }
      return policy;
    }
    case 'sliding-log':
      return { kind, ...params.window(), count: params.choice('count', ['allowed', 'all']) };
    case 'gcra': {
      const window = params.window();
      if (gcraIntervalUs(window.limit, window.windowMs) < 1) {
        throw new UsageError(`policy "${text}": more than one request per microsecond is not supported`);
      }
      return { kind, ...window, burst: params.count('burst', window.limit) };
    }
    default:
      throw new UsageError(`unknown policy "${kind}"; expected one of ${POLICY_KINDS.join(', ')}`);
  }
}

class Params {
  private readonly values = new Map<string, string | true>();

  constructor(
    private readonly text: string,
    body: string,
  ) {
    for (const part of body.split(',').filter(Boolean)) {
      const eq = part.indexOf('=');
      const name = eq < 0 ? part : part.slice(0, eq);
      if (this.values.has(name)) this.fail(`"${name}" is given twice`);
      this.values.set(name, eq < 0 ? true : part.slice(eq + 1));
    }
  }

  fail(message: string): never {
    throw new UsageError(`policy "${this.text}": ${message}`);
  }

  private take(name: string): string | true | undefined {
    const value = this.values.get(name);
    this.values.delete(name);
    return value;
  }

  required(name: string): string {
    const value = this.take(name);
    if (typeof value !== 'string') this.fail(`${name}= is required`);
    return value;
  }

  flag(name: string): boolean {
    const value = this.take(name);
    if (typeof value === 'string') this.fail(`${name} takes no value`);
    return value === true;
  }

  count(name: string, fallback: number): number {
    const value = this.take(name);
    if (value === undefined) return fallback;
    if (value === true || !/^\d{1,7}$/.test(value) || Number(value) < 1 || Number(value) > MAX_COUNT) {
      this.fail(`${name} must be a whole number from 1 to ${MAX_COUNT}`);
    }
    return Number(value);
  }

  choice<const T extends string>(name: string, options: readonly [T, ...T[]]): T {
    const value = this.take(name);
    if (value === undefined) return options[0];
    const found = options.find((o) => o === value);
    return found ?? this.fail(`${name} must be ${options.join(' or ')}`);
  }

  window(): { limit: number; windowMs: number } {
    if (!this.values.has('limit')) this.fail('limit= is required');
    const limit = this.count('limit', 0);
    const windowMs = parseDuration(this.required('window'), `policy "${this.text}"`);
    if (windowMs < 1) this.fail('window must be at least 1ms');
    return { limit, windowMs };
  }

  finish(): void {
    const [unknown] = this.values.keys();
    if (unknown !== undefined) this.fail(`unknown setting "${unknown}"`);
  }
}

/** Canonical text form; parsePolicy(formatPolicy(p)) gives p back. */
export function formatPolicy(p: Policy): string {
  if (p.kind === 'nginx') {
    const parts = [`rate=${p.rate}r/${p.per}`];
    if (p.burst > 0) parts.push(`burst=${p.burst}`);
    if (p.delay === Infinity) parts.push('nodelay');
    else if (p.delay > 0) parts.push(`delay=${p.delay}`);
    return `nginx:${parts.join(',')}`;
  }
  const base = `${p.kind}:limit=${p.limit},window=${formatDuration(p.windowMs)}`;
  switch (p.kind) {
    case 'fixed':
      return p.align === 'epoch' ? base : `${base},align=${p.align}`;
    case 'sliding-counter':
      return base + (p.count === 'all' ? ',count=all' : '') + (p.weighting === 'upstash' ? ',weighting=upstash' : '');
    case 'sliding-log':
      return p.count === 'all' ? `${base},count=all` : base;
    case 'gcra':
      return p.burst === p.limit ? base : `${base},burst=${p.burst}`;
  }
}

export function createLimiter(policy: Policy): Limiter {
  switch (policy.kind) {
    case 'nginx':
      return new NginxLimitReq(policy);
    case 'fixed':
      return new FixedWindow(policy);
    case 'sliding-counter':
      return new SlidingWindowCounter(policy);
    case 'sliding-log':
      return new SlidingLog(policy);
    case 'gcra':
      return new Gcra(policy);
  }
}
