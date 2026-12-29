import { StringDecoder } from 'node:string_decoder';

/** Marks a line that was longer than the limit. Its text is not kept. */
export const TOO_LONG = Symbol('line too long');

/**
 * Splits a byte stream into lines without ever holding more than one chunk
 * plus `maxLength` characters, so a file with no line breaks can't fill memory.
 */
export async function* splitLines(source: AsyncIterable<Uint8Array>, maxLength: number): AsyncGenerator<(string | typeof TOO_LONG)[]> {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  let skipping = false;

  function* take(text: string): Generator<string | typeof TOO_LONG> {
    let start = 0;
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
      if (skipping) skipping = false;
      else yield clean(rest + text.slice(start, end));
      rest = '';
      start = end + 1;
    }
    if (skipping) return;
    rest += text.slice(start);
    if (rest.length > maxLength) {
      rest = '';
      skipping = true;
      yield TOO_LONG;
    }
  }
  const clean = (line: string): string | typeof TOO_LONG => {
    if (line.length > maxLength) return TOO_LONG;
    return line.endsWith('\r') ? line.slice(0, -1) : line;
  };

  for await (const chunk of source) yield [...take(decoder.write(chunk as Buffer))];
  const tail = [...take(decoder.end())];
  if (rest !== '') tail.push(clean(rest));
  yield tail;
}
