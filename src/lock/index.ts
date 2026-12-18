import { randomUUID } from 'node:crypto';
import {
  existsSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { CliError } from '../errors/index.js';
import { createMessages, createTranslator, type Translator } from '../i18n/index.js';
import { sharedState } from '../internal/shared-state.js';

/**
 * A cross-process lock is a directory. Its owner writes `owner.json` (pid,
 * random token, host, creation time) inside it.
 *
 * - `staged` mode builds the directory aside with the owner file already in
 *   it and renames it into place. A rename onto a non-empty directory fails,
 *   so a lock is never empty and nobody can replace it.
 * - `mkdir` mode creates the directory in place, then writes the owner file.
 *   It exists to exclude older programs that lock the same path with a bare
 *   `mkdir` and a `pid` file. Every user of one lock must use the same mode:
 *   a staged rename can replace a directory that a mkdir user has just made
 *   and not yet filled.
 *
 * A held lock's mtime is refreshed every `heartbeatMs`, so a live holder is
 * never judged stale however long it works (up to `maxHoldMs`). A lock is
 * taken over when its owner process on this host is gone, or when its mtime
 * is older than `staleMs`. Takeover renames it to a tombstone and deletes the
 * tombstone only if it is the very lock judged stale; a newer lock moved by
 * mistake is put back and never deleted. Release removes only the holder's
 * own lock.
 */

export type LockMode = 'staged' | 'mkdir';

export interface LockRef {
  readonly dir: string;
  readonly mode: LockMode;
}

/** @internal For tests: not covered by semantic versioning. */
export interface LockTestHooks {
  /** Runs after a lock is judged stale, before it is moved aside. */
  readonly afterJudged?: () => void;
  /** Runs after `mkdir` succeeds in mkdir mode, before the owner file is written. */
  readonly afterMkdir?: () => void;
}

export interface LockOptions {
  /** A lock untouched for this long is abandoned. Default 60 s. */
  readonly staleMs?: number;
  /** How long to wait for the lock. Default `staleMs + 15 s`; must exceed `staleMs`. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  /** Default `staleMs / 4`; must be below `staleMs / 2`. */
  readonly heartbeatMs?: number;
  /** Stop the heartbeat after this long, so a stuck holder is eventually taken over. Default `5 × staleMs`. */
  readonly maxHoldMs?: number;
  /** Allow taking this lock while the same flow holds a different one. */
  readonly allowNested?: boolean;
  readonly hooks?: LockTestHooks;
  readonly translator?: Translator;
}

export const DEFAULT_STALE_MS = 60_000;
export const LOCK_OWNER_FILE = 'owner.json';
export const LEGACY_PID_FILE = 'pid';

interface ResolvedLockOptions {
  readonly staleMs: number;
  readonly waitMs: number;
  readonly pollMs: number;
  readonly heartbeatMs: number;
  readonly maxHoldMs: number;
  readonly allowNested: boolean;
  readonly hooks: LockTestHooks;
  readonly translator: Translator;
}

const defaultTranslator = createTranslator('cli', createMessages('en'));

export const resolveLockOptions = (options: LockOptions = {}): ResolvedLockOptions => {
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const waitMs = options.waitMs ?? staleMs + 15_000;
  const heartbeatMs = options.heartbeatMs ?? Math.floor(staleMs / 4);
  const pollMs = options.pollMs ?? 50;
  const maxHoldMs = options.maxHoldMs ?? staleMs * 5;
  const finite = (value: number): boolean => Number.isFinite(value);
  if (!(finite(staleMs) && staleMs > 0)) throw new RangeError('staleMs must be a positive finite number');
  if (!(finite(waitMs) && waitMs > staleMs))
    throw new RangeError('waitMs must exceed staleMs, so a waiter outlives a stale holder');
  if (!(finite(heartbeatMs) && heartbeatMs > 0 && heartbeatMs < staleMs / 2))
    throw new RangeError('heartbeatMs must be positive and below staleMs / 2');
  if (!(finite(pollMs) && pollMs >= 0)) throw new RangeError('pollMs must be a finite number, zero or more');
  if (!(finite(maxHoldMs) && maxHoldMs > 0)) throw new RangeError('maxHoldMs must be a positive finite number');
  return {
    staleMs,
    waitMs,
    pollMs,
    heartbeatMs,
    maxHoldMs,
    allowNested: options.allowNested ?? false,
    hooks: options.hooks ?? {},
    translator: options.translator ?? defaultTranslator,
  };
};

interface LockOwner {
  readonly pid: number | null;
  readonly token: string | null;
  /** `null` for owners written by programs that do not record it: treated as this host. */
  readonly host: string | null;
}

const validPid = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;

export const readLockOwner = (lockDir: string): LockOwner => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(lockDir, LOCK_OWNER_FILE), 'utf8'));
    const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    const { pid, token, host } = record;
    // A `pid` file that names someone else means owner.json may have been
    // written into another program's lock: trust neither pid, only age.
    const legacy = readPidFile(lockDir);
    const own = validPid(pid);
    return {
      pid: legacy !== null && own !== null && legacy !== own ? null : own,
      token: typeof token === 'string' && token.length > 0 ? token : null,
      host: typeof host === 'string' && host.length > 0 ? host : null,
    };
  } catch {
    // An older program may have written only a `pid` file.
    try {
      return {
        pid: validPid(Number(readFileSync(join(lockDir, LEGACY_PID_FILE), 'utf8').trim())),
        token: null,
        host: null,
      };
    } catch {
      return { pid: null, token: null, host: null };
    }
  }
};

/** Token plus inode: inodes alone are reused, tokens are not. */
type LockIdentity = string;

const identityOf = (path: string): LockIdentity | null => {
  try {
    const stat = statSync(path, { bigint: true });
    const owner = readLockOwner(path);
    // Without a token (an older program's lock) the pid tells reused inodes apart.
    const who = owner.token === null ? `no-token:${readPidFile(path) ?? owner.pid ?? '?'}` : `t:${owner.token}`;
    return `${who}:${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
};

/** Left in a lock that was moved aside by mistake and put back: its owner must treat it as lost. */
export const LOCK_DISTURBED_FILE = 'disturbed';

const isDisturbed = (lockDir: string): boolean => existsSync(join(lockDir, LOCK_DISTURBED_FILE));

/** The lock at `lockDir` is still the one `identity` names, and nobody moved it meanwhile. */
const stillMine = (lockDir: string, identity: LockIdentity): boolean =>
  identityOf(lockDir) === identity && !isDisturbed(lockDir);

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

const isTaken = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM' || code === 'EACCES';
};

/** Rename that fails instead of replacing a lock. */
const moveUnlessTaken = (from: string, to: string): boolean => {
  try {
    renameSync(from, to);
    return true;
  } catch (error) {
    if (isTaken(error)) return false;
    throw error;
  }
};

const ownerJson = (token: string): string =>
  JSON.stringify({ pid: process.pid, token, host: hostname(), createdAt: new Date().toISOString() });

interface Owned {
  readonly identity: LockIdentity;
  readonly token: string;
}

const tryCreateStaged = (lockDir: string): Owned | null => {
  const staged = mkdtempSync(`${lockDir}.new.`);
  try {
    const token = randomUUID();
    writeFileSync(join(staged, LOCK_OWNER_FILE), ownerJson(token), { mode: 0o600 });
    const identity = identityOf(staged);
    if (identity === null) return null;
    return moveUnlessTaken(staged, lockDir) ? { identity, token } : null;
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
};

const tryCreateMkdir = (lockDir: string, hooks: LockTestHooks): Owned | null => {
  try {
    mkdirSync(lockDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
  hooks.afterMkdir?.();
  const made = inodeOf(lockDir);
  const token = randomUUID();
  // Both files with `wx`, pid first: an older program's lock (a bare `pid`)
  // or a tombstone put back over the directory just made already holds one of
  // them, so the claim fails without touching the other owner's files. The
  // directory is never removed here: it may be someone else's now.
  const created =
    made !== null &&
    writeExclusive(join(lockDir, LEGACY_PID_FILE), String(process.pid)) &&
    // Still the directory made above, with our pid: narrows the window in
    // which owner.json could land in a successor's lock.
    inodeOf(lockDir) === made &&
    readPidFile(lockDir) === process.pid &&
    writeExclusive(join(lockDir, LOCK_OWNER_FILE), ownerJson(token));
  if (!created) return null;
  const identity = identityOf(lockDir);
  const owner = readLockOwner(lockDir);
  if (identity === null || owner.token !== token || readPidFile(lockDir) !== process.pid) return null;
  return { identity, token };
};

const inodeOf = (path: string): string | null => {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
};

const writeExclusive = (file: string, data: string): boolean => {
  let fd: number;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
  try {
    writeFileSync(fd, data, 'utf8');
  } finally {
    closeSync(fd);
  }
  return true;
};

const readPidFile = (lockDir: string): number | null => {
  try {
    return validPid(Number(readFileSync(join(lockDir, LEGACY_PID_FILE), 'utf8').trim()));
  } catch {
    return null;
  }
};

const tombFor = (lockDir: string): string => `${lockDir}.stale.${process.pid}.${randomUUID()}`;

type RemoveResult = 'removed' | 'missing' | 'mismatch' | 'error';

/**
 * Move the lock aside and delete it, but only while it is still the
 * directory `expected` names (and, if given, `confirm` still holds for it).
 * Anything else moved by mistake is marked as disturbed, put back and never
 * deleted.
 */
const removeIfStill = (
  lockDir: string,
  expected: LockIdentity,
  confirm: (tomb: string) => boolean = (): boolean => true,
): RemoveResult => {
  const tomb = tombFor(lockDir);
  try {
    renameSync(lockDir, tomb);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error';
  }
  try {
    if (identityOf(tomb) === expected && confirm(tomb)) {
      rmSync(tomb, { recursive: true, force: true });
      return 'removed';
    }
    // Someone else's lock. Ours (with a token) learn they were disturbed;
    // an older program's lock is left as it was, so its rmdir still works.
    if (readLockOwner(tomb).token !== null) writeExclusive(join(tomb, LOCK_DISTURBED_FILE), String(process.pid));
    // Put it back; if the path is taken meanwhile, leave the tombstone rather
    // than delete someone's lock.
    moveUnlessTaken(tomb, lockDir);
    return 'mismatch';
  } catch {
    return 'error';
  }
};

/**
 * A short lock beside the real one that makes "judge stale, move aside,
 * delete" one step among the programs of this library, so two of them never
 * remove locks concurrently. Held for a few system calls; one left behind by
 * a crash is cleared once older than `guardStaleMs`.
 */
const guardStaleMsOf = (staleMs: number): number => Math.min(5_000, Math.max(50, Math.floor(staleMs / 4)));

const GUARD_TOKEN_FILE = 'token';

const guardToken = (guard: string): string | null => {
  try {
    return readFileSync(join(guard, GUARD_TOKEN_FILE), 'utf8');
  } catch {
    return null;
  }
};

/** Clear a guard left by a crash: moved aside first, deleted only if the one moved is still old. */
const clearStaleGuard = (guard: string, staleMs: number): void => {
  try {
    if (Date.now() - statSync(guard).mtimeMs <= guardStaleMsOf(staleMs)) return;
    const tomb = tombFor(guard);
    renameSync(guard, tomb);
    if (Date.now() - statSync(tomb).mtimeMs > guardStaleMsOf(staleMs)) rmSync(tomb, { recursive: true, force: true });
    else moveUnlessTaken(tomb, guard);
  } catch {
    // Gone already, or someone else is clearing it.
  }
};

const tryGuard = (lockDir: string, staleMs: number): (() => void) | null => {
  const guard = `${lockDir}.reclaim`;
  try {
    mkdirSync(guard, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') clearStaleGuard(guard, staleMs);
    return null;
  }
  const token = randomUUID();
  try {
    writeFileSync(join(guard, GUARD_TOKEN_FILE), token, { mode: 0o600 });
  } catch {
    return null;
  }
  return (): void => {
    // Only our own guard: after a long pause it may be a successor's.
    if (guardToken(guard) !== token) return;
    try {
      rmSync(guard, { recursive: true, force: true });
    } catch {
      // Cleared as stale by someone else.
    }
  };
};

const isStale = (lockDir: string, staleMs: number): boolean => {
  let ageMs: number;
  try {
    ageMs = Date.now() - statSync(lockDir).mtimeMs;
  } catch {
    return false;
  }
  const owner = readLockOwner(lockDir);
  const local = owner.host === null || owner.host === hostname();
  const dead = local && owner.pid !== null && owner.pid !== process.pid && !processAlive(owner.pid);
  return dead || ageMs > staleMs;
};

/**
 * Take the lock over when its owner on this host is dead, or it is older
 * than `staleMs`. Returns whether acquiring may be retried at once.
 */
export const reclaimStaleLock = (lockDir: string, staleMs: number, hooks: LockTestHooks = {}): boolean => {
  if (identityOf(lockDir) === null) return true;
  if (!isStale(lockDir, staleMs)) return false;
  const releaseGuard = tryGuard(lockDir, staleMs);
  if (releaseGuard === null) return false;
  try {
    // Judged again under the guard: another reclaimer may have finished meanwhile.
    const judged = identityOf(lockDir);
    if (judged === null) return true;
    if (!isStale(lockDir, staleMs)) return false;
    hooks.afterJudged?.();
    // Deleted only if the directory moved aside is still the judged one and still stale.
    const removed = removeIfStill(lockDir, judged, (tomb) => isStale(tomb, staleMs));
    return removed === 'removed' || removed === 'missing';
  } finally {
    releaseGuard();
  }
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const yieldOnce = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const acquire = async (ref: LockRef, options: ResolvedLockOptions): Promise<Owned> => {
  const deadline = Date.now() + options.waitMs;
  for (;;) {
    const owned = ref.mode === 'mkdir' ? tryCreateMkdir(ref.dir, options.hooks) : tryCreateStaged(ref.dir);
    if (owned !== null) return owned;
    const reclaimed = reclaimStaleLock(ref.dir, options.staleMs, options.hooks);
    if (Date.now() > deadline) {
      throw new CliError('LOCK_TIMEOUT', options.translator.t('lock.timeout', { location: ref.dir }), {
        details: { location: ref.dir },
      });
    }
    // Retry at once after a takeover, but always give the event loop a turn.
    await (reclaimed ? yieldOnce() : sleep(options.pollMs));
  }
};

/**
 * The absolute, symlink-resolved form of a lock path (through its parent),
 * so `/var/x` and `/private/var/x` or a relative path name the same lock.
 * Creates nothing: `withDirLock` creates the parent before normalising.
 */
export const normalizeLockRef = (ref: LockRef): LockRef => {
  const absolute = resolve(ref.dir);
  const parent = dirname(absolute);
  let realParent = parent;
  try {
    realParent = realpathSync(parent);
  } catch {
    // keep the absolute path
  }
  return { dir: join(realParent, basename(absolute)), mode: ref.mode };
};

/** Whether the current async flow holds `lockDir` right now and the lock on disk is still its own. */
export const isLockStillOwned = (lockDir: string): boolean => {
  const state = sharedState();
  const dir = normalizeLockRef({ dir: lockDir, mode: 'staged' }).dir;
  const token = state.flowLocks.getStore()?.get(dir);
  return (
    token !== undefined && state.heldLocks.get(dir) === token && readLockOwner(dir).token === token && !isDisturbed(dir)
  );
};

/** Whether the current async flow holds `lockDir` right now. */
export const holdsLock = (input: string): boolean => {
  const lockDir = normalizeLockRef({ dir: input, mode: 'staged' }).dir;
  const state = sharedState();
  const token = state.flowLocks.getStore()?.get(lockDir);
  return token !== undefined && state.heldLocks.get(lockDir) === token;
};

/**
 * Run `work` while holding the cross-process lock `ref`.
 *
 * Reentrant within one async flow, but only while the lock is really held:
 * a promise left running after the lock was released enters it afresh.
 * Taking a second, different lock from inside is refused (`LOCK_NESTED`)
 * unless `allowNested` is set. If the lock is taken over while `work` runs,
 * `work`'s result is replaced by `LOCK_LOST`.
 */
export const withDirLock = async <T>(input: LockRef, work: () => Promise<T>, options: LockOptions = {}): Promise<T> => {
  const resolved = resolveLockOptions(options);
  mkdirSync(dirname(resolve(input.dir)), { recursive: true, mode: 0o700 });
  const ref = normalizeLockRef(input);
  const state = sharedState();
  const flow = state.flowLocks.getStore() ?? new Map<string, string>();
  if (holdsLock(ref.dir)) return work();
  if (!resolved.allowNested) {
    const held = [...flow.entries()].find(([dir, token]) => dir !== ref.dir && state.heldLocks.get(dir) === token);
    if (held !== undefined) {
      throw new CliError('LOCK_NESTED', resolved.translator.t('lock.nested', { location: ref.dir, held: held[0] }), {
        details: { location: ref.dir, held: held[0] },
      });
    }
  }
  const owned = await acquire(ref, resolved);
  state.heldLocks.set(ref.dir, owned.token);
  const startedAt = Date.now();
  let lost = false;
  const heartbeat = setInterval(() => {
    if (!stillMine(ref.dir, owned.identity)) {
      lost = true;
      clearInterval(heartbeat);
      return;
    }
    if (Date.now() - startedAt > resolved.maxHoldMs) {
      clearInterval(heartbeat);
      return;
    }
    try {
      const now = new Date();
      utimesSync(ref.dir, now, now);
    } catch {
      // A failed touch only shortens how long the lock counts as fresh.
    }
  }, resolved.heartbeatMs);
  heartbeat.unref();
  const release = async (): Promise<void> => {
    clearInterval(heartbeat);
    if (state.heldLocks.get(ref.dir) === owned.token) state.heldLocks.delete(ref.dir);
    // Under the guard when it can be had soon, so no reclaimer moves our
    // successor's lock while we remove ours.
    const until = Date.now() + guardStaleMsOf(resolved.staleMs);
    let releaseGuard = tryGuard(ref.dir, resolved.staleMs);
    while (releaseGuard === null && Date.now() < until) {
      await sleep(Math.min(10, resolved.pollMs || 10));
      releaseGuard = tryGuard(ref.dir, resolved.staleMs);
    }
    try {
      if (identityOf(ref.dir) !== owned.identity) {
        // Someone else's lock now: never touch it.
        lost = true;
      } else {
        // Ours, disturbed or not: remove it, and judge the marker on the
        // directory actually moved aside.
        let disturbed = false;
        const removed = removeIfStill(ref.dir, owned.identity, (tomb) => {
          disturbed = isDisturbed(tomb);
          return true;
        });
        if (removed !== 'removed' || disturbed) lost = true;
      }
    } finally {
      releaseGuard?.();
    }
  };
  let result: T;
  try {
    result = await state.flowLocks.run(new Map([...flow, [ref.dir, owned.token]]), work);
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
  await release();
  if (lost) {
    throw new CliError('LOCK_LOST', resolved.translator.t('lock.lost', { location: ref.dir }), {
      details: { location: ref.dir },
    });
  }
  return result;
};
