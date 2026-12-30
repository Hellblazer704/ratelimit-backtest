import type { Outcome } from '../limiters/types.js';

/** What one policy did with one seed, compared with the real limiter. */
export interface CaseResult {
  target: 'nginx' | 'nginx, ordinary clock' | 'redis, server time' | 'redis, caller time' | '@upstash/ratelimit' | 'nginx, exported configuration';
  algorithm: string;
  policy: string;
  seed: number;
  requests: number;
  outcomes: Record<Outcome, number>;
  /** Decisions that differ from the real limiter's. */
  mismatches: number;
  /** nginx: logged excess values compared, and how many were equal. */
  excess?: { compared: number; equal: number };
  /** Ordinary clock only: requests that nginx decided by a clock 2 to 50 ms later than the one it logged. */
  paused?: number;
  /** Ordinary clock only: requests that neither rounding nor such a pause explains. */
  unexplained?: number;
  examples: { key: string; time: number; engine: string; real: string }[];
}

export interface AlgorithmSummary {
  target: string;
  algorithm: string;
  policies: number;
  decisions: number;
  /** Share of decisions that differ: averaged over runs, and in the worst run. */
  meanDisagreement: number;
  worstDisagreement: number;
  worstPolicy?: string;
}

export function summarise(results: readonly CaseResult[]): AlgorithmSummary[] {
  const groups = Map.groupBy(results, (r) => `${r.target}\n${r.algorithm}`);
  return [...groups.values()].map((runs) => {
    const shares = runs.map((r) => (r.requests === 0 ? 0 : r.mismatches / r.requests));
    const worst = Math.max(...shares);
    return {
      target: runs[0]!.target,
      algorithm: runs[0]!.algorithm,
      policies: new Set(runs.map((r) => r.policy)).size,
      decisions: runs.reduce((sum, r) => sum + r.requests, 0),
      meanDisagreement: shares.reduce((a, b) => a + b, 0) / shares.length,
      worstDisagreement: worst,
      ...(worst > 0 ? { worstPolicy: runs[shares.indexOf(worst)]!.policy } : {}),
    };
  });
}
