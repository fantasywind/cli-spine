// Takes the lock, reports on IPC, and holds it until told to release (or killed).
import { withDirLock, type LockMode } from '../../src/lock/index.js';

const [lockDir, mode, staleMs, heartbeatMs] = process.argv.slice(2);
await withDirLock(
  { dir: lockDir!, mode: (mode ?? 'staged') as LockMode },
  () =>
    new Promise<void>((resolve) => {
      process.send?.('held');
      process.on('message', (message) => {
        if (message === 'release') resolve();
      });
    }),
  { staleMs: Number(staleMs ?? 60_000), ...(heartbeatMs ? { heartbeatMs: Number(heartbeatMs) } : {}) },
);
process.send?.('released');
process.disconnect?.();
