import fs from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { UsageError } from '../errors.js';
import type { Client } from '../sim/clients.js';

export interface AbuseRules {
  /** Attack-path requests that mark a client as abusive. */
  minProbes: number;
  /** A client also counts as abusive with at least this many requests... */
  minRequests: number;
  /** ...of which at least this share were client errors (4xx except 429). */
  minErrorShare: number;
}

export const DEFAULT_ABUSE_RULES: AbuseRules = { minProbes: 3, minRequests: 20, minErrorShare: 0.5 };

/**
 * Experimental, and off unless asked for: on made-up clients these rules missed
 * every scraper and accused a harmless broken app every time (docs/findings.md).
 * Request rate is deliberately absent: judging a rate limit by a rate would be circular.
 */
export function describeAbuseRules(r: AbuseRules): string {
  return `at least ${r.minProbes} requests for known attack paths, or at least ${r.minRequests} requests with ${Math.round(r.minErrorShare * 100)}% or more answered 4xx (except 429); every client of an address that meets both tests also counts`;
}

export interface Label {
  abusive: boolean;
  matches(client: Client): boolean;
}

export type Judgement = { abusive: boolean; reason: 'label' | 'probes' | 'errors' | 'address' | 'none' };

/** Labels decide first. Without a label, a client is abusive only if `rules` are given and say so. */
export function judge(client: Client, labels: readonly Label[], rules?: AbuseRules): Judgement {
  const label = labels.find((l) => l.matches(client));
  if (label) return { abusive: label.abusive, reason: 'label' };
  if (!rules) return { abusive: false, reason: 'none' };
  const manyProbes = (t: { probes: number }): boolean => t.probes >= rules.minProbes;
  const mostlyErrors = (t: { requests: number; clientErrors: number }): boolean =>
    t.requests >= rules.minRequests && t.clientErrors / t.requests >= rules.minErrorShare;
  if (manyProbes(client)) return { abusive: true, reason: 'probes' };
  if (mostlyErrors(client)) return { abusive: true, reason: 'errors' };
  // Catches scanners that change user agent on every request.
  if (manyProbes(client.address) && mostlyErrors(client.address)) return { abusive: true, reason: 'address' };
  return { abusive: false, reason: 'none' };
}

/**
 * Reads labels, one per line; the first match wins:
 *
 *   abusive ip 203.0.113.0/24
 *   normal ua Uptime-Kuma
 *   abusive ip 198.51.100.7 ua python-requests
 *
 * `ua` text runs to the end of the line and matches anywhere, ignoring case.
 */
export function parseLabels(text: string, file = 'labels'): Label[] {
  const labels: Label[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = /^(abusive|normal)(?=\s+(?:ip|ua)\s)(?:\s+ip\s+(\S+))?(?:\s+ua\s+(.+))?$/.exec(line);
    if (!m) throw new UsageError(`${file}:${index + 1}: expected "abusive|normal [ip ADDRESS] [ua TEXT]", got "${line}"`);
    const ip = m[2] === undefined ? undefined : addressMatcher(m[2], `${file}:${index + 1}`);
    const ua = m[3]?.toLowerCase();
    labels.push({
      abusive: m[1] === 'abusive',
      matches: (c) => (!ip || ip(c.address.ip)) && (ua === undefined || c.userAgent.toLowerCase().includes(ua)),
    });
  }
  return labels;
}

export function readLabels(file: string): Label[] {
  try {
    return parseLabels(fs.readFileSync(file, 'utf8'), file);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`cannot read labels file ${file}: ${(error as Error).message}`);
  }
}

function addressMatcher(text: string, where: string): (ip: string) => boolean {
  const slash = text.indexOf('/');
  if (slash < 0) return (ip) => ip === text;
  const base = text.slice(0, slash);
  const bits = text.slice(slash + 1);
  const version = isIP(base);
  if (version === 0 || !/^\d{1,3}$/.test(bits) || Number(bits) > (version === 4 ? 32 : 128)) {
    throw new UsageError(`${where}: "${text}" is not an address range`);
  }
  const list = new BlockList();
  list.addSubnet(base, Number(bits), version === 4 ? 'ipv4' : 'ipv6');
  return (ip) => {
    const v = isIP(ip);
    return v !== 0 && list.check(ip, v === 4 ? 'ipv4' : 'ipv6');
  };
}
