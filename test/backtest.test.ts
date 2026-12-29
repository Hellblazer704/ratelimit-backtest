import { describe, expect, it } from 'vitest';
import { DEFAULT_ABUSE_RULES, parseLabels } from '../src/analyze/abuse.js';
import { backtest, type BacktestOptions } from '../src/analyze/backtest.js';
import { search, type SearchOptions } from '../src/analyze/search.js';
import { parseKey } from '../src/keys.js';
import { parsePolicy } from '../src/policy.js';
import { jsonLine, writeTemp } from './helpers.js';

const T0 = 1_700_000_000_000;
const base = {
  format: 'auto',
  reorderMs: 60_000,
  client: parseKey('ip+ua'),
  keys: [parseKey('ip')],
  placement: 'random',
  seed: 1,
  maxClients: 1000,
  labels: [],
  abuse: DEFAULT_ABUSE_RULES,
} as const;

const run = (file: string, policies: string[], over: Partial<BacktestOptions> = {}) =>
  backtest({ ...base, files: [file], policies: policies.map(parsePolicy), trials: 0, sharedAgents: 5, unusual: 0, top: 10, ...over });

describe('backtest', () => {
  // Six people behind one office address, two requests each, and one lone visitor.
  const office = writeTemp('office.log', [
    ...Array.from({ length: 12 }, (_, i) => jsonLine(T0 + i * 10, '198.51.100.1', { user_agent: `browser-${i % 6}` })),
    jsonLine(T0 + 200, '203.0.113.9'),
  ]);

  it('says who is blocked, and that the address may be shared', async () => {
    const { results, population, traffic } = await run(office, ['sliding-log:limit=4,window=1m']);
    expect(population).toEqual({ clients: 7, addresses: 2, abusiveClients: 0, maybeSharedAddresses: 1 });
    expect(traffic.busiestAddress).toEqual({ requests: 12, agents: 6 });
    const [r] = results;
    expect(r).toMatchObject({ requests: 13, allowed: 5, blocked: 8, delayed: 0, normal: { clients: 7, clientsBlocked: 6, requests: 13, requestsBlocked: 8 } });
    expect(r!.topClients).toHaveLength(6);
    expect(r!.topClients[0]).toMatchObject({ ip: '198.51.100.1', blocked: 2, requests: 2, maybeShared: true, addressAgents: 6, firstBlockedAt: new Date(T0 + 40).toISOString() });
    expect(r!.topKeys).toEqual([{ key: '198.51.100.1', blocked: 8, clientsAffected: 6, normalClientsAffected: 6 }]);
  });

  it('compares keys on the same traffic', async () => {
    const { results } = await run(office, ['sliding-log:limit=4,window=1m'], { keys: [parseKey('ip'), parseKey('ip+ua')] });
    expect(results.map((r) => [r.key, r.blocked])).toEqual([['ip', 8], ['ip+ua', 0]]);
  });

  it('gives the same counts whatever order the lines are in', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => jsonLine(T0 + i * 37, `10.0.0.${i % 3}`));
    const shuffled = [...lines].sort((a, b) => (a.slice(-20) + a.length > b.slice(-20) + b.length ? 1 : -1)).reverse();
    const policies = ['nginx:rate=5r/s,burst=3', 'gcra:limit=5,window=1s'];
    const [a, b] = [await run(writeTemp('a.log', lines), policies), await run(writeTemp('b.log', shuffled), policies)];
    expect(b.results.map((r) => [r.allowed, r.delayed, r.blocked])).toEqual(a.results.map((r) => [r.allowed, r.delayed, r.blocked]));
    expect(b.traffic.order.late).toBe(0);
  });

  it('reports a timing range only for coarse timestamps', async () => {
    const coarse = writeTemp('coarse.log', Array.from({ length: 200 }, (_, i) => jsonLine(1_700_000_000 + Math.floor(i / 8), '10.0.0.1')));
    const { results, traffic } = await run(coarse, ['nginx:rate=8r/s,burst=3,nodelay', 'fixed:limit=5,window=1s'], { trials: 4 });
    expect(traffic.coarse).toBe(200);
    const [nginx, fixed] = results.map((r) => r.timing!);
    expect(nginx!.runs).toBe(6);
    expect(nginx!.blocked.high).toBeGreaterThan(nginx!.blocked.low);
    // Windows that start on whole seconds don't care where in the second a request fell.
    expect(fixed!.blocked).toEqual({ low: 75, high: 75 });
    expect((await run(office, ['fixed:limit=5,window=1s'], { trials: 4 })).results[0]!.timing).toBeUndefined();
  });

  it('counts requests without a key and leaves them alone', async () => {
    const file = writeTemp('keys.log', [jsonLine(T0, '10.0.0.1', { api_key: 'k' }), jsonLine(T0, '10.0.0.1', { api_key: 'k' }), jsonLine(T0, '10.0.0.1')]);
    const { results } = await run(file, ['fixed:limit=1,window=1s'], { keys: [parseKey('field:api_key')] });
    expect(results[0]).toMatchObject({ requests: 3, unkeyed: 1, allowed: 1, blocked: 1 });
  });

  it('handles an empty log', async () => {
    const { results, traffic } = await run(writeTemp('empty.log', []), ['fixed:limit=1,window=1s'], { trials: 2 });
    expect(traffic.requests).toBe(0);
    expect(results[0]).toMatchObject({ requests: 0, blocked: 0, topClients: [] });
  });
});

describe('search', () => {
  // Normal clients send one request a second; the scanner sends twenty.
  const lines: { time: number; line: string }[] = [];
  for (let s = 0; s < 60; s++) {
    for (let c = 0; c < 20; c++) lines.push({ time: s * 1000 + c * 13, line: jsonLine(T0 + s * 1000 + c * 13, `10.0.0.${c}`) });
    for (let i = 0; i < 20; i++) lines.push({ time: s * 1000 + i * 50, line: jsonLine(T0 + s * 1000 + i * 50, '192.0.2.66', { status: 404 }) });
  }
  const file = writeTemp('search.log', lines.sort((a, b) => a.time - b.time).map((l) => l.line));
  const find = (over: Partial<SearchOptions> = {}) =>
    search({ ...base, files: [file], policies: ['fixed:limit=2,window=10s', 'fixed:limit=10,window=10s', 'fixed:limit=50,window=10s', 'fixed:limit=500,window=10s'].map(parsePolicy), maxNormalBlocked: 0.001, ...over });

  it('picks the limit that blocks most abuse within the budget', async () => {
    const result = await find();
    expect(result.abusiveClients).toBe(1);
    expect(result.best).toMatchObject({ policy: 'fixed:limit=10,window=10s', train: { normal: { clients: 20, clientsBlocked: 0 }, abusive: { requests: 1200, clientsBlocked: 1 } } });
    expect(result.candidates.filter((c) => c.bestTradeoff).map((c) => c.policy)).toEqual(['fixed:limit=10,window=10s', 'fixed:limit=2,window=10s']);
    expect(result.candidates.find((c) => c.policy === 'fixed:limit=2,window=10s')!.withinBudget).toBe(false);
  });

  it('measures the choice on traffic it was not chosen on', async () => {
    const { best } = await find({ trainUntil: T0 + 30_000 });
    expect(best!.train.normal.requests + best!.test!.normal.requests).toBe(1200);
    expect(best!.train.abusive.requests).toBe(600);
    expect(best!.test!.abusive.requestsBlocked).toBeGreaterThan(400);
  });

  it('suggests nothing when nobody is abusive', async () => {
    const result = await find({ labels: parseLabels('normal ip 192.0.2.66') });
    expect(result.abusiveClients).toBe(0);
    expect(result.best).toBeUndefined();
  });
});
