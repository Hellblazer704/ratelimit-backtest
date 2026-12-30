/**
 * Runs inside a container started by command.ts. It checks the nginx engine
 * against stock nginx on the ordinary clock, to show that the controlled clock
 * in exact.ts hides nothing. nginx's own access log gives the millisecond at
 * which it handled each request.
 */
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Outcome } from '../limiters/types.js';
import { createLimiter, formatPolicy } from '../policy.js';
import { seededRandom } from '../random.js';
import { parseAll } from './cases.js';
import { explain, type Seen } from './clock-skew.js';
import { LimitClient } from './http.js';
import type { CaseResult } from './result.js';
import { nginxConf, type NginxPolicy } from './nginx-conf.js';

const DIR = '/shared';
const KEYS = 5;
const STATUS: Record<string, Outcome> = { PASSED: 'allow', DELAYED: 'delay', REJECTED: 'block' };

const policies = parseAll([
  'nginx:rate=10r/s,burst=20,nodelay',
  'nginx:rate=20r/s,burst=5,nodelay',
  'nginx:rate=50r/s',
  'nginx:rate=300r/m,burst=3,nodelay',
  'nginx:rate=20r/s,burst=10',
  'nginx:rate=20r/s,burst=12,delay=6',
]) as NginxPolicy[];

export function prepareRealClock(): void {
  fs.writeFileSync(`${DIR}/nginx.conf`, nginxConf(policies, { port: 8080, dir: DIR, dryRunDelays: false }));
}

export async function runRealClock(seconds: number): Promise<CaseResult[]> {
  await send(seconds);
  return compare();
}

/** Bursts and pauses on every policy at once, sent without waiting for replies. */
async function send(seconds: number): Promise<void> {
  const idle: LimitClient[] = [];
  const open: LimitClient[] = [];
  const inFlight = new Set<Promise<void>>();
  const fire = async (path: string): Promise<void> => {
    let client = idle.pop();
    if (!client) {
      client = await LimitClient.connect('nginx', 8080);
      open.push(client);
    }
    await client.get(path);
    idle.push(client);
  };
  const end = Date.now() + seconds * 1000;
  let n = 0;
  const source = async (i: number, k: number): Promise<void> => {
    const random = seededRandom(i * 100 + k);
    const rate = policies[i]!.rate / (policies[i]!.per === 'm' ? 60 : 1);
    while (Date.now() < end) {
      const size = random() < 0.2 ? 1 + Math.floor(random() * (policies[i]!.burst + 3)) : 1;
      for (let j = 0; j < size; j++) {
        const request = fire(`/c${i}?k=k${k}&n=${i}-${n++}`);
        inFlight.add(request);
        void request.finally(() => inFlight.delete(request));
      }
      await sleep((-Math.log(1 - random()) * 1000) / rate);
    }
  };
  await Promise.all(policies.flatMap((_, i) => Array.from({ length: KEYS }, (_, k) => source(i, k))));
  await Promise.all(inFlight);
  open.forEach((c) => c.close());
}

interface Logged extends Seen {
  /**
   * Place in nginx's order: rejections before it, then kind, then place in its log.
   * No single log has it. The access log is in order for requests answered at once, and the error log
   * for delayed and rejected ones. Rejections are in both, so they tie the two together. Between
   * two rejections, requests let through come first, because a key's excess grows.
   */
  place: readonly [rejections: number, kind: number, line: number];
}

const inNginxOrder = (a: Logged, b: Logged): number => a.arrival - b.arrival || a.place[0] - b.place[0] || a.place[1] - b.place[1] || a.place[2] - b.place[2];

function compare(): CaseResult[] {
  const refused = new Map<string, { excess: number; rejections: number; line: number }>();
  let rejections = 0;
  for (const line of fs.readFileSync(`${DIR}/error.log`, 'latin1').split('\n')) {
    const m = /(limiting|delaying) requests?, excess: (\d+)\.(\d{3}),? by zone .* request: "GET \/c\d+\?k=\w+&n=([\d-]+) /.exec(line);
    if (!m) continue;
    refused.set(m[4]!, { excess: Number(m[2]) * 1000 + Number(m[3]), rejections, line: refused.size });
    if (m[1] === 'limiting') rejections++;
  }
  rejections = 0;
  const byPolicy: Logged[][] = policies.map(() => []);
  for (const line of fs.readFileSync(`${DIR}/access.log`, 'utf8').trim().split('\n')) {
    const [id, status, msec, duration, key] = line.split(' ') as [string, string, string, string, string];
    // A delayed request is logged when it ends, so step back by its duration.
    const arrival = Math.round(Number(msec) * 1000) - Math.round(Number(duration) * 1000);
    const actual = STATUS[status];
    if (!actual) throw new Error(`unexpected status "${status}"`);
    const error = refused.get(id);
    const requests = byPolicy[Number(id.split('-')[0])]!;
    const place = actual === 'delay' ? ([error!.rejections, 1, error!.line] as const) : ([rejections, actual === 'block' ? 2 : 0, requests.length] as const);
    if (actual === 'block') rejections++;
    requests.push({ id, key, arrival, actual, excess: error?.excess, place });
  }

  return policies.map((policy, i) => {
    const engine = createLimiter(policy);
    const seen = byPolicy[i]!.sort(inNginxOrder);
    const result: CaseResult = {
      target: 'nginx, ordinary clock',
      algorithm: 'nginx',
      policy: formatPolicy(policy),
      seed: 1,
      requests: seen.length,
      outcomes: { allow: 0, delay: 0, block: 0 },
      mismatches: 0,
      excess: { compared: 0, equal: 0 },
      ...explain(policy, seen),
      examples: [],
    };
    for (const s of seen) {
      const verdict = engine.decide(s.key, s.arrival);
      result.outcomes[s.actual]++;
      if (s.excess !== undefined) {
        result.excess!.compared++;
        if (verdict.excess === s.excess) result.excess!.equal++;
      }
      if (verdict.outcome === s.actual) continue;
      result.mismatches++;
      if (result.examples.length < 5) result.examples.push({ key: s.key, time: s.arrival, engine: verdict.outcome, real: s.actual });
    }
    return result;
  });
}
