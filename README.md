# cli-spine

The shared core of a command-line tool written in TypeScript: safe credential files, a cross-process lock, a token refresh that never races, one command definition that serves both the shell and an MCP server, and a loopback OAuth login.

It is a library, not a framework. Each part can be used alone. The [guide](docs/guide.md) covers every entry point with its options, a minimal example, the errors it raises and the pitfalls.

- **Files**: atomic writes with private modes (`0600` files, `0700` folders); a corrupt file is reported, never overwritten.
- **Lock**: a directory lock that works across processes, survives crashes (dead-owner and age takeover), keeps a heartbeat, and is reentrant within one async flow.
- **Credentials**: a store with a pluggable on-disk layout, and `freshCredential`, which refreshes a token once even when many processes ask at the same time, and never sends the same refresh token from two processes at once.
- **Errors**: `CliError` with an error-code → exit-code map you can override, and redaction of secrets in messages and details.
- **Output**: JSON or aligned tables (CJK and emoji widths), one JSON error envelope.
- **Commands**: define a command once; run it from argv with `--help` (grouped, wrapped to the terminal width), or expose it as an MCP tool over stdio. Commands come from local definitions or a cached remote catalogue.
- **Update reminder**: a quiet "a newer version exists" notice on stderr (or appended to an MCP tool result), at most once per interval.
- **Login**: a loopback OAuth 2.0 flow with PKCE, state check, a confirmation code, and an OAuth 2.0 provider with RFC 8414/9728 discovery and RFC 7591 registration.
- **i18n**: every user-facing string comes from a table (`en`, `zh-TW`) you can override.
- **Config**: non-secret settings in one private file, changed under the same lock.
- **Retry**: an opt-in backoff helper for your own idempotent requests.
- **Testing**: temporary environments, a fake clock and a recording `fetch` (unstable).

## Install

Releases are published as tarballs on GitHub, not on npm. Install the tarball by URL:

```sh
pnpm add https://github.com/fantasywind/cli-spine/releases/download/v0.2.0/cli-spine-0.2.0.tgz
# or
npm install https://github.com/fantasywind/cli-spine/releases/download/v0.2.0/cli-spine-0.2.0.tgz
```

A published tarball is never replaced, so the lockfile's integrity hash stays valid.

**Node.js 22 or later.** ESM and CommonJS are both shipped, with types for each.

**Peer dependencies.** There are no runtime dependencies. Two optional peers are needed only by the entry points that use them; install them yourself when you import those entry points:

| Peer                        | Version       | Needed by       |
| --------------------------- | ------------- | --------------- |
| `zod`                       | `^4.0.0`      | `cli-spine/zod` |
| `@modelcontextprotocol/sdk` | `>=1.29.0 <2` | `cli-spine/mcp` |

```sh
pnpm add zod @modelcontextprotocol/sdk
```

Without the MCP SDK, `createMcpServer` rejects with `MCP_UNAVAILABLE`; the rest of the library is unaffected.

## Entry points

| Import                                                        | What                                                              |
| ------------------------------------------------------------- | ----------------------------------------------------------------- |
| [`cli-spine`](docs/guide.md#cli-spine)                        | errors, i18n, namespace, files, output, retry                     |
| [`cli-spine/lock`](docs/guide.md#cli-spinelock)               | `withDirLock`, `holdsLock`, `isLockStillOwned`                    |
| [`cli-spine/storage`](docs/guide.md#cli-spinestorage)         | `StorageBackend`, `createFileStorage`                             |
| [`cli-spine/credentials`](docs/guide.md#cli-spinecredentials) | `CredentialStore`, `flatCodec`, `wrappedCodec`, `freshCredential` |
| [`cli-spine/config`](docs/guide.md#cli-spineconfig)           | `ConfigStore`                                                     |
| [`cli-spine/command`](docs/guide.md#cli-spinecommand)         | `defineCommand`, `defineGroup`, sources, `runCli`                 |
| [`cli-spine/zod`](docs/guide.md#cli-spinezod)                 | `fromZod` (peer: `zod`)                                           |
| [`cli-spine/mcp`](docs/guide.md#cli-spinemcp)                 | `createMcpServer`, `startMcpStdio` (peer: MCP SDK)                |
| [`cli-spine/auth`](docs/guide.md#cli-spineauth)               | `runLoopbackLogin`, `logout`, PKCE, loopback listener             |
| [`cli-spine/auth/oauth2`](docs/guide.md#cli-spineauthoauth2)  | `oauth2Provider`                                                  |
| [`cli-spine/update`](docs/guide.md#cli-spineupdate)           | `createUpdateNotifier`, version comparison                        |
| [`cli-spine/testing`](docs/guide.md#cli-spinetesting)         | temp environments, fake clock, recording `fetch` (unstable)       |

## Examples

Each example compiles with the library's own type check and is used in the [guide](docs/guide.md).

| File                                                         | Shows                                                                 |
| ------------------------------------------------------------ | --------------------------------------------------------------------- |
| [`examples/basic.ts`](examples/basic.ts)                     | a CLI with one command that reads a refreshed token                   |
| [`examples/lock.ts`](examples/lock.ts)                       | a read-modify-write under a cross-process lock                        |
| [`examples/config-store.ts`](examples/config-store.ts)       | settings in a private file                                            |
| [`examples/zod-command.ts`](examples/zod-command.ts)         | zod commands, a destructive command with confirmation, a middleware   |
| [`examples/remote-commands.ts`](examples/remote-commands.ts) | commands from a synced, cached catalogue                              |
| [`examples/oauth-login.ts`](examples/oauth-login.ts)         | loopback OAuth login, logout and an API call that refreshes the token |
| [`examples/mcp-server.ts`](examples/mcp-server.ts)           | serving commands as MCP tools over stdio                              |
| [`examples/testing.ts`](examples/testing.ts)                 | temp environment, fake clock, recording `fetch`                       |

The refresh part of `basic.ts`, simplified:

```ts
const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });
const storage = createFileStorage(namespace.paths(process.env).configDir);
const credentials = new CredentialStore<Token>({ storage, codec: flatCodec(isToken) });

const token = await freshCredential(credentials, 'default', {
  needsRefresh: (t, now) => t.expiresAt - now < 60_000,
  sameGrant: (a, b) => a.refreshToken === b.refreshToken && a.accessToken === b.accessToken,
  refresh: (t, signal) => exchangeRefreshToken(t, signal),
  isDeadGrant: (error) => isInvalidGrant(error),
});
```

## The refresh guarantee

`freshCredential` reads without a lock while the token is valid. When it needs a refresh, it takes the store's lock, reads again, and refreshes only if no other process already did. If the refresh outlives `timeoutMs`, the caller gets `REFRESH_FAILED` at once, but the lock stays held in the background until the request settles (or until just before the lock would be judged stale), so no other process can send the same, possibly already rotated, refresh token. A late answer is saved only while the lock is still owned.

The test suite checks this with real processes: eight processes asking at once cause one refresh; a timed-out refresh blocks a second process until it settles; a process killed mid-refresh is taken over at once.

## Errors and exit codes

Errors meant for the person or agent running the CLI are `CliError`s with a stable `code`. Test for one with `isCliError(error)`, not `instanceof`: when the ESM and the CommonJS copy of the package are both loaded, each has its own class.

`runCli` (and the MCP server) turns an error into an exit code through an error map. `createErrorMap('standard')` and `createErrorMap('minimal')` are the two built-in tables; everything not listed exits 1. The exit code of one error can also be set with `new CliError(code, message, { exitCode })`, which beats the map. A thrown value that is not a `CliError` is reported as code `ERROR`, exit 1.

| Code                        | Raised when                                                                  | `standard` | `minimal` |
| --------------------------- | ---------------------------------------------------------------------------- | ---------- | --------- |
| `USAGE`                     | bad flag or value, failed validation, confirmation needed with nobody to ask | 2          | 2         |
| `UNKNOWN_COMMAND`           | no command matches the words given                                           | 2          | 2         |
| `CANCELLED`                 | a destructive command was declined; a login was closed early                 | 1          | 1         |
| `NOT_LOGGED_IN`             | no credential for the profile, or its grant is dead                          | 4          | 1         |
| `CREDENTIALS_CORRUPT`       | the credentials file cannot be read                                          | 1          | 1         |
| `CONFIG_CORRUPT`            | the settings file cannot be read                                             | 1          | 1         |
| `LOCK_TIMEOUT`              | the lock was not obtained in time                                            | 1          | 1         |
| `LOCK_LOST`                 | the lock was taken over while it was held                                    | 1          | 1         |
| `LOCK_NESTED`               | a second, different lock was taken inside a lock                             | 1          | 1         |
| `AUTH_DENIED`               | the authorization page answered with an error                                | 1          | 1         |
| `AUTH_TIMEOUT`              | no answer from the browser in time                                           | 1          | 1         |
| `LOGIN_PORT_BUSY`           | no loopback port could be bound                                              | 1          | 1         |
| `NETWORK`                   | the connection to the server failed                                          | 5          | 1         |
| `REFRESH_FAILED`            | a token refresh timed out, failed to connect or was refused                  | 5          | 1         |
| `OAUTH_DISCOVERY_FAILED`    | the server's metadata could not be fetched or read                           | 5          | 1         |
| `OAUTH_ISSUER_MISMATCH`     | the metadata's issuer is not the base URL                                    | 1          | 1         |
| `OAUTH_FOREIGN_ENDPOINT`    | an endpoint is on another origin than the base URL                           | 1          | 1         |
| `OAUTH_INSECURE_ENDPOINT`   | an endpoint is not https (loopback excepted) or carries user info            | 1          | 1         |
| `OAUTH_REGISTRATION_FAILED` | client registration failed or is not offered                                 | 1          | 1         |
| `OAUTH_INVALID_RESPONSE`    | a required field is missing from a server response                           | 1          | 1         |
| `OAUTH_TOKEN_FAILED`        | the code-for-token exchange failed                                           | 1          | 1         |
| `OAUTH_STALE_CLIENT`        | the server refused the registered client twice                               | 1          | 1         |
| `MCP_UNAVAILABLE`           | the optional MCP SDK is not installed                                        | 1          | 1         |
| `ERROR`                     | anything thrown that is not a `CliError`                                     | 1          | 1         |

These are all the codes cli-spine raises (`CORE_ERROR_CODES`, plus `ERROR`). Your own codes exit 1 unless you add them. Override any entry, or give a code a different public name:

```ts
createErrorMap('standard', { CONFIRMATION_REQUIRED: { exitCode: 3 } }); // a code of your own
createErrorMap('standard', { AUTH_DENIED: { exitCode: 4, publicCode: 'LOGIN_REFUSED' } });
```

Messages and details in an error are redacted before they are printed. An error is printed as `Error [CODE] message` on stderr, or as one JSON line `{"error":{"code","message","exitCode","details"?}}` when the output format is JSON (`details` is left out when empty).

## Design

[`docs/guide.md`](docs/guide.md) is the usage guide. [`docs/design.md`](docs/design.md) (Traditional Chinese) holds the full design: the API, the setpoints, the lock and refresh protocols, the test strategy and the compatibility rules.

## Versioning

Semantic versioning. Before 1.0, a minor version may break the API. These are outside the promise: `cli-spine/testing`, anything marked `@internal`, and the format of cache files. The on-disk formats of credential and lock files are part of the promise. A published release tarball is never replaced.

## Development

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm build && pnpm check:package
```

## License

MIT
