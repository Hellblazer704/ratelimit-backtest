/**
 * SYNTHETIC: measures the abuse rules and the review ranking on made-up clients
 * whose nature is known. It shows which kinds of abuse they can and can't see.
 * It says nothing about how common each kind is on a real site.
 *
 * Usage: node dist/studies/detection.js [out.json]
 */
import fs from 'node:fs';
import { DEFAULT_ABUSE_RULES, judge } from '../src/analyze/abuse.js';
import { scoreClients } from '../src/analyze/score.js';
import { parseKey } from '../src/keys.js';
import type { LogRecord } from '../src/parse/record.js';
import { seededRandom } from '../src/random.js';
import { ClientTable } from '../src/sim/clients.js';

const START = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;
type Random = () => number;
type Hit = Pick<LogRecord, 'time' | 'target' | 'status'> & { userAgent?: string };

const wait = (random: Random, mean: number): number => -Math.log(1 - random()) * mean;
const pick = <T>(random: Random, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
const PROBES = ['/.env', '/.git/config', '/wp-login.php', '/vendor/phpunit/x', '/phpmyadmin/', '/backup.zip', '/admin', '/old', '/test'];

/** Requests spaced by `gap` for as long as `length`. */
function series(random: Random, length: number, gap: () => number, hit: (i: number) => Omit<Hit, 'time'>): Hit[] {
  const hits: Hit[] = [];
  let time = START + random() * 6 * HOUR;
  for (const end = time + length; time < end; time += gap()) hits.push({ time: Math.floor(time), ...hit(hits.length) });
  return hits;
}

interface Kind {
  name: string;
  abusive: boolean;
  count: number;
  make(random: Random): Hit[];
}

const KINDS: Kind[] = [
  {
    name: 'browser',
    abusive: false,
    count: 400,
    make: (random) => {
      const hits: Hit[] = [];
      let time = START + random() * 6 * HOUR;
      for (let page = 0; page < 3 + random() * 12; page++, time += 2000 + wait(random, 40_000)) {
        hits.push({ time: Math.floor(time), target: `/page/${Math.floor(random() * 200)}`, status: random() < 0.02 ? 404 : 200 });
        for (let i = 0; i < 4 + random() * 10; i++) hits.push({ time: Math.floor(time + 50 + wait(random, 200)), target: `/static/${i}.js`, status: 200 });
      }
      return hits;
    },
  },
  { name: 'uptime monitor', abusive: false, count: 5, make: (random) => series(random, 6 * HOUR, () => 60_000, () => ({ target: '/health', status: 200 })) },
  { name: 'API client', abusive: false, count: 30, make: (random) => series(random, HOUR, () => wait(random, 8000), () => ({ target: `/api/${Math.floor(random() * 40)}`, status: random() < 0.03 ? 404 : 200 })) },
  { name: 'broken app (not abusive)', abusive: false, count: 5, make: (random) => series(random, HOUR, () => wait(random, 20_000), () => ({ target: '/api/removed', status: 404 })) },
  { name: 'path scanner', abusive: true, count: 20, make: (random) => series(random, 5 * 60_000, () => wait(random, 800), () => ({ target: pick(random, PROBES), status: 404 })) },
  { name: 'scanner changing user agent', abusive: true, count: 5, make: (random) => series(random, 5 * 60_000, () => wait(random, 1500), (i) => ({ target: pick(random, PROBES), status: 404, userAgent: `agent ${i}` })) },
  { name: 'password guessing', abusive: true, count: 20, make: (random) => series(random, HOUR, () => wait(random, 15_000), () => ({ target: '/login', status: 401 })) },
  { name: 'fast scraper', abusive: true, count: 10, make: (random) => series(random, HOUR, () => 400 + random() * 200, (i) => ({ target: `/page/${i}`, status: 200 })) },
  { name: 'slow scraper', abusive: true, count: 10, make: (random) => series(random, 6 * HOUR, () => wait(random, 30_000), (i) => ({ target: `/page/${i}`, status: 200 })) },
];

/** One population. Returns counts by kind, and how well the ranking separates abusive clients. */
function trial(seed: number) {
  const random = seededRandom(seed);
  const records: LogRecord[] = [];
  const kindOf = new Map<string, Kind>();
  for (const [k, kind] of KINDS.entries()) {
    for (let i = 0; i < kind.count; i++) {
      const ip = `10.${k}.${i >> 8}.${i & 255}`;
      kindOf.set(ip, kind);
      for (const hit of kind.make(random)) records.push({ precision: 1, ip, userAgent: 'agent', user: '', method: 'GET', ...hit });
    }
  }
  records.sort((a, b) => a.time - b.time);
  const table = new ClientTable(parseKey('ip+ua'), Infinity, true);
  for (const r of records) table.observe(r);

  const flagged = new Set(table.clients.filter((c) => judge(c, [], DEFAULT_ABUSE_RULES).abusive).map((c) => c.address.ip));
  const kinds = KINDS.map((kind) => ({ kind: kind.name, flagged: [...flagged].filter((ip) => kindOf.get(ip) === kind).length }));
  const ranked = scoreClients(table.clients).map((s) => kindOf.get(s.client.address.ip)!.abusive);
  return { kinds, ranked };
}

const SEEDS = 20;
const trials = Array.from({ length: SEEDS }, (_, i) => trial(i + 1));
const byKind = KINDS.map((kind, k) => ({
  kind: kind.name,
  abusive: kind.abusive,
  clients: kind.count * SEEDS,
  flagged: trials.reduce((sum, t) => sum + t.kinds[k]!.flagged, 0),
}));

/** The chance that a random abusive client ranks above a random normal one. */
function auc(ranked: readonly boolean[]): number {
  let abusiveSeen = 0;
  let wins = 0;
  for (const abusive of ranked) {
    if (abusive) abusiveSeen++;
    else wins += abusiveSeen;
  }
  return wins / (abusiveSeen * (ranked.length - abusiveSeen));
}
const mean = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
const top = (count: number): number => mean(trials.map((t) => t.ranked.slice(0, count).filter(Boolean).length / count));
const ranking = { auc: mean(trials.map((t) => auc(t.ranked))), top10: top(10), top50: top(50), shareAbusive: mean(trials.map((t) => t.ranked.filter(Boolean).length / t.ranked.length)) };

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
console.log(`SYNTHETIC clients, ${SEEDS} seeds\n`);
for (const k of byKind) console.log(`${k.kind.padEnd(30)}${k.abusive ? 'abusive' : 'normal '}  judged abusive: ${k.flagged}/${k.clients} (${percent(k.flagged / k.clients)})`);
console.log(`\nReview ranking: abusive clients are ${percent(ranking.shareAbusive)} of those ranked, ${percent(ranking.top10)} of the first 10 and ${percent(ranking.top50)} of the first 50; AUC ${ranking.auc.toFixed(3)}`);
if (process.argv[2]) fs.writeFileSync(process.argv[2], `${JSON.stringify({ synthetic: true, seeds: SEEDS, byKind, ranking }, null, 1)}\n`);
