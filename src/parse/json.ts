import { UsageError } from '../errors.js';
import { splitRequest } from './clf.js';
import type { ParseResult } from './record.js';
import { parseAnyTime } from './time.js';

const DEFAULT_FIELDS = {
  time: ['time', 'timestamp', '@timestamp', 'msec', 'time_iso8601', 'time_local', 'ts'],
  ip: ['remote_addr', 'client_ip', 'ip', 'remote_ip', 'clientip'],
  ua: ['http_user_agent', 'user_agent', 'userAgent', 'agent'],
  user: ['remote_user', 'user'],
  method: ['request_method', 'method'],
  target: ['request_uri', 'uri', 'url', 'path'],
  request: ['request'],
  status: ['status', 'status_code'],
} as const;

export type FieldRole = keyof typeof DEFAULT_FIELDS;

export interface JsonOptions {
  /** Field names that replace the defaults, by role. Dots reach into nested objects. */
  fields?: Partial<Record<FieldRole, string>>;
  /** Field holding how long the request took. Its value is subtracted, for logs that record the end time. */
  duration?: { field: string; unit: 's' | 'ms' };
}

/** Parses "time=ts,ip=client.addr" into field overrides. */
export function parseFieldMap(text: string): Partial<Record<FieldRole, string>> {
  const map: Partial<Record<FieldRole, string>> = {};
  for (const part of text.split(',')) {
    const eq = part.indexOf('=');
    const role = part.slice(0, eq);
    if (eq < 1 || eq === part.length - 1 || !Object.hasOwn(DEFAULT_FIELDS, role)) {
      throw new UsageError(`--fields: expected ROLE=NAME with a role from ${Object.keys(DEFAULT_FIELDS).join(', ')}, got "${part}"`);
    }
    map[role as FieldRole] = part.slice(eq + 1);
  }
  return map;
}

/** Looks a field up by its full name first, then by following the dots. */
export function lookup(object: Record<string, unknown>, name: string): unknown {
  if (Object.hasOwn(object, name)) return object[name];
  let value: unknown = object;
  for (const part of name.split('.')) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

export function createJsonParser(options: JsonOptions = {}): (line: string) => ParseResult {
  const find = (object: Record<string, unknown>, role: FieldRole): unknown => {
    const custom = options.fields?.[role];
    if (custom !== undefined) return lookup(object, custom);
    for (const name of DEFAULT_FIELDS[role]) {
      const value = lookup(object, name);
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  };
  const text = (object: Record<string, unknown>, role: FieldRole): string => scalar(find(object, role));

  return (line) => {
    let object: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { bad: 'invalid JSON' };
      object = parsed as Record<string, unknown>;
    } catch {
      return { bad: 'invalid JSON' };
    }
    const stamp = parseAnyTime(find(object, 'time'));
    if (!stamp) return { bad: 'missing or invalid timestamp' };
    let time = stamp.time;
    if (options.duration) {
      const raw = scalar(lookup(object, options.duration.field));
      const duration = Number(raw);
      if (raw === '' || !Number.isFinite(duration) || duration < 0) return { bad: 'invalid duration' };
      time = Math.max(0, time - Math.round(duration * (options.duration.unit === 's' ? 1000 : 1)));
    }
    const ip = text(object, 'ip');
    if (!ip) return { bad: 'missing client address' };
    const request = splitRequest(text(object, 'request'));
    return {
      record: {
        time,
        precision: stamp.precision,
        ip,
        user: text(object, 'user'),
        method: text(object, 'method') || request.method,
        target: text(object, 'target') || request.target,
        status: Number(text(object, 'status')) || 0,
        userAgent: text(object, 'ua'),
        fields: object,
      },
    };
  };
}

/** Text of a string, number or boolean; empty for anything else and for nginx's "-". */
export function scalar(value: unknown): string {
  if (typeof value === 'string') return value === '-' ? '' : value;
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
}
