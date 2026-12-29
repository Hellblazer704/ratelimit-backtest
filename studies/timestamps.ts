/**
 * Measures what one-second timestamps cost. It makes traffic with known
 * millisecond arrival times, rounds the times down to seconds as an access log
 * does, and compares each way of placing requests within their second against
 * the truth.
 *
 * Usage: node dist/verify/timestamps.js [out.json]
 */
import fs from 'node:fs';
import type { LogRecord } from '../src/parse/record.js';
import { createLimiter, parsePolicy } from '../src/policy.js';
import { seededRandom } from '../src/random.js';
import { place, PLACEMENTS } from '../src/sim/placement.js';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 1);

interface Arrival {
  client: number;
  time: number;
}

/** Exponential wait with the given mean. */
const wait = (random: () => number, mean: number): number => -Math.log(1 - random()) * mean;

/** Each profile gives one client's arrival times over an hour. */
const PROFILES: Record<string, (random: () => number) => number[]> = {
  // Independent requests, 2 a second on average.
  'steady API client': (random) => {
    const times: number[] = [];
    for (let t = wait(random, 500); t < HOUR; t += wait(random, 500)) times.push(t);
    return times;
  },
  // A page every 20s on average, then 5 to 30 assets within about half a second.
  'browser page loads': (random) => {
    const times: number[] = [];
    for (let t = wait(random, 20_000); t < HOUR; t += wait(random, 20_000)) {
      times.push(t);
      const assets = 5 + Math.floor(random() * 26);
      for (let i = 0; i < assets; i++) times.push(t + 60 + wait(random, 150));
    }
    return times;
  },
  // A script sending one request every 90ms in runs of about 30s.
  'scripted runs': (random) => {
    const times: number[] = [];
    for (let t = wait(random, 120_000); t < HOUR; t += wait(random, 120_000)) {
      for (const end = t + wait(random, 30_000); t < end; t += 90) times.push(t);
    }
    return times;
  },
};

const POLICIES = [
  'nginx:rate=5r/s,burst=10,nodelay',
  'nginx:rate=10r/s,burst=20,nodelay',
  'nginx:rate=10r/s',
  'gcra:limit=10,window=1s',
  'sliding-log:limit=10,window=1s',
  'sliding-counter:limit=10,window=1s',
  'fixed:limit=10,window=1s',
  'sliding-counter:limit=100,window=1m',
  'fixed:limit=100,window=1m',
];

function traffic(profile: (random: () => number) => number[]): Arrival[] {
  const random = seededRandom(7);
  return Array.from({ length: 200 }, (_, client) => profile(random).map((t) => ({ client, time: START + Math.floor(t) })))
    .flat()
    .sort((a, b) => a.time - b.time);
}

function blocked(policy: string, arrivals: readonly Arrival[], times: readonly number[]): boolean[] {
  const limiter = createLimiter(parsePolicy(policy));
  return arrivals.map((a, i) => limiter.decide(String(a.client), times[i]!).outcome === 'block');
}

/** Places whole seconds at a time, as the replay does. */
function placed(arrivals: readonly Arrival[], mode: (typeof PLACEMENTS)[number], seed: number): number[] {
  const random = seededRandom(seed);
  const times: number[] = [];
  for (let i = 0; i < arrivals.length; ) {
    const second = Math.floor(arrivals[i]!.time / 1000) * 1000;
    let end = i;
    while (end < arrivals.length && arrivals[end]!.time < second + 1000) end++;
    const group = Array<LogRecord>(end - i).fill({ time: second, precision: 1000 } as LogRecord);
    for (const t of place(group, mode, random)) times.push(t);
    i = end;
  }
  return times;
}

const count = (flags: readonly boolean[]): number => flags.filter(Boolean).length;
const share = (part: number, whole: number): string => (whole === 0 ? '-' : `${((100 * part) / whole).toFixed(2)}%`);

const rows = [];
for (const [name, profile] of Object.entries(PROFILES)) {
  const arrivals = traffic(profile);
  const truthTimes = arrivals.map((a) => a.time);
  console.log(`\n${name}: ${arrivals.length} requests, 200 clients, 1 hour`);
  console.log(`${'policy'.padEnd(38)}${'truth'.padStart(9)}${PLACEMENTS.map((p) => p.padStart(9)).join('')}   wrong decisions (${PLACEMENTS.join(' / ')})`);
  for (const policy of POLICIES) {
    const truth = blocked(policy, arrivals, truthTimes);
    const results = PLACEMENTS.map((mode) => {
      const guess = blocked(policy, arrivals, placed(arrivals, mode, 1));
      return { mode, blocked: count(guess), wrong: count(guess.map((b, i) => b !== truth[i])) };
    });
    rows.push({ traffic: name, policy, requests: arrivals.length, truth: count(truth), results });
    console.log(
      `${policy.padEnd(38)}${share(count(truth), arrivals.length).padStart(9)}${results.map((r) => share(r.blocked, arrivals.length).padStart(9)).join('')}   ${results.map((r) => share(r.wrong, arrivals.length)).join(' / ')}`,
    );
  }
}
if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(rows, null, 2));
