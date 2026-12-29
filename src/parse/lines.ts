/** Marks a line that was longer than the limit. Its text is not kept. */
export const TOO_LONG = Symbol('line too long');

const NEWLINE = 0x0a;
const RETURN = 0x0d;

/**
 * Splits a byte stream into lines without ever holding more than one chunk
 * plus `maxBytes`, so a file with no line breaks can't fill memory.
 *
 * Each line is decoded on its own. Cutting lines out of one decoded chunk would
 * be shorter, but V8 then keeps the whole chunk alive for as long as any piece
 * of it, such as one client's address, is remembered.
 */
export async function* splitLines(source: AsyncIterable<Uint8Array>, maxBytes: number): AsyncGenerator<(string | typeof TOO_LONG)[]> {
  /** The unfinished line at the end of the previous chunk; undefined once it is too long. */
  let rest: Buffer | undefined = Buffer.alloc(0);

  for await (const data of source) {
    const chunk = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const lines: (string | typeof TOO_LONG)[] = [];
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end >= 0; end = chunk.indexOf(NEWLINE, start)) {
      if (rest === undefined) lines.push(TOO_LONG);
      else lines.push(decode(rest.length > 0 ? Buffer.concat([rest, chunk.subarray(start, end)]) : chunk.subarray(start, end), maxBytes));
      rest = Buffer.alloc(0);
      start = end + 1;
    }
    // Buffer.concat copies, so the chunk itself isn't kept.
    if (rest !== undefined) rest = rest.length + chunk.length - start > maxBytes ? undefined : Buffer.concat([rest, chunk.subarray(start)]);
    yield lines;
  }
  if (rest === undefined) yield [TOO_LONG];
  else if (rest.length > 0) yield [decode(rest, maxBytes)];
}

function decode(bytes: Buffer, maxBytes: number): string | typeof TOO_LONG {
  if (bytes.length > maxBytes) return TOO_LONG;
  return bytes.toString('utf8', 0, bytes.at(-1) === RETURN ? bytes.length - 1 : bytes.length);
}
