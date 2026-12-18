// Increments a counter file N times, each under the lock: lost updates mean broken exclusion.
import { readFileSync, writeFileSync } from 'node:fs';
import { withDirLock, type LockMode } from '../../src/lock/index.js';

const [lockDir, counterFile, timesArg, mode] = process.argv.slice(2);
const times = Number(timesArg);
for (let i = 0; i < times; i += 1) {
  await withDirLock(
    { dir: lockDir!, mode: (mode ?? 'staged') as LockMode },
    async () => {
      const value = Number(readFileSync(counterFile!, 'utf8'));
      await new Promise((resolve) => setTimeout(resolve, 1));
      writeFileSync(counterFile!, String(value + 1));
    },
    { staleMs: 10_000, pollMs: 5 },
  );
}
