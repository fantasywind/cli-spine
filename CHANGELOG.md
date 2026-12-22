# Changelog

## 0.4.0

Changed:

- Help uses the whole terminal width; it was cut at 100 columns. The notes at the right edge (`[string]`, `[default x]`) still line up at column 100, and further right only when a row needs it. `pageWidth` and `help.width` have no upper limit any more. The width without a terminal is still 80.

## 0.3.0

Five opt-in additions for tools that migrate onto `runCli` and `createMcpServer`. Without them, behaviour is the same as 0.2.0.

Added:

- **`cli-spine/command`**: `CommandOutcome.silent` prints no result to stdout (notes still go to stderr, the exit code still applies). `RunCliOptions.renderError(error, format)` replaces the error text on stderr, in table and json formats; `null` keeps the default. `RunCliOptions.outputModes` adds names to `--output` / `--format` that map to `table`, `json` or a function of `{ stdoutIsTTY }`; the error for a bad value lists them (message `usage.invalidOutputModes`). `versionOutput` also takes a function `({ name, version }) => string`.
- **`cli-spine/mcp`**: `instructions` is sent in the initialize response; `serverName` sets the server name apart from `namespace.clientName`. A `silent` outcome returns only its summary and notes (no data text, no `structuredContent`).
- **`cli-spine`**: `ErrorRenderer` type; `Printable.silent`; `createOutput` takes an optional `renderError` as a fifth argument.

## 0.2.0

Help in the style of the `cf` CLI, and an update reminder. v0.1.0 programs still compile and run; the help text changes (see Changed).

Added:

- **`cli-spine/update`**: `createUpdateNotifier` with `observe(latest, minimum?)`, pull-style `check(source)` and `pendingNotice()`; at most one reminder per interval (default 24 hours), kept in a private state file; off with `<PREFIX>_NO_UPDATE_CHECK=1`, a `CI` variable, or when stderr is not a terminal; a corrupt or unwritable state file never interrupts a command. `parseVersion`, `compareVersions`, `isUpgrade` (semver, prerelease aware). Messages `update.available` and `update.required` in `en` and `zh-TW`.
- **`cli-spine/command`**: `defineGroup` and the `groups` option of `runCli` (path, summary, description, aliases; a group alias also routes the commands below it); `examples` on a command; `help.width`; `defaultValue` and `choices` on a tool global flag (shown in help); the `notifier` option, which writes a pending reminder to stderr after a command ran, never to stdout; `pageWidth`, `wrapText`, `layoutRows`.
- **`cli-spine/mcp`**: the `notifier` option appends a pending reminder to a tool result, at most once per interval.

Changed:

- Help output follows `cf`: a usage line first; the root lists top-level words only, sorted, with group summaries; a group page lists its commands with their positionals; a command page shows the full description, `commandLines`, arguments, options with the type, default, choices and required notes at the right edge, global options and examples; text wraps to the terminal width (80 when not a terminal, at most 100). `--yes` is listed on destructive commands only.
- `help.header` is the line under the usage line, not the first line of the page. `help.commandLines` is printed on a command's page, no longer under each command in lists, and replaces the built-in `Aliases:` line. The root and group pages end with `help.footer`, or the `--help` hint when there is none.
- Messages: `help.usage`, `help.aliases` and `help.groupTitle` are gone; added `help.examples`, `help.aliasesLine`, `help.choices`, `help.listSeparator` and `help.type.*`. `help.flag.output` and the zh-TW word for options changed (`選項`).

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
