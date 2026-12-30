import { execFile, spawnSync } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { UsageError } from '../errors.js';
import { summarise, type AlgorithmSummary, type CaseResult } from './result.js';

const run = promisify(execFile);
/** The package's own directory; this file is dist/src/validate/command.js. */
const PACKAGE = fileURLToPath(new URL('../../../', import.meta.url));

export interface ValidateOptions {
  /** The Docker command and any leading arguments, such as ["wsl", "docker"]. */
  docker: string[];
  seeds: number;
  /** Requests per policy and seed on the controlled clock. */
  requests: number;
  /** Seconds of traffic on the ordinary clock; zero skips that part. */
  seconds: number;
  nginxImage: string;
  redisImage: string;
  nodeImage: string;
}

export interface ValidateDocument {
  tool: 'ratelimit-backtest';
  schemaVersion: 1;
  command: 'validate';
  settings: ValidateOptions;
  environment: { nginx: string; redis: string; kernel: string; docker: string; cpu: string };
  startedAt: string;
  durationSeconds: number;
  notes: string[];
  summary: AlgorithmSummary[];
  results: CaseResult[];
}

/** Starts throwaway nginx and Redis containers and compares every engine with them. */
export async function validate(options: ValidateOptions, log: (line: string) => void): Promise<ValidateDocument> {
  const began = Date.now();
  const id = `ratelimit-backtest-${process.pid}-${began.toString(36)}`;
  const docker = dockerCommand(options.docker);
  const files = pathForDocker(options.docker);
  const engine = await docker('version', '--format', '{{.Server.Version}} {{.Server.KernelVersion}}');

  log('Building the test images (the first time downloads a C compiler)...');
  for (const target of ['nginx', 'redis']) {
    await docker('build', '-q', '-t', `ratelimit-backtest-${target}`, '--target', `${target}-fakeclock`, '--build-arg', `NGINX_IMAGE=${options.nginxImage}`, '--build-arg', `REDIS_IMAGE=${options.redisImage}`, `${files}docker`);
  }
  const nginxVersion = (await docker('run', '--rm', '--memory', '64m', options.nginxImage, 'sh', '-c', 'nginx -v 2>&1')).replace(/^.*nginx\//s, '');

  log(`Comparing on a controlled clock: ${options.seeds} seeds, ${options.requests} requests per policy...`);
  const exact = await withStack(`${id}-exact`, ['nginx', 'redis'], options, docker, files, async (runner) => {
    await runner('exact', String(options.seeds), String(options.requests));
  }) as { results: CaseResult[]; redisVersion: string; notes: string[] };

  let results = exact.results;
  if (options.seconds > 0) {
    log(`Comparing with stock nginx on the ordinary clock for ${options.seconds} seconds...`);
    const real = await withStack(`${id}-real`, ['stock-nginx'], options, docker, files, async (runner) => {
      await runner('real', String(options.seconds));
    }) as { results: CaseResult[] };
    results = [...results, ...real.results];
  }

  return {
    tool: 'ratelimit-backtest',
    schemaVersion: 1,
    command: 'validate',
    settings: options,
    environment: { nginx: nginxVersion, redis: exact.redisVersion, docker: engine.split(' ')[0]!, kernel: engine.split(' ')[1] ?? 'unknown', cpu: os.cpus()[0]?.model.trim() ?? 'unknown' },
    startedAt: new Date(began).toISOString(),
    durationSeconds: Math.round((Date.now() - began) / 1000),
    notes: exact.notes,
    summary: summarise(results),
    results,
  };
}

/** Pauses explain a stray request on a busy machine. If they are needed often, the engine is wrong. */
const MOST_PAUSED = 0.005;

/** True when every controlled-clock decision matches and nginx's clocks explain the rest. */
export function passed(doc: ValidateDocument): boolean {
  return doc.results.every((r) => (r.unexplained === undefined ? r.mismatches === 0 && r.excess?.compared === r.excess?.equal : r.unexplained === 0 && r.requests > 0 && (r.paused ?? 0) <= MOST_PAUSED * r.requests));
}

type Service = 'nginx' | 'redis' | 'stock-nginx';

/** Runs `work` beside the services, on a private network with no published ports, then removes everything. */
async function withStack(id: string, services: Service[], options: ValidateOptions, docker: Docker, files: string, work: (runner: (...args: string[]) => Promise<void>) => Promise<void>): Promise<unknown> {
  const names = [...services.map((s) => `${id}-${s}`), `${id}-runner`];
  const runner = async (...args: string[]): Promise<void> => {
    await docker('run', '--rm', '--name', `${id}-runner`, '--network', id, '--memory', '512m', '--cpus', '1', '-v', `${id}:/shared`, '-v', `${files}:/app:ro`, options.nodeImage, 'node', '/app/dist/src/validate/runner.js', ...args);
  };
  const steps = [
    ['rm', '-f', ...names],
    ['volume', 'rm', id],
    ['network', 'rm', id],
  ];
  // Ctrl-C ends the program without running the finally block below.
  const interrupted = (): void => {
    const [program = 'docker', ...prefix] = options.docker;
    for (const step of steps) spawnSync(program, [...prefix, ...step], { stdio: 'ignore' });
    process.exit(130);
  };
  process.once('SIGINT', interrupted).once('SIGTERM', interrupted);
  try {
    await docker('volume', 'create', id);
    await docker('network', 'create', id);
    await runner(services.includes('stock-nginx') ? 'prepare-real' : 'prepare-exact');
    for (const service of services) {
      const alias = service === 'redis' ? 'redis' : 'nginx';
      const image = service === 'stock-nginx' ? [options.nginxImage, 'nginx', '-c', '/shared/nginx.conf'] : [`ratelimit-backtest-${service}`];
      await docker('run', '-d', '--name', `${id}-${service}`, '--network', id, '--network-alias', alias, '--memory', '256m', '--cpus', '1', '-v', `${id}:/shared`, ...image);
    }
    await waitUntilRunning(docker, services.map((s) => `${id}-${s}`));
    await work(runner);
    return JSON.parse(await docker('run', '--rm', '-v', `${id}:/shared:ro`, options.nodeImage, 'cat', '/shared/result.json'));
  } catch (error) {
    // The servers' last words usually say more than the broken connection does.
    const logs = await docker('run', '--rm', '-v', `${id}:/shared:ro`, options.nodeImage, 'sh', '-c', 'grep -vE "excess|closed keepalive" /shared/error.log | tail -n 8').catch(() => '');
    throw new Error(`${(error as Error).message}\n${logs}`, { cause: error });
  } finally {
    process.off('SIGINT', interrupted).off('SIGTERM', interrupted);
    for (const step of steps) await docker(...step).catch(() => {});
  }
}

async function waitUntilRunning(docker: Docker, names: string[]): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1000));
  for (const name of names) {
    if ((await docker('inspect', '--format', '{{.State.Running}}', name)) !== 'true') {
      throw new Error(`${name} stopped early:\n${await docker('logs', '--tail', '20', name)}`);
    }
  }
}

type Docker = (...args: string[]) => Promise<string>;

function dockerCommand([program = 'docker', ...prefix]: readonly string[]): Docker {
  return async (...args) => {
    try {
      const { stdout } = await run(program, [...prefix, ...args], { maxBuffer: 256 * 1024 * 1024 });
      return stdout.trim();
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { stderr?: string };
      if (e.code === 'ENOENT') throw new UsageError(`validate needs Docker, but "${program}" isn't a command here. If Docker runs inside WSL, add --docker "wsl docker".`);
      throw new UsageError(`docker ${args[0]} failed: ${(e.stderr || e.message).trim().split('\n').slice(-5).join(' | ')}`);
    }
  };
}

/** The package directory as Docker sees it: WSL mounts C:\\ at /mnt/c. */
function pathForDocker([program]: readonly string[]): string {
  const windows = /^([A-Za-z]):[\\/](.*)$/.exec(PACKAGE);
  if (!windows || !/^wsl(?:\.exe)?$/i.test(program ?? '')) return PACKAGE;
  return `/mnt/${windows[1]!.toLowerCase()}/${windows[2]!.replaceAll('\\', '/')}`;
}
