import type { BacktestResult } from '../analyze/backtest.js';
import type { SearchResult } from '../analyze/search.js';
import type { TrafficSummary } from '../sim/replay.js';

/** What the reports say about how the numbers were made. */
export interface Method {
  client: string;
  placement: string;
  seed: number;
  reorderMs: number;
  abuseRules: string;
  labels: number;
  sharedAgents?: number;
  retry?: { attempts: number; delayMs: number; jitter: number };
  maxNormalBlocked?: number;
  trainUntil?: string;
}

export interface Envelope {
  tool: 'ratelimit-backtest';
  /** Raised when a field changes meaning or goes away. */
  schemaVersion: 1;
  files: string[];
  method: Method;
  warnings: string[];
}

export type RunDocument = Envelope & { command: 'run' } & BacktestResult;
export type SearchDocument = Envelope & { command: 'search' } & SearchResult;
export type ReportDocument = RunDocument | SearchDocument;

export function trafficWarnings(t: TrafficSummary): string[] {
  const warnings: string[] = [];
  const bad = Object.values(t.parse.bad).reduce((a, b) => a + b, 0);
  if (bad > 0) {
    const reasons = Object.entries(t.parse.bad).map(([reason, count]) => `${reason}: ${count}`).join(', ');
    const [first] = t.parse.badExamples;
    warnings.push(`${bad} of ${t.parse.lines} lines could not be read and were left out (${reasons}; first at ${first!.file} line ${first!.line}).`);
  }
  if (t.order.late > 0) {
    warnings.push(
      `${t.order.late} requests were logged too late for the reorder buffer and were moved forward in time (largest step back: ${Math.round(t.order.maxBackwardMs / 1000)}s). ` +
        `Check that the files are given oldest first, or raise --reorder.`,
    );
  }
  if (t.coarse > 0) {
    warnings.push(
      `${percent(t.coarse, t.requests)} of requests have timestamps coarser than a millisecond, so their exact order of arrival within a second is a guess. The timing range shows how much that matters.`,
    );
  }
  return warnings;
}

export function resultWarnings(result: BacktestResult): string[] {
  const warnings: string[] = [];
  for (const key of new Set(result.results.filter((r) => r.unkeyed > 0).map((r) => r.key))) {
    const { unkeyed, requests } = result.results.find((r) => r.key === key)!;
    warnings.push(`Key "${key}" was empty for ${percent(unkeyed, requests)} of requests; those were not limited.`);
  }
  return warnings;
}

export function percent(part: number, whole: number): string {
  if (part === 0) return '0%';
  if (part === whole) return '100%';
  const value = (part / whole) * 100;
  if (part > 0 && value < 0.01) return '<0.01%';
  return `${value.toFixed(value < 1 ? 2 : 1)}%`;
}

/**
 * Replaces addresses and limiter keys with numbered names, for reports that
 * will be shared. User agents and file names stay.
 */
export function anonymize(doc: RunDocument): RunDocument {
  const names = new Map<string, string>();
  const rename = (prefix: string, value: string): string => {
    const id = `${prefix}\n${value}`;
    if (!names.has(id)) names.set(id, `${prefix}-${names.size + 1}`);
    return names.get(id)!;
  };
  return {
    ...doc,
    results: doc.results.map((r) => ({
      ...r,
      topClients: r.topClients.map((c) => ({ ...c, ip: rename('address', c.ip) })),
      topKeys: r.topKeys.map((k) => ({ ...k, key: rename(r.key === 'ip' ? 'address' : 'key', k.key) })),
    })),
  };
}
