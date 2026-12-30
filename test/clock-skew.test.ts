import { describe, expect, it } from 'vitest';
import { NginxLimitReq, type NginxNode } from '../src/limiters/nginx.js';
import { parsePolicy } from '../src/policy.js';
import { seededRandom } from '../src/random.js';
import { explain, type Seen } from '../src/validate/clock-skew.js';
import type { NginxPolicy } from '../src/validate/nginx-conf.js';

const nginx = (text: string): NginxPolicy => parsePolicy(text) as NginxPolicy;
const POLICY = nginx('nginx:rate=20r/s,burst=5,nodelay');

/**
 * What a stock nginx would log for bursty traffic: it logs the wall clock and decides by the
 * monotonic one, which here is 0.4 ms ahead within its millisecond. `pause(i)` is how long nginx is
 * held up between reading the two for request i.
 */
function nginxLog(policy: NginxPolicy, pause: (i: number) => number, count = 3000): Seen[] {
  const engine = new NginxLimitReq(policy);
  const nodes = new Map<string, NginxNode>();
  const random = seededRandom(7);
  let time = 1_000_000;
  return Array.from({ length: count }, (_, i) => {
    time += random() < 0.6 ? random() * 3 : random() * 60;
    const decidedAt = Math.floor(time + 0.4 + pause(i));
    const seen = { id: String(i), key: `k${Math.floor(random() * 3)}`, arrival: Math.floor(time) };
    time += pause(i);
    const node = nodes.get(seen.key);
    if (!node) {
      nodes.set(seen.key, { excess: 0, last: decidedAt });
      return { ...seen, actual: 'allow', excess: undefined };
    }
    const { outcome, excess } = engine.update(node, decidedAt);
    return { ...seen, actual: outcome, excess: outcome === 'allow' ? undefined : excess };
  });
}

describe('explaining differences on the ordinary clock', () => {
  it('needs no pause when the clocks differ only by rounding', () => {
    expect(explain(POLICY, nginxLog(POLICY, () => 0))).toEqual({ paused: 0, unexplained: 0 });
  });

  it('finds the pauses, and carries on after each', () => {
    const log = nginxLog(POLICY, (i) => (i % 500 === 250 ? 6 : 0));
    const { paused, unexplained } = explain(POLICY, log);
    expect(unexplained).toBe(0);
    expect(paused).toBeGreaterThan(0);
    expect(paused).toBeLessThanOrEqual(6);
  });

  it.each(['nginx:rate=21r/s,burst=5,nodelay', 'nginx:rate=20r/s,burst=6,nodelay'])('does not excuse an engine that is slightly wrong: %s', (other) => {
    const { paused, unexplained } = explain(nginx(other), nginxLog(POLICY, () => 0));
    expect(paused + unexplained).toBeGreaterThan(3000 * 0.005);
  });
});
