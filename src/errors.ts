/** A problem the user can fix: bad flag, bad policy, unreadable file. Printed without a stack trace. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}
