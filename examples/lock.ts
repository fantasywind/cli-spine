// Serialise a read-modify-write of a file across processes with a directory lock.
import { createFileStorage } from 'cli-spine/storage';
import { holdsLock, isLockStillOwned, withDirLock } from 'cli-spine/lock';

const storage = createFileStorage('/tmp/lock-demo');

/** Add one to a counter kept in a file. Safe to call from many processes at once. */
export const increment = (): Promise<number> =>
  withDirLock(
    storage.lock('counter'), // { dir: '/tmp/lock-demo/counter.lock', mode: 'staged' }
    async () => {
      const current = Number((await storage.read('counter')) ?? '0');
      // `work` may be long; check before writing that nobody took the lock over meanwhile.
      if (!isLockStillOwned(storage.lock('counter').dir)) throw new Error('lock lost');
      await storage.write('counter', String(current + 1));
      return current + 1;
    },
    { staleMs: 30_000, waitMs: 60_000 },
  );

/** Inside `work`, the same flow may enter the same lock again; it runs at once. */
export const incrementTwice = (): Promise<number> =>
  withDirLock(storage.lock('counter'), async () => {
    console.log(holdsLock(storage.lock('counter').dir)); // true
    await increment();
    return increment();
  });
