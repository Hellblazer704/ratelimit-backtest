/**
 * Runs inside a container started by command.ts. It checks the nginx engine
 * against stock nginx on the ordinary clock, to show that the controlled clock
 * in exact.ts hides nothing. nginx's own access log gives the millisecond at
 * which it handled each request.
 */
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { NginxLimitReq, type NginxNode } from '../limiters/nginx.js';
import type { Outcome } from '../limiters/types.js';
import { createLimiter, formatPolicy } from '../policy.js';
import { seededRandom } from '../random.js';
import { parseAll } from './cases.js';
import { LimitClient } from './http.js';
import type { CaseResult } from './result.js';
import { canDelay, nginxConf, type NginxPolicy } from './nginx-conf.js';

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

/**
 * nginx decides on its monotonic clock but logs the wall clock, and the two can
 * round to different milliseconds. This asks whether everything nginx logged
 * for a policy, including each excess, is what the engine gives when every
 * arrival may be off by up to `slackMs`. It follows all states that fit so far
 * and returns the number of requests that no state explains.
 */
function unexplained(policy: NginxPolicy, seen: readonly Seen[], slackMs: number): number {
  const engine = new NginxLimitReq(policy);
  const possible = new Map<string, NginxNode[]>();
  let failures = 0;
  for (const s of seen) {
    const shifts = Array.from({ length: 2 * slackMs + 1 }, (_, i) => s.arrival + i - slackMs);
    const states = possible.get(s.key);
    const next = new Map<string, NginxNode>();
    for (const now of shifts) {
      if (states === undefined) {
        next.set(`0 ${now}`, { excess: 0, last: now });
        continue;
      }
      for (const state of states) {
        const node = { ...state };
        const verdict = engine.update(node, now);
        if (verdict.outcome === s.actual && (s.excess === undefined || s.excess === verdict.excess)) next.set(`${node.excess} ${node.last}`, node);
      }
    }
    if (next.size === 0) {
      failures++;
      continue;
    }
    possible.set(s.key, [...next.values()]);
  }
  return failures;
}

/**
 * Order of two requests handled in the same millisecond. Without delays the
 * sort keeps nginx's own log order. A delayed request is logged later, so the
 * order has to be worked out: within one millisecond nothing drains, so a key's
 * excess only grows, and once a request is rejected all later ones are too.
 */
function orderInMillisecond(a: Seen, b: Seen): number {
  const rank: Outcome[] = ['allow', 'delay', 'block'];
  return rank.indexOf(a.actual) - rank.indexOf(b.actual) || (a.excess ?? 0) - (b.excess ?? 0);
}

interface Seen {
  id: string;
  key: string;
  arrival: number;
  actual: Outcome;
  excess: number | undefined;
}

function compare(): CaseResult[] {
  const excesses = new Map<string, number>();
  for (const line of fs.readFileSync(`${DIR}/error.log`, 'latin1').split('\n')) {
    const m = /excess: (\d+)\.(\d{3}),? by zone .* request: "GET \/c\d+\?k=\w+&n=([\d-]+) /.exec(line);
    if (m) excesses.set(m[3]!, Number(m[1]) * 1000 + Number(m[2]));
  }
  const byPolicy: Seen[][] = policies.map(() => []);
  for (const line of fs.readFileSync(`${DIR}/access.log`, 'utf8').trim().split('\n')) {
    const [id, status, msec, duration, key] = line.split(' ') as [string, string, string, string, string];
    // A delayed request is logged when it ends, so step back by its duration.
    const arrival = Math.round(Number(msec) * 1000) - Math.round(Number(duration) * 1000);
    const actual = STATUS[status];
    if (!actual) throw new Error(`unexpected status "${status}"`);
    byPolicy[Number(id.split('-')[0])]!.push({ id, key, arrival, actual, excess: excesses.get(id) });
  }

  return policies.map((policy, i) => {
    const engine = createLimiter(policy);
    const seen = byPolicy[i]!.sort((a, b) => a.arrival - b.arrival || (canDelay(policy) ? orderInMillisecond(a, b) : 0));
    const result: CaseResult = {
      target: 'nginx, ordinary clock',
      algorithm: 'nginx',
      policy: formatPolicy(policy),
      seed: 1,
      requests: seen.length,
      outcomes: { allow: 0, delay: 0, block: 0 },
      mismatches: 0,
      excess: { compared: 0, equal: 0 },
      unexplained: unexplained(policy, seen, 1),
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
