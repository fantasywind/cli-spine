import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runWorker } from '../../test/support/spawn.js';
import {
  holdsLock,
  isLockStillOwned,
  readLockOwner,
  reclaimStaleLock,
  resolveLockOptions,
  withDirLock,
  type LockRef,
} from './index.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cli-spine-lock-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(child.stdout.toString());
};
const plantLock = (dir: string, owner: Record<string, unknown> | null, ageMs = 0, pidFile?: number): void => {
  mkdirSync(dir);
  if (owner !== null) writeFileSync(join(dir, 'owner.json'), JSON.stringify(owner));
  if (pidFile !== undefined) writeFileSync(join(dir, 'pid'), String(pidFile));
  const when = new Date(Date.now() - ageMs);
  utimesSync(dir, when, when);
};
const ref = (name = 'x.lock', mode: LockRef['mode'] = 'staged'): LockRef => ({ dir: join(root, name), mode });

describe('withDirLock basics', () => {
  it('creates the lock with an owner file and removes it after', async () => {
    const lock = ref();
    const seen = await withDirLock(lock, async () => {
      const owner = readLockOwner(lock.dir);
      expect(owner.pid).toBe(process.pid);
      expect(owner.host).toBe(hostname());
      expect(holdsLock(lock.dir)).toBe(true);
      return 42;
    });
    expect(seen).toBe(42);
    expect(existsSync(lock.dir)).toBe(false);
    expect(holdsLock(lock.dir)).toBe(false);
  });

  it('releases the lock when work throws, and rethrows', async () => {
    const lock = ref();
    await expect(withDirLock(lock, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(existsSync(lock.dir)).toBe(false);
  });

  it('is reentrant within one flow', async () => {
    const lock = ref();
    const value = await withDirLock(lock, () => withDirLock(lock, async () => 'inner'));
    expect(value).toBe('inner');
  });

  it('refuses a different lock inside a held one unless allowed', async () => {
    const outer = ref('a.lock');
    const inner = ref('b.lock');
    await expect(withDirLock(outer, () => withDirLock(inner, async () => 1))).rejects.toMatchObject({
      code: 'LOCK_NESTED',
    });
    await expect(withDirLock(outer, () => withDirLock(inner, async () => 1, { allowNested: true }))).resolves.toBe(1);
  });

  it('writes a pid file in mkdir mode for older readers', async () => {
    const lock = ref('m.lock', 'mkdir');
    await withDirLock(lock, async () => {
      expect(readFileSync(join(lock.dir, 'pid'), 'utf8')).toBe(String(process.pid));
    });
  });

  it('validates its timing options', () => {
    expect(() => resolveLockOptions({ staleMs: 1000, waitMs: 1000 })).toThrow(RangeError);
    expect(() => resolveLockOptions({ staleMs: 1000, heartbeatMs: 500 })).toThrow(RangeError);
    expect(() => resolveLockOptions({ staleMs: 0 })).toThrow(RangeError);
  });
});

describe('stale takeover', () => {
  it('takes over at once when the owner on this host is dead', async () => {
    const lock = ref();
    plantLock(lock.dir, { pid: deadPid(), token: 'old', host: hostname() });
    const started = Date.now();
    await withDirLock(lock, async () => undefined, { staleMs: 60_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('treats an owner without a host (older format) as local', async () => {
    const lock = ref();
    plantLock(lock.dir, { pid: deadPid(), token: 'old' });
    const started = Date.now();
    await withDirLock(lock, async () => undefined, { staleMs: 60_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('reads a bare pid file left by an older program', async () => {
    const lock = ref('legacy.lock', 'mkdir');
    plantLock(lock.dir, null, 0, deadPid());
    const started = Date.now();
    await withDirLock(lock, async () => undefined, { staleMs: 60_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('ignores the pid of an owner on another host and waits for age', async () => {
    const lock = ref();
    plantLock(lock.dir, { pid: deadPid(), token: 'remote', host: `${hostname()}-elsewhere` });
    await expect(
      withDirLock(lock, async () => undefined, { staleMs: 600, waitMs: 700, heartbeatMs: 100 }),
    ).resolves.toBeUndefined();
    // It had to wait for the age limit rather than take over on the pid.
    plantLock(lock.dir, { pid: deadPid(), token: 'remote', host: `${hostname()}-elsewhere` });
    const started = Date.now();
    await withDirLock(lock, async () => undefined, { staleMs: 600, waitMs: 2_000, heartbeatMs: 100 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
  });

  it('takes over a live owner whose lock is older than staleMs', async () => {
    const lock = ref();
    plantLock(lock.dir, { pid: process.ppid, token: 'old', host: hostname() }, 5_000);
    await expect(withDirLock(lock, async () => 'ok', { staleMs: 1_000 })).resolves.toBe('ok');
  });

  it('keeps a fresh lock of a live owner', async () => {
    const lock = ref();
    plantLock(lock.dir, { pid: process.ppid, token: 'live', host: hostname() });
    expect(reclaimStaleLock(lock.dir, 60_000)).toBe(false);
    expect(readLockOwner(lock.dir).token).toBe('live');
  });

  it('puts back a newer lock that replaced the stale one after judgement', () => {
    const lock = ref();
    plantLock(lock.dir, { pid: deadPid(), token: 'stale', host: hostname() });
    const result = reclaimStaleLock(lock.dir, 60_000, {
      afterJudged: () => {
        rmSync(lock.dir, { recursive: true, force: true });
        plantLock(lock.dir, { pid: process.ppid, token: 'newer', host: hostname() });
      },
    });
    expect(result).toBe(false);
    expect(readLockOwner(lock.dir).token).toBe('newer');
    // The owner of the lock that was moved aside by mistake will see it as lost.
    expect(existsSync(join(lock.dir, 'disturbed'))).toBe(true);
  });

  it('in mkdir mode, never claims a directory whose owner file appeared under it', async () => {
    const lock = ref('race.lock', 'mkdir');
    let planted = false;
    await expect(
      withDirLock(lock, async () => 'claimed', {
        staleMs: 300,
        waitMs: 400,
        heartbeatMs: 50,
        hooks: {
          afterMkdir: () => {
            if (planted) return;
            planted = true;
            writeFileSync(
              join(lock.dir, 'owner.json'),
              JSON.stringify({ pid: process.ppid, token: 'other', host: hostname() }),
            );
          },
        },
      }),
    ).resolves.toBe('claimed');
    // The first attempt lost the directory to the other owner; the lock was only obtained after it aged out.
    expect(planted).toBe(true);
  });

  it('does not take an empty fresh directory just made by a mkdir user', async () => {
    const lock = ref('empty.lock', 'mkdir');
    plantLock(lock.dir, null);
    const keepFresh = setInterval(() => {
      const now = new Date();
      utimesSync(lock.dir, now, now);
    }, 50);
    try {
      await expect(
        withDirLock(lock, async () => 1, { staleMs: 400, waitMs: 600, heartbeatMs: 50 }),
      ).rejects.toMatchObject({
        code: 'LOCK_TIMEOUT',
      });
    } finally {
      clearInterval(keepFresh);
    }
  });
});

describe('release, loss and heartbeat', () => {
  it('reports LOCK_LOST and leaves the successor lock alone', async () => {
    const lock = ref();
    await expect(
      withDirLock(lock, async () => {
        renameSync(lock.dir, `${lock.dir}.moved`);
        plantLock(lock.dir, { pid: process.ppid, token: 'successor', host: hostname() });
      }),
    ).rejects.toMatchObject({ code: 'LOCK_LOST' });
    expect(readLockOwner(lock.dir).token).toBe('successor');
  });

  it('a promise left running after release enters the lock afresh', async () => {
    const lock = ref();
    let late: Promise<string | null> = Promise.resolve(null);
    await withDirLock(lock, async () => {
      late = (async () => {
        await sleep(100);
        return withDirLock(lock, async () => readLockOwner(lock.dir).token);
      })();
    });
    const token = await late;
    expect(token).not.toBeNull();
    expect(existsSync(lock.dir)).toBe(false);
  });

  it('stops the heartbeat after maxHoldMs so a stuck holder is taken over', async () => {
    const lock = ref();
    const options = { staleMs: 300, waitMs: 3_000, heartbeatMs: 50, maxHoldMs: 300 };
    const stuck = withDirLock(lock, () => sleep(1_500), options);
    await sleep(50);
    const second = (async () => withDirLock(lock, async () => 'second', options))();
    await expect(second).resolves.toBe('second');
    await expect(stuck).rejects.toMatchObject({ code: 'LOCK_LOST' });
  });

  it('a live holder with a heartbeat is not taken over however long it works', async () => {
    const lock = ref();
    const holder = runWorker('hold-lock.ts', [lock.dir, 'staged', '600', '100']);
    await new Promise<void>((resolve) => holder.child.once('message', () => resolve()));
    await sleep(1_000);
    await expect(
      withDirLock(lock, async () => 1, { staleMs: 600, waitMs: 800, heartbeatMs: 100 }),
    ).rejects.toMatchObject({
      code: 'LOCK_TIMEOUT',
    });
    holder.child.send('release');
    await holder.done;
    await expect(withDirLock(lock, async () => 2, { staleMs: 600, heartbeatMs: 100 })).resolves.toBe(2);
  });

  it('takes over at once from a holder that was killed', async () => {
    const lock = ref();
    const holder = runWorker('hold-lock.ts', [lock.dir, 'staged', '60000']);
    await new Promise<void>((resolve) => holder.child.once('message', () => resolve()));
    holder.child.kill('SIGKILL');
    await holder.done;
    const started = Date.now();
    await withDirLock(lock, async () => undefined);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('mutual exclusion across processes', () => {
  const countWith = async (
    workers: readonly (readonly [string, readonly string[]])[],
    counter: string,
  ): Promise<number> => {
    const runs = workers.map(([name, args]) => runWorker(name, args));
    const results = await Promise.all(runs.map((run) => run.done));
    results.forEach((result) => expect(result.code, result.stderr).toBe(0));
    return Number(readFileSync(counter, 'utf8'));
  };

  it('staged mode loses no update among four processes', async () => {
    const counter = join(root, 'counter');
    writeFileSync(counter, '0');
    const lockDir = join(root, 'c.lock');
    const total = await countWith(
      Array.from({ length: 4 }, () => ['lock-counter.ts', [lockDir, counter, '25', 'staged']] as const),
      counter,
    );
    expect(total).toBe(100);
  });

  it('mkdir mode excludes an older mkdir-and-pid lock implementation', async () => {
    const counter = join(root, 'counter');
    writeFileSync(counter, '0');
    const lockDir = join(root, 'mixed.lock');
    const total = await countWith(
      [
        ['lock-counter.ts', [lockDir, counter, '25', 'mkdir']],
        ['lock-counter.ts', [lockDir, counter, '25', 'mkdir']],
        ['legacy-mkdir-lock.ts', [lockDir, counter, '25']],
        ['legacy-mkdir-lock.ts', [lockDir, counter, '25']],
      ],
      counter,
    );
    expect(total).toBe(100);
  });
});

describe('lock edge cases', () => {
  it('refuses options that would wait forever', () => {
    expect(() => resolveLockOptions({ waitMs: Number.NaN })).toThrow(RangeError);
    expect(() => resolveLockOptions({ staleMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => resolveLockOptions({ pollMs: -1 })).toThrow(RangeError);
    expect(() => resolveLockOptions({ maxHoldMs: Number.NaN })).toThrow(RangeError);
  });

  it('asking whether a lock is held creates nothing', () => {
    expect(holdsLock(join(root, 'missing', 'deeper', 'x.lock'))).toBe(false);
    expect(existsSync(join(root, 'missing'))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    'a stale lock that cannot be moved ends in LOCK_TIMEOUT, not a busy loop',
    async () => {
      const parent = join(root, 'locked');
      mkdirSync(parent);
      plantLock(join(parent, 'x.lock'), { pid: deadPid(), token: 'old', host: hostname() }, 0);
      chmodSync(parent, 0o500);
      try {
        let ticks = 0;
        const ticker = setInterval(() => (ticks += 1), 5);
        const caught = await withDirLock({ dir: join(parent, 'x.lock'), mode: 'mkdir' }, async () => 1, {
          staleMs: 100,
          waitMs: 400,
          pollMs: 10,
        }).catch((error: unknown) => error);
        clearInterval(ticker);
        expect(caught).toMatchObject({ code: expect.stringMatching(/LOCK_TIMEOUT|EACCES/) as unknown });
        expect(ticks).toBeGreaterThan(10);
      } finally {
        chmodSync(parent, 0o700);
      }
    },
  );
});

describe('reclaim guard and disturbed locks', () => {
  it('a holder whose lock was moved aside and put back writes nothing and reports LOCK_LOST', async () => {
    const lock = ref();
    const caught = await withDirLock(lock, async () => {
      writeFileSync(join(lock.dir, 'disturbed'), '1');
      expect(isLockStillOwned(lock.dir)).toBe(false);
      return 'done';
    }).catch((error: unknown) => error);
    expect(caught).toMatchObject({ code: 'LOCK_LOST' });
    // Still its own lock, so it is removed rather than left to block the next caller.
    expect(existsSync(lock.dir)).toBe(false);
  });

  it('only one reclaimer at a time: a fresh guard defers, a stale guard is cleared', () => {
    const lock = ref();
    plantLock(lock.dir, { pid: deadPid(), token: 'dead', host: hostname() });
    mkdirSync(`${lock.dir}.reclaim`);
    expect(reclaimStaleLock(lock.dir, 60_000)).toBe(false);
    expect(readLockOwner(lock.dir).token).toBe('dead');
    const old = new Date(Date.now() - 10_000);
    utimesSync(`${lock.dir}.reclaim`, old, old);
    expect(reclaimStaleLock(lock.dir, 60_000)).toBe(false);
    expect(existsSync(`${lock.dir}.reclaim`)).toBe(false);
    expect(reclaimStaleLock(lock.dir, 60_000)).toBe(true);
    expect(existsSync(lock.dir)).toBe(false);
  });

  it('owner.json and a pid file naming different processes: the lock waits for age, not death', () => {
    const lock = ref('mixed.lock', 'mkdir');
    plantLock(lock.dir, { pid: deadPid(), token: 'mine', host: hostname() }, 0, process.ppid);
    expect(readLockOwner(lock.dir).pid).toBeNull();
    expect(reclaimStaleLock(lock.dir, 60_000)).toBe(false);
    expect(existsSync(lock.dir)).toBe(true);
  });

  it('leaves no guard behind after taking and releasing', async () => {
    const lock = ref();
    await withDirLock(lock, async () => undefined);
    expect(existsSync(`${lock.dir}.reclaim`)).toBe(false);
    expect(existsSync(lock.dir)).toBe(false);
  });
});
