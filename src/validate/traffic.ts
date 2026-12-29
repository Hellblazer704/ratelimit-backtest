import { seededRandom } from '../random.js';

/** One request of a comparison run. Times are absolute milliseconds. */
export interface Shot {
  key: string;
  time: number;
}


/**
 * Traffic meant to land on the edges of a limiter: repeated requests in the
 * same millisecond, gaps of exactly one window or one request interval (and a
 * millisecond either side), steady arrivals near the limit, and idle periods
 * long enough for nginx to forget keys.
 */
export function edgeTraffic(options: { seed: number; count: number; start: number; spacingMs: number; windowMs: number; keys: number }): Shot[] {
  const { seed, count, start, spacingMs, windowMs, keys } = options;
  const rand = seededRandom(seed);
  const shots: Shot[] = [];
  let time = start;
  let key = 'k0';
  while (shots.length < count) {
    const r = rand();
    if (r < 0.3) time += 0;
    else if (r < 0.55) time += Math.floor(rand() * 2 * spacingMs);
    else if (r < 0.7) time += Math.max(0, Math.round(spacingMs) + Math.floor(rand() * 3) - 1);
    else if (r < 0.95) time += Math.floor((-Math.log(1 - rand()) * spacingMs) / keys);
    else if (r < 0.985) time += Math.max(0, windowMs + Math.floor(rand() * 3) - 1);
    else time += 59_990 + Math.floor(rand() * 60_000);
    // Stay on one key for a while, so that bursts reach the limit.
    if (rand() < 0.2) key = `k${Math.floor(rand() ** 2 * keys)}`;
    shots.push({ key, time });
  }
  return shots;
}
