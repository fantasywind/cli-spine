# Changelog

## 0.1.0

First release. Published as a tarball on GitHub. Node.js 22 or later; ESM and CommonJS; no runtime dependencies. Optional peers: `zod` ^4 (`cli-spine/zod`) and `@modelcontextprotocol/sdk` >=1.29.0 <2 (`cli-spine/mcp`).

Added, by entry point:

- **`cli-spine`**
  - `CliError`, `isCliError` (brand shared between the ESM and CommonJS copies), `usageError`, `CORE_ERROR_CODES`.
  - `createErrorMap('standard' | 'minimal', overrides)` and `resolveError`: code → exit code, with `publicCode` and per-error `exitCode`; `redact` and `redactText` for secrets in messages and details.
  - `createMessages`, `createTranslator`, `format`: every user-facing string from a table, `en` and `zh-TW`, with overrides.
  - `defineNamespace`: command name, environment prefix and the config, cache and state folders (`<PREFIX>_*_DIR`, then XDG, then home).
  - `writePrivateFile` (atomic, mode 0600 in 0700 folders), `readJsonFile` (a corrupt file is reported, never overwritten), `isLooserThanPrivate`.
  - `renderTable`, `displayWidth` (CJK and emoji widths), `sanitizeCell`, `sanitizeText`, `formatDecimal`, `createOutput` and `DEFAULT_OUTPUT_SPEC`: JSON or table output, one JSON error envelope.
  - `withRetry`, `DEFAULT_RETRY_POLICY`, `defaultRetryOn`, `isNetworkFailure`, `parseRetryAfter`: opt-in retry for idempotent requests.
- **`cli-spine/lock`**: `withDirLock`, `holdsLock`, `isLockStillOwned`. A cross-process directory lock with `staged` and `mkdir` modes, dead-owner and age takeover, heartbeat, reentrancy within one async flow, and `LOCK_TIMEOUT`, `LOCK_LOST`, `LOCK_NESTED`.
- **`cli-spine/storage`**: `StorageBackend` and `createFileStorage` (custom file and lock names, lock mode, optional folder-mode enforcement).
- **`cli-spine/credentials`**: `CredentialStore` with `flatCodec`, `wrappedCodec` and custom codecs, transactions, `assertReadable`; `freshCredential` with a single refresh across processes, a lock kept after a timeout, and re-refresh of a credential the server rejected.
- **`cli-spine/config`**: `ConfigStore`, settings in one private file changed under a lock, with `CONFIG_CORRUPT`.
- **`cli-spine/command`**: `defineCommand`, `fromJsonSchema`, `localSource`, `cachedListSource`, `composeSources`, `runCli` (global flags with environment fallbacks, `--output`, `--help`, `--version`, `--yes`, aliases, suggestions for unknown commands, middleware, destructive-command confirmation, `reservedWords` and `fallback`); the lower-level parser, registry, help renderers and `invokeCommand`.
- **`cli-spine/zod`**: `fromZod`, an argument spec from a zod object.
- **`cli-spine/auth`**: `runLoopbackLogin`, `logout`, `AuthProvider`, `listenLoopback`, PKCE helpers, the confirmation code, `openInBrowser`.
- **`cli-spine/auth/oauth2`**: `oauth2Provider` with RFC 8414 and RFC 9728 discovery, RFC 7591 registration, PKCE, RFC 8707 `resource`, same-origin and https checks, and no redirects followed.
- **`cli-spine/mcp`**: `createMcpServer` and `startMcpStdio`: commands marked `mcp: true` served as tools over stdio, through the same middleware, validation and error handling as the command line.
- **`cli-spine/testing`** (unstable, outside the version promise): `createTempEnv`, `createFakeClock`, `createRecordingFetch`.

Documentation: a usage guide (`docs/guide.md`), a README with the install steps, peer dependencies and the full error-code table, and compiled examples for each part.
