export { backtest, type BacktestOptions, type BacktestResult, type LaneResult } from './analyze/backtest.js';
export { search, type SearchOptions, type SearchResult, type Candidate } from './analyze/search.js';
export { DEFAULT_ABUSE_RULES, judge, parseLabels, type AbuseRules, type Label } from './analyze/abuse.js';
export { UsageError } from './errors.js';
export { parseKey, type KeySpec } from './keys.js';
export { createLimiter, formatPolicy, parsePolicy, type Policy } from './policy.js';
export type { Limiter, Outcome, Verdict } from './limiters/types.js';
export type { LogRecord } from './parse/record.js';
