export interface Timestamp {
  time: number;
  precision: number;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const CLF = /^(\d{2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))? ([+-])(\d{2})(\d{2})$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$/;

/** Parses the "10/Oct/2000:13:55:36 -0700" form used by nginx and Apache. */
export function parseClfTime(text: string): Timestamp | undefined {
  const m = CLF.exec(text);
  if (!m) return undefined;
  return assemble(+m[3]!, MONTHS.indexOf(m[2]!) + 1, +m[1]!, +m[4]!, +m[5]!, +m[6]!, m[7], m[8], m[9], m[10]);
}

/** Parses ISO 8601. A time without a zone is taken as UTC. */
export function parseIsoTime(text: string): Timestamp | undefined {
  const m = ISO.exec(text);
  if (!m) return undefined;
  return assemble(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +m[6]!, m[7], m[9], m[10], m[11]);
}

/** Epoch seconds (with or without a fraction) or epoch milliseconds, told apart by size. */
export function parseEpoch(value: string | number): Timestamp | undefined {
  const m = /^(\d{1,14})(?:\.(\d{1,9}))?$/.exec(String(value));
  if (!m) return undefined;
  const whole = Number(m[1]);
  if (whole >= 1e11) return { time: whole, precision: 1 };
  return { time: whole * 1000 + fraction(m[2]), precision: precisionOf(m[2]) };
}

/** Any of the forms above, for JSON logs. */
export function parseAnyTime(value: unknown): Timestamp | undefined {
  if (typeof value === 'number') return parseEpoch(value);
  if (typeof value !== 'string') return undefined;
  return parseIsoTime(value) ?? parseEpoch(value) ?? parseClfTime(value);
}

/** Milliseconds, rounding down as nginx and Redis do. */
function fraction(digits: string | undefined): number {
  return digits === undefined ? 0 : Number(digits.slice(0, 3).padEnd(3, '0'));
}

function precisionOf(digits: string | undefined): number {
  return digits === undefined ? 1000 : Math.max(1, 10 ** (3 - digits.length));
}

function assemble(
  year: number, month: number, day: number, hour: number, minute: number, second: number,
  frac: string | undefined, sign: string | undefined, zoneHours: string | undefined, zoneMinutes: string | undefined,
): Timestamp | undefined {
  // Second 60 is a leap second; Date.UTC carries it into the next minute.
  if (hour > 23 || minute > 59 || second > 60) return undefined;
  const midnight = Date.UTC(year, month - 1, day);
  const check = new Date(midnight);
  if (month < 1 || year < 1970 || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
  const offset = sign === undefined ? 0 : (Number(zoneHours) * 60 + Number(zoneMinutes)) * (sign === '-' ? -1 : 1);
  const time = midnight + ((hour * 60 + minute - offset) * 60 + second) * 1000 + fraction(frac);
  return time < 0 ? undefined : { time, precision: precisionOf(frac) };
}
