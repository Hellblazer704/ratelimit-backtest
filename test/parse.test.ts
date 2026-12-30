import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClfParser } from '../src/parse/clf.js';
import { createJsonParser, parseFieldMap } from '../src/parse/json.js';
import { splitLines, TOO_LONG } from '../src/parse/lines.js';
import { newParseStats, readLogs, type ReadOptions } from '../src/parse/reader.js';
import type { LogRecord } from '../src/parse/record.js';
import { parseAnyTime, parseClfTime, parseEpoch, parseIsoTime } from '../src/parse/time.js';

describe('timestamps', () => {
  it('reads the nginx and Apache form with its zone', () => {
    expect(parseClfTime('10/Oct/2000:13:55:36 -0700')).toEqual({ time: Date.UTC(2000, 9, 10, 20, 55, 36), precision: 1000 });
    expect(parseClfTime('01/Jan/2026:00:00:00 +0530')?.time).toBe(Date.UTC(2025, 11, 31, 18, 30));
  });

  it('reads ISO 8601, with and without a zone or fraction', () => {
    expect(parseIsoTime('2026-01-02T03:04:05.678Z')).toEqual({ time: Date.UTC(2026, 0, 2, 3, 4, 5, 678), precision: 1 });
    expect(parseIsoTime('2026-01-02 03:04:05')).toEqual({ time: Date.UTC(2026, 0, 2, 3, 4, 5), precision: 1000 });
    expect(parseIsoTime('2026-01-02T03:04:05.5+05:30')).toEqual({ time: Date.UTC(2026, 0, 1, 21, 34, 5, 500), precision: 100 });
  });

  it('tells epoch seconds from epoch milliseconds', () => {
    expect(parseEpoch('1700000000.123')).toEqual({ time: 1_700_000_000_123, precision: 1 });
    expect(parseEpoch(1_700_000_000)).toEqual({ time: 1_700_000_000_000, precision: 1000 });
    expect(parseEpoch(1_700_000_000_123)).toEqual({ time: 1_700_000_000_123, precision: 1 });
  });

  it('rounds finer fractions down', () => {
    expect(parseIsoTime('2026-01-02T03:04:05.999999Z')?.time).toBe(Date.UTC(2026, 0, 2, 3, 4, 5, 999));
  });

  it.each(['31/Feb/2026:00:00:00 +0000', '10/Foo/2026:00:00:00 +0000', '10/Oct/2026:24:00:00 +0000', '10/Oct/2026:13:55:36', '2026-13-01T00:00:00Z', '', 'yesterday', null, {}, -5, NaN])(
    'rejects %j',
    (value) => expect(parseAnyTime(value)).toBeUndefined(),
  );

  it('round-trips any millisecond through ISO', async () => {
    await fc.assert(fc.property(fc.integer({ min: 0, max: 4_102_444_800_000 }), (time) => void expect(parseIsoTime(new Date(time).toISOString())).toEqual({ time, precision: 1 })));
  });
});

describe('common and combined logs', () => {
  const parse = createClfParser();
  const record = (line: string): LogRecord => {
    const result = parse(line);
    if ('bad' in result) throw new Error(result.bad);
    return result.record;
  };

  it('reads a combined line', () => {
    expect(record('203.0.113.7 - ann [10/Oct/2000:13:55:36 +0000] "GET /a?b=1 HTTP/1.1" 200 2326 "https://x.test/" "Mozilla/5.0 (X11)"')).toEqual({
      time: Date.UTC(2000, 9, 10, 13, 55, 36),
      precision: 1000,
      ip: '203.0.113.7',
      user: 'ann',
      method: 'GET',
      target: '/a?b=1',
      status: 200,
      userAgent: 'Mozilla/5.0 (X11)',
    });
  });

  it('reads a common line, and fields added after the user agent', () => {
    expect(record('h.example - - [10/Oct/2000:13:55:36 +0000] "GET / HTTP/1.0" 304 -')).toMatchObject({ ip: 'h.example', userAgent: '', status: 304 });
    expect(record('::1 - - [10/Oct/2000:13:55:36 +0000] "GET / HTTP/1.0" 200 5 "-" "ua" 0.003 "extra"')).toMatchObject({ ip: '::1', userAgent: 'ua' });
  });

  it('keeps escaped quotes inside their field', () => {
    expect(record('1.2.3.4 - - [10/Oct/2000:13:55:36 +0000] "GET /\\"x HTTP/1.1" 200 5 "-" "a \\"b\\" c"')).toMatchObject({ target: '/\\"x', userAgent: 'a \\"b\\" c' });
  });

  it('reads old lines whose request contains bare quotes', () => {
    expect(record('h - - [10/Oct/2000:13:55:36 +0000] "GET /"img.gif" HTTP/1.0" 404 -')).toMatchObject({ target: '/"img.gif"', status: 404 });
  });

  it('keeps requests that are not HTTP', () => {
    expect(record('1.2.3.4 - - [10/Oct/2000:13:55:36 +0000] "\\x16\\x03\\x01" 400 150 "-" "-"')).toMatchObject({ method: '', target: '\\x16\\x03\\x01', status: 400, userAgent: '' });
    expect(record('1.2.3.4 - - [10/Oct/2000:13:55:36 +0000] "-" 408 0 "-" "-"')).toMatchObject({ method: '', target: '' });
  });

  it('takes the address, not the site name, from logs that start with a virtual host', () => {
    const rest = '[10/Oct/2000:13:55:36 +0000] "GET / HTTP/1.1" 200 5 "-" "ua"';
    const who = (prefix: string): { ip: string; user: string } => {
      const { ip, user } = record(`${prefix} ${rest}`);
      return { ip, user };
    };
    expect(who('shop.example.com:443 203.0.113.7 - -')).toEqual({ ip: '203.0.113.7', user: '' });
    expect(who('shop.example.com:443 2001:db8::7 - ann lee')).toEqual({ ip: '2001:db8::7', user: 'ann lee' });
    expect(who('shop.example.com 203.0.113.7 - ann')).toEqual({ ip: '203.0.113.7', user: 'ann' });
    expect(who('10.0.0.5:443 203.0.113.7 - -')).toEqual({ ip: '203.0.113.7', user: '' });
    expect(who('shop.example.com:443 client.example.net - -')).toEqual({ ip: 'client.example.net', user: '' });
    expect(parse(`shop.example.com:443 - - - ${rest}`)).toEqual({ bad: 'missing client address' });
  });

  it('does not mistake other first fields for a virtual host', () => {
    const rest = '[10/Oct/2000:13:55:36 +0000] "GET / HTTP/1.1" 200 5';
    expect(record(`2001:db8::1 - - ${rest}`)).toMatchObject({ ip: '2001:db8::1', user: '' });
    expect(record(`203.0.113.7:51234 - - ${rest}`)).toMatchObject({ ip: '203.0.113.7:51234', user: '' });
    expect(record(`host.example - ann lee ${rest}`)).toMatchObject({ ip: 'host.example', user: 'ann lee' });
    expect(record(`203.0.113.7, 10.0.0.1 - - ${rest}`)).toMatchObject({ ip: '203.0.113.7,' });
  });

  it('says why a line was rejected', () => {
    expect(parse('hello')).toEqual({ bad: 'unrecognised format' });
    expect(parse('1.2.3.4 - - [32/Oct/2000:13:55:36 +0000] "GET / HTTP/1.1" 200 5')).toEqual({ bad: 'missing or invalid timestamp' });
  });

  it('never throws and stays fast on hostile input', async () => {
    await fc.assert(fc.property(fc.string({ maxLength: 300 }), (line) => void parse(line)));
    const began = performance.now();
    parse(`1.2.3.4 - ${'[x] '.repeat(15_000)}`);
    parse(`1.2.3.4 - - [10/Oct/2000:13:55:36 +0000] "${'\\"'.repeat(30_000)}`);
    parse(`1.2.3.4 - - [10/Oct/2000:13:55:36 +0000] "${'" 200 5 '.repeat(8000)}`);
    expect(performance.now() - began).toBeLessThan(1000);
  });
});

describe('JSON logs', () => {
  it('finds common field names', () => {
    const parse = createJsonParser();
    expect(parse('{"time_iso8601":"2026-01-02T03:04:05+00:00","remote_addr":"1.2.3.4","request":"GET /x HTTP/1.1","status":"200","http_user_agent":"-"}')).toMatchObject({
      record: { ip: '1.2.3.4', method: 'GET', target: '/x', status: 200, userAgent: '', precision: 1000 },
    });
  });

  it('uses mapped, nested fields and subtracts the duration', () => {
    const parse = createJsonParser({ fields: parseFieldMap('time=at,ip=client.addr'), duration: { field: 'took', unit: 's' } });
    expect(parse('{"at":1700000000.500,"client":{"addr":"1.2.3.4"},"took":"0.250"}')).toMatchObject({ record: { time: 1_700_000_000_250, ip: '1.2.3.4' } });
    expect(parse('{"at":1700000000.500,"client":{"addr":"1.2.3.4"}}')).toEqual({ bad: 'invalid duration' });
  });

  it('says why a line was rejected', () => {
    const parse = createJsonParser();
    expect(parse('{')).toEqual({ bad: 'invalid JSON' });
    expect(parse('[1]')).toEqual({ bad: 'invalid JSON' });
    expect(parse('{"ip":"1.2.3.4"}')).toEqual({ bad: 'missing or invalid timestamp' });
    expect(parse('{"time":1700000000}')).toEqual({ bad: 'missing client address' });
  });

  it('rejects unknown roles', () => {
    expect(() => parseFieldMap('when=ts')).toThrow(/ROLE=NAME/);
    expect(() => parseFieldMap('__proto__=x')).toThrow(/ROLE=NAME/);
  });
});

describe('line splitting', () => {
  async function split(chunks: Buffer[], max: number): Promise<(string | typeof TOO_LONG)[]> {
    async function* source(): AsyncGenerator<Buffer> {
      yield* chunks;
    }
    const lines = [];
    for await (const batch of splitLines(source(), max)) lines.push(...batch);
    return lines;
  }

  it('gives the same lines however the bytes are cut', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.string({ unit: 'grapheme', maxLength: 20 }).filter((s) => s.isWellFormed() && !/[\r\n]/.test(s)), { minLength: 1, maxLength: 10 }), fc.integer({ min: 1, max: 9 }), async (lines, size) => {
        const bytes = Buffer.from(lines.map((l) => `${l}\n`).join(''));
        const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));
        expect(await split(chunks, 1000)).toEqual(lines);
      }),
    );
  });

  it('skips a line that is too long and carries on', async () => {
    const text = `ok\r\n${'x'.repeat(50)}\nafter`;
    for (const size of [1, 7, 100]) {
      const chunks = Array.from({ length: Math.ceil(text.length / size) }, (_, i) => Buffer.from(text.slice(i * size, (i + 1) * size)));
      expect(await split(chunks, 10)).toEqual(['ok', TOO_LONG, 'after']);
    }
  });
});

describe('reading files', () => {
  let dir: string;
  beforeAll(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlb-'))));
  afterAll(() => fs.rmSync(dir, { recursive: true }));

  const read = async (files: string[], options: ReadOptions = { format: 'auto' }) => {
    const stats = newParseStats();
    const records: LogRecord[] = [];
    for await (const batch of readLogs(files, options, stats)) records.push(...batch);
    return { records, stats };
  };

  it('reads mixed formats and gzip, and counts what it skipped', async () => {
    const clf = '1.2.3.4 - - [10/Oct/2000:13:55:36 +0000] "GET / HTTP/1.1" 200 5';
    const plain = path.join(dir, 'a.log');
    const packed = path.join(dir, 'b.log.gz');
    fs.writeFileSync(plain, `\uFEFF${clf}\n\nnonsense\n{"time":1700000000,"ip":"5.6.7.8"}\n`);
    fs.writeFileSync(packed, zlib.gzipSync(`${clf}\n{broken\n`));
    const { records, stats } = await read([plain, packed]);
    expect(records.map((r) => r.ip)).toEqual(['1.2.3.4', '5.6.7.8', '1.2.3.4']);
    expect(stats).toEqual({
      lines: 6,
      blank: 1,
      records: 3,
      bad: { 'unrecognised format': 1, 'invalid JSON': 1 },
      badExamples: [
        { file: plain, line: 3, reason: 'unrecognised format' },
        { file: packed, line: 2, reason: 'invalid JSON' },
      ],
    });
  });

  it('gives a clear error for missing and damaged files', async () => {
    await expect(read([path.join(dir, 'missing.log')])).rejects.toThrow(/no such file/);
    const broken = path.join(dir, 'broken.gz');
    fs.writeFileSync(broken, 'not gzip');
    await expect(read([broken])).rejects.toThrow(/cannot read .*broken\.gz/);
  });
});
