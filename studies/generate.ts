/**
 * SYNTHETIC: writes a combined-format log of any size for speed tests.
 *
 * Usage: node dist/studies/generate.js LINES CLIENTS out.log
 */
import fs from 'node:fs';
import { once } from 'node:events';
import { seededRandom } from '../src/random.js';

const [lines, clients] = process.argv.slice(2, 4).map(Number);
const output = process.argv[4];
if (!lines || !clients || !output) throw new Error('usage: generate.js LINES CLIENTS out.log');

const random = seededRandom(1);
const AGENTS = Array.from({ length: 200 }, (_, i) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${100 + i}.0.0.0 Safari/537.36`);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (value: number): string => String(value).padStart(2, '0');
const START = Date.UTC(2026, 0, 1);
const PER_SECOND = 100;

const out = fs.createWriteStream(output, { highWaterMark: 1 << 20 });
let batch: string[] = [];
let stamp = '';
for (let i = 0; i < lines; i++) {
  if (i % PER_SECOND === 0) {
    const d = new Date(START + (i / PER_SECOND) * 1000);
    stamp = `${two(d.getUTCDate())}/${MONTHS[d.getUTCMonth()]}/${d.getUTCFullYear()}:${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`;
  }
  // Cubing the draw makes a few clients busy and most of them rare.
  const client = Math.floor(clients * random() ** 3);
  const status = random() < 0.04 ? 404 : 200;
  batch.push(`10.${(client >> 16) & 255}.${(client >> 8) & 255}.${client & 255} - - [${stamp}] "GET /page/${Math.floor(random() * 5000)}?v=${i % 10} HTTP/1.1" ${status} ${1000 + (i % 9000)} "-" "${AGENTS[client % AGENTS.length]}"\n`);
  if (batch.length === 10_000) {
    if (!out.write(batch.join(''))) await once(out, 'drain');
    batch = [];
  }
}
out.end(batch.join(''));
await once(out, 'finish');
