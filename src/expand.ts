import { UsageError } from './errors.js';

const MAX_RESULTS = 500;

/** Expands "rate={1,2}r/s,burst={5,10}" into every combination, like a shell would. */
export function expandBraces(text: string): string[] {
  let results = [''];
  let rest = text;
  while (rest !== '') {
    const m = /^([^{}]*)(?:\{([^{}]*)\})?/.exec(rest)!;
    if (m[0] === '') throw new UsageError(`unbalanced braces in "${text}"`);
    const choices = m[2] === undefined ? [''] : m[2].split(',');
    results = results.flatMap((head) => choices.map((choice) => head + m[1]! + choice));
    if (results.length > MAX_RESULTS) throw new UsageError(`"${text}" expands to more than ${MAX_RESULTS} policies`);
    rest = rest.slice(m[0].length);
  }
  return results;
}
