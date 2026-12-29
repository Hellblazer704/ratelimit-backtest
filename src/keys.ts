import { isIPv4, isIPv6 } from 'node:net';
import { UsageError } from './errors.js';
import { lookup, scalar } from './parse/json.js';
import type { LogRecord } from './parse/record.js';

/** What a limiter counts by. An empty key means the request isn't limited, as in nginx. */
export interface KeySpec {
  name: string;
  of(record: LogRecord): string;
}

/** Separates the parts of a compound key. It can't occur in a log line. */
export const KEY_SEPARATOR = '\n';

const PARTS: Record<string, (r: LogRecord) => string> = {
  ip: (r) => r.ip,
  net: (r) => network(r.ip),
  ua: (r) => r.userAgent,
  user: (r) => r.user,
  method: (r) => r.method,
  path: (r) => pathOf(r.target),
};

/** Parses "ip", "ip+ua", "field:api_key", "query:token+path" and so on. */
export function parseKey(text: string): KeySpec {
  const parts = text.split('+').map((part) => {
    const colon = part.indexOf(':');
    const kind = part.slice(0, colon);
    const name = part.slice(colon + 1);
    if (colon > 0 && name !== '') {
      if (kind === 'field') return (r: LogRecord) => (r.fields ? scalar(lookup(r.fields, name)) : '');
      if (kind === 'query') return (r: LogRecord) => queryValue(r.target, name);
    }
    const simple = Object.hasOwn(PARTS, part) ? PARTS[part] : undefined;
    if (!simple) {
      throw new UsageError(`key "${text}": expected ${Object.keys(PARTS).join(', ')}, field:NAME or query:NAME, joined with "+"`);
    }
    return simple;
  });
  if (parts.length === 1) return { name: text, of: parts[0]! };
  return {
    name: text,
    of: (r) => {
      const values = parts.map((part) => part(r));
      return values.every((v) => v === '') ? '' : values.join(KEY_SEPARATOR);
    },
  };
}

export function pathOf(target: string): string {
  const end = target.search(/[?#]/);
  return end < 0 ? target : target.slice(0, end);
}

function queryValue(target: string, name: string): string {
  const start = target.indexOf('?');
  return start < 0 ? '' : (new URLSearchParams(target.slice(start + 1)).get(name) ?? '');
}

/** The /24 of an IPv4 address or the /64 of an IPv6 address; other text is unchanged. */
export function network(ip: string): string {
  if (isIPv4(ip)) return `${ip.slice(0, ip.lastIndexOf('.'))}.0/24`;
  if (!isIPv6(ip)) return ip;
  const [head = '', tail] = ip.split('%')[0]!.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail ? tail.split(':') : [];
  // An embedded IPv4 tail takes the place of two groups.
  const width = left.length + right.length + (ip.includes('.') ? 1 : 0);
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - width).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
