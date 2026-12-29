import type { GroupImpact, LaneResult, UnusualClient } from '../analyze/backtest.js';
import { agentCount, counted, describeJudgement, isJudged, percent, type ReportDocument, type RunDocument, type SearchDocument } from './document.js';
import { escapeHtml, printable } from './safe.js';
import { describeRetry, tradeoffRow } from './text.js';

const n = (value: number): string => value.toLocaleString('en-US');
/** Every piece of text goes through here, whether or not it came from the log. */
const e = (text: string, max = 200): string => escapeHtml(printable(text, max));

const STYLE = `
:root { color-scheme: light dark; --line: #8884; --soft: #8881; --warn: #b45309; --bad: #b91c1c; --bar: #2563eb; }
@media (prefers-color-scheme: dark) { :root { --warn: #fbbf24; --bad: #f87171; --bar: #60a5fa; } }
body { font: 15px/1.5 system-ui, sans-serif; max-width: 1100px; margin: 2rem auto; padding: 0 1rem; }
h1 { font-size: 1.5rem; } h2 { font-size: 1.15rem; margin-top: 2.2rem; overflow-wrap: anywhere; }
.scroll { overflow-x: auto; margin-bottom: 1.4rem; } td code { white-space: nowrap; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: .4rem .7rem .4rem 0; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; } td.ua { overflow-wrap: anywhere; min-width: 16rem; }
code { font: .92em ui-monospace, monospace; }
.bar { height: .5rem; background: var(--soft); margin-top: .25rem; min-width: 7rem; } .bar i { display: block; height: 100%; background: var(--bar); }
.bar.normal i { background: var(--bad); }
.abusive { color: var(--bad); } .shared { color: var(--warn); }
ul { padding-left: 1.2rem; } pre { overflow-x: auto; background: var(--soft); padding: .8rem; }
`;

/** A single file with no scripts and no outside requests; the policy in its head enforces that. */
export function renderHtml(doc: ReportDocument): string {
  const body = doc.command === 'run' ? runBody(doc) : searchBody(doc);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Rate limit backtest</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Rate limit backtest</h1>
${summary(doc)}
${body}
${method(doc)}
</body>
</html>
`;
}

function summary(doc: ReportDocument): string {
  const t = doc.traffic;
  if (t.requests === 0) return '<p>No requests found.</p>';
  return `<p>${counted(t.requests, 'request')} from ${e(new Date(t.firstTime).toISOString())} to ${e(new Date(t.lastTime).toISOString())}, read from ${doc.files.map((f) => `<code>${e(f)}</code>`).join(', ')}.</p>`;
}

function runBody(doc: RunDocument): string {
  const p = doc.population;
  const judged = isJudged(doc.method);
  const rows = doc.results.map((r) => [
    `<code>${e(r.policy)}</code>`,
    e(r.key),
    `${n(r.blocked)} (${percent(r.blocked, r.requests)})${r.timing ? `<br><small>${n(r.timing.blocked.low)} to ${n(r.timing.blocked.high)}</small>` : ''}`,
    n(r.delayed),
    share(r.normal, 'clientsBlocked', 'clients', 'normal'),
    ...(judged ? [share(r.abusive, 'requestsBlocked', 'requests', 'abusive-share')] : []),
  ]);
  const ranged = doc.results.some((r) => r.timing);
  return `<p>${counted(p.clients, 'client')} at ${counted(p.addresses, 'address', 'addresses')}. ${judged ? `${n(p.abusiveClients)} judged abusive.` : ''} ${counted(p.maybeSharedAddresses, 'address', 'addresses')} may be shared by several people.</p>
${table(['Policy', 'Key', 'Blocked requests', 'Delayed', ...(judged ? ['Normal clients blocked', 'Abusive requests blocked'] : ['Clients blocked'])], rows)}
${ranged ? '<p><small>The second figure under blocked requests is the range over other ways of placing requests within their timestamps.</small></p>' : ''}
${doc.results.map((r) => lane(r, judged)).join('\n')}
${doc.unusual ? unusual(doc.unusual) : ''}`;
}

function unusual(clients: UnusualClient[]): string {
  const rows = clients.map((c) => [`<code>${e(c.ip, 60)}</code>`, e(c.userAgent || '(none)'), n(c.requests), c.score.toFixed(1), c.features.rhythm.toFixed(2), c.features.pathMix.toFixed(2), percent(c.features.errorRate, 1)]);
  return `<h2>Unusual clients, for review only</h2>
<p>Ranked by how far their rhythm, path mix and error rate are from the typical client's. Unusual is not abusive, and nothing above uses this list.</p>
${table(['Client', 'User agent', 'Requests', 'Score', 'Rhythm', 'Path mix', 'Errors'], rows, 1)}`;
}

function share(group: GroupImpact, part: 'clientsBlocked' | 'requestsBlocked', whole: 'clients' | 'requests', style: string): string {
  const width = group[whole] === 0 ? 0 : (group[part] / group[whole]) * 100;
  return `${n(group[part])} of ${n(group[whole])} (${percent(group[part], group[whole])})<div class="bar ${style}"><i style="width:${width.toFixed(1)}%"></i></div>`;
}

function lane(r: LaneResult, judged: boolean): string {
  const facts: string[] = [];
  if (r.delay) facts.push(`Delayed requests waited ${n(r.delay.meanMs)} ms on average and ${n(r.delay.maxMs)} ms at most.`);
  if (r.retries) facts.push(`Assuming blocked clients retry: ${n(r.retries.sent)} retries sent, ${n(r.retries.recovered)} requests got through, ${n(r.retries.gaveUp)} gave up.`);
  if (r.timing) facts.push(`Depending on when requests really arrived within their timestamps, ${r.timing.normalClientsBlocked.low === r.timing.normalClientsBlocked.high ? '' : `${n(r.timing.normalClientsBlocked.low)} to `}${n(r.timing.normalClientsBlocked.high)} normal clients are blocked.`);
  const heading = `<h2><code>${e(r.policy)}</code> by ${e(r.key)}</h2>${facts.map((f) => `<p>${f}</p>`).join('')}`;
  if (r.blocked === 0) return `${heading}<p>Nobody blocked.</p>`;
  if (r.topClients.length === 0) return facts.length > 0 ? heading : '';
  const clients = r.topClients.map((c) => [
    `<code>${e(c.ip, 60)}</code>`,
    e(c.userAgent || '(none)'),
    `${n(c.blocked)} of ${n(c.requests)}`,
    e(c.firstBlockedAt.slice(0, 19).replace('T', ' ')),
    !judged ? '' : c.abusive ? `<span class="abusive">abusive (${e(c.reason)})</span>` : 'normal',
    c.maybeShared ? `<span class="shared">maybe shared: ${agentCount(c.addressAgents)} user agents</span>` : '',
  ]);
  const keys = r.topKeys.map((k) => [`<code>${e(k.key)}</code>`, n(k.blocked), n(k.clientsAffected), n(k.normalClientsAffected)]);
  return `${heading}
${table(['Most blocked clients', 'User agent', 'Blocked', 'First blocked (UTC)', 'Judged', 'Address'], clients, 1)}
${table([`Most blocked keys (${e(r.key)})`, 'Blocked requests', 'Clients affected', 'Of those, normal'], keys, 0)}`;
}

function searchBody(doc: SearchDocument): string {
  const { best } = doc;
  const budget = `${doc.method.maxNormalBlocked! * 100}% of normal clients`;
  const say = (label: string, i: NonNullable<typeof best>['train']): string =>
    `<p>${label}: ${percent(i.abusive.requestsBlocked, i.abusive.requests)} of abusive requests blocked; ${n(i.normal.clientsBlocked)} of ${n(i.normal.clients)} normal clients blocked at least once.</p>`;
  const verdict = best
    ? `<h2>Suggested: <code>${e(best.policy)}</code> by ${e(best.key)}</h2>
<p>It blocks the most abusive requests while touching at most ${budget}.</p>
${say(best.test ? 'On the traffic used to choose it' : 'On this log', best.train)}${best.test ? say('On the later traffic it had not seen', best.test) : ''}`
    : `<h2>No suggestion</h2><p>${doc.abusiveClients === 0 ? 'No client was judged abusive. Check that the labels match clients in this log.' : `No candidate blocked any abuse while touching at most ${budget}.`}</p>`;
  const rows = doc.candidates.filter((c) => c.bestTradeoff).map((c) => tradeoffRow(c).map((cell) => e(cell)));
  const config = doc.nginxConfig ? `<pre><code>${escapeHtml(doc.nginxConfig)}</code></pre>` : '';
  return `<p>${counted(doc.clients, 'client')}, ${n(doc.abusiveClients)} judged abusive. ${n(doc.candidates.length)} candidates tried.</p>
${verdict}
${config}
${rows.length > 0 ? `<h2>Best trade-offs</h2>${table(['Policy', 'Key', 'Normal clients blocked', 'Abusive requests blocked', 'Within budget'], rows)}` : ''}`;
}

function method(doc: ReportDocument): string {
  const m = doc.method;
  const items = [
    ...doc.warnings.map((w) => e(w, 500)),
    `One client means one distinct value of <code>${e(m.client)}</code>.`,
    e(describeJudgement(m), 700),
    ...(m.sharedAgents ? [`An address may be shared when ${m.sharedAgents} or more user agents were seen from it. One person with several devices, or a scanner changing its user agent, looks the same.`] : []),
    ...(m.trainUntil ? [`Limits were chosen on traffic before ${e(m.trainUntil)} and checked on the rest.`] : []),
    `Requests within a coarse timestamp were placed by the "${e(m.placement)}" rule with seed ${m.seed}.`,
    m.retry ? `Retries are an assumption: ${e(describeRetry(m.retry))}.` : 'Clients are assumed not to retry or slow down when blocked.',
  ];
  return `<h2>Notes and method</h2><ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;
}

/** Cells are HTML; callers have already escaped them. */
function table(head: string[], rows: string[][], agentColumn = -1): string {
  const cells = (row: string[], tag: 'th' | 'td'): string =>
    `<tr>${row.map((c, i) => `<${tag}${tag === 'td' && i === agentColumn ? ' class="ua"' : ''}>${c}</${tag}>`).join('')}</tr>`;
  return `<div class="scroll"><table><thead>${cells(head, 'th')}</thead><tbody>${rows.map((r) => cells(r, 'td')).join('')}</tbody></table></div>`;
}
