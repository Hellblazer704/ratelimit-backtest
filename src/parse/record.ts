/** One request read from a log. */
export interface LogRecord {
  /** Milliseconds since the epoch. */
  time: number;
  /** Size of the timestamp's last digit: 1000 for one-second timestamps, 1 for milliseconds or finer. */
  precision: number;
  ip: string;
  /** Empty when the log has none. */
  userAgent: string;
  user: string;
  method: string;
  /** Path and query string as logged. */
  target: string;
  /** Zero when the log has none. */
  status: number;
  /** The whole object for JSON logs, so that any field can be a limiter key. */
  fields?: Record<string, unknown>;
}

export type BadLineReason =
  | 'line too long'
  | 'unrecognised format'
  | 'invalid JSON'
  | 'missing or invalid timestamp'
  | 'missing client address'
  | 'invalid duration';

export type ParseResult = { record: LogRecord } | { bad: BadLineReason };
