import type { KeySpec } from '../keys.js';
import type { LogRecord } from '../parse/record.js';
import { pathOf } from '../keys.js';
import { DistinctEstimate, GapStats } from './sketches.js';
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
  gaps: GapStats;
  paths: DistinctEstimate;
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

/** Stands for every client and address beyond the cap. */
export const OVERFLOW = '(clients beyond --max-clients)';

/** Everyone seen in the log, up to a cap, so memory doesn't depend on the number of requests. */
export class ClientTable {
  readonly clients: Client[] = [];
  readonly addresses = new Map<string, Address>();
  private readonly ids = new Map<string, number>();

  /** Requests from clients beyond the cap, which are counted as one client. */
  overflowRequests = 0;

  constructor(
    private readonly identity: KeySpec,
    private readonly maxClients = Infinity,
  ) {}

  /** Records one request and returns its client. */
  observe(record: LogRecord): Client {
    // Without an identity (say, a request with no API key) fall back to the address.
    const key = this.identity.of(record) || `\n${record.ip}`;
    let id = this.ids.get(key);
    if (id === undefined && this.clients.length >= this.maxClients) {
      this.overflowRequests++;
      return this.count(this.overflow(record.time), record);
    }
    let address = this.addresses.get(record.ip);
    if (!address) {
      address = { ip: record.ip, requests: 0, clientErrors: 0, probes: 0, agents: new Set() };
      this.addresses.set(record.ip, address);
    }
    if (address.agents.size < MAX_AGENTS && record.userAgent !== '') address.agents.add(record.userAgent);
    // Later lookups by this address are faster with the string already stored.
    record.ip = address.ip;

    if (id === undefined) {
      id = this.clients.length;
      this.ids.set(key, id);
      this.clients.push(newClient(id, address, record.userAgent, record.time));
    }
    return this.count(this.clients[id]!, record);
  }

  private overflow(time: number): Client {
    let id = this.ids.get(OVERFLOW);
    if (id === undefined) {
      const address: Address = { ip: OVERFLOW, requests: 0, clientErrors: 0, probes: 0, agents: new Set() };
      this.addresses.set(OVERFLOW, address);
      id = this.clients.length;
      this.ids.set(OVERFLOW, id);
      this.clients.push(newClient(id, address, '', time));
    }
    return this.clients[id]!;
  }

  private count(client: Client, record: LogRecord): Client {
    const isError = record.status >= 400 && record.status < 500 && record.status !== 429;
    const isProbe = probeKind(record.target, record.status) !== undefined;
    for (const tally of [client, client.address]) {
      tally.requests++;
      if (isError) tally.clientErrors++;
      if (isProbe) tally.probes++;
    }
    client.lastSeen = record.time;
    client.gaps.add(record.time);
    client.paths.add(pathOf(record.target));
    return client;
  }
}

function newClient(id: number, address: Address, userAgent: string, time: number): Client {
  return { id, address, userAgent, requests: 0, clientErrors: 0, probes: 0, firstSeen: time, lastSeen: time, gaps: new GapStats(), paths: new DistinctEstimate() };
}
