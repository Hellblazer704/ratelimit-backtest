import type { ParseResult } from './record.js';
import { parseClfTime, type Timestamp } from './time.js';

const QUOTED = '"((?:[^"\\\\]|\\\\.)*)"';
/** Common format, optionally followed by referer and user agent, then anything a site appended. */
const LINE = new RegExp(`^(\\S+) \\S+ (.+?) \\[([^\\]]+)\\] ${QUOTED} (\\d{3}) (?:\\d+|-)(?: ${QUOTED} ${QUOTED})?(?: .*)?$`);
/** Old servers did not escape quotes inside the request. Only unambiguous when nothing follows the size. */
const RAW_QUOTES = /^(\S+) \S+ (.+?) \[([^\]]+)\] "(.*)" (\d{3}) (?:\d+|-)\s*$/;

/** Parser for nginx and Apache common and combined logs. */
export function createClfParser(): (line: string) => ParseResult {
  // Neighbouring lines usually share a timestamp.
  let lastText = '';
  let lastTime: Timestamp | undefined;

  return (line) => {
    const m = LINE.exec(line) ?? RAW_QUOTES.exec(line);
    if (!m) return { bad: 'unrecognised format' };
    if (m[3] !== lastText) {
      lastText = m[3]!;
      lastTime = parseClfTime(lastText);
    }
    if (!lastTime) return { bad: 'missing or invalid timestamp' };
    const { method, target } = splitRequest(m[4]!);
    return {
      record: {
        time: lastTime.time,
        precision: lastTime.precision,
        ip: m[1]!,
        user: dash(m[2]!),
        method,
        target,
        status: Number(m[5]),
        userAgent: dash(m[7] ?? ''),
      },
    };
  };
}

/** Splits "GET /path HTTP/1.1". Malformed requests keep their whole text as the target. */
export function splitRequest(request: string): { method: string; target: string } {
  const space = request.indexOf(' ');
  if (space <= 0) return { method: '', target: dash(request) };
  const last = request.lastIndexOf(' ');
  const hasProtocol = last > space && request.startsWith('HTTP/', last + 1);
  return { method: request.slice(0, space), target: request.slice(space + 1, hasProtocol ? last : undefined) };
}

const dash = (text: string): string => (text === '-' ? '' : text);
