import type { LaneResult, UnusualClient } from '../analyze/backtest.js';
import type { Candidate } from '../analyze/search.js';
import { formatDuration } from '../duration.js';
import { agentCount, counted, describeJudgement, isJudged, percent, type ReportDocument, type RunDocument, type SearchDocument } from './document.js';
import type { ValidateDocument } from '../validate/command.js';
import { printable } from './safe.js';

const n = (value: number): string => value.toLocaleString('en-US');

export function renderText(doc: ReportDocument): string {
  const lines = doc.command === 'run' ? runLines(doc) : searchLines(doc);
  return `${lines.join('\n')}\n`;
}

/** Mean and worst disagreement with the real limiters, per algorithm. */
export function renderValidation(doc: ValidateDocument): string {
  const { environment: v, settings: s } = doc;
  const rate = (value: number): string => (value === 0 ? '0%' : `${(value * 100).toFixed(3)}%`);
  const total = doc.results.reduce((sum, r) => sum + r.requests, 0);
  const differ = doc.results.reduce((sum, r) => sum + r.mismatches, 0);
  const excess = doc.results.filter((r) => r.target === 'nginx').reduce((sum, r) => ({ compared: sum.compared + r.excess!.compared, equal: sum.equal + r.excess!.equal }), { compared: 0, equal: 0 });
  const ordinary = doc.results.filter((r) => r.unexplained !== undefined);
  const lines = [
    ...table(
      ['Compared with', 'Algorithm', 'Policies', 'Decisions', 'Mean disagreement', 'Worst disagreement', 'Worst policy'],
      doc.summary.map((a) => [a.target, a.algorithm, n(a.policies), n(a.decisions), rate(a.meanDisagreement), rate(a.worstDisagreement), a.worstPolicy ?? '']),
    ),
    '',
    `${n(total)} decisions, ${n(differ)} differ.`,
    `nginx also logged ${n(excess.compared)} excess values on the controlled clock; ${n(excess.equal)} are equal to ours.`,
  ];
  if (ordinary.length > 0) {
    const left = ordinary.reduce((sum, r) => sum + r.unexplained!, 0);
    const paused = ordinary.reduce((sum, r) => sum + (r.paused ?? 0), 0);
    lines.push(`On the ordinary clock, ${n(paused)} requests need nginx to have paused between reading its two clocks, and ${n(left)} can't be explained by its clocks at all.${left > 0 ? ' If the system clock was corrected during the run, for example after sleep, run it again.' : ''}`);
  }
  lines.push(
    ...doc.notes,
    '',
    `nginx ${v.nginx}, Redis ${v.redis}, Docker ${v.docker}, kernel ${v.kernel}, ${v.cpu}`,
    `Seeds 1 to ${s.seeds}, ${n(s.requests)} requests per policy and seed, ${doc.durationSeconds}s in all`,
  );
  return `${lines.join('\n')}\n`;
}

function header(doc: ReportDocument): string[] {
  const { traffic: t } = doc;
  if (t.requests === 0) return ['No requests found.'];
  const span = `${new Date(t.firstTime).toISOString()} to ${new Date(t.lastTime).toISOString()}`;
  return [`${counted(t.requests, 'request')}, ${span}`];
}

function footer(doc: ReportDocument): string[] {
  return [
    ...(doc.warnings.length > 0 ? ['', 'Notes', ...doc.warnings.map((w) => `  - ${printable(w, 500)}`)] : []),
    '',
    'How this was judged',
    `  Client: ${doc.method.client}`,
    `  ${describeJudgement(doc.method)}`,
  ];
}

function runLines(doc: RunDocument): string[] {
  const p = doc.population;
  const judged = isJudged(doc.method);
  const out = [
    ...header(doc),
    `${counted(p.clients, 'client')} at ${counted(p.addresses, 'address', 'addresses')}; ${judged ? `${n(p.abusiveClients)} judged abusive; ` : ''}${counted(p.maybeSharedAddresses, 'address', 'addresses')} may be shared by several people`,
  ];
  const rows = doc.results.map((r) => [
    r.policy,
    r.key,
    `${n(r.blocked)} (${percent(r.blocked, r.requests)})`,
    r.timing ? `${n(r.timing.blocked.low)}-${n(r.timing.blocked.high)}` : '',
    n(r.delayed),
    `${n(r.normal.clientsBlocked)} (${percent(r.normal.clientsBlocked, r.normal.clients)})`,
    judged ? `${n(r.abusive.requestsBlocked)} (${percent(r.abusive.requestsBlocked, r.abusive.requests)})` : '',
  ]);
  out.push('', ...table(['Policy', 'Key', 'Blocked requests', 'Timing range', 'Delayed', judged ? 'Normal clients blocked' : 'Clients blocked', 'Abusive requests blocked'], rows));
  for (const r of doc.results) out.push(...laneLines(r, judged));
  if (doc.unusual) out.push(...unusualLines(doc.unusual));
  return [...out, ...footer(doc)];
}

function laneLines(r: LaneResult, judged: boolean): string[] {
  const out = ['', `${r.policy} by ${r.key}`];
  if (r.delay) out.push(`  Delays: ${n(r.delay.meanMs)}ms on average, ${n(r.delay.maxMs)}ms at most`);
  if (r.retries) {
    out.push(`  If blocked clients retried (an assumption): ${n(r.retries.sent)} retries sent, ${n(r.retries.recovered)} requests got through, ${n(r.retries.gaveUp)} gave up`);
  }
  if (r.blocked === 0) return [...out, '  Nobody blocked.'];
  if (r.topClients.length === 0) return out.length > 2 ? out : [];
  out.push(
    ...table(
      ['Client', 'User agent', 'Blocked', 'First blocked', 'Judged', 'Address'],
      r.topClients.map((c) => [
        printable(c.ip, 40),
        printable(c.userAgent || '(none)', 50),
        `${n(c.blocked)} of ${n(c.requests)}`,
        c.firstBlockedAt.slice(0, 19).replace('T', ' '),
        !judged ? '' : c.abusive ? `abusive (${c.reason})` : 'normal',
        c.maybeShared ? `maybe shared: ${agentCount(c.addressAgents)} user agents` : '',
      ]),
    ).map((line) => `  ${line}`),
  );
  return out;
}

function unusualLines(clients: UnusualClient[]): string[] {
  const rows = clients.map((c) => [printable(c.ip, 40), printable(c.userAgent || '(none)', 50), n(c.requests), c.score.toFixed(1), c.features.rhythm.toFixed(2), c.features.pathMix.toFixed(2), percent(c.features.errorRate, 1)]);
  return [
    '',
    'Unusual clients, for review only (unusual is not abusive, and nothing above uses this)',
    ...(rows.length === 0 ? ['  No client sent enough requests to compare.'] : table(['Client', 'User agent', 'Requests', 'Score', 'Rhythm', 'Path mix', 'Errors'], rows).map((line) => `  ${line}`)),
  ];
}

function searchLines(doc: SearchDocument): string[] {
  const out = [...header(doc), `${counted(doc.clients, 'client')}, ${n(doc.abusiveClients)} judged abusive`, ''];
  const budget = `${(doc.method.maxNormalBlocked! * 100).toString()}% of normal clients`;
  if (doc.best) {
    out.push(`Suggested: ${doc.best.policy} by ${doc.best.key}`, `  Blocks the most abusive requests while touching at most ${budget}.`);
    out.push(...describe(doc.best.train, doc.best.test ? 'On the traffic used to choose it' : 'On this log'));
    if (doc.best.test) out.push(...describe(doc.best.test, 'On the later traffic it had not seen'));
    if (doc.nginxConfig) out.push('', ...doc.nginxConfig.trimEnd().split('\n').map((line) => `  ${line}`));
  } else if (doc.abusiveClients === 0) {
    out.push('No client was judged abusive, so there is nothing to choose a limit against. Check that the labels match clients in this log.');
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
