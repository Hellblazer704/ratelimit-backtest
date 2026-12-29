import type { LogRecord } from '../parse/record.js';

/**
 * Where to put requests inside a timestamp that is coarser than a millisecond:
 *
 * - "spread": evenly, in log order. The default: it made the fewest wrong
 *   decisions overall in docs/findings.md.
 * - "random": at random moments, kept in log order.
 * - "start": all at the first millisecond. An extreme case, but not always the
 *   strictest: a sliding log then sees every second as one clean window.
 */
export const PLACEMENTS = ['spread', 'random', 'start'] as const;
export type Placement = (typeof PLACEMENTS)[number];

/** Times for records that share one timestamp, in non-decreasing order. */
export function place(group: readonly LogRecord[], mode: Placement, random: () => number): number[] {
  const { time, precision } = group[0]!;
  if (precision <= 1 || mode === 'start') return group.map(() => time);
  if (mode === 'spread') return group.map((_, i) => time + Math.floor((i * precision) / group.length));
  return group.map(() => time + Math.floor(random() * precision)).sort((a, b) => a - b);
}
