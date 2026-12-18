// A small CLI with one local command, a credential store with refresh, and an MCP mode.
import { CliError, createErrorMap, createMessages, defineNamespace, DEFAULT_OUTPUT_SPEC, isCliError } from 'cli-spine';
import { defineCommand, localSource, runCli, fromJsonSchema } from 'cli-spine/command';
import { CredentialStore, flatCodec, freshCredential } from 'cli-spine/credentials';
import { createFileStorage } from 'cli-spine/storage';

interface Token {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
}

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
