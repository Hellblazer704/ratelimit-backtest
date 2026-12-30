import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { RunDocument } from '../src/report/document.js';
import { escapeHtml, printable } from '../src/report/safe.js';
import { jsonLine, tempPath, writeTemp } from './helpers.js';

/** Runs the built command; "npm test" builds it first. */
function cli(args: string[], input = ''): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, ['dist/src/cli.js', ...args], { input, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const T0 = 1_700_000_000_000;
const EVIL = '</td><script>alert(1)</script>"\u001b[31m\u202e';
const hostile = writeTemp('hostile.log', Array.from({ length: 5 }, (_, i) => jsonLine(T0 + i, `<img src=x onerror=alert(${i % 2})>`, { user_agent: EVIL, api_key: '<b>k</b>' })));

describe('safe output', () => {
  it('neutralises terminal control characters and shortens text', () => {
    expect(printable('a\u001b[2Jb\u0085\u202e')).toBe('a\\u001b[2Jb\\u0085\\u202e');
    expect(printable('x'.repeat(100), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(escapeHtml(`<a href="x" b='y'>&`)).toBe('&lt;a href=&quot;x&quot; b=&#39;y&#39;&gt;&amp;');
  });

  it('keeps log content out of the terminal and the HTML markup', () => {
    const html = tempPath('hostile.html');
    const { code, out } = cli(['run', '--policy', 'fixed:limit=1,window=1m', '--key', 'ip', '--key', 'field:api_key', '--show-addresses', '--unusual', '3', '--html', html, hostile]);
    expect(code).toBe(0);
     
    expect(out).not.toMatch(/[\u001b\u202e]/);
    const page = fs.readFileSync(html, 'utf8');
    expect(page).toContain('&lt;script&gt;alert(1)');
    expect(page).not.toMatch(/<(?:script|img|b)[\s>]/);
    expect(page).toContain(`content="default-src 'none'; style-src 'unsafe-inline'"`);
    expect(page).not.toMatch(/<[^>]+\s(?:src|href)=/);
  });
});

describe('command line', () => {
  const log = writeTemp('cli.log', Array.from({ length: 6 }, (_, i) => jsonLine(T0 + i, '198.51.100.4')));

  it('prints text, and writes JSON on request', () => {
    const { code, out } = cli(['run', '--policy', 'fixed:limit={2,4},window=1m', log]);
    expect(code).toBe(0);
    expect(out).toMatch(/fixed:limit=2,window=1m +ip +4 \(66\.7%\)/);
    expect(out).toMatch(/fixed:limit=4,window=1m +ip +2 \(33\.3%\)/);
    const doc = JSON.parse(cli(['run', '--policy', 'fixed:limit=2,window=1m', '--json', '-', log]).out) as RunDocument;
    expect(doc).toMatchObject({ tool: 'ratelimit-backtest', schemaVersion: 1, command: 'run', traffic: { requests: 6 }, results: [{ blocked: 4 }] });
  });

  it('reads standard input', () => {
    expect(cli(['run', '--policy', 'fixed:limit=1,window=1m', '-'], fs.readFileSync(log, 'utf8')).out).toContain('6 requests');
  });

  it('hashes addresses and keys unless told not to', () => {
    const names = (...extra: string[]): string[] => {
      const { out } = cli(['run', '--policy', 'fixed:limit=2,window=1m', '--unusual', '5', '--json', '-', ...extra, log]);
      expect(out.includes('198.51.100.4')).toBe(extra.includes('--show-addresses'));
      const [r] = (JSON.parse(out) as RunDocument).results;
      return [r!.topClients[0]!.ip, r!.topKeys[0]!.key];
    };
    const [client, key] = names();
    expect(client).toMatch(/^addr-[0-9a-f]{10}$/);
    expect(key).toBe(client);
    expect(names()).not.toEqual([client, key]); // a new salt each time
    expect(names('--salt', 's')).toEqual(names('--salt', 's'));
    expect(names('--show-addresses')).toEqual(['198.51.100.4', '198.51.100.4']);
  });

  it('warns when one address seems to stand for everyone', () => {
    const behindProxy = writeTemp('proxy.log', Array.from({ length: 20 }, (_, i) => jsonLine(T0 + i, '10.0.0.1', { user_agent: `ua${i % 8}` })));
    const args = ['run', '--policy', 'fixed:limit=5,window=1m'];
    expect(cli([...args, behindProxy]).out).toContain('One address sent 100% of all requests, with 8 user agents');
    expect(cli([...args, log]).out).not.toContain('One address sent');
  });

  it('blocks nobody in a virtual host log whose clients are all slow', () => {
    // 600 clients at one request a second in all: taking the site for the client would block most of them.
    const line = (i: number): string => {
      const at = `10/Oct/2026:13:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')} +0000`;
      return `shop.example.com:443 10.0.${i >> 8}.${i & 255} - - [${at}] "GET / HTTP/1.1" 200 5 "-" "ua"`;
    };
    const log = writeTemp('vhost.log', Array.from({ length: 600 }, (_, i) => line(i)));
    const doc = JSON.parse(cli(['run', '--policy', 'fixed:limit=20,window=1m', '--json', '-', log]).out) as RunDocument;
    expect(doc).toMatchObject({ population: { addresses: 600 }, results: [{ requests: 600, blocked: 0 }] });
  });

  it('reads the log format that the README recommends', () => {
    const readme = fs.readFileSync('README.md', 'utf8');
    const format = /log_format backtest escape=json\s+'([^;]+)';/.exec(readme)![1]!.replace(/'\s+'/g, '');
    const values: Record<string, string> = {
      msec: '1700000001.500', request_time: '1.250', remote_addr: '203.0.113.7', request_method: 'GET', request_uri: '/a?b=1', status: '200', http_user_agent: 'ua',
    };
    const log = writeTemp('recommended.log', [format.replace(/\$([a-z_]+)/g, (_, name: string) => values[name]!)]);
    const doc = JSON.parse(cli(['run', '--policy', 'fixed:limit=1,window=1m', '--duration', 'request_time:s', '--json', '-', log]).out) as RunDocument;
    expect(doc.traffic).toMatchObject({ requests: 1, coarse: 0, firstTime: 1_700_000_000_250, parse: { bad: {} } });
  });

  it('says so when the log already holds 429 answers', () => {
    const limited = writeTemp('limited.log', Array.from({ length: 4 }, (_, i) => jsonLine(T0 + i, '10.0.0.1', { status: i === 0 ? 429 : 200 })));
    const args = ['run', '--policy', 'fixed:limit=5,window=1m'];
    expect(cli([...args, limited]).out).toContain('25.0% of requests were already answered with 429');
    expect(cli([...args, log]).out).not.toContain('already answered with 429');
  });

  it('does not claim that nobody was blocked when the list is switched off', () => {
    const args = ['run', '--policy', 'fixed:limit=2,window=1m', '--top', '0', '--html', tempPath('top.html'), log];
    expect(cli(args).out).not.toContain('Nobody blocked');
    expect(fs.readFileSync(tempPath('top.html'), 'utf8')).not.toContain('Nobody blocked');
    expect(cli(['run', '--policy', 'fixed:limit=9,window=1m', log]).out).toContain('Nobody blocked');
  });

  it('reports retries as an assumption', () => {
    expect(cli(['run', '--policy', 'fixed:limit=2,window=1m', '--retries', '2', log]).out).toMatch(/an assumption\): 8 retries sent, 0 requests got through, 4 gave up/);
  });

  it('exits with 1 when too many normal clients are blocked', () => {
    expect(cli(['run', '--policy', 'fixed:limit=2,window=1m', '--fail-above', '50%', log]).code).toBe(1);
    expect(cli(['run', '--policy', 'fixed:limit=9,window=1m', '--fail-above', '0%', log]).code).toBe(0);
  });

  it('judges nobody unless given labels or told to guess', () => {
    const scan = writeTemp('scan.log', Array.from({ length: 6 }, (_, i) => jsonLine(T0 + i, '192.0.2.9', { path: '/.env', status: 404 })));
    const run = (...extra: string[]): string => cli(['run', '--policy', 'fixed:limit=2,window=1m', ...extra, scan]).out;
    expect(run()).toContain('no labels were given');
    expect(run()).not.toMatch(/Abusive requests|abusive \(/);
    expect(run('--experimental-judge')).toMatch(/1 judged abusive[\s\S]*abusive \(probes\)[\s\S]*EXPERIMENTAL/);
    const labels = writeTemp('labels.txt', ['abusive ip 192.0.2.9']);
    expect(run('--labels', labels)).toMatch(/1 judged abusive[\s\S]*abusive \(label\)/);
    expect(run('--labels', labels)).not.toContain('EXPERIMENTAL');
    // A label beats the guess.
    expect(run('--experimental-judge', '--labels', writeTemp('ok.txt', ['normal ip 192.0.2.9']))).toContain('0 judged abusive');
  });

  it('searches with the default candidates', () => {
    const { code, out } = cli(['search', '--experimental-judge', log]);
    expect(code).toBe(0);
    expect(out).toContain('nothing to choose a limit against');
    expect(out).toContain('45 candidates tried');
  });

  it.each([
    [['run', 'x.log'], /give at least one --policy/],
    [['run', '--policy', 'fixed:limit=1,window=1s'], /at least one log file/],
    [['run', '--policy', 'fixed:limit=1,window=1s', 'missing.log'], /no such file/],
    [['run', '--polcy', 'x', 'x.log'], /Unknown option '--polcy'/],
    [['go', 'x.log'], /unknown command "go"/],
    [['search', '--retries', '2', 'x.log'], /--retries does not apply/],
    [['run', '--policy', 'fixed:limit=1,window=1s', '--train-until', '2026-01-01', 'x.log'], /--train-until does not apply/],
    [['search', log], /has to know which clients are abusive[\s\S]*--labels[\s\S]*--experimental-judge/],
    [['run', '--policy', 'fixed:limit=1,window=1s', '--min-probes', '2', 'x.log'], /--min-probes needs --experimental-judge/],
    [['search', '--experimental-judge', '--max-normal', '5', 'x.log'], /percentage/],
    [['search', '--experimental-judge', '--train-until', 'soon', 'x.log'], /not a time/],
    [['search', '--labels', 'missing.txt', 'x.log'], /cannot read labels file/],
    [['run', '--policy', 'fixed:limit=1,window=1s', '--json', 'no/such/dir.json', log], /cannot write/],
  ])('explains %j and exits with 2', (args, message) => {
    const { code, err } = cli(args);
    expect(err).toMatch(message);
    expect(err).not.toContain('    at ');
    expect(code).toBe(2);
  });

  it('prints help and its version', () => {
    expect(cli(['--help']).out).toContain('Usage:');
    expect(cli(['--version']).out).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
});
