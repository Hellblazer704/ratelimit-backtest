import { parseArgs, type ParseArgsConfig } from 'node:util';
import { DEFAULT_ABUSE_RULES, readLabels, type AbuseRules } from './analyze/abuse.js';
import type { BacktestOptions } from './analyze/backtest.js';
import type { SearchOptions } from './analyze/search.js';
import { parseDuration } from './duration.js';
import { UsageError } from './errors.js';
import { expandBraces } from './expand.js';
import { parseKey } from './keys.js';
import { parseFieldMap, type JsonOptions } from './parse/json.js';
import type { LogFormat } from './parse/reader.js';
import { parseAnyTime } from './parse/time.js';
import { formatPolicy, parsePolicy, type Policy } from './policy.js';
import { PLACEMENTS } from './sim/placement.js';

export const HELP = `Replay past access logs against a rate limit and see who it would have blocked.

Usage:
  ratelimit-backtest run    --policy POLICY [options] LOG...
  ratelimit-backtest search [--policy POLICY] [options] LOG...

LOG is an nginx or Apache common/combined log, or JSON lines. Give rotated files
oldest first. "-" reads standard input, and *.gz files are unpacked.

Policies (repeat --policy to compare several; {a,b} tries each value):
  nginx:rate=10r/s,burst=20,nodelay          nginx limit_req; also delay=N or neither
  fixed:limit=100,window=1m                  align=epoch|first
  sliding-counter:limit=100,window=1m        count=allowed|all, weighting=exact|upstash
  sliding-log:limit=100,window=1m            count=allowed|all
  gcra:limit=100,window=1m,burst=20

What to count by:
  --key KEY            ip, net (/24 or /64), ua, user, path, method, field:NAME,
                       query:NAME, or several joined with "+". Repeatable. Default: ip
  --client KEY         What counts as one client in the results. Default: ip+ua

Reading the log:
  --format FORMAT      auto, clf or json. Default: auto
  --fields MAP         JSON field names, such as time=ts,ip=client.addr
  --duration FIELD:s   JSON field with the request's duration (:s or :ms). It is
                       subtracted from the time, for logs written when a request ends
  --reorder DURATION   How far out of order lines may be. Default: 60s
  --placement MODE     Where requests fall within a coarse timestamp: random,
                       spread or start. Default: random
  --seed N             Seed for random placement and retries. Default: 1

Judging clients:
  --labels FILE        Lines such as "abusive ip 203.0.113.0/24" or "normal ua Uptime"
  --min-probes N       Attack-path requests that make a client abusive. Default: ${DEFAULT_ABUSE_RULES.minProbes}
  --min-errors SHARE   Share of 4xx answers that does so, over ${DEFAULT_ABUSE_RULES.minRequests}+ requests. Default: ${DEFAULT_ABUSE_RULES.minErrorShare * 100}%

run only:
  --trials N           Extra random placements for the timing range. Default: 4
  --shared-agents N    User agents that make an address look shared. Default: 5
  --top N              Rows in the most-blocked lists. Default: 10
  --retries N          Assume blocked clients retry up to N times. Default: off
  --retry-delay D      Wait before the first retry, doubling after. Default: 1s
  --anonymize          Replace addresses and keys with numbered names in the output
  --fail-above SHARE   Exit with 1 if any policy blocks more than this share of
                       normal clients

search only:
  --max-normal SHARE   Normal clients that may be blocked. Default: 0.1%
  --train-until TIME   Choose on traffic before TIME, then check on the rest

Output:
  --json FILE          Write JSON ("-" for standard output instead of the text)
  --html FILE          Write a self-contained HTML report
  -h, --help           Show this help
  --version            Show the version
`;

/** Tried by "search" when no policy is given. */
export const DEFAULT_CANDIDATES = [
  'nginx:rate={1,2,5,10,20,50}r/s,burst={5,10,20,50,100,200},nodelay',
  'sliding-counter:limit={10,20,30,60,100,200,300,600,1000},window=1m',
];

const FLAGS = {
  policy: { type: 'string', multiple: true },
  key: { type: 'string', multiple: true },
  client: { type: 'string', default: 'ip+ua' },
  format: { type: 'string', default: 'auto' },
  fields: { type: 'string' },
  duration: { type: 'string' },
  reorder: { type: 'string', default: '60s' },
  placement: { type: 'string', default: 'random' },
  seed: { type: 'string', default: '1' },
  labels: { type: 'string' },
  'min-probes': { type: 'string', default: String(DEFAULT_ABUSE_RULES.minProbes) },
  'min-errors': { type: 'string', default: `${DEFAULT_ABUSE_RULES.minErrorShare * 100}%` },
  trials: { type: 'string' },
  'shared-agents': { type: 'string' },
  top: { type: 'string' },
  retries: { type: 'string' },
  'retry-delay': { type: 'string' },
  anonymize: { type: 'boolean' },
  'fail-above': { type: 'string' },
  'max-normal': { type: 'string' },
  'train-until': { type: 'string' },
  json: { type: 'string' },
  html: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
} as const satisfies ParseArgsConfig['options'];

const RUN_ONLY = ['trials', 'shared-agents', 'top', 'retries', 'retry-delay', 'anonymize', 'fail-above'] as const;
const SEARCH_ONLY = ['max-normal', 'train-until'] as const;

export interface Output {
  json?: string;
  html?: string;
}

export type Invocation =
  | { command: 'help' }
  | { command: 'version' }
  | { command: 'run'; options: BacktestOptions; output: Output; anonymize: boolean; failAbove?: number }
  | { command: 'search'; options: SearchOptions; output: Output };

export function parseCommandLine(argv: readonly string[]): Invocation {
  const { values, positionals } = readFlags(argv);
  if (values.version) return { command: 'version' };
  if (values.help || argv.length === 0) return { command: 'help' };

  const [command, ...files] = positionals;
  if (command !== 'run' && command !== 'search') {
    throw new UsageError(command === undefined ? 'give a command: run or search' : `unknown command "${command}"; expected run or search`);
  }
  for (const flag of command === 'run' ? SEARCH_ONLY : RUN_ONLY) {
    if (values[flag] !== undefined) throw new UsageError(`--${flag} does not apply to "${command}"`);
  }
  if (files.length === 0) throw new UsageError('give at least one log file, or "-" for standard input');

  const abuse: AbuseRules = {
    ...DEFAULT_ABUSE_RULES,
    minProbes: integer('min-probes', values['min-probes'], 1),
    minErrorShare: share('min-errors', values['min-errors']),
  };
  const json = jsonOptions(values.fields, values.duration);
  const common = {
    files,
    format: oneOf('format', values.format, ['auto', 'clf', 'json'] satisfies LogFormat[]),
    ...(json ? { json } : {}),
    reorderMs: parseDuration(values.reorder, '--reorder'),
    client: parseKey(values.client),
    keys: unique(values.key ?? ['ip']).map(parseKey),
    placement: oneOf('placement', values.placement, PLACEMENTS),
    seed: integer('seed', values.seed, 0),
    labels: values.labels === undefined ? [] : readLabels(values.labels),
    abuse,
  };
  const output: Output = {
    ...(values.json === undefined ? {} : { json: values.json }),
    ...(values.html === undefined ? {} : { html: values.html }),
  };

  if (command === 'search') {
    const trainUntil = values['train-until'] === undefined ? undefined : parseAnyTime(values['train-until']);
    if (values['train-until'] !== undefined && !trainUntil) throw new UsageError(`--train-until: "${values['train-until']}" is not a time such as 2026-01-31T00:00:00Z`);
    return {
      command,
      output,
      options: {
        ...common,
        policies: policies(values.policy ?? DEFAULT_CANDIDATES),
        maxNormalBlocked: share('max-normal', values['max-normal'] ?? '0.1%'),
        ...(trainUntil ? { trainUntil: trainUntil.time } : {}),
      },
    };
  }

  if (!values.policy) throw new UsageError('give at least one --policy, for example --policy nginx:rate=10r/s,burst=20,nodelay');
  if (values['retry-delay'] !== undefined && values.retries === undefined) throw new UsageError('--retry-delay needs --retries');
  const retryDelay = parseDuration(values['retry-delay'] ?? '1s', '--retry-delay');
  return {
    command,
    output,
    anonymize: values.anonymize ?? false,
    ...(values['fail-above'] === undefined ? {} : { failAbove: share('fail-above', values['fail-above']) }),
    options: {
      ...common,
      policies: policies(values.policy),
      trials: integer('trials', values.trials ?? '4', 0, 1000),
      sharedAgents: integer('shared-agents', values['shared-agents'] ?? '5', 2, 1000),
      top: integer('top', values.top ?? '10', 0),
      ...(values.retries === undefined ? {} : { retry: { attempts: integer('retries', values.retries, 1, 20), delayMs: retryDelay, jitter: 0.1 } }),
    },
  };
}

function readFlags(argv: readonly string[]) {
  try {
    return parseArgs({ args: [...argv], options: FLAGS, allowPositionals: true });
  } catch (error) {
    // parseArgs explains the problem well; only its first sentence is needed.
    throw new UsageError((error as Error).message.split('. ')[0]!);
  }
}

function policies(texts: readonly string[]): Policy[] {
  const byText = new Map(texts.flatMap(expandBraces).map(parsePolicy).map((p) => [formatPolicy(p), p]));
  return [...byText.values()];
}

function jsonOptions(fields: string | undefined, duration: string | undefined): JsonOptions | undefined {
  if (fields === undefined && duration === undefined) return undefined;
  const m = duration === undefined ? undefined : /^(.+):(s|ms)$/.exec(duration);
  if (m === null) throw new UsageError(`--duration: expected FIELD:s or FIELD:ms, got "${duration}"`);
  return {
    ...(fields === undefined ? {} : { fields: parseFieldMap(fields) }),
    ...(m ? { duration: { field: m[1]!, unit: m[2] as 's' | 'ms' } } : {}),
  };
}

function integer(flag: string, text: string, min: number, max = 4294967295): number {
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < min || value > max) throw new UsageError(`--${flag}: expected a whole number from ${min} to ${max}, got "${text}"`);
  return value;
}

function share(flag: string, text: string): number {
  const m = /^(\d+(?:\.\d+)?)%$/.exec(text);
  const value = m ? Number(m[1]) : NaN;
  if (!(value <= 100)) throw new UsageError(`--${flag}: expected a percentage such as 0.5%, got "${text}"`);
  return value / 100;
}

function oneOf<const T extends string>(flag: string, text: string, options: readonly T[]): T {
  const found = options.find((o) => o === text);
  if (!found) throw new UsageError(`--${flag}: expected ${options.join(', ')}, got "${text}"`);
  return found;
}

const unique = (items: readonly string[]): string[] => [...new Set(items)];
