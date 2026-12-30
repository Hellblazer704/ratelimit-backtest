/**
 * Measures speed and peak memory of the command on one log, several times.
 *
 * Usage: node dist/studies/bench.js LOG RUNS [out.json] [CASES]
 *
 * CASES limits the run to the first few cases; the last one is slow.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const [log, runsText, output, cases] = process.argv.slice(2);
const runs = Number(runsText);
if (!log || !runs) throw new Error('usage: bench.js LOG RUNS [out.json] [CASES]');

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
/** Loaded into the command, so that the peak is the command's own. */
const REPORT = `data:text/javascript,process.on('exit',()=>process.stderr.write('PEAK '+process.resourceUsage().maxRSS))`;
const NGINX = 'nginx:rate=10r/s,burst=20,nodelay';
const CASES = [
  { name: 'one policy, no timing range', args: ['run', '--policy', NGINX, '--trials', '0'] },
  { name: 'one policy, default timing range', args: ['run', '--policy', NGINX] },
  { name: 'five policies, two keys, no timing range', args: ['run', '--policy', NGINX, ...['fixed', 'sliding-counter', 'sliding-log', 'gcra'].flatMap((p) => ['--policy', `${p}:limit=100,window=1m`]), '--key', 'ip', '--key', 'ip+ua', '--trials', '0'] },
  { name: 'search, 45 candidates', args: ['search', '--experimental-judge'] },
];

const results = CASES.slice(0, cases ? Number(cases) : undefined).map(({ name, args }) => {
  const samples = Array.from({ length: runs }, () => {
    const began = performance.now();
    const child = spawnSync(process.execPath, ['--import', REPORT, CLI, ...args, '--json', '-', log], { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (child.status !== 0) throw new Error(child.stderr);
    const { traffic } = JSON.parse(child.stdout) as { traffic: { requests: number } };
    return { seconds: (performance.now() - began) / 1000, peakMb: Number(/PEAK (\d+)/.exec(child.stderr)![1]) / 1024, requests: traffic.requests };
  }).sort((a, b) => a.seconds - b.seconds);
  const middle = samples[runs >> 1]!;
  const result = {
    name,
    args,
    requests: middle.requests,
    medianSeconds: middle.seconds,
    minSeconds: samples[0]!.seconds,
    maxSeconds: samples.at(-1)!.seconds,
    linesPerSecond: Math.round(middle.requests / middle.seconds),
    peakMb: Math.max(...samples.map((s) => s.peakMb)),
  };
  console.log(`${name.padEnd(42)} median ${result.medianSeconds.toFixed(1)}s (${result.minSeconds.toFixed(1)}-${result.maxSeconds.toFixed(1)})  ${result.linesPerSecond.toLocaleString('en-US')} lines/s  peak ${result.peakMb.toFixed(0)} MB`);
  return result;
});
if (output) {
  const machine = { cpu: os.cpus()[0]!.model.trim(), memoryGb: Math.round(os.totalmem() / 2 ** 30), os: `${os.type()} ${os.release()}`, node: process.version };
  fs.writeFileSync(output, `${JSON.stringify({ log: { bytes: fs.statSync(log).size }, runs, machine, results }, null, 1)}\n`);
}
