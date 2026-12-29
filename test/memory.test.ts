import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { parseKey } from '../src/keys.js';
import { replay } from '../src/sim/replay.js';
import { writeTemp } from './helpers.js';

it('remembers clients without keeping the log in memory', async () => {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  // About 11 MB with a new client in every chunk that is read.
  const lines = Array.from({ length: 80_000 }, (_, i) => `198.51.100.1 - - [10/Oct/2025:13:55:36 +0000] "GET /x HTTP/1.1" 200 5 "-" "Mozilla/5.0 agent number ${Math.floor(i / 1000)} with some padding text"`);
  const file = writeTemp('memory.log', lines);
  lines.length = 0;
  collect();
  const before = process.memoryUsage().heapUsed;
  const { table } = await replay({ files: [file], format: 'auto', reorderMs: 1000, maxClients: 1000, client: parseKey('ip+ua') }, () => {});
  collect();
  expect(table.clients).toHaveLength(80);
  expect(process.memoryUsage().heapUsed - before).toBeLessThan(3_000_000);
});
