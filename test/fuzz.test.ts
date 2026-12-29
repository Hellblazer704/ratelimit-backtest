import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createClfParser } from '../src/parse/clf.js';
import { createJsonParser } from '../src/parse/json.js';
import { splitLines, TOO_LONG } from '../src/parse/lines.js';
import type { ParseResult } from '../src/parse/record.js';

const RUNS = { numRuns: 1500 };
const clf = createClfParser();
const json = createJsonParser();

/** Whatever a parser accepts must be safe for the rest of the program. */
function check(result: ParseResult): void {
  if ('bad' in result) {
    expect(result.bad).toMatch(/\w/);
    return;
  }
  const r = result.record;
  expect(Number.isSafeInteger(r.time) && r.time >= 0).toBe(true);
  expect([1, 10, 100, 1000]).toContain(r.precision);
  expect(r.ip).not.toBe('');
  expect(Number.isFinite(r.status)).toBe(true);
  for (const text of [r.ip, r.userAgent, r.user, r.method, r.target]) expect(typeof text).toBe('string');
}

const seeds = [
  '203.0.113.7 - ann [10/Oct/2000:13:55:36 +0000] "GET /a?b=1 HTTP/1.1" 200 2326 "https://x.test/" "Mozilla/5.0 (X11)"',
  'host - - [01/Jul/1995:00:00:01 -0400] "GET /a"b.gif HTTP/1.0" 404 -',
  '{"time":"2026-01-02T03:04:05.678Z","ip":"1.2.3.4","request":"GET / HTTP/1.1","status":200,"user_agent":"x"}',
];
/** A valid line with a few pieces cut, repeated or replaced. */
const damaged = fc
  .tuple(fc.constantFrom(...seeds), fc.array(fc.tuple(fc.nat(), fc.nat(12), fc.oneof(fc.string({ unit: 'binary', maxLength: 6 }), fc.constantFrom('"', '\\', '[', ']', ' ', '\u0000', '{', '9999999999999999'))), { maxLength: 5 }))
  .map(([line, edits]) => edits.reduce((text, [at, length, insert]) => text.slice(0, at % (text.length + 1)) + insert + text.slice((at % (text.length + 1)) + length), line));

describe('fuzzing', () => {
  it('common and combined parser', async () => {
    await fc.assert(fc.property(damaged, (line) => check(clf(line))), RUNS);
  });

  it('JSON parser, on damaged text', async () => {
    await fc.assert(fc.property(damaged, (line) => check(json(line))), RUNS);
  });

  it('JSON parser, on valid JSON with unexpected types', async () => {
    const field = fc.constantFrom('time', 'timestamp', 'ip', 'status', 'request', 'method', 'user_agent', 'path', '__proto__', 'constructor');
    await fc.assert(fc.property(fc.dictionary(field, fc.oneof(fc.jsonValue(), fc.integer(), fc.double())), (object) => check(json(JSON.stringify(object)))), RUNS);
  });

  it('valid combined lines keep every field', async () => {
    // What nginx writes: quotes, backslashes and control characters are escaped.
    const text = fc.string({ maxLength: 40 }).map((s) => s.replace(/[^ -~]|["\\]/g, (c) => `\\x${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`));
    const agent = text.filter((s) => s !== '-');
    const target = text.map((s) => `/${s.replaceAll(' ', '%20')}`);
    await fc.assert(
      fc.property(fc.ipV4(), target, text, agent, fc.integer({ min: 100, max: 599 }), (ip, path, referer, userAgent, status) => {
        expect(clf(`${ip} - - [10/Oct/2000:13:55:36 +0000] "GET ${path} HTTP/1.1" ${status} 5 "${referer}" "${userAgent}"`)).toMatchObject({ record: { ip, target: path, status, userAgent } });
      }),
      RUNS,
    );
  });

  it('line splitter, on arbitrary bytes and cuts', async () => {
    const bytes = fc.uint8Array({ maxLength: 200 }).map((b) => b.map((x) => (x % 7 === 0 ? 10 : x)));
    await fc.assert(
      fc.asyncProperty(bytes, fc.integer({ min: 1, max: 50 }), fc.integer({ min: 1, max: 30 }), async (data, size, max) => {
        async function* source(): AsyncGenerator<Uint8Array> {
          for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
        }
        const lines = [];
        for await (const batch of splitLines(source(), max)) lines.push(...batch);
        const expected = Buffer.from(data).toString('latin1').split('\n');
        if (expected.at(-1) === '') expected.pop();
        expect(lines.map((l) => l === TOO_LONG)).toEqual(expected.map((l) => l.length > max));
      }),
      RUNS,
    );
  });
});
