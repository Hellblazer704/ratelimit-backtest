import type { LaneResult } from '../analyze/backtest.js';
import type { Candidate } from '../analyze/search.js';
import { formatDuration } from '../duration.js';
import { agentCount, percent, type ReportDocument, type RunDocument, type SearchDocument } from './document.js';
import { printable } from './safe.js';

const n = (value: number): string => value.toLocaleString('en-US');

export function renderText(doc: ReportDocument): string {
  const lines = doc.command === 'run' ? runLines(doc) : searchLines(doc);
  return `${lines.join('\n')}\n`;
}

function header(doc: ReportDocument): string[] {
  const { traffic: t } = doc;
  if (t.requests === 0) return ['No requests found.'];
  const span = `${new Date(t.firstTime).toISOString()} to ${new Date(t.lastTime).toISOString()}`;
  return [`${n(t.requests)} requests, ${span}`];
}

function footer(doc: ReportDocument): string[] {
  return [
    ...(doc.warnings.length > 0 ? ['', 'Notes', ...doc.warnings.map((w) => `  - ${printable(w, 500)}`)] : []),
    '',
    'How this was judged',
    `  Client: ${doc.method.client}`,
    `  Abusive: ${doc.method.labels > 0 ? 'your labels first, then ' : ''}${doc.method.abuseRules}. This is a heuristic.`,
  ];
}

function runLines(doc: RunDocument): string[] {
  const p = doc.population;
  const out = [
    ...header(doc),
    `${n(p.clients)} clients at ${n(p.addresses)} addresses; ${n(p.abusiveClients)} look abusive; ${n(p.maybeSharedAddresses)} addresses may be shared by several people`,
  ];
  const rows = doc.results.map((r) => [
    r.policy,
    r.key,
    `${n(r.blocked)} (${percent(r.blocked, r.requests)})`,
    r.timing ? `${n(r.timing.blocked.low)}-${n(r.timing.blocked.high)}` : '',
    n(r.delayed),
    `${n(r.normal.clientsBlocked)} (${percent(r.normal.clientsBlocked, r.normal.clients)})`,
    `${n(r.abusive.requestsBlocked)} (${percent(r.abusive.requestsBlocked, r.abusive.requests)})`,
  ]);
  out.push('', ...table(['Policy', 'Key', 'Blocked requests', 'Timing range', 'Delayed', 'Normal clients blocked', 'Abusive requests blocked'], rows));
  for (const r of doc.results) out.push(...laneLines(r));
  return [...out, ...footer(doc)];
}

function laneLines(r: LaneResult): string[] {
  const out = ['', `${r.policy} by ${r.key}`];
  if (r.delay) out.push(`  Delays: ${n(r.delay.meanMs)}ms on average, ${n(r.delay.maxMs)}ms at most`);
  if (r.retries) {
    out.push(`  If blocked clients retried (an assumption): ${n(r.retries.sent)} retries sent, ${n(r.retries.recovered)} requests got through, ${n(r.retries.gaveUp)} gave up`);
  }
  if (r.topClients.length === 0) return [...out, '  Nobody blocked.'];
  out.push(
    ...table(
      ['Client', 'User agent', 'Blocked', 'First blocked', 'Judged', 'Address'],
      r.topClients.map((c) => [
        printable(c.ip, 40),
        printable(c.userAgent || '(none)', 50),
        `${n(c.blocked)} of ${n(c.requests)}`,
        c.firstBlockedAt.slice(0, 19).replace('T', ' '),
        c.abusive ? `abusive (${c.reason})` : 'normal',
        c.maybeShared ? `maybe shared: ${agentCount(c.addressAgents)} user agents` : '',
      ]),
    ).map((line) => `  ${line}`),
  );
  return out;
}

function searchLines(doc: SearchDocument): string[] {
  const out = [...header(doc), `${n(doc.clients)} clients, ${n(doc.abusiveClients)} judged abusive`, ''];
  const budget = `${(doc.method.maxNormalBlocked! * 100).toString()}% of normal clients`;
  if (doc.best) {
    out.push(`Suggested: ${doc.best.policy} by ${doc.best.key}`, `  Blocks the most abusive requests while touching at most ${budget}.`);
    out.push(...describe(doc.best.train, doc.best.test ? 'On the traffic used to choose it' : 'On this log'));
    if (doc.best.test) out.push(...describe(doc.best.test, 'On the later traffic it had not seen'));
  } else if (doc.abusiveClients === 0) {
    out.push('No client was judged abusive, so there is nothing to choose a limit against. Supply labels with --labels.');
  } else {
    out.push(`No candidate blocked any abuse while touching at most ${budget}.`);
  }
  const best = doc.candidates.filter((c) => c.bestTradeoff);
  if (best.length > 0) {
    out.push('', 'Best trade-offs', ...table(['Policy', 'Key', 'Normal clients blocked', 'Abusive requests blocked', 'Within budget'], best.map(tradeoffRow)));
  }
  return [...out, `${n(doc.candidates.length)} candidates tried.`, ...footer(doc)];
}

export function tradeoffRow(c: Candidate): string[] {
  const { normal, abusive } = c.train;
  return [
    c.policy,
    c.key,
    `${n(normal.clientsBlocked)} (${percent(normal.clientsBlocked, normal.clients)})`,
    `${n(abusive.requestsBlocked)} (${percent(abusive.requestsBlocked, abusive.requests)})`,
    c.withinBudget ? 'yes' : 'no',
  ];
}

function describe({ normal, abusive }: Candidate['train'], when: string): string[] {
  return [
    `  ${when}: ${percent(abusive.requestsBlocked, abusive.requests)} of abusive requests blocked, ` +
      `${n(normal.clientsBlocked)} of ${n(normal.clients)} normal clients blocked at least once.`,
  ];
}

/** Left-aligned columns; empty columns are dropped. */
function table(head: string[], rows: string[][]): string[] {
  const used = head.map((_, i) => rows.some((r) => r[i] !== ''));
  const all = [head, ...rows].map((r) => r.filter((_, i) => used[i]));
  const widths = all[0]!.map((_, i) => Math.max(...all.map((r) => r[i]!.length)));
  return all.map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd());
}

export function describeRetry(retry: { attempts: number; delayMs: number; jitter: number }): string {
  return `up to ${retry.attempts} retries, the first after ${formatDuration(retry.delayMs)}, doubling each time, each wait varied by ${Math.round(retry.jitter * 100)}%`;
}
