/**
 * Draws the README chart from a real run's JSON.
 *
 * Usage: node dist/studies/chart.js run.json chart.svg
 */
import fs from 'node:fs';
import type { RunDocument } from '../src/report/document.js';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('usage: chart.js run.json chart.svg');
const doc = JSON.parse(fs.readFileSync(input, 'utf8')) as RunDocument;

const SERIES = [
  { key: 'ip', name: 'Counting by address', color: '#257de0' },
  { key: 'ip+ua', name: 'Counting by address and user agent', color: '#f47230' },
];
const LIMITS = [10, 20, 30, 60, 100, 200];
const [W, H, LEFT, RIGHT, TOP, BOTTOM] = [760, 400, 52, 30, 104, 338];

const x = (limit: number): number => LEFT + 24 + ((W - LEFT - RIGHT - 48) * Math.log(limit / 10)) / Math.log(20);
const y = (share: number): number => BOTTOM - (BOTTOM - TOP) * share;
const text = (px: number, py: number, content: string, extra = ''): string => `<text x="${px}" y="${py}" ${extra}>${content}</text>`;

const lines = SERIES.map(({ key, color }) => {
  const points = LIMITS.map((limit) => {
    const r = doc.results.find((row) => row.key === key && row.policy === `sliding-counter:limit=${limit},window=1m`);
    if (!r) throw new Error(`the run has no limit ${limit} by ${key}`);
    return { limit, share: r.normal.clientsBlocked / r.normal.clients };
  });
  const [first] = points;
  return [
    `<polyline points="${points.map((p) => `${x(p.limit).toFixed(1)},${y(p.share).toFixed(1)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`,
    ...points.map((p) => `<circle cx="${x(p.limit).toFixed(1)}" cy="${y(p.share).toFixed(1)}" r="4" fill="${color}" stroke="#fff" stroke-width="2"/>`),
    text(x(10) + 10, y(first!.share) - 8, `${Math.round(first!.share * 100)}%`, 'class="strong"'),
  ].join('\n');
});

const clients = doc.results[0]!.normal.clients.toLocaleString('en-US');
fs.writeFileSync(
  output,
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d">
<title id="t">Behind a proxy, a low limit by address blocks most visitors</title>
<desc id="d">Share of normal clients blocked at least once, by limit, for two ways of counting.</desc>
<style>text { font: 13px system-ui, -apple-system, "Segoe UI", sans-serif; fill: #666; } .title { font-size: 17px; font-weight: 600; fill: #191919; } .strong { font-weight: 600; fill: #191919; }</style>
<rect width="${W}" height="${H}" fill="#fff"/>
${text(16, 30, 'Behind a proxy, a low limit by address blocks most visitors', 'class="title"')}
${text(16, 52, `Share of ${clients} normal clients blocked at least once, sliding window counter`)}
${SERIES.map((s, i) => `<line x1="${16 + i * 180}" x2="${34 + i * 180}" y1="74" y2="74" stroke="${s.color}" stroke-width="2"/>${text(40 + i * 180, 78, s.name)}`).join('\n')}
${[0, 0.25, 0.5, 0.75, 1].map((s) => `<line x1="${LEFT}" x2="${W - RIGHT}" y1="${y(s)}" y2="${y(s)}" stroke="${s === 0 ? '#b5b5b5' : '#e8e8e8'}"/>${text(LEFT - 8, y(s) + 4, `${s * 100}%`, 'text-anchor="end"')}`).join('\n')}
${LIMITS.map((l) => text(Number(x(l).toFixed(1)), BOTTOM + 20, String(l), 'text-anchor="middle"')).join('\n')}
${text((LEFT + W - RIGHT) / 2, BOTTOM + 42, 'Limit, in requests per minute', 'text-anchor="middle"')}
${lines.join('\n')}
</svg>
`,
);
