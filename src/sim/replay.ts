import type { LogRecord } from '../parse/record.js';
import { newParseStats, readLogs, type ParseStats, type ReadOptions } from '../parse/reader.js';
import { newOrderStats, Reorderer, type OrderStats } from '../stream/reorder.js';
import type { KeySpec } from '../keys.js';
import { ClientTable, type Client } from './clients.js';

export interface ReplayOptions extends ReadOptions {
  files: readonly string[];
  /** Span of the reorder buffer, in milliseconds of log time. */
  reorderMs: number;
  /** What counts as one client in the results. */
  client: KeySpec;
  /** Clients tracked one by one; any beyond this are counted together. */
  maxClients: number;
  /** Keep what is needed to rank clients by behaviour. */
  trackBehaviour?: boolean;
}

export interface TrafficSummary {
  parse: ParseStats;
  order: OrderStats;
  requests: number;
  /** Requests whose timestamp was coarser than a millisecond. */
  coarse: number;
  /** Requests that were already answered with 429 Too Many Requests. */
  answered429: number;
  firstTime: number;
  lastTime: number;
  /** Requests from clients beyond the cap. */
  overflowRequests: number;
  /** The address with the most requests, and how many user agents it used (counted up to MAX_AGENTS). */
  busiestAddress: { requests: number; agents: number };
}

/** Records sharing one timestamp, in log order, with the client of each. */
export type GroupHandler = (records: readonly LogRecord[], clients: readonly Client[]) => void;

/** Reads the logs once, in time order, and hands over the records one timestamp at a time. */
export async function replay(options: ReplayOptions, onGroup: GroupHandler): Promise<{ traffic: TrafficSummary; table: ClientTable }> {
  const table = new ClientTable(options.client, options.maxClients, options.trackBehaviour);
  const traffic: TrafficSummary = { parse: newParseStats(), order: newOrderStats(), requests: 0, coarse: 0, answered429: 0, firstTime: 0, lastTime: 0, overflowRequests: 0, busiestAddress: { requests: 0, agents: 0 } };
  let records: LogRecord[] = [];
  let clients: Client[] = [];

  const endGroup = (): void => {
    if (records.length > 0) onGroup(records, clients);
    records = [];
    clients = [];
  };
  const reorderer = new Reorderer(options.reorderMs, traffic.order, (record) => {
    const previous = records[0];
    if (previous && (previous.time !== record.time || previous.precision !== record.precision)) endGroup();
    if (traffic.requests++ === 0) traffic.firstTime = record.time;
    traffic.lastTime = record.time;
    if (record.precision > 1) traffic.coarse++;
    if (record.status === 429) traffic.answered429++;
    records.push(record);
    clients.push(table.observe(record));
  });
  for await (const batch of readLogs(options.files, options, traffic.parse)) for (const record of batch) reorderer.push(record);
  reorderer.flush();
  endGroup();
  traffic.overflowRequests = table.overflowRequests;
  for (const { requests, agentCount } of table.addresses.values()) {
    if (requests > traffic.busiestAddress.requests) traffic.busiestAddress = { requests, agents: agentCount };
  }
  return { traffic, table };
}
