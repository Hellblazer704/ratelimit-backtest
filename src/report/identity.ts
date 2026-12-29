import { createHmac, randomBytes } from 'node:crypto';
import type { RunDocument } from './document.js';

/** Keys made only of these parts name no person, so they stay readable. */
const HARMLESS = new Set(['path', 'method', 'ua']);

/**
 * Replaces addresses and limiter keys with short salted hashes. The salt is
 * random unless given, and never written out: with it, all IPv4 addresses could
 * be tried in seconds. User agents and file names stay as they are.
 */
export function hashIdentities(doc: RunDocument, salt: string = randomBytes(16).toString('hex')): RunDocument {
  const hash = (prefix: string, value: string): string => `${prefix}-${createHmac('sha256', salt).update(value).digest('hex').slice(0, 10)}`;
  return {
    ...doc,
    unusual: doc.unusual?.map((c) => ({ ...c, ip: hash('addr', c.ip) })),
    results: doc.results.map((r) => ({
      ...r,
      topClients: r.topClients.map((c) => ({ ...c, ip: hash('addr', c.ip) })),
      topKeys: r.key.split('+').every((part) => HARMLESS.has(part))
        ? r.topKeys
        : r.topKeys.map((k) => ({ ...k, key: hash(r.key === 'ip' ? 'addr' : 'key', k.key) })),
    })),
  };
}
