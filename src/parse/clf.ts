import { isIP } from 'node:net';
import type { ParseResult } from './record.js';
import { parseClfTime, type Timestamp } from './time.js';

const QUOTED = '"((?:[^"\\\\]|\\\\.)*)"';
/** Common format, optionally followed by referer and user agent, then anything a site appended. */
const LINE = new RegExp(`^(\\S+) (\\S+) (.+?) \\[([^\\]]+)\\] ${QUOTED} (\\d{3}) (?:\\d+|-)(?: ${QUOTED} ${QUOTED})?(?: .*)?$`);
/** Old servers did not escape quotes inside the request. Only unambiguous when nothing follows the size. */
const RAW_QUOTES = /^(\S+) (\S+) (.+?) \[([^\]]+)\] "(.*)" (\d{3}) (?:\d+|-)\s*$/;

/** Parser for nginx and Apache common and combined logs. */
export function createClfParser(): (line: string) => ParseResult {
  // Neighbouring lines usually share a timestamp.
  let lastText = '';
  let lastTime: Timestamp | undefined;

  return (line) => {
    const m = LINE.exec(line) ?? RAW_QUOTES.exec(line);
    if (!m) return { bad: 'unrecognised format' };
    const who = identify(m[1]!, m[2]!, m[3]!);
    if (!who) return { bad: 'missing client address' };
    if (m[4] !== lastText) {
      lastText = m[4]!;
      lastTime = parseClfTime(lastText);
    }
    if (!lastTime) return { bad: 'missing or invalid timestamp' };
    const { method, target } = splitRequest(m[5]!);
    return {
      record: {
        time: lastTime.time,
        precision: lastTime.precision,
        ip: who.ip,
        user: dash(who.user),
        method,
        target,
        status: Number(m[6]),
        userAgent: dash(m[8] ?? ''),
      },
    };
  };
}

/**
 * Finds the client in "address ident user". Apache's vhost_combined, and similar nginx formats,
 * put the site's name first ("shop.example.com:443 203.0.113.7 - ann"); it must not pass for the client.
 */
function identify(first: string, second: string, rest: string): { ip: string; user: string } | undefined {
  const plain = { ip: first, user: rest };
  // A comma means a list of forwarded addresses, whose first one is the client.
  if (isIP(first) !== 0 || first.endsWith(',')) return plain;
  const space = rest.indexOf(' ');
  if (space < 0) return plain;
  const named = isIP(second) !== 0 || (HOST_AND_PORT.test(first) && second !== '-');
  if (named) return { ip: second, user: rest.slice(space + 1) };
  // "shop.example.com:443 - - -": the client's address is missing.
  return HOST_AND_PORT.test(first) && isIP(first.slice(0, first.lastIndexOf(':'))) === 0 && rest.startsWith('- ') ? undefined : plain;
}

const HOST_AND_PORT = /^[^:]+:\d{1,5}$/;

/** Splits "GET /path HTTP/1.1". Malformed requests keep their whole text as the target. */
export function splitRequest(request: string): { method: string; target: string } {
  const space = request.indexOf(' ');
  if (space <= 0) return { method: '', target: dash(request) };
  const last = request.lastIndexOf(' ');
  const hasProtocol = last > space && request.startsWith('HTTP/', last + 1);
  return { method: request.slice(0, space), target: request.slice(space + 1, hasProtocol ? last : undefined) };
}

const dash = (text: string): string => (text === '-' ? '' : text);
