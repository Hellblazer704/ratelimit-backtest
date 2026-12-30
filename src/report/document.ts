import type { BacktestResult } from '../analyze/backtest.js';
import type { SearchResult } from '../analyze/search.js';
import { MAX_AGENTS } from '../sim/clients.js';
import type { TrafficSummary } from '../sim/replay.js';

/** What the reports say about how the numbers were made. */
export interface Method {
  client: string;
  placement: string;
  seed: number;
  reorderMs: number;
  /** Labels read from --labels. */
  labels: number;
  /** The experimental rules, when they were switched on. */
  abuseRules?: string;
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

/** Whether anything says which clients are abusive. */
export const isJudged = (m: Method): boolean => m.labels > 0 || m.abuseRules !== undefined;

/** How clients were told apart, as sentences. */
export function describeJudgement(m: Method): string {
  if (!isJudged(m)) return 'Nobody was judged abusive: no labels were given.';
  const rules = m.abuseRules === undefined ? '' : `EXPERIMENTAL rules: ${m.abuseRules}. These miss scrapers and accuse broken but harmless apps, so check anyone they name.`;
  if (m.labels === 0) return `Abusive clients were guessed by ${rules}`;
  return `Abusive means marked so by your labels. ${rules === '' ? 'Every other client counts as normal.' : `Clients without a label were guessed by ${rules}`}`;
}

export type RunDocument = Envelope & { command: 'run' } & BacktestResult;
export type SearchDocument = Envelope & { command: 'search'; /** The suggestion as nginx configuration, when nginx can express it. */ nginxConfig?: string } & SearchResult;
export type ReportDocument = RunDocument | SearchDocument;

/** User agents from one dominant address that suggest it is a proxy. */
const PROXY_AGENTS = 5;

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
  if (t.overflowRequests > 0) {
    warnings.push(`${percent(t.overflowRequests, t.requests)} of requests came from clients beyond the --max-clients cap and were counted as one client, so client counts are too low.`);
  }
  if (t.coarse > 0) {
    warnings.push(
      `${percent(t.coarse, t.requests)} of requests have timestamps coarser than a millisecond, so their exact order of arrival within a second is a guess. The timing range shows how much the results move under other guesses; the truth can still fall outside it.`,
    );
  }
  if (t.answered429 > 0) {
    warnings.push(
      `${percent(t.answered429, t.requests)} of requests were already answered with 429 (Too Many Requests), so a limit was probably active when this was logged. Clients may have slowed down or retried because of it, and this traffic isn't what they would send without a limit.`,
    );
  }
  const top = t.busiestAddress;
  if (top.agents >= PROXY_AGENTS && top.requests >= t.requests / 2) {
    warnings.push(
      `One address sent ${percent(top.requests, t.requests)} of all requests, with ${agentCount(top.agents)} user agents. The log may hold the address of a proxy or load balancer instead of the clients', and then a limit by address would be one shared limit for everyone. Log the forwarded client address (nginx: the realip module) before relying on these results.`,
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

export const agentCount = (agents: number): string => (agents >= MAX_AGENTS ? `${MAX_AGENTS.toLocaleString('en-US')}+` : agents.toLocaleString('en-US'));

/** "1 client", "2,000 clients". */
export const counted = (count: number, one: string, many = `${one}s`): string => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

export function percent(part: number, whole: number): string {
  if (part === 0) return '0%';
  if (part === whole) return '100%';
  const value = (part / whole) * 100;
  if (part > 0 && value < 0.01) return '<0.01%';
  return `${value.toFixed(value < 1 ? 2 : 1)}%`;
}
