import type { KeySpec } from '../keys.js';
import type { LogRecord } from '../parse/record.js';
import { formatPolicy, type Policy } from '../policy.js';
import { seededRandom } from '../random.js';
import { OVERFLOW, type Client, type ClientTable } from '../sim/clients.js';
import { Lane, type RetryModel, type RetryStats } from '../sim/lane.js';
import { place, type Placement } from '../sim/placement.js';
import { replay, type ReplayOptions, type TrafficSummary } from '../sim/replay.js';
import { scoreClients, type Features } from './score.js';
import { judge, type AbuseRules, type Judgement, type Label } from './abuse.js';

export interface BacktestOptions extends ReplayOptions {
  policies: readonly Policy[];
  keys: readonly KeySpec[];
  placement: Placement;
  seed: number;
  /** Extra random placements to run, to show how much coarse timestamps matter. */
  trials: number;
  retry?: RetryModel;
  labels: readonly Label[];
  /** Turns on the experimental rules for clients without a label. */
  abuse?: AbuseRules;
  /** Different user agents that make an address look shared. */
  sharedAgents: number;
  /** Length of the list of unusual clients; zero leaves it out. */
  unusual: number;
  /** Length of the "most blocked" lists. */
  top: number;
}

export interface GroupImpact {
  clients: number;
  clientsBlocked: number;
  requests: number;
  requestsBlocked: number;
}

export interface BlockedClient {
  ip: string;
  userAgent: string;
  requests: number;
  blocked: number;
  delayed: number;
  firstBlockedAt: string;
  abusive: boolean;
  reason: Judgement['reason'];
  /** Heuristic: the address may be used by several people. */
  maybeShared: boolean;
  addressAgents: number;
}

export interface BlockedKey {
  key: string;
  blocked: number;
  clientsAffected: number;
  normalClientsAffected: number;
}

/** A client whose behaviour stands out. For review only. */
export interface UnusualClient {
  ip: string;
  userAgent: string;
  requests: number;
  score: number;
  features: Features;
}

export interface Range {
  low: number;
  high: number;
}

export interface LaneResult {
  policy: string;
  key: string;
  requests: number;
  unkeyed: number;
  allowed: number;
  delayed: number;
  blocked: number;
  delay?: { meanMs: number; maxMs: number };
  normal: GroupImpact;
  abusive: GroupImpact;
  peakKeys: number;
  retries?: RetryStats;
  /** Spread over other placements of requests within their timestamps, when timestamps are coarse. */
  timing?: { runs: number; blocked: Range; normalClientsBlocked: Range };
  topClients: BlockedClient[];
  topKeys: BlockedKey[];
}

export interface BacktestResult {
  traffic: TrafficSummary;
  population: { clients: number; addresses: number; abusiveClients: number; maybeSharedAddresses: number };
  /** Most unusual first, when asked for. Never used to judge anyone. */
  unusual?: UnusualClient[] | undefined;
  results: LaneResult[];
}

interface KeyTally {
  blocked: number;
  clients: Set<number>;
}

interface Tracked {
  key: KeySpec;
  lane: Lane;
  firstBlocked: Map<number, number>;
  keys: Map<string, KeyTally>;
}

export async function backtest(options: BacktestOptions): Promise<BacktestResult> {
  const lanes = (seed: number): { key: KeySpec; lane: Lane }[] =>
    options.keys.flatMap((key) => options.policies.map((policy) => ({ key, lane: new Lane(policy, options.retry, seededRandom(seed)) })));

  const main: Tracked[] = lanes(options.seed).map((l) => ({ ...l, firstBlocked: new Map(), keys: new Map() }));
  // Everything at the start of its second, then random placements.
  const variants = Array.from({ length: options.trials === 0 ? 0 : options.trials + 1 }, (_, i) => ({
    mode: (i === 0 ? 'start' : 'random') as Placement,
    random: seededRandom(options.seed + 1000 + i),
    lanes: lanes(options.seed),
  }));
  const placeRandom = seededRandom(options.seed);
  const keyValues = new Map(options.keys.map((key) => [key, [] as string[]]));

  const { traffic, table } = await replay({ ...options, trackBehaviour: options.unusual > 0 }, (records: readonly LogRecord[], clients: readonly Client[]) => {
    for (const [key, values] of keyValues) {
      values.length = 0;
      for (const record of records) values.push(key.of(record));
    }
    const times = place(records, options.placement, placeRandom);
    for (const tracked of main) {
      const values = keyValues.get(tracked.key)!;
      for (let i = 0; i < records.length; i++) {
        const id = clients[i]!.id;
        if (tracked.lane.offer(id, values[i]!, times[i]!)?.outcome !== 'block') continue;
        if (!tracked.firstBlocked.has(id)) tracked.firstBlocked.set(id, times[i]!);
        let tally = tracked.keys.get(values[i]!);
        if (!tally) {
          if (tracked.keys.size >= options.maxClients) continue;
          tracked.keys.set(values[i]!, (tally = { blocked: 0, clients: new Set() }));
        }
        tally.blocked++;
        tally.clients.add(id);
      }
    }
    for (const variant of variants) {
      const variantTimes = place(records, variant.mode, variant.random);
      for (const { key, lane } of variant.lanes) {
        const values = keyValues.get(key)!;
        for (let i = 0; i < records.length; i++) lane.offer(clients[i]!.id, values[i]!, variantTimes[i]!);
      }
    }
  });

  for (const { lane } of [...main, ...variants.flatMap((v) => v.lanes)]) lane.finish();

  const verdicts = table.clients.map((c) => judge(c, options.labels, options.abuse));
  const maybeShared = (c: Client): boolean => c.address.agentCount >= options.sharedAgents;

  return {
    traffic,
    population: {
      clients: table.clients.length,
      addresses: table.addresses.size,
      abusiveClients: verdicts.filter((v) => v.abusive).length,
      maybeSharedAddresses: [...table.addresses.values()].filter((a) => a.agentCount >= options.sharedAgents).length,
    },
    ...(options.unusual > 0
      ? {
          unusual: scoreClients(table.clients.filter((c) => c.address.ip !== OVERFLOW))
            .slice(0, options.unusual)
            .map(({ client, score, features }) => ({ ip: client.address.ip, userAgent: client.userAgent, requests: client.requests, score, features })),
        }
      : {}),
    results: main.map((tracked, index) =>
      summarise(tracked, table, verdicts, maybeShared, options, traffic.coarse > 0 ? variants.map((v) => v.lanes[index]!.lane) : []),
    ),
  };
}

/** Blocked clients and requests, split by whether the client was judged abusive. */
export function impact(lane: Lane, clients: readonly Client[], verdicts: readonly Judgement[]): { normal: GroupImpact; abusive: GroupImpact } {
  const empty = (): GroupImpact => ({ clients: 0, clientsBlocked: 0, requests: 0, requestsBlocked: 0 });
  const result = { normal: empty(), abusive: empty() };
  for (const client of clients) {
    const group = verdicts[client.id]!.abusive ? result.abusive : result.normal;
    const blocked = lane.blocked.get(client.id);
    group.clients++;
    group.requests += client.requests;
    group.requestsBlocked += blocked;
    if (blocked > 0) group.clientsBlocked++;
  }
  return result;
}

function summarise(
  { key, lane, firstBlocked, keys }: Tracked,
  table: ClientTable,
  verdicts: readonly Judgement[],
  maybeShared: (c: Client) => boolean,
  options: BacktestOptions,
  variants: readonly Lane[],
): LaneResult {
  const { totals } = lane;
  const groups = impact(lane, table.clients, verdicts);
  const result: LaneResult = {
    policy: formatPolicy(lane.policy),
    key: key.name,
    requests: totals.allow + totals.delay + totals.block + totals.unkeyed,
    unkeyed: totals.unkeyed,
    allowed: totals.allow,
    delayed: totals.delay,
    blocked: totals.block,
    ...groups,
    peakKeys: lane.peakKeys,
    topClients: topBy([...firstBlocked.keys()], (id) => lane.blocked.get(id), options.top).map((id) => {
      const c = table.clients[id]!;
      return {
        ip: c.address.ip,
        userAgent: c.userAgent,
        requests: c.requests,
        blocked: lane.blocked.get(id),
        delayed: lane.delayed.get(id),
        firstBlockedAt: new Date(firstBlocked.get(id)!).toISOString(),
        ...verdicts[id]!,
        maybeShared: maybeShared(c),
        addressAgents: c.address.agentCount,
      };
    }),
    topKeys: topBy([...keys], ([, t]) => t.blocked, options.top).map(([value, t]) => ({
      key: value.replaceAll('\n', ' + '),
      blocked: t.blocked,
      clientsAffected: t.clients.size,
      normalClientsAffected: [...t.clients].filter((id) => !verdicts[id]!.abusive).length,
    })),
  };
  if (totals.delay > 0) result.delay = { meanMs: Math.round(lane.totalDelayMs / totals.delay), maxMs: lane.maxDelayMs };
  if (options.retry) result.retries = lane.retries;
  if (variants.length > 0) {
    const all = [lane, ...variants];
    result.timing = {
      runs: all.length,
      blocked: range(all.map((l) => l.totals.block)),
      normalClientsBlocked: range(all.map((l) => impact(l, table.clients, verdicts).normal.clientsBlocked)),
    };
  }
  return result;
}

const range = (values: number[]): Range => ({ low: Math.min(...values), high: Math.max(...values) });

function topBy<T>(items: T[], score: (item: T) => number, count: number): T[] {
  return items.sort((a, b) => score(b) - score(a)).slice(0, count);
}
