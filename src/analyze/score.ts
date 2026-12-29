import type { Behaviour, Client } from '../sim/clients.js';

/**
 * Ranks clients by how unusual their behaviour is, without labels. It is a
 * reading list for a person: nothing else in the tool uses it, and unusual
 * doesn't mean abusive.
 */
export interface ScoredClient {
  client: Client;
  /** Average distance from the typical client, in robust standard deviations. */
  score: number;
  features: Features;
}

export interface Features {
  /** Spread of the gaps between requests, relative to their mean. Near 0 is clockwork; browsing is bursty. */
  rhythm: number;
  /** Different paths as a share of requests. Near 0 repeats one page; near 1 never repeats. */
  pathMix: number;
  /** Share of responses from 400 to 499, except 429. */
  errorRate: number;
}

/** Below this, the features say little. */
const MIN_REQUESTS = 20;
/** Keeps one extreme feature from deciding the whole score. */
const MAX_DISTANCE = 10;

export function scoreClients(clients: readonly Client[]): ScoredClient[] {
  const scored = clients.flatMap((client) =>
    client.requests >= MIN_REQUESTS && client.behaviour ? [{ client, score: 0, features: featuresOf(client, client.behaviour) }] : [],
  );
  for (const name of ['rhythm', 'pathMix', 'errorRate'] as const) {
    const values = scored.map((s) => s.features[name]);
    const centre = median(values);
    // 1.4826 turns the median distance into a standard deviation for normal data.
    // The floor stops a feature that hardly varies from exaggerating tiny differences.
    const spread = Math.max(0.05, 1.4826 * median(values.map((v) => Math.abs(v - centre))));
    for (const s of scored) s.score += Math.min(MAX_DISTANCE, Math.abs(s.features[name] - centre) / spread) / 3;
  }
  return scored.sort((a, b) => b.score - a.score);
}

function featuresOf(c: Client, { gaps, paths }: Behaviour): Features {
  return { rhythm: gaps.relativeSpread(), pathMix: Math.min(1, paths.estimate() / c.requests), errorRate: c.clientErrors / c.requests };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
