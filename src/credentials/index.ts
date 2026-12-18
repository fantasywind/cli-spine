import { CliError } from '../errors/index.js';
import { createMessages, createTranslator, type Translator } from '../i18n/index.js';
import { holdsLock, isLockStillOwned, resolveLockOptions, withDirLock, type LockOptions } from '../lock/index.js';
import type { StorageBackend } from '../storage/index.js';

/**
 * How a credentials document is laid out on disk. `decode` throws when the
 * document is not shaped as expected; `encode` gets the previous raw
 * document so top-level fields it does not know about survive a write.
 */
export interface CredentialCodec<C> {
  decode(raw: unknown): Readonly<Record<string, C>>;
  encode(entries: Readonly<Record<string, C>>, previousRaw: unknown, removed?: ReadonlySet<string>): unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Entries that pass `isCredential`. Entries that do not (a profile written by
 * an older version with a field missing) are not an error: they read as
 * absent, and {@link keepUnreadable} writes them back untouched, so one odd
 * profile never locks the others out or gets silently dropped.
 */
const decodeEntries = <C>(
  value: unknown,
  isCredential: (v: unknown) => v is C,
  where: string,
): Readonly<Record<string, C>> => {
  if (!isRecord(value)) throw new TypeError(`${where} is not an object`);
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => isCredential(entry))) as Readonly<
    Record<string, C>
  >;
};

/** The previous raw entries that did not decode and were neither saved nor removed since. */
const keepUnreadable = <C>(
  previous: unknown,
  entries: Readonly<Record<string, C>>,
  isCredential: (v: unknown) => v is C,
  removed: ReadonlySet<string>,
): Readonly<Record<string, unknown>> =>
  isRecord(previous)
    ? Object.fromEntries(
        Object.entries(previous).filter(
          ([name, entry]) =>
            !isCredential(entry) && !Object.prototype.hasOwnProperty.call(entries, name) && !removed.has(name),
        ),
      )
    : {};

/** `{ "<profile>": credential, … }` */
export const flatCodec = <C>(isCredential: (value: unknown) => value is C): CredentialCodec<C> => ({
  decode: (raw) => decodeEntries(raw, isCredential, 'credentials'),
  encode: (entries, previousRaw, removed = new Set()) => ({
    ...keepUnreadable(previousRaw, entries, isCredential, removed),
    ...entries,
  }),
});

/** `{ "<wrapperKey>": { "<profile>": credential, … }, …other fields kept }` */
export const wrappedCodec = <C>(
  wrapperKey: string,
  isCredential: (value: unknown) => value is C,
): CredentialCodec<C> => ({
  decode: (raw) => {
    if (!isRecord(raw)) throw new TypeError('credentials is not an object');
    return decodeEntries(Object.hasOwn(raw, wrapperKey) ? raw[wrapperKey] : undefined, isCredential, wrapperKey);
  },
  encode: (entries, previousRaw, removed = new Set()) => {
    const previous = isRecord(previousRaw) ? previousRaw : {};
    return {
      ...previous,
      [wrapperKey]: { ...keepUnreadable(previous[wrapperKey], entries, isCredential, removed), ...entries },
    };
  },
});

export interface CredentialTx<C> {
  read(profile: string): C | null;
  readAll(): Readonly<Record<string, C>>;
  save(profile: string, credential: C): void;
  remove(profile: string): void;
}

export interface CredentialStoreOptions<C> {
  readonly storage: StorageBackend;
  /** Storage key; default `credentials`. */
  readonly key?: string;
  readonly codec: CredentialCodec<C>;
  readonly lock?: LockOptions;
  readonly translator?: Translator;
}

interface Loaded<C> {
  readonly raw: unknown;
  readonly entries: Readonly<Record<string, C>>;
}

const defaultTranslator = createTranslator('cli', createMessages('en'));

/**
 * Credentials per profile in one private document. Every write is a
 * read-modify-write under the document's cross-process lock. A document that
 * cannot be read is an error (`CREDENTIALS_CORRUPT`), never treated as empty:
 * the next save would otherwise drop every other profile.
 */
export class CredentialStore<C> {
  readonly storage: StorageBackend;
  readonly key: string;
  readonly codec: CredentialCodec<C>;
  readonly lockOptions: LockOptions;
  readonly translator: Translator;

  constructor(options: CredentialStoreOptions<C>) {
    this.storage = options.storage;
    this.key = options.key ?? 'credentials';
    this.codec = options.codec;
    this.translator = options.translator ?? defaultTranslator;
    this.lockOptions = { ...options.lock, translator: options.lock?.translator ?? this.translator };
    resolveLockOptions(this.lockOptions);
  }

  get location(): string {
    return this.storage.describe(this.key);
  }

  private corrupt(cause: unknown): CliError {
    return new CliError('CREDENTIALS_CORRUPT', this.translator.t('credentials.corrupt', { location: this.location }), {
      cause,
      details: { location: this.location },
    });
  }

  private async load(): Promise<Loaded<C>> {
    const text = await this.storage.read(this.key);
    if (text === null) return { raw: undefined, entries: {} };
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch (error) {
      throw this.corrupt(error);
    }
    try {
      return { raw, entries: this.codec.decode(raw) };
    } catch (error) {
      throw this.corrupt(error);
    }
  }

  async readAll(): Promise<Readonly<Record<string, C>>> {
    return (await this.load()).entries;
  }

  async read(profile: string): Promise<C | null> {
    const entries = await this.readAll();
    return Object.prototype.hasOwnProperty.call(entries, profile) ? (entries[profile] ?? null) : null;
  }

  /** Throws `CREDENTIALS_CORRUPT` now, before anything one-shot (an authorization code) is spent. */
  async assertReadable(): Promise<void> {
    await this.load();
  }

  /**
   * Several reads and writes under one lock, written once at the end (and
   * only if something changed and `work` did not throw). Keep network calls
   * out of `work`: the lock is meant to be held briefly.
   */
  async transact<T>(work: (tx: CredentialTx<C>) => Promise<T>): Promise<T> {
    const lock = this.storage.lock(this.key);
    const lockDir = lock.dir;
    // An inner transaction would read the file before the outer one writes it
    // back, and the outer write would then undo the inner one.
    if (holdsLock(lockDir)) {
      throw new CliError('LOCK_NESTED', this.translator.t('lock.nested', { location: lockDir, held: lockDir }), {
        details: { location: lockDir, held: lockDir },
      });
    }
    return withDirLock(
      lock,
      async () => {
        const loaded = await this.load();
        let entries: Readonly<Record<string, C>> = loaded.entries;
        let dirty = false;
        const removed = new Set<string>();
        const tx: CredentialTx<C> = {
          read: (profile) =>
            Object.prototype.hasOwnProperty.call(entries, profile) ? (entries[profile] ?? null) : null,
          readAll: () => entries,
          save: (profile, credential) => {
            removed.delete(profile);
            entries = { ...entries, [profile]: credential };
            dirty = true;
          },
          remove: (profile) => {
            removed.add(profile);
            entries = Object.fromEntries(Object.entries(entries).filter(([name]) => name !== profile));
            // Nothing to write when there was no file to begin with.
            if (loaded.raw !== undefined) dirty = true;
          },
        };
        const result = await work(tx);
        if (dirty) {
          // Never write over a lock that has been taken over meanwhile.
          if (!isLockStillOwned(lockDir)) {
            throw new CliError('LOCK_LOST', this.translator.t('lock.lost', { location: lockDir }), {
              details: { location: lockDir },
            });
          }
          const text = JSON.stringify(this.codec.encode(entries, loaded.raw, removed), null, 2) as string | undefined;
          if (text === undefined) throw new TypeError('The credential codec produced nothing to write');
          await this.storage.write(this.key, `${text}\n`);
        }
        return result;
      },
      this.lockOptions,
    );
  }

  save(profile: string, credential: C): Promise<void> {
    return this.transact(async (tx) => tx.save(profile, credential));
  }

  remove(profile: string): Promise<void> {
    return this.transact(async (tx) => tx.remove(profile));
  }
}

export interface RefreshSpec<C> {
  needsRefresh(credential: C, nowMs: number): boolean;
  /** Whether `a` and `b` are the same grant: the same access and refresh token, so a non-rotating server still counts a new access token as new. */
  sameGrant(a: C, b: C): boolean;
  refresh(credential: C, signal: AbortSignal): Promise<C>;
  /** The refresh was refused for good (revoked or expired grant). */
  isDeadGrant(error: unknown): boolean;
  /** Delete the stored credential on a dead grant (default) or keep it. */
  readonly onDeadGrant?: 'remove' | 'keep';
  /** Default 30 s; must stay below the lock's `staleMs - lockMarginOf(staleMs)`. */
  readonly timeoutMs?: number;
  /** Where the refresh goes, for messages. */
  endpointOf?(credential: C): string;
}

export interface FreshCredentialOptions<C> {
  readonly now?: () => number;
  /** The credential the server just rejected (HTTP 401): refresh unless another process already has. */
  readonly rejected?: C;
}

export const DEFAULT_REFRESH_TIMEOUT_MS = 30_000;
/** Time kept between giving up on a request and the lock counting as stale. */
export const lockMarginOf = (staleMs: number): number => Math.min(5_000, Math.floor(staleMs / 4));

type Settled<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown }
  | { readonly timedOut: true };

const settleWithin = <T>(promise: Promise<T>, ms: number, unref = false): Promise<Settled<T>> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, ms));
    if (unref) timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ ok: true, value });
      },
      (error: unknown) => {
        clearTimeout(timer);
        resolve({ ok: false, error });
      },
    );
  });

/**
 * The profile's credential, refreshed when it is about to expire or the
 * server rejected it.
 *
 * - Without the lock when nothing needs doing.
 * - Under the lock, rereads the document: another process may already have
 *   refreshed, and then its result is used.
 * - The refresh is bounded by `timeoutMs`. On timeout the caller gets
 *   `REFRESH_FAILED` at once, but the lock stays held in the background until
 *   the request settles (at most `staleMs` minus a margin), so no other process sends
 *   the same refresh token meanwhile; a late success is still saved, since
 *   the server has rotated the token by then.
 * - A dead grant removes the credential (or keeps it, per `onDeadGrant`) and
 *   raises `NOT_LOGGED_IN`. Any other failure leaves the document untouched.
 */
export const freshCredential = async <C>(
  store: CredentialStore<C>,
  profile: string,
  spec: RefreshSpec<C>,
  options: FreshCredentialOptions<C> = {},
): Promise<C> => {
  const now = options.now ?? Date.now;
  const lock = resolveLockOptions(store.lockOptions);
  const timeoutMs = spec.timeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS;
  const holdLimitMs = lock.staleMs - lockMarginOf(lock.staleMs);
  if (!(timeoutMs > 0) || timeoutMs >= holdLimitMs) {
    throw new RangeError(
      `Refresh timeout (${timeoutMs} ms) must be below the lock's staleMs minus its margin (${holdLimitMs} ms)`,
    );
  }
  const t = store.translator;
  const notLoggedIn = (
    key: 'auth.notLoggedIn' | 'auth.signedOutMeanwhile' | 'auth.expired',
    cause?: unknown,
  ): CliError => new CliError('NOT_LOGGED_IN', t.t(key), cause === undefined ? {} : { cause });

  const known = await store.read(profile);
  if (known === null) throw notLoggedIn('auth.notLoggedIn');
  if (options.rejected === undefined && !spec.needsRefresh(known, now())) return known;

  type Outcome =
    | { readonly kind: 'value'; readonly value: C }
    | { readonly kind: 'error'; readonly error: unknown }
    | { readonly kind: 'answered' };

  return new Promise<C>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown): void => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    const handleDead = (tx: CredentialTx<C>): void => {
      if ((spec.onDeadGrant ?? 'remove') === 'remove') tx.remove(profile);
    };
    store
      .transact(async (tx): Promise<Outcome> => {
        const current = tx.read(profile);
        if (current === null) return { kind: 'error', error: notLoggedIn('auth.signedOutMeanwhile') };
        const alreadyDone =
          !spec.needsRefresh(current, now()) &&
          (options.rejected === undefined || !spec.sameGrant(current, options.rejected));
        if (alreadyDone) return { kind: 'value', value: current };
        const controller = new AbortController();
        const request = Promise.resolve().then(() => spec.refresh(current, controller.signal));
        const holdDeadline = Date.now() + holdLimitMs;
        const first = await settleWithin(request, timeoutMs);
        if ('timedOut' in first) {
          controller.abort();
          const endpoint = ((): string => {
            try {
              return spec.endpointOf?.(current) ?? 'token endpoint';
            } catch {
              return 'token endpoint';
            }
          })();
          // The caller gets the timeout now; the lock stays held until the
          // request settles, so the same refresh token is never in flight twice.
          fail(new CliError('REFRESH_FAILED', t.t('refresh.timeout', { endpoint }), { details: { endpoint } }));
          const left = holdDeadline - Date.now();
          if (left <= 0) return { kind: 'answered' };
          const late = await settleWithin(request, left, true);
          if ('timedOut' in late) return { kind: 'answered' };
          if (late.ok) tx.save(profile, late.value);
          else if (spec.isDeadGrant(late.error)) handleDead(tx);
          return { kind: 'answered' };
        }
        if (first.ok) {
          tx.save(profile, first.value);
          return { kind: 'value', value: first.value };
        }
        if (spec.isDeadGrant(first.error)) {
          handleDead(tx);
          return { kind: 'error', error: notLoggedIn('auth.expired', first.error) };
        }
        return { kind: 'error', error: first.error };
      })
      // Answer only once the write and the release are done, so a failed
      // write or a lost lock reaches the caller instead of a token that was
      // never saved.
      .then((outcome) => {
        if (outcome.kind === 'value' && !settled) {
          settled = true;
          resolve(outcome.value);
        } else if (outcome.kind === 'error') fail(outcome.error);
      })
      // After a timeout the caller already has its answer; a later loss is not theirs to see.
      .catch(fail);
  });
};
