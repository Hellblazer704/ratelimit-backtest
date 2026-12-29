import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import type { LogRecord } from '../src/parse/record.js';

export const record = (over: Partial<LogRecord> = {}): LogRecord => ({
  time: 1_700_000_000_000,
  precision: 1,
  ip: '203.0.113.1',
  userAgent: 'agent',
  user: '',
  method: 'GET',
  target: '/',
  status: 200,
  ...over,
});

/** A JSON log line with a millisecond timestamp. */
export const jsonLine = (time: number, ip: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify({ time, ip, user_agent: 'agent', method: 'GET', path: '/', status: 200, ...over });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlb-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

export const tempPath = (name: string): string => path.join(dir, name);

export function writeTemp(name: string, lines: readonly string[]): string {
  const file = tempPath(name);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}
