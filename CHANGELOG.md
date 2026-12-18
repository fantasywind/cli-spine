# Changelog

## 0.1.0

First release.

- Atomic private-file writes; corrupt files reported, never overwritten.
- Cross-process directory lock: staged and mkdir modes, dead-owner and age takeover, heartbeat, reentrancy, `LOCK_LOST` and `LOCK_NESTED`.
- Credential store with flat and wrapped layouts; `freshCredential` with a single refresh across processes and a held lock after a timeout.
- `CliError`, overridable error maps, redaction of secrets.
- Table and JSON output with CJK and emoji widths.
- Commands, help, local and cached remote sources, `runCli`; MCP stdio server.
- Loopback OAuth login with PKCE and a confirmation code; OAuth 2.0 provider with discovery and dynamic registration.
- English and Traditional Chinese message tables.
