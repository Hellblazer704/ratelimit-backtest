import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ABUSE_RULES } from '../src/analyze/abuse.js';
import { backtest, type BacktestOptions } from '../src/analyze/backtest.js';
import { scoreClients } from '../src/analyze/score.js';
import { nginxSnippet } from '../src/export.js';
import { parseKey } from '../src/keys.js';
import { trafficWarnings } from '../src/report/document.js';
import { parsePolicy } from '../src/policy.js';
import { ClientTable, OVERFLOW } from '../src/sim/clients.js';
import { DistinctEstimate, GapStats } from '../src/sim/sketches.js';
import { passed, type ValidateDocument } from '../src/validate/command.js';
import { parseReply } from '../src/validate/resp.js';
import { summarise, type CaseResult } from '../src/validate/result.js';
import { jsonLine, record, writeTemp } from './helpers.js';

const T0 = 1_700_000_000_000;

describe('nginx export', () => {
  const lines = (policy: string, key: string): string[] => nginxSnippet(parsePolicy(policy), key).split('\n').filter((l) => l.startsWith('limit_req'));

  it('writes the directives, and starts in dry-run mode', () => {
    expect(lines('nginx:rate=10r/s,burst=20,nodelay', 'ip')).toEqual([
      'limit_req_zone $binary_remote_addr zone=backtested:10m rate=10r/s;',
      'limit_req zone=backtested burst=20 nodelay;',
      'limit_req_status 429;',
      'limit_req_dry_run on;',
    ]);
    expect(lines('nginx:rate=30r/m,burst=20,delay=5', 'ip+ua+query:token').slice(0, 2)).toEqual([
      'limit_req_zone $binary_remote_addr$http_user_agent$arg_token zone=backtested:10m rate=30r/m;',
      'limit_req zone=backtested burst=20 delay=5;',
    ]);
    expect(nginxSnippet(parsePolicy('nginx:rate=1r/s'), 'net')).toContain('map $remote_addr $backtested_net');
  });

  it('refuses what nginx cannot express', () => {
    expect(() => nginxSnippet(parsePolicy('gcra:limit=1,window=1s'), 'ip')).toThrow(/only nginx/);
    expect(() => nginxSnippet(parsePolicy('nginx:rate=1r/s'), 'field:api_key')).toThrow(/no nginx variable/);
    // A name that could end the directive must not get through.
    expect(() => nginxSnippet(parsePolicy('nginx:rate=1r/s'), 'query:a;}')).toThrow(/no nginx variable/);
  });
});

describe('client cap', () => {
  it('counts clients beyond the cap as one, without losing requests', () => {
    const table = new ClientTable(parseKey('ip+ua'), 3);
    for (let i = 0; i < 10; i++) table.observe(record({ ip: `10.0.0.${i}` }));
    table.observe(record({ ip: '10.0.0.1' }));
    expect(table.clients.map((c) => c.address.ip)).toEqual(['10.0.0.0', '10.0.0.1', '10.0.0.2', OVERFLOW]);
    expect(table.clients.map((c) => c.requests)).toEqual([1, 2, 1, 7]);
    expect(table.overflowRequests).toBe(7);
    expect(table.addresses.size).toBe(4);
  });

  it('leaves the limiter decisions unchanged, and says so in the report', async () => {
    const file = writeTemp('cap.log', Array.from({ length: 300 }, (_, i) => jsonLine(T0 + i * 10, `10.0.0.${i % 30}`)));
    const run = (maxClients: number) =>
      backtest({
        files: [file], format: 'auto', reorderMs: 1000, client: parseKey('ip+ua'), maxClients, keys: [parseKey('ip')], policies: [parsePolicy('fixed:limit=4,window=1h')],
        placement: 'spread', seed: 1, trials: 0, labels: [], abuse: DEFAULT_ABUSE_RULES, sharedAgents: 5, unusual: 50, top: 5,
      } satisfies BacktestOptions);
    const [all, capped] = [await run(1000), await run(10)];
    expect(capped.results[0]!.blocked).toBe(all.results[0]!.blocked);
    expect(capped.results[0]!.normal.requestsBlocked).toBe(180);
    expect(capped.unusual!.some((c) => c.ip === OVERFLOW)).toBe(false);
    expect(trafficWarnings(capped.traffic).join()).toContain('66.7% of requests came from clients beyond');
    expect(trafficWarnings(all.traffic).join()).not.toContain('beyond');
  });
});

describe('ranking for review', () => {
  it('puts a clockwork client that repeats one failing page first', () => {
    const table = new ClientTable(parseKey('ip+ua'), Infinity, true);
    for (let c = 0; c < 30; c++) {
      let time = T0;
      for (let i = 0; i < 40; i++) table.observe(record({ ip: `10.0.0.${c}`, time: (time += (i * 7919 + c * 31) % 4000), target: `/page${(i * (c + 3)) % 25}` }));
    }
    for (let i = 0; i < 40; i++) table.observe(record({ ip: '192.0.2.1', time: T0 + i * 1000, target: '/login', status: 401 }));
    table.observe(record({ ip: '192.0.2.2' })); // too few requests to score
    const ranked = scoreClients(table.clients);
    expect(ranked).toHaveLength(31);
    expect(ranked[0]!.client.address.ip).toBe('192.0.2.1');
    expect(ranked[0]!.features).toEqual({ rhythm: 0, pathMix: expect.closeTo(0.025, 3) as number, errorRate: 1 });
  });

  it('copes with nobody to rank', () => expect(scoreClients([])).toEqual([]));

  it('estimates distinct strings within a tenth up to 2,000', () => {
    for (const count of [1, 10, 100, 500, 2000]) {
      const sketch = new DistinctEstimate();
      for (let repeat = 0; repeat < 2; repeat++) for (let i = 0; i < count; i++) sketch.add(`/item/${i}`);
      expect(Math.abs(sketch.estimate() - count) / count).toBeLessThan(0.1);
    }
  });

  it('measures the spread of gaps as a direct calculation does', async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 10_000 }), { minLength: 2 }), (gaps) => {
        const stats = new GapStats();
        let time = T0;
        stats.add(time);
        for (const gap of gaps) stats.add((time += gap));
        const mean = gaps.reduce((a, b) => a + b) / gaps.length;
        const spread = Math.sqrt(gaps.reduce((sum, g) => sum + (g - mean) ** 2, 0) / gaps.length) / mean;
        expect(stats.relativeSpread()).toBeCloseTo(spread, 6);
      }),
    );
  });
});

describe('validation results', () => {
  const result = (over: Partial<CaseResult>): CaseResult => ({
    target: 'nginx', algorithm: 'nginx', policy: 'p', seed: 1, requests: 100, outcomes: { allow: 100, delay: 0, block: 0 }, mismatches: 0, excess: { compared: 5, equal: 5 }, examples: [], ...over,
  });
  const verdict = (...results: CaseResult[]): boolean => passed({ results } as unknown as ValidateDocument);

  it('reports mean and worst disagreement', () => {
    expect(summarise([result({}), result({ seed: 2, mismatches: 10, policy: 'q' })])).toEqual([
      { target: 'nginx', algorithm: 'nginx', policies: 2, decisions: 200, meanDisagreement: 0.05, worstDisagreement: 0.1, worstPolicy: 'q' },
    ]);
  });

  it('fails on any controlled-clock difference, and on unexplained ordinary-clock ones', () => {
    expect(verdict(result({}))).toBe(true);
    expect(verdict(result({ mismatches: 1 }))).toBe(false);
    expect(verdict(result({ excess: { compared: 5, equal: 4 } }))).toBe(false);
    expect(verdict(result({ mismatches: 3, unexplained: 0 }))).toBe(true);
    expect(verdict(result({ mismatches: 3, unexplained: 1 }))).toBe(false);
    expect(verdict(result({ requests: 1000, unexplained: 0, paused: 5 }))).toBe(true);
    expect(verdict(result({ requests: 1000, unexplained: 0, paused: 6 }))).toBe(false);
  });
});

describe('Redis replies', () => {
  it('waits for a whole reply, wherever it is cut', () => {
    const bytes = Buffer.from('*4\r\n:1\r\n$5\r\nh\u00e9\r\n\r\n$-1\r\n+OK\r\n');
    for (let i = 0; i < bytes.length; i++) expect(parseReply(bytes.subarray(0, i), 0)).toBeUndefined();
    expect(parseReply(bytes, 0)).toEqual({ value: [1, 'h\u00e9\r\n', null, 'OK'], end: bytes.length });
    expect(parseReply(Buffer.from('-ERR no\r\n'), 0)!.value).toEqual(new Error('ERR no'));
  });
});
