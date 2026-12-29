import { UsageError } from './errors.js';

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parses "250ms", "10s", "1m", "2h" or "1d" to whole milliseconds. */
export function parseDuration(text: string, what: string): number {
  const match = /^(\d{1,9})(ms|s|m|h|d)$/.exec(text);
  if (!match) throw new UsageError(`${what}: expected a duration such as 500ms, 10s or 1m, got "${text}"`);
  const value = Number(match[1]) * UNIT_MS[match[2]!]!;
  if (value > 366 * 86_400_000) throw new UsageError(`${what}: "${text}" is longer than a year`);
  return value;
}

export function formatDuration(ms: number): string {
  for (const unit of ['d', 'h', 'm', 's'] as const) {
    if (ms >= UNIT_MS[unit]! && ms % UNIT_MS[unit]! === 0) return `${ms / UNIT_MS[unit]!}${unit}`;
  }
  return `${ms}ms`;
}
