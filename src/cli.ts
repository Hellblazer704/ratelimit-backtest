#!/usr/bin/env node
import fs from 'node:fs';
import { describeAbuseRules } from './analyze/abuse.js';
import { backtest } from './analyze/backtest.js';
import { search } from './analyze/search.js';
import { UsageError } from './errors.js';
import { HELP, parseCommandLine, type Invocation, type Output } from './options.js';
import { nginxSnippet } from './export.js';
import { resultWarnings, trafficWarnings, type Envelope, type Method, type ReportDocument, type RunDocument } from './report/document.js';
import { renderHtml } from './report/html.js';
import { printable } from './report/safe.js';
import { hashIdentities } from './report/identity.js';
import { renderText, renderValidation } from './report/text.js';
import { passed, validate } from './validate/command.js';
import { parsePolicy } from './policy.js';

/** Exit codes: 0 success, 1 --fail-above exceeded or validation mismatch, 2 bad usage or unreadable input. */
async function main(): Promise<number> {
  const invocation = parseCommandLine(process.argv.slice(2));
  switch (invocation.command) {
    case 'help':
      process.stdout.write(HELP);
      return 0;
    case 'version':
      process.stdout.write(`${version()}\n`);
      return 0;
    case 'run': {
      const result = await backtest(invocation.options);
      const full: RunDocument = {
        ...envelope(invocation, [...trafficWarnings(result.traffic), ...resultWarnings(result)]),
        command: 'run',
        ...result,
      };
      write(invocation.showAddresses ? full : hashIdentities(full, invocation.salt), invocation.output);
      const { failAbove } = invocation;
      const failed = failAbove !== undefined && result.results.some((r) => r.normal.clientsBlocked > failAbove * r.normal.clients);
      return failed ? 1 : 0;
    }
    case 'search': {
      const result = await search(invocation.options);
      const { best } = result;
      const config = best && best.policy.startsWith('nginx:') ? tryExport(best.policy, best.key) : undefined;
      write({ ...envelope(invocation, trafficWarnings(result.traffic)), command: 'search', ...(config ? { nginxConfig: config } : {}), ...result }, invocation.output);
      return 0;
    }
    case 'export':
      process.stdout.write(nginxSnippet(invocation.policy, invocation.key));
      return 0;
    case 'validate': {
      const doc = await validate(invocation.options, (line) => process.stderr.write(`${line}\n`));
      const json = `${JSON.stringify(doc, null, 2)}\n`;
      if (invocation.json !== undefined && invocation.json !== '-') save(invocation.json, json);
      process.stdout.write(invocation.json === '-' ? json : renderValidation(doc));
      return passed(doc) ? 0 : 1;
    }
  }
}

/** A key such as a JSON field has no nginx variable; the suggestion is still useful without the snippet. */
function tryExport(policy: string, key: string): string | undefined {
  try {
    return nginxSnippet(parsePolicy(policy), key);
  } catch (error) {
    if (error instanceof UsageError) return undefined;
    throw error;
  }
}

function envelope(invocation: Extract<Invocation, { command: 'run' | 'search' }>, warnings: string[]): Envelope {
  const { options } = invocation;
  const method: Method = {
    client: options.client.name,
    placement: options.placement,
    seed: options.seed,
    reorderMs: options.reorderMs,
    labels: options.labels.length,
    ...(options.abuse ? { abuseRules: describeAbuseRules(options.abuse) } : {}),
  };
  if (invocation.command === 'run') {
    method.sharedAgents = invocation.options.sharedAgents;
    if (invocation.options.retry) method.retry = invocation.options.retry;
  } else {
    method.maxNormalBlocked = invocation.options.maxNormalBlocked;
    if (invocation.options.trainUntil !== undefined) method.trainUntil = new Date(invocation.options.trainUntil).toISOString();
  }
  return { tool: 'ratelimit-backtest', schemaVersion: 1, files: [...options.files], method, warnings };
}

function write(doc: ReportDocument | RunDocument, output: Output): void {
  const json = (): string => `${JSON.stringify(doc, null, 2)}\n`;
  if (output.html !== undefined) save(output.html, renderHtml(doc));
  if (output.json !== undefined && output.json !== '-') save(output.json, json());
  process.stdout.write(output.json === '-' ? json() : renderText(doc));
}

function save(file: string, text: string): void {
  try {
    fs.writeFileSync(file, text);
  } catch (error) {
    throw new UsageError(`cannot write ${file}: ${(error as Error).message}`);
  }
}

function version(): string {
  // dist/src/cli.js is two levels below package.json.
  const text = fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
  return (JSON.parse(text) as { version: string }).version;
}

// Closing the pipe early, as "| head" does, is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

try {
  process.exitCode = await main();
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  process.stderr.write(`ratelimit-backtest: ${printable(error.message, 500)}\n`);
  process.exitCode = 2;
}
