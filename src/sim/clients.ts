import type { KeySpec } from '../keys.js';
import type { LogRecord } from '../parse/record.js';
import { probeKind } from '../analyze/probes.js';

export interface Client {
  id: number;
  address: Address;
  userAgent: string;
  requests: number;
  /** Responses from 400 to 499, except 429. */
  clientErrors: number;
  /** Requests for paths that attack tools look for. */
  probes: number;
  firstSeen: number;
  lastSeen: number;
}

export interface Address {
  ip: string;
  requests: number;
  clientErrors: number;
  probes: number;
  /** Different user agents seen, counted up to MAX_AGENTS. */
  agents: Set<string>;
}

export const MAX_AGENTS = 1000;

/** Everyone seen in the log. Memory grows with the number of distinct clients, not requests. */
export class ClientTable {
  readonly clients: Client[] = [];
  readonly addresses = new Map<string, Address>();
  private readonly ids = new Map<string, number>();

  constructor(private readonly identity: KeySpec) {}

  /** Records one request and returns its client. */
  observe(record: LogRecord): Client {
    let address = this.addresses.get(record.ip);
    if (!address) {
      address = { ip: record.ip, requests: 0, clientErrors: 0, probes: 0, agents: new Set() };
      this.addresses.set(record.ip, address);
    }
    if (address.agents.size < MAX_AGENTS && record.userAgent !== '') address.agents.add(record.userAgent);

    // Without an identity (say, a request with no API key) fall back to the address.
    const key = this.identity.of(record) || `\n${record.ip}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.clients.length;
      this.ids.set(key, id);
      this.clients.push({ id, address, userAgent: record.userAgent, requests: 0, clientErrors: 0, probes: 0, firstSeen: record.time, lastSeen: record.time });
    }
    const client = this.clients[id]!;
    const isError = record.status >= 400 && record.status < 500 && record.status !== 429;
    const isProbe = probeKind(record.target, record.status) !== undefined;
    for (const tally of [client, address]) {
      tally.requests++;
      if (isError) tally.clientErrors++;
      if (isProbe) tally.probes++;
    }
    client.lastSeen = record.time;
    return client;
  }
}
