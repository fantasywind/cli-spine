# cli-spine guide

How to use each entry point of `cli-spine`. The [README](../README.md) has the overview, the install steps and the full error-code table. Most long examples are real files in [`examples/`](../examples), compiled with the library's own type check; a block that starts with `// examples/<file>` is copied from that file. Blocks marked `sketch` show signatures and are not compiled.

- [Conventions](#conventions)
- [`cli-spine`](#cli-spine) · [`cli-spine/lock`](#cli-spinelock) · [`cli-spine/storage`](#cli-spinestorage) · [`cli-spine/credentials`](#cli-spinecredentials) · [`cli-spine/config`](#cli-spineconfig)
- [`cli-spine/command`](#cli-spinecommand) · [`cli-spine/zod`](#cli-spinezod)
- [`cli-spine/auth`](#cli-spineauth) · [`cli-spine/auth/oauth2`](#cli-spineauthoauth2)
- [`cli-spine/mcp`](#cli-spinemcp) · [`cli-spine/update`](#cli-spineupdate) · [`cli-spine/testing`](#cli-spinetesting)

## Conventions

**Parts are independent.** Use only what you need: a CLI may take the lock and the credential store and never call `runCli`. Only `cli-spine/zod` and `cli-spine/mcp` need an optional peer (`zod` ^4, `@modelcontextprotocol/sdk` >=1.29.0 <2). The main entry point imports no peer.

**Errors.** Everything cli-spine raises on purpose for a person to see is a `CliError` with a stable `code` (the list is `CORE_ERROR_CODES`). Programming mistakes are different: a bad option value is a `RangeError` or `TypeError`, a bad command definition is a `CommandDefinitionError`. These are not mapped to exit codes; fix the code instead.

**Use `isCliError`, not `instanceof`.** The package ships as ESM and as CommonJS. If both copies end up in one process (a CommonJS plugin loaded by an ESM program, say), each has its own `CliError` class, and `error instanceof CliError` is false for errors from the other copy. `isCliError(error)` checks a brand shared through `Symbol.for`, so it works across copies. The lock's per-process state is shared the same way, so a lock taken through one copy is seen by the other.

**Optional options never take an explicit `undefined`.** An optional property is typed without `| undefined`, so if your project enables `exactOptionalPropertyTypes`, `{ timeoutMs: undefined }` does not compile. At run time an `undefined` value counts as not given. Leave the key out. To pass a value that may be missing, spread it:

```ts
const timeoutMs: number | undefined = Number(process.env['TIMEOUT_MS']) || undefined;
export const options = { ...(timeoutMs === undefined ? {} : { timeoutMs }) };
```

Callback parameters are different: `saveClientId(undefined)` is a normal call that means "forget the client".

**Node.js 22 or later.**

**Time options are milliseconds** and must be finite numbers. A bad value or a bad combination raises `RangeError` on the call that sees it.

## `cli-spine`

The main entry point holds the small pieces every tool needs. None of them touches the network.

| Area      | Exports                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------- |
| Errors    | `CliError`, `isCliError`, `usageError`, `CORE_ERROR_CODES`, `createErrorMap`, `resolveError`, `redact`, `redactText`  |
| Messages  | `createMessages`, `createTranslator`, `format`, types `Locale`, `Messages`, `MessageKey`, `Translator`                |
| Namespace | `defineNamespace`                                                                                                     |
| Files     | `writePrivateFile`, `readJsonFile`, `isLooserThanPrivate`                                                             |
| Output    | `renderTable`, `displayWidth`, `sanitizeCell`, `sanitizeText`, `formatDecimal`, `createOutput`, `DEFAULT_OUTPUT_SPEC` |
| Retry     | `withRetry`, `DEFAULT_RETRY_POLICY`, `defaultRetryOn`, `isNetworkFailure`, `parseRetryAfter`                          |

### Errors and exit codes

```ts sketch
new CliError(code: string, message: string, options?: { details?; cause?; exitCode? })
```

`code` is for programs, `message` for people. `usageError(message, details?)` makes a `USAGE` error. `details` is a plain object that goes into the JSON error envelope. `exitCode`, when given, beats the error map for this one error.

`createErrorMap(base, overrides?)` builds the table that turns a code into an exit code. `base` is `'standard'` or `'minimal'`; the exact tables are in the [README](../README.md#errors-and-exit-codes). Anything not in the table exits 1. An override entry is `{ exitCode, publicCode? }`: `publicCode` is the code shown to the outside when it must differ from the internal one, and several internal codes may share one public code.

`resolveError(error, map)` turns anything thrown into `{ code, message, exitCode, details }`. The exit code comes from `error.exitCode`, then the map, then 1. A thrown value that is not a `CliError` gets the code `ERROR` (which the map may override too). The message and the details are redacted first.

`redact(value)` returns a copy that is safe to print: values under secret-looking keys (`token`, `secret`, `password`, `authorization`, `cookie`, `verifier`, `credential`, `api-key`, `private-key`, …) become `[redacted]`; strings lose bearer/basic credentials, URL user info and secret query parameters; nesting is cut at eight levels and cycles are named. `redactText(text)` does the string part alone.

### Messages

Every user-facing string comes from a table. `createMessages('en' | 'zh-TW', overrides?)` returns it; `overrides` is a partial table; an entry left `undefined` (possible without `exactOptionalPropertyTypes`) keeps the built-in text. `createTranslator(cliName, messages)` binds the table to your command name, so `{cli}` in a template is always filled. Components that show text take a `translator` option and default to English with the name `cli`.

### Namespace

`defineNamespace({ name, envPrefix, dirName?, clientName?, displayName? })` names one CLI. `name` must match `^[a-z][a-z0-9-]*$`, `envPrefix` must match `^[A-Z][A-Z0-9_]*$`, and `dirName` must be a single folder name. A violation throws `TypeError`. `dirName`, `clientName` and `displayName` default to `name`.

`namespace.paths(processEnv)` returns `{ configDir, cacheDir, stateDir }`. Each is, in order of preference:

| Folder      | Environment variable  | Then                                                    |
| ----------- | --------------------- | ------------------------------------------------------- |
| `configDir` | `<PREFIX>_CONFIG_DIR` | `$XDG_CONFIG_HOME/<dirName>`, `~/.config/<dirName>`     |
| `cacheDir`  | `<PREFIX>_CACHE_DIR`  | `$XDG_CACHE_HOME/<dirName>`, `~/.cache/<dirName>`       |
| `stateDir`  | `<PREFIX>_STATE_DIR`  | `$XDG_STATE_HOME/<dirName>`, `~/.local/state/<dirName>` |

A blank variable counts as unset. `namespace.env('DEBUG', processEnv)` reads `<PREFIX>_DEBUG`; with `<PREFIX>_DEBUG=1`, `runCli` prints the redacted stack of an unexpected (non-`CliError`) exception to stderr.

### Private files

`writePrivateFile(path, data, { enforceDirMode? })` replaces a file atomically: it writes a temporary file created with mode 0600, fsyncs it and renames it over the target, so a reader sees the old file or the new one, never half of it. New folders are 0700; `enforceDirMode: true` (default `false`) also chmods an existing parent folder. On any failure the temporary file is removed and the target is untouched.

`readJsonFile(path, { onCorrupt, code, message })` returns the parsed value, or `undefined` when the file does not exist. Only a missing file counts as absent: other read errors (permissions, a folder in the way) throw `CliError(code, message)` with `details.location`. A file that does not parse throws the same error when `onCorrupt` is `'throw'` and counts as absent when it is `'empty'`. The `code` is yours; cli-spine imposes none.

`isLooserThanPrivate(path)` is true when a folder lets anyone but its owner in.

### Output

- `renderTable(columns, rows, { gap = 2, rule = '-', empty? })`: aligned plain text. Each column is as wide as its widest cell; CJK and emoji count as two columns. `rule: null` drops the line under the header; `empty` is printed instead of the table when there are no rows. Cells are passed through `sanitizeCell`, which removes terminal escape sequences and control characters, so a value from a server cannot drive your terminal.
- `displayWidth(text)`, `sanitizeCell(text)`, `sanitizeText(text)` (like `sanitizeCell` but keeps line breaks), `formatDecimal('1234567.5')` → `'1,234,567.5'` (no floats involved).
- `createOutput(streams, spec, format, translator)` returns an `Output` with `result`, `note`, `help` and `error`. Results go to stdout; notes, progress and errors go to stderr. `runCli` uses it for you; call it directly when you are not using `runCli`.
- `OutputSpec` has `defaultFormat` (`'table' | 'json'`), `jsonIndent` (`'tty' | 'always' | 'never'`), `helpStream` (`'stdout' | 'stderr'`) and `errorFormat` (`'auto' | 'json' | 'text'`). `DEFAULT_OUTPUT_SPEC` is `table`, `always`, `stdout`, `auto`. With `auto`, an error is one JSON line `{"error":{"code","message","exitCode","details"?}}` when the format is `json`, and `Error [CODE] message` otherwise.

### Retry

`withRetry(fn, policy, { signal?, sleep?, random? })` runs `fn(attempt, signal)` again after a failure, with exponential backoff. A `RetryPolicy` is `{ attempts, baseMs, maxMs, jitter: 'full' | 'none', retryOn }`. `DEFAULT_RETRY_POLICY` is `attempts: 1` (no retry), `baseMs: 200`, `maxMs: 5000`, `jitter: 'full'`, `retryOn: defaultRetryOn`. `defaultRetryOn` retries connection failures (it looks through `cause` and `AggregateError`) and HTTP 408, 429, 502, 503 and 504, honouring `Retry-After` (capped at `maxMs`); report an HTTP status by throwing an object with `status` (and `retryAfter`). Invalid `attempts`, `baseMs` or `maxMs` throw `RangeError`.

Use it for idempotent requests of your own. cli-spine never retries token, code or registration requests.

```ts
import {
  CliError,
  createErrorMap,
  defineNamespace,
  DEFAULT_RETRY_POLICY,
  isCliError,
  renderTable,
  resolveError,
  withRetry,
  writePrivateFile,
} from 'cli-spine';

const namespace = defineNamespace({ name: 'acme', envPrefix: 'ACME' });
// $ACME_CONFIG_DIR, else $XDG_CONFIG_HOME/acme, else ~/.config/acme
const { configDir } = namespace.paths(process.env);

export const saveNote = (name: string, text: string): void => writePrivateFile(`${configDir}/${name}`, text);

export const getJson = (url: string): Promise<unknown> =>
  withRetry(
    async (_attempt, signal) => {
      const response = await fetch(url, { signal: signal ?? null });
      if (!response.ok) {
        throw Object.assign(new Error(`HTTP ${response.status}`), {
          status: response.status,
          retryAfter: response.headers.get('retry-after'),
        });
      }
      return response.json() as Promise<unknown>;
    },
    { ...DEFAULT_RETRY_POLICY, attempts: 3 },
  );

export const table = (): string =>
  renderTable(
    [
      { title: 'NAME', value: (row) => row.name },
      { title: 'QTY', value: (row) => String(row.qty), align: 'right' },
    ],
    [
      { name: 'apple', qty: 3 },
      { name: '蘋果', qty: 12 },
    ],
  );

export const exitCodeOf = (error: unknown): number => {
  if (isCliError(error)) console.error(`code: ${error.code}`);
  return resolveError(error, createErrorMap('standard', { OUT_OF_STOCK: { exitCode: 3 } })).exitCode;
};

export const outOfStock = (): CliError => new CliError('OUT_OF_STOCK', 'No stock left', { details: { sku: 'a1' } });
```

**Errors raised:** `TypeError` from `defineNamespace`; `RangeError` from `withRetry`; from `readJsonFile`, the code you gave it. File-system errors from `writePrivateFile` and `readTextFile` (for example `EACCES`) are passed on as they are.

**Notes**

- Always test errors with `isCliError`, never `instanceof` (see [Conventions](#conventions)).
- `writePrivateFile` is synchronous and atomic against readers, but it is not a lock: two writers racing replace each other. Put a read-modify-write under [`cli-spine/lock`](#cli-spinelock) or use the stores.
- Redaction is a safety net, not a licence to put secrets in messages. It works on key names and on common secret shapes inside strings.

## `cli-spine/lock`

A cross-process lock for read-modify-write of files. The lock is a directory; its owner writes `owner.json` (pid, a random token, host, creation time) inside it. Use it whenever two processes of your CLI (two terminals, an editor plugin and a shell) may change the same file. The stores in `credentials` and `config` already do; use this entry point for your own files.

| Export                             | What                                                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `withDirLock(ref, work, options?)` | Wait for the lock, run `work`, release. Resolves to `work`'s result.                                                    |
| `holdsLock(dir)`                   | Whether the current async flow holds `dir` now.                                                                         |
| `isLockStillOwned(dir)`            | Held, and the lock on disk is still this holder's (nobody took it over). Check it before a write that must not be lost. |
| `LockRef`                          | `{ dir, mode }`. Usually made by `storage.lock(key)`.                                                                   |
| `LockMode`                         | `'staged'` (default) or `'mkdir'`.                                                                                      |
| `LockOptions`                      | The table below.                                                                                                        |

Lower-level helpers are exported too (`resolveLockOptions`, `readLockOwner`, `reclaimStaleLock`, `normalizeLockRef`, `DEFAULT_STALE_MS`, `LOCK_OWNER_FILE`, `LEGACY_PID_FILE`, `LOCK_DISTURBED_FILE`). Most tools never need them. `LockOptions.hooks` is `@internal` and outside the version promise.

### Options

| Option        | Default            | Meaning and limits                                                                                                        |
| ------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `staleMs`     | `60000`            | A lock whose folder was not touched for this long is abandoned. Must be > 0.                                              |
| `waitMs`      | `staleMs + 15000`  | How long to wait for the lock before `LOCK_TIMEOUT`. Must be greater than `staleMs`, so a waiter outlives a stale holder. |
| `pollMs`      | `50`               | Pause between attempts. Zero or more.                                                                                     |
| `heartbeatMs` | `floor(staleMs/4)` | How often the holder touches the lock. Must be > 0 and below `staleMs / 2`.                                               |
| `maxHoldMs`   | `5 × staleMs`      | The heartbeat stops after this long, so a stuck holder is eventually taken over.                                          |
| `allowNested` | `false`            | Allow taking this lock while the same flow holds a different one.                                                         |
| `translator`  | English            | Messages for the errors below.                                                                                            |

### How it behaves

- **Mutual exclusion.** In `staged` mode the lock is built aside with its owner file already in it and renamed into place; a rename onto a non-empty folder fails, so a lock is never empty and nobody can replace it.
- **Crash safety.** A lock is taken over when its owner process on this host no longer exists, or when its folder is older than `staleMs`. A live holder keeps it fresh with a heartbeat, so a long `work` is not taken over (up to `maxHoldMs`). An owner recorded on another host is judged by age only.
- **Reentrant.** Inside `work`, the same async flow may take the same lock again and the inner call runs at once. This holds only while the lock is really held: a promise left running after release enters the lock afresh.
- **No nesting by accident.** Taking a second, different lock from inside `work` raises `LOCK_NESTED`, which catches lock-order mistakes. Set `allowNested: true` when you do mean it, and keep one fixed order.
- **Lost lock.** If the lock was taken over while `work` ran, `withDirLock` throws `LOCK_LOST` after `work` finished and its result is discarded. If `work` itself throws, that error wins.

```ts
// examples/lock.ts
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
```

**Errors raised:** `LOCK_TIMEOUT` (`details.location`), `LOCK_LOST`, `LOCK_NESTED` (`details.location`, `details.held`); `RangeError` for invalid options.

**Notes**

- **Every process that uses one lock must use the same mode.** A `staged` rename can replace a `mkdir`-mode folder that was just created and is not yet filled in, so mixing modes breaks mutual exclusion. The mode travels in the `LockRef`, and `createFileStorage({ lockMode })` sets it for a storage. Use `'mkdir'` only to exclude older programs that lock the same path with a bare `mkdir` and a `pid` file. Switching an existing lock from one mode to the other needs a new lock folder name for everyone at once.
- **Every process that uses one lock must use the same `staleMs`.** A waiter judges age by its own `staleMs`, while the holder refreshes the lock every `heartbeatMs` of its own. A waiter with a shorter `staleMs` than a holder's heartbeat interval takes over a lock that is still alive. Change `staleMs` in every program that shares the lock at the same time, like the mode.
- The heartbeat is a timer. A `work` that blocks the thread (a long synchronous loop) stops it and can be judged stale after `staleMs`; keep `work` asynchronous.
- A process that is paused longer than `staleMs` (suspended, laptop asleep) can be judged stale while alive. Its next write is guarded by `isLockStillOwned`, and `withDirLock` reports `LOCK_LOST` when it finishes.
- **Known residual limit.** A directory rename cannot do an atomic "compare, then swap". A program that does not use the reclaim guard (an older program), or a reclaimer paused longer than the guard's timeout, can still move someone else's lock aside for the span of one system call. cli-spine marks a lock moved this way with a `disturbed` file and puts it back, and the holder then treats it as lost (`LOCK_LOST`, no more writes). Closing the window completely needs `flock` or `fcntl`, which means a native dependency; that is not used. See [`design.md` §6](design.md) (in Traditional Chinese).
- The lock is advisory: it only excludes programs that take it.
- `holdsLock` and `isLockStillOwned` create nothing on disk.

## `cli-spine/storage`

Where private documents (credentials, settings, caches) live, kept apart from locking so another backend (a system keychain, say) can replace the files later while the lock stays a file lock.

```ts sketch
interface StorageBackend {
  readonly kind: string;
  read(key: string): Promise<string | null>; // null when absent
  write(key: string, value: string): Promise<void>; // atomic
  remove(key: string): Promise<void>;
  lock(key: string): LockRef; // guards read-modify-write of `key`
  describe(key: string): string; // where it lives, for messages
}
```

`createFileStorage(dir, options?)` is the file implementation: each key is a file in `dir`, written atomically with mode 0600 in a 0700 folder; the lock for a key is a folder next to it.

| Option           | Default                      | Meaning                                                         |
| ---------------- | ---------------------------- | --------------------------------------------------------------- |
| `fileName`       | `` (key) => `${key}.json` `` | File name for a key.                                            |
| `lockName`       | `` (key) => `${key}.lock` `` | Lock folder name for a key.                                     |
| `lockMode`       | `'staged'`                   | `'mkdir'` to stay exclusive with older `mkdir` + `pid` lockers. |
| `enforceDirMode` | `false`                      | chmod an existing `dir` to 0700 on every write.                 |

```ts
import { createFileStorage } from 'cli-spine/storage';

const storage = createFileStorage('/tmp/demo-state', {
  fileName: (key) => `${key}.data`,
  lockName: (key) => `${key}.v2.lock`,
  enforceDirMode: true,
});

export const touch = async (): Promise<void> => {
  await storage.write('session', '{}'); // /tmp/demo-state/session.data, mode 0600
  console.log(storage.describe('session'), storage.lock('session'));
};
```

**Errors raised:** `TypeError` for an invalid key. A key is one file name: it must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` and must not contain `..`. File-system errors other than "not found" on `read` (and any on `write` or `remove`) propagate as they are.

**Notes**

- The `lockMode` rule of [`cli-spine/lock`](#cli-spinelock) applies: all users of one lock use one mode.
- `read` and `write` are not locked by themselves. Take `storage.lock(key)` with `withDirLock` for a read-modify-write, or use `CredentialStore` / `ConfigStore`, which do it for you.
- A custom backend must make `write` atomic and must still return a file `LockRef` from `lock`.

## `cli-spine/credentials`

A store for credentials per profile in one private document, and `freshCredential`, which keeps a token fresh without two processes ever sending the same refresh token. Use it for any CLI that keeps a login.

### `CredentialStore<C>`

```ts sketch
new CredentialStore<C>({ storage, codec, key?, lock?, translator? })
```

| Option       | Default         | Meaning                                                  |
| ------------ | --------------- | -------------------------------------------------------- |
| `storage`    | required        | A [`StorageBackend`](#cli-spinestorage).                 |
| `codec`      | required        | How the document is laid out (below).                    |
| `key`        | `'credentials'` | Storage key of the document.                             |
| `lock`       | lock defaults   | [`LockOptions`](#options); validated by the constructor. |
| `translator` | English         | Messages.                                                |

Methods: `read(profile)` (the credential or `null`), `readAll()`, `save(profile, credential)`, `remove(profile)`, `transact(work)` and `assertReadable()`. `location` says where the document is.

`transact(async (tx) => …)` reads the document once under the lock, lets `work` call `tx.read`, `tx.readAll`, `tx.save` and `tx.remove` (synchronous, in memory), and writes once at the end, only if something changed and `work` did not throw. Keep network calls out of `work`. `save` and `remove` are one-step transactions. `assertReadable()` throws `CREDENTIALS_CORRUPT` now, so you can check the file before spending something that can be used only once, such as an authorization code.

**Layouts.** `flatCodec(isCredential)` stores `{ "<profile>": credential, … }`. `wrappedCodec(wrapperKey, isCredential)` stores `{ "<wrapperKey>": { "<profile>": credential }, …other fields }` and keeps the other top-level fields when it writes. A file that exists but has no `wrapperKey` is `CREDENTIALS_CORRUPT` (it may be another layout); write the key with an empty object when you create a shared file. A custom `CredentialCodec<C>` has `decode(raw)` (throw when the shape is wrong) and `encode(entries, previousRaw, removed?)`. An entry that does not pass `isCredential` (written by an older version with a field missing) reads as absent and is written back untouched, so one odd profile never locks the others out and is never dropped silently.

```ts
import { CredentialStore, flatCodec } from 'cli-spine/credentials';
import { createFileStorage } from 'cli-spine/storage';

interface Token {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
}

const isToken = (value: unknown): value is Token =>
  typeof value === 'object' && value !== null && typeof (value as Token).accessToken === 'string';

const store = new CredentialStore<Token>({
  storage: createFileStorage('/tmp/demo-credentials'),
  codec: flatCodec(isToken),
  lock: { staleMs: 30_000 },
});

/** Rename a profile in one step: nobody sees both names or neither. */
export const renameProfile = (from: string, to: string): Promise<void> =>
  store.transact(async (tx) => {
    const token = tx.read(from);
    if (token === null) return;
    tx.save(to, token);
    tx.remove(from);
  });
```

### `freshCredential(store, profile, spec, options?)`

Returns the profile's credential, refreshed when it is about to expire or the server rejected it.

`spec` is a `RefreshSpec<C>`:

| Field                    | Default    | Meaning                                                                                                                                                         |
| ------------------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `needsRefresh(c, nowMs)` | —          | Whether `c` should be refreshed.                                                                                                                                |
| `sameGrant(a, b)`        | —          | Whether `a` and `b` are the same grant (same access and refresh token), so a server that does not rotate refresh tokens still counts a new access token as new. |
| `refresh(c, signal)`     | —          | Ask the server for a new credential. `signal` aborts at `timeoutMs`; honour it.                                                                                 |
| `isDeadGrant(error)`     | —          | The refresh was refused for good (revoked or expired grant).                                                                                                    |
| `onDeadGrant`            | `'remove'` | `'remove'` deletes the stored credential on a dead grant; `'keep'` leaves it.                                                                                   |
| `timeoutMs`              | `30000`    | How long to wait for `refresh`. Must be > 0 and below `staleMs − lockMarginOf(staleMs)` of the store's lock (55 s with the defaults), else `RangeError`.        |
| `endpointOf(c)`          | —          | Where the refresh goes, for messages.                                                                                                                           |

`options` is `{ now?: () => number, rejected?: C }`. `now` defaults to `Date.now`. Pass `rejected` (the credential the API just refused with HTTP 401) to force a refresh unless another process has already replaced it.

```ts
// examples/basic.ts
const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });
const storage = createFileStorage(namespace.paths(process.env).configDir);
const isToken = (value: unknown): value is Token =>
  typeof value === 'object' && value !== null && typeof (value as Token).accessToken === 'string';
const credentials = new CredentialStore<Token>({ storage, codec: flatCodec(isToken) });

const tokenFor = (profile: string): Promise<Token> =>
  freshCredential(credentials, profile, {
    needsRefresh: (token, now) => token.expiresAt - now < 60_000,
    // Both tokens: a server that does not rotate refresh tokens still issues a new access token.
    sameGrant: (a, b) => a.refreshToken === b.refreshToken && a.accessToken === b.accessToken,
    refresh: async (token, signal) => {
      const response = await fetch('https://auth.example.com/token', {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refreshToken }),
        signal,
      });
      const body = (await response.json().catch(() => ({}))) as {
        access_token?: unknown;
        refresh_token?: unknown;
        expires_in?: unknown;
        error?: unknown;
      };
      if (!response.ok) {
        // The details let isDeadGrant tell a revoked grant from a passing failure.
        throw new CliError('REFRESH_FAILED', `refresh failed: HTTP ${response.status}`, {
          details: { status: response.status, oauthError: body.error },
        });
      }
      if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') {
        throw new CliError('REFRESH_FAILED', 'refresh failed: unexpected response');
      }
      return {
        accessToken: body.access_token,
        refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : token.refreshToken,
        expiresAt: Date.now() + body.expires_in * 1000,
      };
    },
    isDeadGrant: (error) => isCliError(error) && error.details['oauthError'] === 'invalid_grant',
  });
```

**The guarantee.**

- Nothing is refreshed while the token is valid: `freshCredential` reads the document without taking the lock, and returns.
- When a refresh is needed it takes the store's lock, **reads again**, and refreshes only if no other process already did. Eight processes asking at once cause one request.
- The answer reaches the caller **after** the new credential is saved and the lock released, so the file on disk is already the new one; a failed write or a lost lock is reported instead of returning a token that was never saved.
- If the request outlives `timeoutMs`, the caller gets `REFRESH_FAILED` at once, but **the lock stays held in the background** until the request settles (or until shortly before the lock would be judged stale, `staleMs − lockMarginOf(staleMs)`). No other process can send the same, possibly already rotated, refresh token in the meantime. A late success is still saved, because the server has rotated the token by then, but only while the lock is still owned.
- A dead grant removes the credential (unless `onDeadGrant: 'keep'`) and raises `NOT_LOGGED_IN`. Any other failure leaves the document as it was.

**Errors raised:** `NOT_LOGGED_IN` (no credential, signed out meanwhile, or a dead grant), `REFRESH_FAILED` (timeout; any other error your `refresh` throws is passed on unchanged), `CREDENTIALS_CORRUPT`, `LOCK_TIMEOUT`, `LOCK_LOST`, `LOCK_NESTED` (`transact` was called while the same flow already holds the lock, because the outer write would undo the inner one); `RangeError` for a bad `timeoutMs` or lock option. Reads of a damaged document are an error, never an empty store, so the next save cannot drop the other profiles.

**Notes**

- **Known limit of rotation.** After a timeout the server may still have processed the request and rotated the token. The next call then sends the old token, the server refuses it as a dead grant, and the person has to log in again. The same happens if the process is killed after the server answered and before the file was written. No client can prevent this.
- Your `refresh` must finish inside the hold limit and should stop when `signal` aborts. A request that ignores the signal and runs past the limit is abandoned and its result is not saved.
- `timeoutMs` is checked on every call, against the store's `lock.staleMs`. If you raise the timeout, raise `staleMs` with it, in every program that shares the file (see the lock notes).
- `sameGrant` and `needsRefresh` are called with credentials from disk; keep them pure.
- `DEFAULT_REFRESH_TIMEOUT_MS` (30 000) and `lockMarginOf(staleMs)` (`min(5000, staleMs / 4)`) are exported, to compute a valid `timeoutMs` for a custom `staleMs`.

## `cli-spine/config`

Non-secret settings in one private document, changed by read-modify-write under a lock. Use it for preferences, not for tokens.

```ts sketch
new ConfigStore<T>({ storage, validate, defaults, key?, onCorrupt?, lock?, translator? })
```

| Option       | Default       | Meaning                                                                          |
| ------------ | ------------- | -------------------------------------------------------------------------------- |
| `storage`    | required      | A [`StorageBackend`](#cli-spinestorage).                                         |
| `validate`   | required      | Turns the parsed JSON into `T`; throw when it is not shaped as `T`.              |
| `defaults`   | required      | Returned when there is no file.                                                  |
| `key`        | `'config'`    | Storage key.                                                                     |
| `onCorrupt`  | `'throw'`     | `'throw'`: a broken file is `CONFIG_CORRUPT`. `'empty'`: use `defaults` instead. |
| `lock`       | lock defaults | [`LockOptions`](#options).                                                       |
| `translator` | English       | Messages.                                                                        |

`read()` returns the settings (a copy of `defaults` when there is no file). `update(change)` runs `change(current)` under the lock, saves the result as indented JSON and returns it. `location` says where the file is.

```ts
// examples/config-store.ts
// Non-secret settings in one private file, changed under a lock.
import { defineNamespace } from 'cli-spine';
import { ConfigStore } from 'cli-spine/config';
import { createFileStorage } from 'cli-spine/storage';

interface Settings {
  readonly theme: 'light' | 'dark';
  readonly pageSize: number;
}

const DEFAULTS: Settings = { theme: 'light', pageSize: 20 };

const isSettings = (raw: unknown): Settings => {
  if (typeof raw !== 'object' || raw === null) throw new TypeError('settings is not an object');
  const { theme, pageSize } = raw as Record<string, unknown>;
  if ((theme !== 'light' && theme !== 'dark') || typeof pageSize !== 'number') {
    throw new TypeError('settings has the wrong shape');
  }
  return { theme, pageSize };
};

const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });

export const settings = new ConfigStore<Settings>({
  storage: createFileStorage(namespace.paths(process.env).configDir),
  validate: isSettings,
  defaults: DEFAULTS,
  onCorrupt: 'throw', // the default: a broken file is CONFIG_CORRUPT
});

export const useDarkTheme = (): Promise<Settings> => settings.update((current) => ({ ...current, theme: 'dark' }));
```

**Errors raised:** `CONFIG_CORRUPT` (`details.location`), `LOCK_TIMEOUT`, `LOCK_LOST`, `LOCK_NESTED` (calling `update` from inside a lock the same flow already holds); `RangeError` for invalid lock options, thrown by the constructor.

**Notes**

- Write `change` as a plain function of the current value: it runs while the lock is held.
- `read()` returns a copy of `defaults` when there is no file (`structuredClone`, so `defaults` must not hold functions).
- `onCorrupt: 'empty'` also swallows an exception from your `validate`, and the next `update` overwrites the broken file with settings built from the defaults.
- A file-system error other than "not found" (permissions, say) is not turned into `CONFIG_CORRUPT`; it propagates as it is.

## `cli-spine/command`

Define a command once and run it from the shell or serve it over [MCP](#cli-spinemcp). `runCli` does the routing, `--help`, argument parsing, validation, the confirmation prompt for destructive commands, output and the exit code.

### Defining commands

`defineCommand<Ctx>(spec)` fills in defaults and checks the definition. A mistake throws `CommandDefinitionError` (while loading, so it fails during development).

| Field           | Default / rule                                                                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`          | Required. Words of letters, digits, `-` or `_` (`['note', 'delete']`).                                                                                                |
| `aliases`       | Other paths for the same command.                                                                                                                                     |
| `summary`       | Required. The short text: one line in the command lists, and the start of the MCP description.                                                                        |
| `description`   | The full text of the command's own help page (the summary when absent); MCP shows it after the summary.                                                               |
| `examples`      | Lines (`string` or `{ command, description? }`) shown under "Examples" on the command's help page. Write them as typed, including the CLI name.                       |
| `args`          | Required. An `ArgSpec`: `fromJsonSchema(schema)` or [`fromZod(schema)`](#cli-spinezod), or your own.                                                                  |
| `positionals`   | `[]`. Field keys bound to bare words in order. A trailing `string[]` field takes the rest.                                                                            |
| `parseInput`    | Replaces the default flag parser (to read stdin or `--input`, say). It receives the tokens left after the global flags.                                               |
| `annotations`   | `readOnly`, `destructive`, `idempotent`, `openWorld`, each `false`; `destructive` defaults to `true` when `confirm` is `'destructive'`. Sent to MCP clients as hints. |
| `confirm`       | `'none'`. `'destructive'` asks before running (see below).                                                                                                            |
| `preview`       | `(input, ctx) => Promise<string>`: text shown above the confirmation question.                                                                                        |
| `mcp`           | Required. `true` to expose the command as an MCP tool.                                                                                                                |
| `auth`          | Metadata only. The core never checks credentials; do that in `createContext` or `execute`.                                                                            |
| `hidden`        | Leave out of help listings.                                                                                                                                           |
| `shadowGlobals` | Names of global flags this command redefines as its own fields.                                                                                                       |
| `meta`          | Anything you want to carry along.                                                                                                                                     |
| `execute`       | `(input, ctx) => Promise<CommandOutcome>`.                                                                                                                            |

`execute` returns `{ data, text?, summary?, notes?, exitCode? }`. `data` is the result (JSON), `text` replaces it when the output format is `table`, `notes` go to stderr, `summary` is the one-line text for MCP clients, and a non-zero `exitCode` is still a result, not an error (a confirmation handshake, say). `silent: true` prints no result to stdout (the `notes` still go to stderr and the exit code still applies); over MCP the data is left out, and the `summary` and `notes` are the whole content (empty when there are none, no `structuredContent`).

`fromJsonSchema(schema, { shorts? })` makes an `ArgSpec` from an object JSON Schema: required keys, types and enums are checked, defaults are filled in, `null` counts as absent, and unknown keys pass through. Field types are `string`, `number`, `integer`, `boolean`, `string[]` and `json` (any other shape is read as JSON text). The flag for a key is its kebab-case (`dryRun` → `--dry-run`). `shorts` maps a key to a one-letter flag.

```ts
// examples/basic.ts
interface Ctx {
  readonly profile: string;
}

const hello = defineCommand<Ctx>({
  path: ['hello'],
  summary: 'Say hello',
  args: fromJsonSchema({
    type: 'object',
    properties: { name: { type: 'string', description: 'Who to greet' } },
    required: ['name'],
  }),
  positionals: ['name'],
  mcp: true,
  execute: async (input, ctx) => {
    const token = await tokenFor(ctx.profile);
    return { data: { greeting: `hello ${String(input['name'])}`, tokenLength: token.accessToken.length } };
  },
});
```

### Sources

A source supplies command definitions and must work offline: it never fetches.

- `localSource(commands, id = 'local')`: commands compiled into the tool.
- `cachedListSource({ id, storage, cacheKey, decodeItem, decodeMeta, isValid, fallback, toCommands, now? })`: commands built from a list your own `sync` command saved earlier with `source.save(cacheKey, items, meta)`. A missing, unreadable, outdated or invalid cache is a cache miss and the built-in `fallback` list is used; it is never an error. The cache file format is outside the version promise.
- `composeSources(sources, { onConflict: 'first-wins' | 'error' })`: several sources as one.

When two commands share a path (or an alias path): among local commands it is a programming error and throws `CommandDefinitionError`; a remote (cached) command that clashes or breaks a rule is skipped with a warning (`onSourceWarning`); a local command replaces a remote one, with a warning. `composeSources` counts as remote as soon as one of its sources is remote, so clashes inside it are then skipped with a warning rather than thrown.

```ts
// examples/remote-commands.ts
/** Only the tool's own `sync` command writes the cache, with `catalogue.save(...)`. */
export const catalogue = cachedListSource<undefined, Item, Meta, undefined>({
  id: 'catalogue',
  storage,
  cacheKey: () => 'catalogue',
  decodeItem: isItem,
  decodeMeta: (raw) =>
    typeof raw === 'object' && raw !== null && typeof (raw as Meta).server === 'string'
      ? { server: (raw as Meta).server }
      : null,
  isValid: (cache) => cache.meta.server === 'https://api.example.com',
  fallback: () => ({
    items: [{ name: 'ping', summary: 'Check the server' }],
    meta: { server: 'https://api.example.com' },
  }),
  toCommands: (snapshot) => snapshot.items.map(toCommand),
});
```

### `runCli(argv, options)`

Resolves to the exit code. It does not call `process.exit`.

| Option            | Default             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `namespace`       | required            | From `defineNamespace`.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `version`         | required            | Printed by `--version`.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `sources`         | required            | One source or an array.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `globalFlags`     | none                | Your own global flags: `{ name, short?, type: 'string' \| 'boolean', description, env?, defaultValue?, choices? }` (`defaultValue` and `choices` only appear in help). `env` is the full name of an environment variable that supplies the value when the flag is absent (blank counts as unset; a boolean accepts `1`, `true`, `yes`, `on`). The flag wins.                                                                        |
| `loadContext`     | none                | `(globals) => Env`. A light context for loading sources; must not read credentials.                                                                                                                                                                                                                                                                                                                                                 |
| `createContext`   | required            | `(globals, input, command) => Ctx`. The context passed to `execute`. Global flag keys are camelCase (`--api-url` → `apiUrl`).                                                                                                                                                                                                                                                                                                       |
| `io`              | required            | `{ stdout, stderr, confirm?, readStdin? }`. `confirm(question)` asks yes/no; leave it out when nobody can be asked.                                                                                                                                                                                                                                                                                                                 |
| `output`          | required            | An `OutputSpec`, or `(globals) => OutputSpec` so a flag such as `--pretty` can change it.                                                                                                                                                                                                                                                                                                                                           |
| `errorMap`        | required            | From `createErrorMap`.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `messages`        | required            | From `createMessages`.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `processEnv`      | `process.env`       | Environment to read.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `middleware`      | none                | `(call, next) => Promise<CommandOutcome>`. `call` is `{ command, input, ctx, channel: 'cli' \| 'mcp' }`. Call `next(newInput?)`; it may fill in fields or answer without calling `next`.                                                                                                                                                                                                                                            |
| `help`            | none                | `{ header?, commandLines?, footer?, width? }`; see [Help](#help).                                                                                                                                                                                                                                                                                                                                                                   |
| `groups`          | none                | `CommandGroup[]` from `defineGroup`; see [Help](#help).                                                                                                                                                                                                                                                                                                                                                                             |
| `notifier`        | none                | An update reminder source (`createUpdateNotifier` from [`cli-spine/update`](#cli-spineupdate)). After a command ran, even when it failed, a pending reminder is written to stderr, never stdout. Nothing it does can change the exit code. Help, version and unknown commands do not trigger it.                                                                                                                                    |
| `versionOutput`   | `'text'`            | `'json'` prints `{"name","version"}`; a function `({ name, version }) => string` prints exactly what it returns (a newline is added when missing).                                                                                                                                                                                                                                                                                  |
| `outputModes`     | none                | Extra names for `--output` / `--format`: `{ human: 'table', auto: ({ stdoutIsTTY }) => stdoutIsTTY ? 'table' : 'json' }`. Each maps to `'table'`, `'json'` or a function that picks one. Commands and `createContext` see the mapped format in `globals.output`. `table` and `json` cannot be redefined (`CommandDefinitionError`). The bad-value error lists every accepted name; the built-in help line still says `table, json`. |
| `renderError`     | none                | `(error: ResolvedError, format) => string \| null`. Replaces the error text on stderr, in table and json formats; `null` keeps the default. The exit code is unchanged.                                                                                                                                                                                                                                                             |
| `reservedWords`   | none                | First path words handed straight to `fallback`; commands may not start with them.                                                                                                                                                                                                                                                                                                                                                   |
| `fallback`        | none                | `(rawArgv) => Promise<number \| null>`. Gets the raw argv for a reserved word or when no command matches; return `null` to let the core report it. Called at most once per run.                                                                                                                                                                                                                                                     |
| `suggest`         | `true`              | Suggest close command names for an unknown one.                                                                                                                                                                                                                                                                                                                                                                                     |
| `onSourceWarning` | line on `io.stderr` | Told when a remote command is skipped or replaced.                                                                                                                                                                                                                                                                                                                                                                                  |

**Flags.** Built in: `--output`/`-o <table|json>` (`--format` is always a synonym), `--help`/`-h`, `--version`/`-v`, and `--yes` (only for destructive commands). Your `globalFlags` may not reuse these names or each other. A command's own flag that clashes with an active global flag is a definition error unless the command lists the global in `shadowGlobals`. Command flags are `--flag value`, `--flag=value`, `-s value`, booleans as `--flag`, `--no-flag` or `--flag=false`, repeated `--flag` for `string[]`, and everything after `--` as positional words. `<command> --help` prints help without checking the rest of the line, so `--help` can be added to a half-typed command. `help [command]` checks the line strictly: extra words or flags are `USAGE`.

**Help.** Three levels, in the style of `cf`: the root lists the top-level words (a group or a single command), sorted, one line each; `<group> --help` lists the group's commands with their positionals; `<command> --help` shows the usage line, the description, your `commandLines`, the arguments and options, the global options and the examples. Options sit in aligned columns with notes at the right edge (column 100 on a wide terminal, further right only when a row needs it): `[string]`, `[number]`, `[integer]`, `[boolean]`, `[array]`, `[json]`, `[required]`, `[default x]` and `[choices a, b]`. Text wraps to the terminal width (80 when the output is not a terminal; CJK characters count two columns).

```
kusa <command> [options]

KusaERP CLI

Commands
  kusa approvals, sign      Approvals: pending, approve, return
  kusa opportunities, opp   Opportunities: list, create, advance, win
  kusa whoami               Signed-in member and companies

Global options
  -o, --output   Output format: table, json             [string] [default table]
  -h, --help     Show help                                             [boolean]
  -v, --version  Show the version                                      [boolean]

Docs: https://example.com/kusa
```

- `defineGroup({ path, summary, description?, aliases? })` describes a group and is passed as `groups`. `summary` is the line in the parent's list, `description` the text on the group's page. A group that is not defined gets the names of its commands as its line and no description. Group `aliases` apply to every command below the group, for help and for running: `aliases: [['opp']]` makes `kusa opp get` work like `kusa opportunities get`. Aliases that differ from a command's path in one word are also listed beside the name.
- `help.header` is the line under the usage line of the root page (default: display name and version). `help.footer` ends every page; the root and group pages default to a hint about `--help`.
- `help.commandLines(command)` returns lines printed under the description on a command's page: aliases, risk, MCP availability. When it is given, it replaces the built-in `Aliases:` line.
- `--yes` is listed only on the pages of destructive commands.

**Order of work** (the same for the shell and for MCP): the command parser converts types only; then middleware (which may supply required fields); then `args.validate` (required fields, types, enums; failures are `USAGE` with `details.issues`); then, on the shell, the confirmation; then `execute` with the validated value.

**Confirmation.** A command with `confirm: 'destructive'` asks before it runs. `--yes` skips the question. Without `--yes` and without `io.confirm` it fails with `USAGE` (nothing is previewed); if the person declines it fails with `CANCELLED`. MCP calls are not confirmed by the core: the client decides from the `destructiveHint`.

**Output.** The result goes to stdout: JSON when the format is `json`, else the outcome's `text` (JSON when there is none). Notes and errors go to stderr. A command that returns a non-zero `exitCode` has its output printed and that code returned.

```ts
// examples/basic.ts
export const main = (argv: readonly string[]): Promise<number> =>
  runCli<Ctx>(argv, {
    namespace,
    version: '1.0.0',
    sources: localSource([hello]),
    globalFlags: [{ name: 'profile', type: 'string', description: 'Credential profile', env: 'DEMO_PROFILE' }],
    createContext: (globals) => ({ profile: typeof globals['profile'] === 'string' ? globals['profile'] : 'default' }),
    io: { stdout: process.stdout, stderr: process.stderr },
    output: DEFAULT_OUTPUT_SPEC,
    errorMap: createErrorMap('standard'),
    messages: createMessages('en'),
  });
```

**Errors raised** (as the exit code of `runCli`, through `errorMap`): `USAGE` (bad flag, missing value, failed validation, confirmation needed with no way to ask), `UNKNOWN_COMMAND` (`details.command`, `details.didYouMean`), `CANCELLED` (a destructive command declined), anything your commands throw. A thrown value that is not a `CliError` is reported as `ERROR` with exit code 1. A `CommandDefinitionError` (a mistake in how commands or flags are defined) is **thrown out of `runCli`** instead of being formatted, so it fails loudly in development.

**Notes**

- A `CliError` thrown by `args.validate` or by middleware reaches the caller with its `details` untouched.
- `createContext` runs after parsing; do not log in or read credentials in `loadContext`, which also runs for `--help`.
- A command with its own `parseInput` gets its field flags and their values as raw tokens, and unknown flags are then its business.
- The core never opens the network. Put API calls in `execute`.
- The lower-level pieces are exported for tools that do their own dispatch: `parseArgs`, `createRegistry`, `resolveGlobals`, `renderRootHelp`, `renderGroupHelp`, `renderCommandHelp`, `invokeCommand`, `fieldsFromJsonSchema`, `kebab`. Most tools need only `runCli`.
- See also [`examples/zod-command.ts`](../examples/zod-command.ts) for a destructive command, a middleware and an interactive confirmation.

## `cli-spine/zod`

`fromZod(schema, { shorts? })` makes an `ArgSpec` from a zod object, so one schema gives you the flags, the help text, the MCP input schema and the validation. It needs the optional peer `zod` ^4.

- Fields come from the schema's input-side JSON Schema: `.describe()` becomes the help text, `.default()` the default, `.optional()` not required; `z.array(z.string())` becomes a repeatable `string[]` flag, and shapes that do not map to a simple flag become `json` fields read as JSON text.
- `validate` is `safeParse`, so defaults and transforms apply and **`execute` receives the parsed value**. A missing required field is reported as missing; other problems are reported as invalid, with the field path (`a.b`).
- `shorts` maps a key to a one-letter flag, as in `fromJsonSchema`.

```ts
// examples/zod-command.ts
const listSchema = z.object({
  limit: z.number().int().default(20).describe('How many notes to show'),
  tag: z.array(z.string()).optional().describe('Only notes with these tags'),
});

const list = defineCommand<Ctx>({
  path: ['note', 'list'],
  aliases: [['notes']],
  summary: 'List notes',
  args: fromZod(listSchema, { shorts: { limit: 'n' } }),
  annotations: { readOnly: true, idempotent: true },
  mcp: true,
  execute: async (input, ctx) => {
    const { limit } = listSchema.parse(input);
    const rows = [...ctx.notes].slice(0, limit).map(([id, title]) => ({ id, title }));
    return {
      data: rows,
      text: renderTable(
        [
          { title: 'ID', value: (row) => row.id },
          { title: 'TITLE', value: (row) => row.title },
        ],
        rows,
        { empty: 'No notes.' },
      ),
      summary: `${rows.length} notes`,
    };
  },
});

const remove = defineCommand<Ctx>({
  path: ['note', 'delete'],
  summary: 'Delete a note',
  args: fromZod(z.object({ id: z.string().describe('Note id') })),
  positionals: ['id'],
  confirm: 'destructive', // the CLI asks first, or needs --yes; MCP clients see destructiveHint
  preview: async (input, ctx) => `Note "${ctx.notes.get(String(input['id'])) ?? '?'}" will be deleted.`,
  mcp: true,
  execute: async (input, ctx) => ({ data: { deleted: ctx.notes.delete(String(input['id'])) } }),
});
```

**Errors raised:** none of its own. Validation failures become `USAGE` (with `details.issues`) when the command runs through `runCli` or MCP.

**Notes**

- The argument must be a `z.ZodObject`.
- `execute` still gets `Readonly<Record<string, unknown>>`; parse it with the same schema again (as above) to get typed values, or cast.
- Keep schemas in the plain subset (strings, numbers, booleans, string arrays, JSON). An exotic type is exposed to the shell and to MCP as a `json` field.

## `cli-spine/auth`

The browser login for a CLI: a loopback OAuth 2.0 authorization-code flow with PKCE, then saving the credential. Use it with the built-in [`oauth2Provider`](#cli-spineauthoauth2) or with an `AuthProvider` of your own.

| Export                                    | What                                                                                                      |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `runLoopbackLogin(options)`               | The whole login. Resolves to the new credential.                                                          |
| `logout(options)`                         | Remove a profile (and optionally revoke it). Resolves to `{ removed }`.                                   |
| `AuthProvider<C>`                         | What a provider must offer (below).                                                                       |
| `listenLoopback(options)`                 | The one-shot callback server on its own.                                                                  |
| `newPkce()`, `challengeOf(verifier)`      | PKCE verifier and S256 challenge (RFC 7636).                                                              |
| `confirmationCodeOf(challenge)`           | Six upper-case hex characters derived from the challenge, shown by both the CLI and the page.             |
| `openInBrowser(url)`, `browserCommandFor` | Open a URL with `open`, `xdg-open` or `rundll32`, never through a shell. `false` when it could not start. |
| `DEFAULT_LOGIN_TIMEOUT_MS`                | 5 minutes.                                                                                                |

### `runLoopbackLogin(options)`

| Option             | Default            | Meaning                                                                                        |
| ------------------ | ------------------ | ---------------------------------------------------------------------------------------------- |
| `provider`         | required           | An `AuthProvider<C>`.                                                                          |
| `store`            | required           | A [`CredentialStore<C>`](#cli-spinecredentials).                                               |
| `profile`          | required           | Which profile to save.                                                                         |
| `messages`         | required           | A `Translator` (`createTranslator(name, createMessages('en'))`).                               |
| `announce`         | required           | `(text) => void`: where the URL and the confirmation code are shown (usually stderr).          |
| `clientName`       | translator's `cli` | Shown on the page the browser lands on.                                                        |
| `openBrowser`      | `openInBrowser`    | `(url) => Promise<boolean>`. A browser that does not answer in 5 seconds counts as not opened. |
| `timeoutMs`        | `300000`           | How long to wait for the browser. Must be a positive finite number.                            |
| `requestTimeoutMs` | `30000`            | Each of `prepare`, `exchange` and `revoke`. Must be a positive finite number.                  |
| `afterExchange`    | none               | `(credential) => Promise<C>`: runs before saving, for example to look up the account.          |
| `revokePrevious`   | `false`            | Best-effort revoke of the credential this login replaces (needs `provider.revoke`).            |

The steps: check the credential file is readable (an authorization code can be redeemed once, so a damaged file is refused first); `provider.prepare`; listen on `127.0.0.1`; **announce the URL** (and the confirmation code when the provider asks for it), then try to open the browser; wait for the callback; `exchange` the code; `afterExchange`; save under the store's lock; `provider.commit()`; optionally revoke the previous credential. A failure in `afterExchange` leaves the stored credential untouched. `commit` and `revoke` are best effort: their failures are swallowed, and neither runs inside the lock.

If the exchange fails because the registered client is gone (the provider's `isStaleClient` says so and it has `invalidateClient`), the client is forgotten and the **whole flow runs once more**; the authorization code was spent, so the person approves again. A second failure is `OAUTH_STALE_CLIENT`.

`logout({ provider, store, profile, revoke?, requestTimeoutMs? })` removes the profile under the lock and, with `revoke: true` and a provider that has `revoke`, revokes it at the server afterwards, ignoring failure.

### `AuthProvider<C>`

```ts sketch
interface AuthProvider<C> {
  prepare?(signal: AbortSignal): Promise<void>; // discovery, registration
  authorizeUrl(input: { redirectUri; state; pkce; port }): string;
  exchange(input: { code; verifier; redirectUri }, signal: AbortSignal): Promise<C>;
  isStaleClient?(error: unknown): boolean;
  invalidateClient?(): Promise<void>;
  commit?(): Promise<void>; // after the credential is saved
  revoke?(credential: C, signal: AbortSignal): Promise<void>;
  readonly loopbackPorts: 'random' | readonly number[];
  readonly showConfirmationCode?: boolean;
  readonly timeoutHint?: string; // appended to the AUTH_TIMEOUT message
  readonly refresh: RefreshSpec<C>; // for freshCredential
}
```

### `listenLoopback(options)`

Options: `ports` (`'random'`, or a list tried in order), `state` (must not be empty), `messages`, `clientName`, and optional `timeoutMs` (default 5 minutes), `callbackPath` (default `/callback`, must start with `/`), `timeoutHint`. It returns `{ port, redirectUri, result, close() }`; `result` resolves to `{ code }`.

The server binds `127.0.0.1` only and considers only `GET <callbackPath>` with `Host: 127.0.0.1:<port>`. Every callback, including one carrying `error=`, must carry the expected `state`; anything else gets an error page and the wait goes on. The first callback with the right state ends the wait and closes the server.

**Errors raised:** from `result`: `AUTH_DENIED` (the callback carried `error=`; `details.oauthError`), `AUTH_TIMEOUT`, `CANCELLED` (`close()` before an answer). From `listenLoopback`: `LOGIN_PORT_BUSY` (every port taken; `details.ports`), `RangeError` for an empty `state`, bad ports, `timeoutMs` or `callbackPath`. From `runLoopbackLogin`: all of these, `OAUTH_STALE_CLIENT`, `CREDENTIALS_CORRUPT` (before anything is spent), lock errors from the store (`LOCK_TIMEOUT`, `LOCK_LOST`, `LOCK_NESTED`), `RangeError` for bad timeouts, and whatever the provider throws.

See [`examples/oauth-login.ts`](../examples/oauth-login.ts) under the next heading for a complete login, logout and API call.

**Notes**

- Only `127.0.0.1` is used for the redirect, never `localhost`. Register `http://127.0.0.1:<port>/callback` with the server.
- With a fixed port list, two logins at once fail with `LOGIN_PORT_BUSY` when all ports are taken; use `'random'` only when the server accepts any loopback port.
- The URL is announced before the browser is opened, so a headless machine can still copy it.
- The confirmation code lets the person compare the CLI with the authorization page and notice a request somebody else started.
- Error text from the callback (`error`, `error_description`) is sanitized and cut to 200 characters before it is shown.

## `cli-spine/auth/oauth2`

`oauth2Provider(options)` is a ready-made `AuthProvider<OAuth2Credential>` for a server that publishes RFC 8414 authorization-server metadata and RFC 9728 protected-resource metadata, and optionally supports RFC 7591 dynamic client registration. It uses PKCE (S256) and the `resource` parameter (RFC 8707), and registers a public client (`token_endpoint_auth_method: none`).

```ts sketch
interface OAuth2Credential {
  clientId;
  resource;
  tokenEndpoint;
  accessToken;
  refreshToken;
  expiresAt: number; // epoch milliseconds
  scope: string;
}
```

### Options

| Option              | Default        | Meaning                                                                                                                                               |
| ------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`           | required       | The server's issuer URL. https, or http on a loopback host (`127.0.0.1`, `localhost`, `::1`); no user info.                                           |
| `clientName`        | required       | Name used when registering a client.                                                                                                                  |
| `scopes`            | required       | Requested scopes.                                                                                                                                     |
| `ports`             | required       | Fixed loopback ports (1 to 65535, not empty). The client is registered with one redirect URI per port.                                                |
| `loadClientId`      | required       | `() => Promise<string \| undefined>`: the stored client id.                                                                                           |
| `saveClientId`      | required       | `(id: string \| undefined) => Promise<void>`: persist a new client id; `undefined` forgets it.                                                        |
| `forceNewClient`    | `false`        | Register a new client even if one is stored.                                                                                                          |
| `fetch`             | global `fetch` | Your own `fetch`, for proxies and tests.                                                                                                              |
| `refreshMarginMs`   | `60000`        | Refresh this long before expiry. Zero or more.                                                                                                        |
| `deadGrantStatuses` | `[400, 401]`   | HTTP statuses of a refresh that mean the grant is gone. (An OAuth `error` of `invalid_grant`, `invalid_client` or `unauthorized_client` always does.) |
| `onDeadGrant`       | `'remove'`     | Passed to `freshCredential`: delete the stored credential on a dead grant, or `'keep'` it.                                                            |
| `refreshTimeoutMs`  | `30000`        | Passed to `freshCredential` as the refresh timeout.                                                                                                   |
| `translator`        | English        | Messages.                                                                                                                                             |
| `now`               | `Date.now`     | Clock, for tests.                                                                                                                                     |

The provider's `refresh` field is the `RefreshSpec` to give `freshCredential`.

### What it checks

- **Discovery.** `…/.well-known/oauth-authorization-server` and `…/.well-known/oauth-protected-resource`, with the well-known segment placed between host and path. The metadata's `issuer` must equal `baseUrl` (a trailing slash does not matter).
- **Endpoints.** Every endpoint and the `resource` must be on the same origin as `baseUrl`, and https (or loopback http) without user info.
- **Redirects.** No request follows a redirect, so a 307/308 cannot send an authorization code or a refresh token elsewhere.
- **Refresh.** Before a refresh token is sent, the stored `tokenEndpoint` and `resource` must still be on the origin of the **current** `baseUrl`, so a tampered or outdated credentials file cannot redirect the token.
- **Client id.** A new id is kept in memory during the login and saved (through `saveClientId`) only after the login succeeded. When the server refuses the client (`invalid_client` or `unauthorized_client`) the provider forgets it and the login runs again with a new registration. A server without a `registration_endpoint` (a pre-registered client) cannot replace the client: `loadClientId` must return its id, and `invalid_client` is reported as it is.
- `expires_in` must be a finite number of at least 0, else one hour is assumed. A response without `refresh_token` is `OAUTH_INVALID_RESPONSE` at login; on refresh the old refresh token is kept.
- No `revoke` is provided. Revocation can end the whole grant at the server, so add it yourself if your server needs it.

```ts
// examples/oauth-login.ts
// Loopback OAuth login with the built-in provider, then API calls that refresh the token when needed.
import { createMessages, createTranslator, defineNamespace } from 'cli-spine';
import { logout, runLoopbackLogin } from 'cli-spine/auth';
import { oauth2Provider, type OAuth2Credential } from 'cli-spine/auth/oauth2';
import { CredentialStore, flatCodec, freshCredential } from 'cli-spine/credentials';
import { createFileStorage } from 'cli-spine/storage';

const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });
const storage = createFileStorage(namespace.paths(process.env).configDir);
const translator = createTranslator(namespace.name, createMessages('en'));

const isCredential = (value: unknown): value is OAuth2Credential =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as OAuth2Credential).accessToken === 'string' &&
  typeof (value as OAuth2Credential).refreshToken === 'string' &&
  typeof (value as OAuth2Credential).expiresAt === 'number';

const store = new CredentialStore<OAuth2Credential>({ storage, codec: flatCodec(isCredential), translator });

const provider = oauth2Provider({
  baseUrl: 'https://mcp.example.com',
  clientName: namespace.clientName,
  scopes: ['read', 'write'],
  ports: [47615, 47616], // registered as redirect URIs http://127.0.0.1:<port>/callback
  loadClientId: async () => {
    const raw = await storage.read('client');
    return raw === null ? undefined : (JSON.parse(raw) as { clientId: string }).clientId;
  },
  saveClientId: async (id) => {
    if (id === undefined) await storage.remove('client');
    else await storage.write('client', JSON.stringify({ clientId: id }));
  },
  translator,
});

export const login = (profile: string): Promise<OAuth2Credential> =>
  runLoopbackLogin({
    provider,
    store,
    profile,
    messages: translator,
    announce: (text) => process.stderr.write(`${text}\n`),
    clientName: namespace.displayName,
    revokePrevious: false,
  });

export const signOut = (profile: string): Promise<{ readonly removed: boolean }> =>
  logout({ provider, store, profile });

/** GET with a fresh token; if the server still answers 401, refresh once more and retry. */
export const get = async (profile: string, url: string): Promise<Response> => {
  const call = (credential: OAuth2Credential): Promise<Response> =>
    fetch(url, { headers: { authorization: `Bearer ${credential.accessToken}` } });
  const credential = await freshCredential(store, profile, provider.refresh);
  const response = await call(credential);
  if (response.status !== 401) return response;
  return call(await freshCredential(store, profile, provider.refresh, { rejected: credential }));
};
```

**Errors raised:** `OAUTH_INSECURE_ENDPOINT` (`baseUrl` or an endpoint is not https or has user info), `OAUTH_DISCOVERY_FAILED` (`details.url`), `OAUTH_ISSUER_MISMATCH` (`details.issuer`), `OAUTH_FOREIGN_ENDPOINT` (`details.keys`), `OAUTH_INVALID_RESPONSE` (`details.field`), `OAUTH_REGISTRATION_FAILED`, `OAUTH_TOKEN_FAILED` (`details.status`, `details.oauthError`), `NETWORK` (the connection failed during discovery, registration or exchange; `details.url`), and from refresh `REFRESH_FAILED` (`details.status`, `details.deadGrant`, `details.oauthError`; also for a timeout or a lost connection) or `OAUTH_FOREIGN_ENDPOINT` / `OAUTH_INVALID_RESPONSE`. Login failures from the callback are `AUTH_DENIED`, `AUTH_TIMEOUT`, `LOGIN_PORT_BUSY`, `OAUTH_STALE_CLIENT` (see [`cli-spine/auth`](#cli-spineauth)). `RangeError` for empty or invalid `ports` or a bad `refreshMarginMs`. Calling `authorizeUrl` or `exchange` before `prepare` is a programming error and throws a plain `Error`; `runLoopbackLogin` always calls `prepare` first.

**Notes**

- `standard` maps `OAUTH_DISCOVERY_FAILED`, `REFRESH_FAILED` and `NETWORK` to exit code 5 and `NOT_LOGGED_IN` (a dead grant, seen through `freshCredential`) to 4; the other `OAUTH_*` codes exit 1 unless you override them.
- A refresh that fails with a 5xx status is not a dead grant by default, so the stored credential is kept and the next call tries again. Add 5xx to `deadGrantStatuses` only if your server means it.
- `forceNewClient: true` is for recovering from a client that the server forgot without telling you.

## `cli-spine/mcp`

`createMcpServer` turns the commands marked `mcp: true` into tools of an MCP server; `startMcpStdio` serves it over stdio. It needs the optional peer `@modelcontextprotocol/sdk` (>=1.29.0, below 2). The SDK is loaded on demand: without it `createMcpServer` rejects with `MCP_UNAVAILABLE`, and the rest of cli-spine keeps working.

### `createMcpServer(options)`

| Option            | Default                                    | Meaning                                                                                                                                   |
| ----------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `namespace`       | required                                   | Names the server (`clientName`) and prefixes tool names.                                                                                  |
| `version`         | required                                   | Server version.                                                                                                                           |
| `commands`        | required                                   | All your commands; only those with `mcp: true` become tools.                                                                              |
| `createContext`   | required                                   | `(input, command) => Ctx`.                                                                                                                |
| `errorMap`        | required                                   | From `createErrorMap`.                                                                                                                    |
| `messages`        | required                                   | From `createMessages`.                                                                                                                    |
| `middleware`      | none                                       | The same middleware as `runCli`; `call.channel` is `'mcp'`.                                                                               |
| `toolName`        | `<name>_<path words>`, `-` → `_`           | `(command) => string`. `['note','list']` in `demo` is `demo_note_list`; `defaultToolName(namespace, command)` is exported to build on it. |
| `toolDescription` | summary, then a blank line and description | `(command) => string`.                                                                                                                    |
| `notifier`        | none                                       | An update reminder source. When it has a notice, it is appended as the last text of the tool result (errors too); see below.              |
| `instructions`    | none                                       | Text sent to clients in the initialize response, on how to use the tools.                                                                 |
| `serverName`      | `namespace.clientName`                     | The server name clients see. Kept apart from `clientName` because that is also the OAuth client name.                                     |

It resolves to the SDK's low-level `Server`. Each tool's input schema is the command's `args.jsonSchema()`, and its annotations carry the four hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and a title.

A call runs the same way as on the command line: middleware, then `args.validate`, then `execute`. The result's `content` holds the `summary` (if any), the `notes`, and the data as JSON text; `structuredContent` is the data (a value that is not a plain object is wrapped as `{ result }`). A `silent` outcome sends only the summary and notes, with no data text and no `structuredContent`. An error is a result with `isError: true`, `content` of `<code>: <message>` and `structuredContent.error = { code, message, details }`, with the error map's `publicCode` applied and secrets redacted. A call to an unknown tool is a protocol-level `InvalidParams` error. Top-level argument keys that would reach the prototype chain (`__proto__`, `constructor`, `prototype`) are dropped.

**Update reminder.** stderr is not an option in MCP mode, so `runCli` and the server treat the reminder differently. Pass the same notifier as `notifier`: after a tool call, `pendingNotice({ requireTty: false })` is asked and, when it returns text, that text is added as the last `content` item. The notifier allows one reminder per interval, so a long-running server shows it once. `<PREFIX>_NO_UPDATE_CHECK` and `CI` still turn it off.

### `startMcpStdio(server, { stdin?, stdout?, messages? })`

Connects the server to stdio (the process's own streams by default). **stdout belongs to the protocol**, so from here on `console.log`, `console.info` and `console.debug` write to stderr instead.

```ts
// examples/mcp-server.ts
// Serve the commands marked `mcp: true` as MCP tools over stdio.
import { createErrorMap, createMessages, defineNamespace } from 'cli-spine';
import { defineCommand, fromJsonSchema } from 'cli-spine/command';
import { createMcpServer, startMcpStdio } from 'cli-spine/mcp';

const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });

const echo = defineCommand<undefined>({
  path: ['echo'],
  summary: 'Return the text it is given',
  args: fromJsonSchema({
    type: 'object',
    properties: { text: { type: 'string', description: 'What to echo' } },
    required: ['text'],
  }),
  annotations: { readOnly: true, idempotent: true },
  mcp: true,
  execute: async (input) => ({ data: { text: String(input['text']) }, summary: 'Echoed' }),
});

// The tool is named `demo_echo`. Run this file as `demo --mcp` or as its own entry point.
export const serve = async (): Promise<void> => {
  const server = await createMcpServer<undefined>({
    namespace,
    version: '1.0.0',
    commands: [echo],
    createContext: () => undefined,
    errorMap: createErrorMap('standard'),
    messages: createMessages('en'),
  });
  await startMcpStdio(server); // from here on console.log goes to stderr
};
```

**Errors raised:** `MCP_UNAVAILABLE` from `createMcpServer` or `startMcpStdio` when the SDK is not installed (`cause` holds the import error); `TypeError` from `createMcpServer` when two commands map to the same tool name. Errors from a tool call are returned as an `isError` result, never thrown.

**Notes**

- **The core does not ask for confirmation over MCP.** A `confirm: 'destructive'` command carries `destructiveHint: true` and the client decides whether to ask. If a tool must never run unattended, check in `execute` or middleware.
- A non-zero `exitCode` in an outcome does not change an MCP result; put the state in `data`.
- Write nothing else to stdout from your own code while serving, or the protocol stream breaks. Use stderr.
- The SDK v2 is not supported by this release.

### Other exports

- `isCommandDefinitionError(error)`: the brand check for `CommandDefinitionError`, safe across ESM and CommonJS copies.
- `envGlobals(globals, process.env)`: the values your `globalFlags` take from their environment variables (a blank variable counts as unset); `runCli` uses it, and it is exported for tools that read the same settings outside `runCli`.
- `pathsOf(command)`: a command's path followed by its alias paths.
- `missingIssue(field, translator?)` and `invalidIssue(field, issue, translator?)`: the standard wording of validation issues, for a custom `ArgSpec`.

A custom **`ArgSpec`** is:

```ts sketch
interface ArgSpec {
  readonly fields: readonly FieldInfo[];
  validate(input: Readonly<Record<string, unknown>>, translator?: IssueTranslator): ValidationResult;
  jsonSchema(): JsonObjectSchema;
}
```

A custom **`CommandSource`** is:

```ts sketch
interface CommandSource<Ctx, Env = undefined> {
  readonly id: string;
  readonly kind: 'local' | 'remote';
  load(ctx: LoadContext<Env>): Promise<readonly CommandDefinition<Ctx>[]>;
}
```

A `local` source's clashes and rule breaks throw `CommandDefinitionError`; a `remote` source's are skipped with a warning.

## `cli-spine/update`

A quiet reminder that a newer version of your tool exists. No dependencies, no network of its own: you say where the newest version comes from.

```ts
// examples/help-and-update.ts
const notifier = createUpdateNotifier({ namespace, currentVersion: '0.4.0', messages });
notifier.observe('0.5.0');
```

### `createUpdateNotifier(options)`

| Option           | Default                      | Meaning                                                                                |
| ---------------- | ---------------------------- | -------------------------------------------------------------------------------------- |
| `namespace`      | required                     | Names the tool and its state folder; `<PREFIX>_NO_UPDATE_CHECK` comes from its prefix. |
| `currentVersion` | required                     | The running version, semver `x.y.z`.                                                   |
| `messages`       | English                      | From `createMessages`; the strings are `update.available` and `update.required`.       |
| `intervalMs`     | 24 hours                     | Quiet period after a reminder; also how often `check` asks its source.                 |
| `updateCommand`  | `<name> update`              | What the reminder tells people to run.                                                 |
| `processEnv`     | `process.env`                | Environment to read.                                                                   |
| `isTty`          | `process.stderr.isTTY`       | Whether stderr is a terminal.                                                          |
| `now`            | `Date.now`                   | Clock, for tests.                                                                      |
| `stateFile`      | `update-check.json` in state | Where the last answer and the last reminder are kept (a private file).                 |
| `checkTimeoutMs` | 3000                         | How long `check` waits for its source.                                                 |

It returns:

- `observe(latest, minimum?)`: report the newest version, and optionally the oldest one still supported, from any source such as an API response header. Cheap enough to call on every response: the file is written only when something changed or the record is older than the interval. Not a version, or reminders off: ignored.
- `check(source)`: pull style, for a CLI with nothing to observe. `source` is `() => Promise<string | { latest, minimum? } | null>`. It is asked at most once per interval, waits at most `checkTimeoutMs`, and a failure (or `null`) is remembered as an attempt so an offline machine does not retry on every command. Start it early without awaiting, or await it before the command ends; the answer is used by the next reminder.
- `pendingNotice({ requireTty? })`: the text to show now, or `null`. Returning text records it, so the next call within the interval returns `null`. A version below `minimum` gets `update.required`, otherwise `update.available` when `latest` is higher than `currentVersion`.

**Off when:** `<PREFIX>_NO_UPDATE_CHECK` is `1` or `true`; a `CI` variable exists (even empty); stderr is not a terminal (`pendingNotice({ requireTty: false })`, which the MCP server uses, skips this one). A state file that is missing, corrupt or the wrong shape reads as empty, and a file that cannot be written is ignored: nothing here throws, so a reminder never fails a command.

**Wiring.** Pass the notifier as `notifier` to `runCli` (stderr after the command) and to `createMcpServer` (appended to a tool result), and call `observe` where you see the server's answer.

### Versions

`parseVersion(text)` returns `{ major, minor, patch, prerelease }` or `null` (a leading `v` and `+build` are accepted). `compareVersions(a, b)` is semver precedence (`-1`, `0`, `1`; throws `TypeError` for a non-version). `isUpgrade(latest, current)` is what the notifier uses: a higher version, but a prerelease is never offered to someone on a release.

## `cli-spine/testing`

Helpers for testing a CLI built on cli-spine. **Unstable:** this entry point is outside the version promise and may change in any release.

| Export                             | What                                                                                                                                                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createTempEnv(namespace, extra?)` | `{ processEnv, root, cleanup() }`. `processEnv` points `HOME` and the namespace's `<PREFIX>_CONFIG_DIR`, `_CACHE_DIR` and `_STATE_DIR` into a fresh temporary folder, plus anything in `extra`. `cleanup()` deletes it. |
| `createFakeClock(start = 0)`       | `{ now(), advance(ms), set(ms) }`: pass `clock.now` as the `now` option of `freshCredential` or `oauth2Provider`.                                                                                                       |
| `createRecordingFetch(handler)`    | `{ fetch, requests }`: a `fetch` that answers from `handler(request)` (a `Response`) and records each request (`url`, `method`, `headers`, `body`).                                                                     |

```ts
// examples/testing.ts
// Test a CLI without touching the real home folder, clock or network.
import { defineNamespace, type Namespace } from 'cli-spine';
import { createFakeClock, createRecordingFetch, createTempEnv } from 'cli-spine/testing';

const namespace: Namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });

export const demo = async (): Promise<void> => {
  const env = createTempEnv(namespace, { DEMO_PROFILE: 'test' });
  try {
    // Pass `env.processEnv` to runCli or namespace.paths(): everything lands under env.root.
    console.log(namespace.paths(env.processEnv).configDir); // <env.root>/config

    const clock = createFakeClock(1_000);
    clock.advance(60_000);
    console.log(clock.now()); // 61000

    const api = createRecordingFetch(() => Response.json({ ok: true }));
    await api.fetch('https://api.example.com/items', { method: 'POST', body: '{}' });
    console.log(api.requests.map((request) => `${request.method} ${request.url}`)); // [ 'POST https://api.example.com/items' ]
  } finally {
    env.cleanup();
  }
};
```

**Errors raised:** none of its own.

**Notes**

- Always pass `env.processEnv` to `runCli` (as `processEnv`) and to `namespace.paths()`, or the test touches the real home folder.
- Call `cleanup()` in a `finally` or an `afterEach`.
- Lock tests that need real contention should start real child processes; the library's own test suite does.

## Where to go next

- [README](../README.md): overview, install, error codes and exit codes.
- [`examples/`](../examples): every example in this guide.
- [`design.md`](design.md): the full design, including the lock and refresh protocols (Traditional Chinese).
