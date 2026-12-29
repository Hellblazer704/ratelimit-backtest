/** Entry point inside the runner container: node runner.js prepare-exact | exact SEEDS COUNT | prepare-real | real SECONDS */
import fs from 'node:fs';
import { prepareExact, runExact } from './exact.js';
import { prepareRealClock, runRealClock } from './realclock.js';

const [mode, first, second] = process.argv.slice(2);
const save = (result: unknown): void => fs.writeFileSync('/shared/result.json', JSON.stringify(result));

if (mode === 'prepare-exact') prepareExact();
else if (mode === 'prepare-real') prepareRealClock();
else if (mode === 'exact') save(await runExact(Number(first), Number(second)));
else if (mode === 'real') save({ results: await runRealClock(Number(first)) });
else throw new Error(`unknown mode "${mode}"`);
