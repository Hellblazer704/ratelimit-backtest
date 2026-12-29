import { gcraIntervalUs } from '../limiters/gcra.js';
import { parsePolicy, type Policy } from '../policy.js';

export const NGINX_POLICIES = [
  'nginx:rate=1r/s',
  'nginx:rate=1r/s,burst=5,nodelay',
  'nginx:rate=3r/s,burst=2,nodelay',
  'nginx:rate=10r/s,burst=20,nodelay',
  'nginx:rate=10r/s,burst=20',
  'nginx:rate=5r/s,burst=12,delay=8',
  'nginx:rate=7r/s,burst=3,delay=1',
  'nginx:rate=1000r/s,burst=2,nodelay',
  'nginx:rate=1r/m',
  'nginx:rate=1r/m,burst=3,nodelay',
  'nginx:rate=7r/m,burst=2',
  'nginx:rate=100r/m,burst=10,delay=4',
];

/** Policies and keys whose exported configuration is loaded into nginx. */
export const EXPORTED = [
  { policy: 'nginx:rate=10r/s,burst=20,nodelay', key: 'ip' },
  { policy: 'nginx:rate=30r/m,burst=4,nodelay', key: 'net' },
  { policy: 'nginx:rate=5r/s', key: 'ua+path' },
  { policy: 'nginx:rate=5r/s,burst=12,delay=8', key: 'query:token' },
];

export const REDIS_POLICIES = [
  'fixed:limit=5,window=1s',
  'fixed:limit=100,window=1m',
  'fixed:limit=5,window=1s,align=first',
  'fixed:limit=20,window=10s,align=first',
  'sliding-counter:limit=7,window=1s',
  'sliding-counter:limit=20,window=10s,count=all',
  'sliding-log:limit=5,window=1s',
  'sliding-log:limit=20,window=10s,count=all',
  'gcra:limit=10,window=1s',
  'gcra:limit=7,window=1s,burst=3',
  'gcra:limit=100,window=1m,burst=20',
];

export const UPSTASH_POLICIES = [
  'fixed:limit=5,window=1s',
  'fixed:limit=20,window=10s',
  'sliding-counter:limit=7,window=1s,weighting=upstash',
  'sliding-counter:limit=20,window=10s,weighting=upstash',
  'sliding-counter:limit=100,window=1m,weighting=upstash',
];

/** The gap between requests that keeps a key right at its limit, and the policy's window. */
export function timing(policy: Policy): { spacingMs: number; windowMs: number } {
  if (policy.kind === 'nginx') {
    const spacingMs = (policy.per === 'm' ? 60_000 : 1000) / policy.rate;
    return { spacingMs, windowMs: Math.round(spacingMs * (policy.burst + 1)) };
  }
  return { spacingMs: gcraIntervalUs(policy.limit, policy.windowMs) / 1000, windowMs: policy.windowMs };
}

export const parseAll = (texts: readonly string[]): Policy[] => texts.map(parsePolicy);
