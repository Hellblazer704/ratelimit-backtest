/**
 * Runs inside a container started by command.ts. It compares the engines with
 * real nginx and real Redis, one decision at a time, on a clock it controls.
 */
import fs from 'node:fs';
import type { Outcome, Verdict } from '../limiters/types.js';
import { createLimiter, formatPolicy, parsePolicy, type Policy } from '../policy.js';
import { nginxParts } from '../export.js';
import { EXPORTED, NGINX_POLICIES, REDIS_POLICIES, UPSTASH_POLICIES, parseAll, timing } from './cases.js';
import { LimitClient } from './http.js';
import { canDelay, nginxConf, type NginxPolicy } from './nginx-conf.js';
import { RedisClient } from './resp.js';
import type { CaseResult } from './result.js';
import { edgeTraffic, type Shot } from './traffic.js';

const DIR = '/shared';
const START = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const nginxPolicies = parseAll(NGINX_POLICIES) as NginxPolicy[];

class Clock {
  private readonly fd = fs.openSync(`${DIR}/clock`, 'r+');
  private readonly bytes = Buffer.alloc(8);

  set(ms: number): void {
    this.bytes.writeBigInt64LE(BigInt(ms));
    fs.writeSync(this.fd, this.bytes, 0, 8, 0);
  }
}

export function prepareExact(): void {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64LE(BigInt(START));
  fs.writeFileSync(`${DIR}/clock`, bytes);
  fs.writeFileSync(`${DIR}/nginx.conf`, nginxConf(nginxPolicies, { port: 8080, dir: DIR, dryRunDelays: true, extraHttp: exportedServers() }));
}

/** One server for each exported snippet, used as printed apart from a zone name of its own. */
function exportedServers(): string {
  return EXPORTED.map(({ policy, key }, i) => {
    const parsed = parsePolicy(policy) as NginxPolicy;
    const parts = nginxParts(parsed, key);
    const own = (text: string): string => text.replaceAll('backtested', `backtested${i}`);
    const dryRun = canDelay(parsed) ? 'limit_req_dry_run on;' : '';
    return `${own(parts.http)}server {
  listen ${9000 + i};
  add_header X-Limit $limit_req_status always;
  location / { ${own(parts.location)} ${dryRun} empty_gif; }
}\n`;
  }).join('');
}

export async function runExact(seeds: number, count: number): Promise<{ results: CaseResult[]; redisVersion: string; notes: string[] }> {
  const clock = new Clock();
  const redis = await RedisClient.connect('redis', 6379);
  const upstash = await loadUpstash();
  const results: CaseResult[] = [];
  // nginx and Redis share the clock, so the parts run one after another, each
  // later than the one before.
  let start = START + DAY;
  for (let seed = 1; seed <= seeds; seed++) {
    for (const part of [
      () => compareNginx(clock, start, seed, count),
      () => compareExported(clock, start, seed, count),
      () => compareRedis(redis, clock, start, seed, count, 'server'),
      () => compareRedis(redis, clock, start, seed, count, 'caller'),
      ...(upstash ? [() => compareUpstash(upstash, redis, clock, start, seed, count)] : []),
    ]) {
      results.push(...(await part()));
      start += 1000 * DAY;
    }
  }
  const info = String(await redis.command('INFO', 'server'));
  redis.close();
  return {
    results,
    redisVersion: /redis_version:(\S+)/.exec(info)?.[1] ?? 'unknown',
    notes: upstash ? [] : ['@upstash/ratelimit is not installed, so that comparison was skipped.'],
  };
}

function newResult(target: CaseResult['target'], policy: Policy, seed: number, requests: number): CaseResult {
  return { target, algorithm: policy.kind, policy: formatPolicy(policy), seed, requests, outcomes: { allow: 0, delay: 0, block: 0 }, mismatches: 0, examples: [] };
}

function record(result: CaseResult, shot: Shot, engine: Outcome, real: Outcome): void {
  result.outcomes[real]++;
  if (engine === real) return;
  result.mismatches++;
  if (result.examples.length < 5) result.examples.push({ ...shot, engine, real });
}

const NGINX_STATUS: Record<string, Outcome> = {
  PASSED: 'allow',
  DELAYED: 'delay',
  DELAYED_DRY_RUN: 'delay',
  REJECTED: 'block',
  REJECTED_DRY_RUN: 'block',
};

async function compareNginx(clock: Clock, start: number, seed: number, count: number): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  const verdicts: Verdict[][] = [];
  // A connection older than nginx's timeouts would be closed, so each seed opens its own.
  clock.set(start);
  const client = await LimitClient.connect('nginx', 8080);
  let time = start;
  for (const [i, policy] of nginxPolicies.entries()) {
    const shots = edgeTraffic({ seed: seed * 1000 + i, count, start: time, keys: 40, ...timing(policy) });
    // A few steps back in time: nginx has explicit rules for them.
    if (i % 3 === 0) for (let j = 500; j < shots.length; j += 997) shots[j]!.time -= j % 2 ? 40 : 61_000;
    const engine = createLimiter(policy);
    const result = newResult('nginx', policy, seed, shots.length);
    const caseVerdicts: Verdict[] = [];
    for (const [n, shot] of shots.entries()) {
      clock.set(shot.time);
      // Keys differ between seeds, because nginx keeps its zones.
      const status = await client.get(`/c${i}?k=${seed}-${shot.key}&n=${seed}-${n}`);
      const real = NGINX_STATUS[status];
      if (!real) throw new Error(`unexpected X-Limit "${status}"`);
      const verdict = engine.decide(shot.key, shot.time);
      caseVerdicts.push(verdict);
      record(result, shot, verdict.outcome, real);
    }
    time = shots.at(-1)!.time + 1000;
    results.push(result);
    verdicts.push(caseVerdicts);
  }
  client.close();

  // nginx logs the excess of each delayed or rejected request; compare that too.
  for (const r of results) r.excess = { compared: 0, equal: 0 };
  const pattern = new RegExp(`excess: (\\d+)\\.(\\d{3}),? by zone .* request: "GET /c(\\d+)\\?k=[\\w-]+&n=${seed}-(\\d+) `);
  for (const line of fs.readFileSync(`${DIR}/error.log`, 'latin1').split('\n')) {
    const m = pattern.exec(line);
    if (!m) continue;
    const { excess } = results[Number(m[3])]!;
    excess!.compared++;
    if (verdicts[Number(m[3])]![Number(m[4])]!.excess === Number(m[1]) * 1000 + Number(m[2])) excess!.equal++;
  }
  for (const r of results) {
    const expected = r.outcomes.delay + r.outcomes.block;
    if (r.excess!.compared !== expected) throw new Error(`${r.policy}: nginx logged ${r.excess!.compared} excess values, expected ${expected}`);
  }
  return results;
}

/** Sends requests to the exported configuration and checks that nginx enforces the policy that was exported. */
async function compareExported(clock: Clock, start: number, seed: number, count: number): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  for (const [i, { policy: text, key }] of EXPORTED.entries()) {
    const policy = parsePolicy(text);
    clock.set(start);
    const client = await LimitClient.connect('nginx', 9000 + i);
    // Every request here comes from one address, so a key made of the address has one value.
    const single = key === 'ip' || key === 'net';
    const shots = edgeTraffic({ seed: seed * 1000 + 300 + i, count, start, keys: single ? 1 : 40, ...timing(policy) });
    const engine = createLimiter(policy);
    const result = { ...newResult('nginx, exported configuration', policy, seed, shots.length), policy: `${text} by ${key}` };
    for (const shot of shots) {
      clock.set(shot.time);
      const name = `${seed}-${shot.key}`;
      const status = await client.get(`/?token=${name}`, name);
      const real = NGINX_STATUS[status];
      if (!real) throw new Error(`unexpected X-Limit "${status}"`);
      record(result, shot, engine.decide(shot.key, shot.time).outcome, real);
    }
    client.close();
    results.push(result);
  }
  return results;
}

const SCRIPTS = { fixed: 'fixed-window', 'sliding-counter': 'sliding-counter', 'sliding-log': 'sliding-log', gcra: 'gcra' } as const;

async function compareRedis(redis: RedisClient, clock: Clock, start: number, seed: number, count: number, time: 'server' | 'caller'): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  let next = start;
  for (const [i, policy] of parseAll(REDIS_POLICIES).entries()) {
    if (policy.kind === 'nginx') throw new Error('not a Redis policy');
    const script = fs.readFileSync(new URL(`../../../redis/${SCRIPTS[policy.kind]}.lua`, import.meta.url), 'utf8');
    const sha = String(await redis.command('SCRIPT', 'LOAD', script));
    const extra = policy.kind === 'fixed' ? policy.align : policy.kind === 'gcra' ? policy.burst : policy.count;
    const shots = edgeTraffic({ seed: seed * 1000 + 100 + i, count, start: next, keys: 40, ...timing(policy) });
    const engine = createLimiter(policy);
    const result = newResult(`redis, ${time} time`, policy, seed, shots.length);
    for (const shot of shots) {
      clock.set(shot.time);
      const reply = await redis.command('EVALSHA', sha, 1, `${seed}:${time}:${i}:${shot.key}`, policy.limit, policy.windowMs, extra, ...(time === 'caller' ? [shot.time] : []));
      record(result, shot, engine.decide(shot.key, shot.time).outcome, reply === 1 ? 'allow' : 'block');
    }
    next = shots.at(-1)!.time + 1000;
    results.push(result);
  }
  return results;
}

type Upstash = typeof import('@upstash/ratelimit');

/** A development dependency, so it is missing from an installed package. */
async function loadUpstash(): Promise<Upstash | undefined> {
  try {
    return await import('@upstash/ratelimit');
  } catch {
    return undefined;
  }
}

/** Runs the published @upstash/ratelimit package, unmodified, against the same Redis. */
async function compareUpstash({ Ratelimit }: Upstash, redis: RedisClient, clock: Clock, start: number, seed: number, count: number): Promise<CaseResult[]> {
  const adapter = {
    evalsha: (sha: string, keys: string[], args: unknown[]) => redis.command('EVALSHA', sha, keys.length, ...keys, ...args.map(String)),
    eval: (script: string, keys: string[], args: unknown[]) => redis.command('EVAL', script, keys.length, ...keys, ...args.map(String)),
  };
  const results: CaseResult[] = [];
  const realNow = Date.now;
  let next = start;
  for (const [i, policy] of parseAll(UPSTASH_POLICIES).entries()) {
    if (policy.kind !== 'fixed' && policy.kind !== 'sliding-counter') throw new Error('not an Upstash policy');
    const window = `${policy.windowMs} ms` as const;
    const library = new Ratelimit({
      redis: adapter as never,
      prefix: `upstash:${seed}:${i}`,
      limiter: policy.kind === 'fixed' ? Ratelimit.fixedWindow(policy.limit, window) : Ratelimit.slidingWindow(policy.limit, window),
      ephemeralCache: false,
      timeout: 0,
    });
    const shots = edgeTraffic({ seed: seed * 1000 + 200 + i, count, start: next, keys: 40, ...timing(policy) });
    const engine = createLimiter(policy);
    const result = newResult('@upstash/ratelimit', policy, seed, shots.length);
    try {
      for (const shot of shots) {
        clock.set(shot.time);
        Date.now = () => shot.time; // the library reads the time from the caller
        const { success } = await library.limit(shot.key);
        record(result, shot, engine.decide(shot.key, shot.time).outcome, success ? 'allow' : 'block');
      }
    } finally {
      Date.now = realNow;
    }
    next = shots.at(-1)!.time + 1000;
    results.push(result);
  }
  return results;
}
