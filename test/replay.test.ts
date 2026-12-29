import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { judge, parseLabels, DEFAULT_ABUSE_RULES } from '../src/analyze/abuse.js';
import { probeKind } from '../src/analyze/probes.js';
import { expandBraces } from '../src/expand.js';
import { network, parseKey } from '../src/keys.js';
import type { LogRecord } from '../src/parse/record.js';
import { formatPolicy, parsePolicy } from '../src/policy.js';
import { seededRandom } from '../src/random.js';
import { ClientTable } from '../src/sim/clients.js';
import { Lane } from '../src/sim/lane.js';
import { place } from '../src/sim/placement.js';
import { newOrderStats, Reorderer } from '../src/stream/reorder.js';
import { record } from './helpers.js';

describe('policies', () => {
  it.each([
    'nginx:rate=10r/s',
    'nginx:rate=30r/m,burst=5,nodelay',
    'nginx:rate=30r/m,burst=5,delay=2',
    'fixed:limit=100,window=1m',
    'fixed:limit=100,window=90s,align=first',
    'sliding-counter:limit=100,window=1m,count=all',
    'sliding-counter:limit=100,window=1m,weighting=upstash',
    'sliding-log:limit=100,window=250ms,count=all',
    'gcra:limit=100,window=1m,burst=20',
  ])('%s survives a round trip', (text) => expect(formatPolicy(parsePolicy(text))).toBe(text));

  it.each([
    ['tokens:limit=1', /unknown policy/],
    ['nginx:burst=5', /rate= is required/],
    ['nginx:rate=0r/s', /rate must look like/],
    ['nginx:rate=10r/s,nodelay,delay=3', /not both/],
    ['nginx:rate=10r/s,brust=3', /unknown setting "brust"/],
    ['fixed:limit=5', /window= is required/],
    ['fixed:limit=0,window=1s', /limit must be a whole number/],
    ['fixed:limit=5,limit=6,window=1s', /given twice/],
    ['fixed:limit=5,window=5', /expected a duration/],
    ['fixed:limit=5,window=0s', /at least 1ms/],
    ['gcra:limit=1000000,window=1ms', /per microsecond/],
    ['sliding-counter:limit=5,window=1s,weighting=upstash,count=all', /does not apply/],
  ])('rejects %s', (text, message) => expect(() => parsePolicy(text)).toThrow(message));

  it('expands braces into every combination', () => {
    expect(expandBraces('rate={1,2}r/s,burst={5,10}')).toEqual(['rate=1r/s,burst=5', 'rate=1r/s,burst=10', 'rate=2r/s,burst=5', 'rate=2r/s,burst=10']);
    expect(() => expandBraces('a{1')).toThrow(/unbalanced/);
    expect(() => expandBraces('{1,2,3,4,5,6,7,8,9,10}'.repeat(3))).toThrow(/more than 500/);
  });
});

describe('keys', () => {
  it('reads each kind of key', () => {
    const r = record({ target: '/a?token=x%20y#z', user: 'ann', fields: { api: { key: 'k1' }, n: 7 } });
    const of = (text: string): string => parseKey(text).of(r);
    expect([of('ip'), of('ua'), of('user'), of('path'), of('method')]).toEqual(['203.0.113.1', 'agent', 'ann', '/a', 'GET']);
    expect([of('field:api.key'), of('field:n'), of('field:none'), of('query:none')]).toEqual(['k1', '7', '', '']);
    expect(of('ip+path')).toBe('203.0.113.1\n/a');
    expect(of('field:none+query:none')).toBe('');
  });

  it.each(['', 'host', 'ip+', 'field:', 'toString'])('rejects %j', (text) => expect(() => parseKey(text)).toThrow(/expected ip/));

  it.each([
    ['203.0.113.77', '203.0.113.0/24'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:0db8:0001:0002::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['host.example', 'host.example'],
  ])('groups %s as %s', (ip, expected) => expect(network(ip)).toBe(expected));
});

describe('reordering', () => {
  const run = (times: number[], windowMs: number) => {
    const stats = newOrderStats();
    const out: LogRecord[] = [];
    const reorderer = new Reorderer(windowMs, stats, (r) => out.push(r));
    times.forEach((time, i) => reorderer.push(record({ time, target: String(i) })));
    reorderer.flush();
    return { out, stats };
  };

  it('sorts lines within the buffer and keeps ties in log order', () => {
    const { out, stats } = run([1000, 3000, 2000, 3000], 5000);
    expect(out.map((r) => r.target)).toEqual(['0', '2', '1', '3']);
    expect(stats).toEqual({ outOfOrder: 1, late: 0, maxBackwardMs: 1000 });
  });

  it('moves a line that is too late forward, and counts it', () => {
    const { out, stats } = run([1000, 20_000, 40_000, 500], 5000);
    expect(out.map((r) => r.time)).toEqual([1000, 20_000, 20_000, 40_000]);
    expect(stats.late).toBe(1);
  });

  it('always gives every record, in time order', async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 10_000 })), fc.integer({ min: 0, max: 10_000 }), (times, windowMs) => {
        const { out, stats } = run(times, windowMs);
        expect(out).toHaveLength(times.length);
        for (let i = 1; i < out.length; i++) expect(out[i]!.time).toBeGreaterThanOrEqual(out[i - 1]!.time);
        if (windowMs === 10_000) expect(stats.late).toBe(0);
      }),
    );
  });
});

describe('placement within a second', () => {
  const group = Array.from({ length: 4 }, () => record({ precision: 1000 }));
  const base = group[0]!.time;

  it('starts, spreads or scatters requests', () => {
    expect(place(group, 'start', Math.random)).toEqual([base, base, base, base]);
    expect(place(group, 'spread', Math.random).map((t) => t - base)).toEqual([0, 250, 500, 750]);
    const scattered = place(group, 'random', seededRandom(1));
    expect(scattered).toEqual([...scattered].sort((a, b) => a - b));
    expect(scattered.every((t) => t >= base && t < base + 1000)).toBe(true);
    expect(place(group, 'random', seededRandom(1))).toEqual(scattered);
  });

  it('leaves exact timestamps alone', () => {
    expect(place([record(), record()], 'random', Math.random)).toEqual([base, base]);
  });
});

describe('retries', () => {
  const lane = (attempts?: number): Lane => new Lane(parsePolicy('fixed:limit=1,window=10s'), attempts ? { attempts, delayMs: 1000, jitter: 0 } : undefined, seededRandom(1));

  it('sends nothing by default', () => {
    const l = lane();
    for (const t of [0, 1, 2]) l.offer(0, 'k', t);
    l.finish();
    expect(l.totals).toEqual({ allow: 1, delay: 0, block: 2, unkeyed: 0 });
    expect(l.retries).toEqual({ sent: 0, recovered: 0, gaveUp: 0 });
  });

  it('doubles the wait and counts how retries end', () => {
    const l = lane(2);
    l.offer(0, 'k', 0);
    l.offer(0, 'k', 5000); // retried at 6000 and 8000: gives up
    l.offer(0, 'k', 7500); // retried at 8500 and 10500: the second gets through
    l.finish();
    expect(l.retries).toEqual({ sent: 4, recovered: 1, gaveUp: 1 });
  });

  it('lets retries use up the limit for later requests', () => {
    const l = lane(1);
    l.offer(0, 'k', 0);
    l.offer(0, 'k', 9500); // its retry at 10500 takes the next window's only slot
    expect(l.offer(0, 'k', 11_000)?.outcome).toBe('block');
  });

  it('does not limit requests without a key', () => {
    const l = lane();
    expect(l.offer(0, '', 0)).toBeUndefined();
    expect(l.totals.unkeyed).toBe(1);
  });
});

describe('judging clients', () => {
  const table = (records: LogRecord[]): ClientTable => {
    const t = new ClientTable(parseKey('ip+ua'));
    for (const r of records) t.observe(r);
    return t;
  };
  const times = (n: number, over: (i: number) => Partial<LogRecord>): LogRecord[] => Array.from({ length: n }, (_, i) => record(over(i)));
  const verdicts = (t: ClientTable, labels = '') => t.clients.map((c) => judge(c, parseLabels(labels), DEFAULT_ABUSE_RULES).reason);

  it('flags attack paths and mostly failing clients, but not busy ones', () => {
    expect(verdicts(table(times(3, () => ({ target: '/.env' }))))).toEqual(['probes']);
    expect(verdicts(table(times(20, (i) => ({ status: i % 2 ? 404 : 200 }))))).toEqual(['errors']);
    expect(verdicts(table(times(5000, () => ({}))))).toEqual(['none']);
    // Being rate limited already isn't evidence of abuse.
    expect(verdicts(table(times(50, () => ({ status: 429 }))))).toEqual(['none']);
  });

  it('catches a scanner that changes its user agent every time', () => {
    const t = table(times(40, (i) => ({ userAgent: `ua${i}`, status: 404, target: i % 4 ? '/x' : '/.env' })));
    expect(new Set(verdicts(t))).toEqual(new Set(['address']));
  });

  it('accuses nobody without rules or labels', () => {
    const t = table(times(50, () => ({ target: '/.env', status: 404 })));
    expect(judge(t.clients[0]!, [])).toEqual({ abusive: false, reason: 'none' });
  });

  it('lets labels decide first, in order', () => {
    const t = table([record({ ip: '10.0.0.5', userAgent: 'Uptime-Kuma/1' }), record({ ip: '10.0.0.6' }), record({ ip: '10.1.0.1' })]);
    const labels = parseLabels('# comment\nnormal ua uptime\nabusive ip 10.0.0.0/24\nabusive ip 10.1.0.1 ua other');
    expect(t.clients.map((c) => judge(c, labels, DEFAULT_ABUSE_RULES).abusive)).toEqual([false, true, false]);
  });

  it.each(['bad ip 1.2.3.4', 'abusive', 'abusive ip', 'abusive ip 1.2.3.4/33', 'abusive ip x/8', 'abusive 1.2.3.4'])('rejects the label %j with its line number', (line) => {
    expect(() => parseLabels(`normal ua x\n${line}`, 'l.txt')).toThrow(/l\.txt:2/);
  });

  it('counts login pages as probes only when they were refused', () => {
    expect(probeKind('/wp-login.php', 200)).toBeUndefined();
    expect(probeKind('/wp-login.php', 404)).toBe('admin page');
    expect(probeKind('/cgi-bin/.%2e/.%2e/bin/sh', 200)).toBe('path traversal');
    expect(probeKind('/environment', 404)).toBeUndefined();
  });
});
