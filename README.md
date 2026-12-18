# cli-spine

The shared core of a command-line tool written in TypeScript: safe credential files, a cross-process lock, a token refresh that never races, one command definition that serves both the shell and an MCP server, and a loopback OAuth login.

It is a library, not a framework. Each part can be used alone.

- **Files**: atomic writes with private modes (`0600` files, `0700` folders); a corrupt file is reported, never overwritten.
- **Lock**: a directory lock that works across processes, survives crashes (dead-owner and age takeover), keeps a heartbeat, and is reentrant within one async flow.
- **Credentials**: a store with a pluggable on-disk layout, and `freshCredential`, which refreshes a token once even when many processes ask at the same time, and never sends a rotated refresh token twice.
- **Errors**: `CliError` with an error-code → exit-code map you can override, and redaction of secrets in messages and details.
- **Output**: JSON or aligned tables (CJK and emoji widths), one JSON error envelope.
- **Commands**: define a command once; run it from argv with `--help`, or expose it as an MCP tool over stdio. Commands come from local definitions or a cached remote catalogue.
- **Login**: a loopback OAuth 2.0 flow with PKCE, state check, a confirmation code, and an OAuth 2.0 provider with RFC 8414/9728 discovery and RFC 7591 registration.
- **i18n**: every user-facing string comes from a table (`en`, `zh-TW`) you can override.

## Install

Releases are published as tarballs on GitHub, not on npm:

```sh
pnpm add https://github.com/fantasywind/cli-spine/releases/download/v0.1.0/cli-spine-0.1.0.tgz
```

Node.js 22 or later. ESM and CommonJS are both shipped. `zod` and `@modelcontextprotocol/sdk` are optional peers, needed only for `cli-spine/zod` and `cli-spine/mcp`.

## Entry points

| Import                  | What                                                              |
| ----------------------- | ----------------------------------------------------------------- |
| `cli-spine`             | errors, i18n, namespace, files, output, retry                     |
| `cli-spine/lock`        | `withDirLock`, `holdsLock`, `isLockStillOwned`                    |
| `cli-spine/storage`     | `StorageBackend`, `createFileStorage`                             |
| `cli-spine/credentials` | `CredentialStore`, `flatCodec`, `wrappedCodec`, `freshCredential` |
| `cli-spine/config`      | `ConfigStore`                                                     |
| `cli-spine/command`     | `defineCommand`, sources, `runCli`                                |
| `cli-spine/zod`         | `fromZod`                                                         |
| `cli-spine/mcp`         | `createMcpServer`, `startMcpStdio`                                |
| `cli-spine/auth`        | `runLoopbackLogin`, `logout`, PKCE, loopback listener             |
| `cli-spine/auth/oauth2` | `oauth2Provider`                                                  |
| `cli-spine/testing`     | temp environments, fake clock, recording `fetch` (unstable)       |

## Example

See [`examples/basic.ts`](examples/basic.ts): a CLI with one command that reads a refreshed token and can also be served over MCP.

```ts
const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });
const storage = createFileStorage(namespace.paths(process.env).configDir);
const credentials = new CredentialStore<Token>({ storage, codec: flatCodec(isToken) });

const token = await freshCredential(credentials, 'default', {
  needsRefresh: (t, now) => t.expiresAt - now < 60_000,
  sameGrant: (a, b) => a.refreshToken === b.refreshToken,
  refresh: (t, signal) => exchangeRefreshToken(t, signal),
  isDeadGrant: (error) => isInvalidGrant(error),
});
```

## The refresh guarantee

`freshCredential` reads without a lock while the token is valid. When it needs a refresh, it takes the store's lock, reads again, and refreshes only if no other process already did. If the refresh outlives `timeoutMs`, the caller gets `REFRESH_FAILED` at once, but the lock stays held in the background until the request settles (or until just before the lock would be judged stale), so no other process can send the same, possibly already rotated, refresh token. A late answer is saved only while the lock is still owned.

The test suite checks this with real processes: eight processes asking at once cause one refresh; a timed-out refresh blocks a second process until it settles; a process killed mid-refresh is taken over at once.

## Exit codes

`createErrorMap('standard')` maps usage errors to 2, authentication errors to 4 and network errors to 5; everything else is 1. `createErrorMap('minimal')` maps only usage errors to 2. Override any code, or give it a different public code:

```ts
createErrorMap('standard', { CONFIRMATION_REQUIRED: { exitCode: 3 } });
```

## Design

[`docs/design.md`](docs/design.md) (Traditional Chinese) holds the full design: the API, the setpoints, the lock and refresh protocols, the test strategy and the compatibility rules.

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
