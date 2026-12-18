// The minimal lock of an older program: mkdir, write a bare `pid` file, age-based takeover.
// Used to prove that cli-spine's mkdir mode excludes it. Increments a counter like lock-counter.ts.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [lockDir, counterFile, timesArg] = process.argv.slice(2);
const STALE_MS = 90_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const acquire = async (): Promise<void> => {
  for (;;) {
    try {
      mkdirSync(lockDir!);
      writeFileSync(join(lockDir!, 'pid'), String(process.pid));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    try {
      if (Date.now() - statSync(lockDir!).mtimeMs > STALE_MS) rmSync(lockDir!, { recursive: true, force: true });
    } catch {
      // gone already
    }
    await sleep(5);
  }
};
const release = (): void => {
  try {
    if (Number(readFileSync(join(lockDir!, 'pid'), 'utf8')) === process.pid)
      rmSync(lockDir!, { recursive: true, force: true });
  } catch {
    // not ours
  }
};
for (let i = 0; i < Number(timesArg); i += 1) {
  await acquire();
  try {
    const value = Number(readFileSync(counterFile!, 'utf8'));
    await sleep(1);
    writeFileSync(counterFile!, String(value + 1));
  } finally {
    release();
  }
}
