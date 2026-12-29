import fs from 'node:fs';
import { pipeline } from 'node:stream';
import zlib from 'node:zlib';
import { UsageError } from '../errors.js';
import { createClfParser } from './clf.js';
import { createJsonParser, type JsonOptions } from './json.js';
import { splitLines, TOO_LONG } from './lines.js';
import type { BadLineReason, LogRecord, ParseResult } from './record.js';

export type LogFormat = 'auto' | 'clf' | 'json';

const MAX_LINE = 64 * 1024;
const MAX_EXAMPLES = 5;

export interface ParseStats {
  lines: number;
  blank: number;
  records: number;
  bad: Partial<Record<BadLineReason, number>>;
  badExamples: { file: string; line: number; reason: BadLineReason }[];
}

export interface ReadOptions {
  format: LogFormat;
  json?: JsonOptions;
}

export const newParseStats = (): ParseStats => ({ lines: 0, blank: 0, records: 0, bad: {}, badExamples: [] });

/** Reads log files in the order given ("-" is standard input, *.gz is unpacked) and yields batches of records. */
export async function* readLogs(files: readonly string[], options: ReadOptions, stats: ParseStats): AsyncGenerator<LogRecord[]> {
  const parsers = { clf: createClfParser(), json: createJsonParser(options.json) };
  const parse = (line: string): ParseResult => {
    const format = options.format === 'auto' ? (line.trimStart().startsWith('{') ? 'json' : 'clf') : options.format;
    return parsers[format](line);
  };

  for (const file of files) {
    let number = 0;
    const reject = (reason: BadLineReason): void => {
      stats.bad[reason] = (stats.bad[reason] ?? 0) + 1;
      if (stats.badExamples.length < MAX_EXAMPLES) stats.badExamples.push({ file, line: number, reason });
    };
    try {
      for await (const lines of splitLines(open(file), MAX_LINE)) {
        const batch: LogRecord[] = [];
        for (let line of lines) {
          number++;
          stats.lines++;
          if (line === TOO_LONG) {
            reject('line too long');
            continue;
          }
          if (number === 1 && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
          if (line.trim() === '') {
            stats.blank++;
            continue;
          }
          const result = parse(line);
          if ('bad' in result) reject(result.bad);
          else batch.push(result.record);
        }
        stats.records += batch.length;
        if (batch.length > 0) yield batch;
      }
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      if (code === undefined) throw error;
      throw new UsageError(`cannot read ${file === '-' ? 'standard input' : file}: ${code === 'ENOENT' ? 'no such file' : message}`);
    }
  }
}

function open(file: string): AsyncIterable<Uint8Array> {
  if (file === '-') return process.stdin;
  const raw = fs.createReadStream(file, { highWaterMark: 256 * 1024 });
  if (!file.endsWith('.gz')) return raw;
  const unzip = zlib.createGunzip();
  // Errors from either stream reach the loop that reads `unzip`.
  pipeline(raw, unzip, () => {});
  return unzip;
}
