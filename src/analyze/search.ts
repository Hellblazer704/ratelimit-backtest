import type { KeySpec } from '../keys.js';
import { formatPolicy, type Policy } from '../policy.js';
import { seededRandom } from '../random.js';
import { Counter } from '../sim/counter.js';
import { Lane } from '../sim/lane.js';
import { place, type Placement } from '../sim/placement.js';
import { replay, type ReplayOptions, type TrafficSummary } from '../sim/replay.js';
import { judge, type AbuseRules, type Label } from './abuse.js';
import type { GroupImpact } from './backtest.js';

export interface SearchOptions extends ReplayOptions {
  policies: readonly Policy[];
  keys: readonly KeySpec[];
  placement: Placement;
  seed: number;
  labels: readonly Label[];
  /** Turns on the experimental rules for clients without a label. */
  abuse?: AbuseRules;
  /** Largest acceptable share of normal clients with a blocked request. */
  maxNormalBlocked: number;
  /** Choose using traffic before this time, then check the choice on the rest. */
  trainUntil?: number;
}

export interface Impact {
  normal: GroupImpact;
  abusive: GroupImpact;
}

export interface Candidate {
  policy: string;
  key: string;
  /** Measured on the traffic used for choosing. */
  train: Impact;
  /** Measured on the later traffic, when the log was split. */
  test?: Impact;
  withinBudget: boolean;
  /** No other candidate blocks more abuse while blocking at most as many normal clients. */
  bestTradeoff: boolean;
}

export interface SearchResult {
  traffic: TrafficSummary;
  abusiveClients: number;
  clients: number;
  candidates: Candidate[];
  /** The recommendation, unless nothing within the budget blocks any abuse. */
  best?: Candidate;
}

/** Tries every policy and key in one pass over the log. */
export async function search(options: SearchOptions): Promise<SearchResult> {
  const lanes = options.keys.flatMap((key) =>
    options.policies.map((policy) => ({ key, lane: new Lane(policy, undefined, seededRandom(options.seed)), testBlocked: new Counter() })),
  );
  const testRequests = new Counter();
  const split = options.trainUntil ?? Infinity;
  const random = seededRandom(options.seed);

  const { traffic, table } = await replay(options, (records, clients) => {
    const isTest = records[0]!.time >= split;
    const times = place(records, options.placement, random);
    if (isTest) for (const c of clients) testRequests.add(c.id);
    for (const key of options.keys) {
      const values = records.map((r) => key.of(r));
      for (const entry of lanes) {
        if (entry.key !== key) continue;
        for (let i = 0; i < records.length; i++) {
          const id = clients[i]!.id;
          if (entry.lane.offer(id, values[i]!, times[i]!)?.outcome === 'block' && isTest) entry.testBlocked.add(id);
        }
      }
    }
  });

  const abusive = table.clients.map((c) => judge(c, options.labels, options.abuse).abusive);
  const measure = (requests: (id: number) => number, blocked: (id: number) => number): Impact => {
    const empty = (): GroupImpact => ({ clients: 0, clientsBlocked: 0, requests: 0, requestsBlocked: 0 });
    const result = { normal: empty(), abusive: empty() };
    for (const { id } of table.clients) {
      const sent = requests(id);
      if (sent === 0) continue;
      const group = abusive[id] ? result.abusive : result.normal;
      group.clients++;
      group.requests += sent;
      group.requestsBlocked += blocked(id);
      if (blocked(id) > 0) group.clientsBlocked++;
    }
    return result;
  };

  const candidates = lanes.map(({ key, lane, testBlocked }): Candidate => {
    const train = measure(
      (id) => table.clients[id]!.requests - testRequests.get(id),
      (id) => lane.blocked.get(id) - testBlocked.get(id),
    );
    return {
      policy: formatPolicy(lane.policy),
      key: key.name,
      train,
      ...(options.trainUntil === undefined ? {} : { test: measure((id) => testRequests.get(id), (id) => testBlocked.get(id)) }),
      withinBudget: train.normal.clientsBlocked <= options.maxNormalBlocked * train.normal.clients,
      bestTradeoff: false,
    };
  });

  // Fewest normal clients blocked first; most abuse blocked first among equals.
  candidates.sort(
    (a, b) =>
      a.train.normal.clientsBlocked - b.train.normal.clientsBlocked ||
      b.train.abusive.requestsBlocked - a.train.abusive.requestsBlocked ||
      a.train.normal.requestsBlocked - b.train.normal.requestsBlocked,
  );
  let most = 0;
  let best: Candidate | undefined;
  for (const candidate of candidates) {
    if (candidate.train.abusive.requestsBlocked <= most) continue;
    most = candidate.train.abusive.requestsBlocked;
    candidate.bestTradeoff = true;
    if (candidate.withinBudget) best = candidate;
  }
  return { traffic, clients: table.clients.length, abusiveClients: abusive.filter(Boolean).length, candidates, ...(best ? { best } : {}) };
}
