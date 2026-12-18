import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isCliError } from '../../errors/index.js';
import { newPkce } from '../pkce.js';
import { oauth2Provider, type OAuth2Credential, type OAuth2ProviderOptions } from './index.js';

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly contentType: string;
  readonly body: string;
}

interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

interface Behaviour {
  issuer?: string | undefined;
  authorizationEndpoint?: string | undefined;
  tokenEndpoint?: string | undefined;
  registrationEndpoint?: string | undefined;
  resource?: string | undefined;
  token: (form: URLSearchParams) => Reply;
  register: () => Reply;
  discovery?: ((path: string) => Reply | undefined) | undefined;
}

let server: Server;
let base = '';
let prefix = '';
let recorded: Recorded[] = [];
let behaviour: Behaviour;
let registrations = 0;

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
  });

const send = (res: ServerResponse, reply: Reply): void => {
  res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
  res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
};

const startServer = async (): Promise<void> => {
  server = createServer((req, res) => {
    void readBody(req).then((body) => {
      const path = req.url ?? '';
      recorded.push({ method: req.method ?? '', path, contentType: String(req.headers['content-type'] ?? ''), body });
      const override = behaviour.discovery?.(path);
      if (override !== undefined) return send(res, override);
      if (path === `/.well-known/oauth-authorization-server${prefix}`) {
        return send(res, {
          status: 200,
          body: {
            issuer: 'issuer' in behaviour ? behaviour.issuer : `${base}${prefix}`,
            authorization_endpoint: behaviour.authorizationEndpoint ?? `${base}${prefix}/authorize`,
            token_endpoint: behaviour.tokenEndpoint ?? `${base}${prefix}/token`,
            ...('registrationEndpoint' in behaviour
              ? behaviour.registrationEndpoint === undefined
                ? {}
                : { registration_endpoint: behaviour.registrationEndpoint }
              : { registration_endpoint: `${base}${prefix}/register` }),
          },
        });
      }
      if (path === `/.well-known/oauth-protected-resource${prefix}`) {
        return send(res, { status: 200, body: { resource: behaviour.resource ?? `${base}${prefix}/api` } });
      }
      if (path === `${prefix}/register`) return send(res, behaviour.register());
      if (path === `${prefix}/token`) return send(res, behaviour.token(new URLSearchParams(body)));
      send(res, { status: 404 });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const okToken = (extra: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 600, scope: 'a b', ...extra },
});

beforeEach(async () => {
  recorded = [];
  registrations = 0;
  prefix = '';
  behaviour = {
    token: () => okToken(),
    register: () => ({ status: 201, body: { client_id: `client-${++registrations}` } }),
  };
  await startServer();
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

interface Store {
  id: string | undefined;
  readonly saves: (string | undefined)[];
}

const make = (
  extra: Partial<OAuth2ProviderOptions> = {},
  store: Store = { id: undefined, saves: [] },
): { provider: ReturnType<typeof oauth2Provider>; store: Store } => ({
  store,
  provider: oauth2Provider({
    baseUrl: `${base}${prefix}`,
    clientName: 'Demo CLI',
    scopes: ['read', 'write'],
    ports: [41001, 41002],
    loadClientId: async () => store.id,
    saveClientId: async (id) => {
      store.saves.push(id);
      store.id = id;
    },
    now: () => 1_000_000,
    ...extra,
  }),
});

const closedPort = async (): Promise<number> => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

const signal = (): AbortSignal => AbortSignal.timeout(10_000);
const pkce = newPkce();
const failure = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );
const codeOf = (error: unknown): string | undefined => (isCliError(error) ? error.code : undefined);

const login = async (provider: ReturnType<typeof oauth2Provider>): Promise<OAuth2Credential> => {
  await provider.prepare?.(signal());
  return provider.exchange(
    { code: 'code-1', verifier: pkce.verifier, redirectUri: 'http://127.0.0.1:41001/callback' },
    signal(),
  );
};

const cred = (extra: Partial<OAuth2Credential> = {}): OAuth2Credential => ({
  clientId: 'client-x',
  resource: `${base}/api`,
  tokenEndpoint: `${base}/token`,
  accessToken: 'old-access',
  refreshToken: 'old-refresh',
  expiresAt: 5_000_000,
  scope: 'a',
  ...extra,
});

describe('discovery, registration and exchange', () => {
  it('registers a public client, builds the authorize URL and exchanges the code', async () => {
    const { provider, store } = make();
    await provider.prepare?.(signal());
    const register = recorded.find((r) => r.path === '/register');
    expect(JSON.parse(register?.body ?? '{}')).toEqual({
      client_name: 'Demo CLI',
      redirect_uris: ['http://127.0.0.1:41001/callback', 'http://127.0.0.1:41002/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    expect(store.saves).toEqual([]); // not persisted before the login succeeded

    const url = new URL(
      provider.authorizeUrl({ redirectUri: 'http://127.0.0.1:41002/callback', state: 'st', pkce, port: 41002 }),
    );
    expect(url.origin + url.pathname).toBe(`${base}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: 'http://127.0.0.1:41002/callback',
      resource: `${base}/api`,
      scope: 'read write',
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state: 'st',
    });

    const credential = await provider.exchange(
      { code: 'code-1', verifier: pkce.verifier, redirectUri: 'http://127.0.0.1:41002/callback' },
      signal(),
    );
    expect(credential).toEqual({
      clientId: 'client-1',
      resource: `${base}/api`,
      tokenEndpoint: `${base}/token`,
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: 1_000_000 + 600_000,
      scope: 'a b',
    });
    const token = recorded.find((r) => r.path === '/token');
    expect(token?.contentType).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(token?.body))).toEqual({
      grant_type: 'authorization_code',
      code: 'code-1',
      client_id: 'client-1',
      redirect_uri: 'http://127.0.0.1:41002/callback',
      resource: `${base}/api`,
      code_verifier: pkce.verifier,
    });

    await provider.commit?.();
    expect(store.saves).toEqual(['client-1']);
  });

  it('reuses a stored client id without registering', async () => {
    const { provider } = make({}, { id: 'stored', saves: [] });
    await provider.prepare?.(signal());
    expect(recorded.some((r) => r.path === '/register')).toBe(false);
    expect(
      new URL(provider.authorizeUrl({ redirectUri: 'r', state: 's', pkce, port: 1 })).searchParams.get('client_id'),
    ).toBe('stored');
    await provider.commit?.();
  });

  it('registers a new client when forced, and persists it only on commit', async () => {
    const { provider, store } = make({ forceNewClient: true }, { id: 'stored', saves: [] });
    await login(provider);
    expect(store.id).toBe('stored');
    await provider.commit?.();
    expect(store.id).toBe('client-1');
  });

  it('clears the stored client immediately on invalidateClient and registers anew next time', async () => {
    const { provider, store } = make({}, { id: 'stored', saves: [] });
    await provider.invalidateClient?.();
    expect(store.saves).toEqual([undefined]);
    const credential = await login(provider);
    expect(credential.clientId).toBe('client-1');
    expect(store.id).toBeUndefined();
    await provider.commit?.();
    expect(store.id).toBe('client-1');
  });

  it('reuses the in-memory client when prepare runs again before commit', async () => {
    const { provider } = make();
    await provider.prepare?.(signal());
    await provider.prepare?.(signal());
    expect(registrations).toBe(1);
  });

  it('fails registration when there is no registration endpoint or the server refuses', async () => {
    behaviour.registrationEndpoint = undefined;
    expect(codeOf(await failure(make().provider.prepare?.(signal()) ?? Promise.resolve()))).toBe(
      'OAUTH_REGISTRATION_FAILED',
    );
    behaviour.registrationEndpoint = `${base}/register`;
    behaviour.register = () => ({ status: 400, body: { error: 'invalid_redirect_uri' } });
    expect(codeOf(await failure(make().provider.prepare?.(signal()) ?? Promise.resolve()))).toBe(
      'OAUTH_REGISTRATION_FAILED',
    );
    behaviour.register = () => ({ status: 201, body: {} });
    expect(codeOf(await failure(make().provider.prepare?.(signal()) ?? Promise.resolve()))).toBe(
      'OAUTH_INVALID_RESPONSE',
    );
  });

  it('finds the metadata for a base URL with a path (RFC 8414 / 9728) and accepts a trailing slash', async () => {
    prefix = '/tenant/x';
    const { provider } = make({ baseUrl: `${base}/tenant/x/` });
    await login(provider);
    expect(recorded[0]?.path).toBe('/.well-known/oauth-authorization-server/tenant/x');
    expect(recorded[1]?.path).toBe('/.well-known/oauth-protected-resource/tenant/x');
    expect(recorded.some((r) => r.path === '/tenant/x/token')).toBe(true);
  });

  it('requires an issuer identical to the base URL', async () => {
    behaviour.issuer = `${base}/`;
    await expect(login(make().provider)).resolves.toBeTruthy();
    behaviour.issuer = `${base}/other`;
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_ISSUER_MISMATCH');
    behaviour.issuer = 'http://127.0.0.1:1';
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_ISSUER_MISMATCH');
    behaviour.issuer = undefined;
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_INVALID_RESPONSE');
  });

  it('refuses endpoints on another origin', async () => {
    behaviour.tokenEndpoint = 'http://127.0.0.1:1/token';
    const error = await failure(login(make().provider));
    expect(codeOf(error)).toBe('OAUTH_FOREIGN_ENDPOINT');
    expect((error as Error).message).toContain('token_endpoint');
    behaviour.tokenEndpoint = undefined;
    behaviour.resource = 'https://elsewhere.test/api';
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_FOREIGN_ENDPOINT');
    behaviour.resource = undefined;
    behaviour.authorizationEndpoint = 'not a url';
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_FOREIGN_ENDPOINT');
  });

  it('checks the base URL before sending any request', async () => {
    const fetcher = vi.fn<typeof fetch>();
    for (const baseUrl of [
      'http://auth.example.test',
      'http://user:pw@127.0.0.1:1',
      'https://user:pw@auth.example.test',
    ]) {
      const error = await failure(make({ baseUrl, fetch: fetcher }).provider.prepare?.(signal()) ?? Promise.resolve());
      expect(codeOf(error)).toBe('OAUTH_INSECURE_ENDPOINT');
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('accepts https for a non-loopback host', async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      const body = url.includes('protected-resource')
        ? { resource: 'https://auth.example.test/api' }
        : {
            issuer: 'https://auth.example.test',
            authorization_endpoint: 'https://auth.example.test/authorize',
            token_endpoint: 'https://auth.example.test/token',
            registration_endpoint: 'https://auth.example.test/register',
          };
      return Response.json(body);
    });
    const { provider } = make({ baseUrl: 'https://auth.example.test', fetch: fetcher }, { id: 'known', saves: [] });
    await expect(provider.prepare?.(signal())).resolves.toBeUndefined();
    expect(fetcher.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
  });

  it('turns redirects into the failure of the phase they happen in', async () => {
    const redirect: Reply = { status: 307, headers: { location: 'http://127.0.0.1:1/evil' } };
    behaviour.discovery = (path) => (path.startsWith('/.well-known/oauth-protected-resource') ? redirect : undefined);
    const discovery = await failure(login(make().provider));
    expect(codeOf(discovery)).toBe('OAUTH_DISCOVERY_FAILED');
    behaviour.discovery = undefined;

    behaviour.register = () => redirect;
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_REGISTRATION_FAILED');
    behaviour.register = () => ({ status: 201, body: { client_id: 'c' } });

    behaviour.token = () => redirect;
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_TOKEN_FAILED');
    expect(recorded.some((r) => r.path === '/evil')).toBe(false);
  });

  it('reports discovery problems and unreachable servers', async () => {
    behaviour.discovery = () => ({ status: 404 });
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_DISCOVERY_FAILED');
    behaviour.discovery = () => ({ status: 200, body: ['not', 'an', 'object'] });
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_DISCOVERY_FAILED');

    const { provider } = make({ baseUrl: `http://127.0.0.1:${await closedPort()}` });
    expect(codeOf(await failure(provider.prepare?.(signal()) ?? Promise.resolve()))).toBe('NETWORK');
  });

  it('classifies token endpoint failures and recognises a stale client', async () => {
    const { provider } = make();
    behaviour.token = () => ({ status: 401, body: { error: 'invalid_client' } });
    const stale = await failure(login(provider));
    expect(codeOf(stale)).toBe('OAUTH_TOKEN_FAILED');
    expect(provider.isStaleClient?.(stale)).toBe(true);

    behaviour.token = () => ({ status: 400, body: { error: 'unauthorized_client' } });
    expect(provider.isStaleClient?.(await failure(login(provider)))).toBe(true);

    behaviour.token = () => ({ status: 400, body: { error: 'invalid_grant' } });
    const grant = await failure(login(provider));
    expect(codeOf(grant)).toBe('OAUTH_TOKEN_FAILED');
    expect(provider.isStaleClient?.(grant)).toBe(false);
    expect(provider.isStaleClient?.(new Error('x'))).toBe(false);
  });

  it('never treats a pre-registered client (no registration endpoint) as stale', async () => {
    behaviour.registrationEndpoint = undefined;
    const { provider } = make({}, { id: 'pre-registered', saves: [] });
    behaviour.token = () => ({ status: 401, body: { error: 'invalid_client' } });
    const error = await failure(login(provider));
    expect(codeOf(error)).toBe('OAUTH_TOKEN_FAILED');
    expect(provider.isStaleClient?.(error)).toBe(false);
  });

  it('treats an AUTH_DENIED carrying invalid_client (from the callback) as stale', async () => {
    const { provider } = make();
    const { CliError } = await import('../../errors/index.js');
    expect(
      provider.isStaleClient?.(new CliError('AUTH_DENIED', 'x', { details: { oauthError: 'invalid_client' } })),
    ).toBe(true);
    expect(
      provider.isStaleClient?.(new CliError('AUTH_DENIED', 'x', { details: { oauthError: 'access_denied' } })),
    ).toBe(false);
  });

  it('rejects token responses that lack tokens', async () => {
    behaviour.token = () => ({ status: 200, body: { refresh_token: 'r' } });
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_INVALID_RESPONSE');
    behaviour.token = () => ({ status: 200, body: { access_token: 'a' } });
    expect(codeOf(await failure(login(make().provider)))).toBe('OAUTH_INVALID_RESPONSE');
  });

  it('falls back to one hour for an invalid expires_in, and to the requested scope', async () => {
    for (const value of [-5, 'soon', null]) {
      behaviour.token = () => okToken({ expires_in: value, scope: undefined });
      const credential = await login(make().provider);
      expect(credential.expiresAt).toBe(1_000_000 + 3_600_000);
      expect(credential.scope).toBe('read write');
    }
    behaviour.token = () => okToken({ expires_in: 0 });
    expect((await login(make().provider)).expiresAt).toBe(1_000_000);
  });

  it('fails an exchange before prepare', () => {
    expect(() => make().provider.authorizeUrl({ redirectUri: 'r', state: 's', pkce, port: 1 })).toThrow(/prepare/);
  });
});

describe('option checks', () => {
  it('refuses a refresh margin that is not a finite number', () => {
    expect(() => make({ refreshMarginMs: Number.NaN })).toThrow(RangeError);
  });

  it.each([[[]], [[0]], [[70_000]], [[1.5]]])('refuses ports %j', (ports) => {
    expect(() => make({ ports })).toThrow(RangeError);
  });

  it('reports a body cut off mid-read as a failed refresh, not a bad response', async () => {
    const broken = new Response(
      new ReadableStream({
        start(controller): void {
          controller.error(new Error('socket hang up'));
        },
      }),
      { status: 200 },
    );
    const { provider } = make({ fetch: async () => broken });
    const caught = await failure(provider.refresh.refresh(cred(), signal()));
    expect(codeOf(caught)).toBe('REFRESH_FAILED');
  });
});

describe('refresh', () => {
  const refresh = (
    provider: ReturnType<typeof oauth2Provider>,
    credential: OAuth2Credential = cred(),
  ): Promise<OAuth2Credential> => provider.refresh.refresh(credential, signal());

  it('exchanges the refresh token and rotates it', async () => {
    const { provider } = make();
    const next = await refresh(provider);
    expect(next).toMatchObject({
      clientId: 'client-x',
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: 1_600_000,
    });
    const sent = Object.fromEntries(new URLSearchParams(recorded.at(-1)?.body));
    expect(sent).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'old-refresh',
      client_id: 'client-x',
      resource: `${base}/api`,
    });
  });

  it('sends the refresh token only to the origin of the base URL in use now', async () => {
    const other = await closedPort();
    const foreign = cred({
      resource: `http://127.0.0.1:${other}/api`,
      tokenEndpoint: `http://127.0.0.1:${other}/token`,
    });
    const before = recorded.length;
    expect(codeOf(await failure(refresh(make().provider, foreign)))).toBe('OAUTH_FOREIGN_ENDPOINT');
    expect(recorded.length).toBe(before);
    expect(codeOf(await failure(refresh(make({ baseUrl: 'ftp://x' }).provider)))).toBe('OAUTH_INSECURE_ENDPOINT');
  });

  it('keeps the old refresh token and scope when the server sends none', async () => {
    behaviour.token = () => ({ status: 200, body: { access_token: 'n', expires_in: 60 } });
    const next = await refresh(make().provider);
    expect(next).toMatchObject({ refreshToken: 'old-refresh', scope: 'a', accessToken: 'n' });
  });

  it('judges dead grants by status and by error name', async () => {
    const { provider } = make();
    const dead = async (status: number, error?: string): Promise<boolean> => {
      behaviour.token = () => ({ status, body: error === undefined ? {} : { error } });
      const caught = await failure(refresh(provider));
      expect(codeOf(caught)).toBe('REFRESH_FAILED');
      return provider.refresh.isDeadGrant(caught);
    };
    expect(await dead(400)).toBe(true);
    expect(await dead(401)).toBe(true);
    expect(await dead(500, 'invalid_grant')).toBe(true);
    expect(await dead(503, 'unauthorized_client')).toBe(true);
    expect(await dead(500)).toBe(false);
    expect(await dead(502, 'temporarily_unavailable')).toBe(false);
    expect(await dead(429)).toBe(false);
    expect(provider.refresh.isDeadGrant(new Error('x'))).toBe(false);
  });

  it('honours custom dead grant statuses', async () => {
    const { provider } = make({ deadGrantStatuses: [403] });
    behaviour.token = () => ({ status: 400, body: {} });
    expect(provider.refresh.isDeadGrant(await failure(refresh(provider)))).toBe(false);
    behaviour.token = () => ({ status: 403, body: {} });
    expect(provider.refresh.isDeadGrant(await failure(refresh(provider)))).toBe(true);
  });

  it('reports an unreachable endpoint as REFRESH_FAILED, not a dead grant', async () => {
    const dead = `http://127.0.0.1:${await closedPort()}`;
    const { provider } = make({ baseUrl: dead });
    const error = await failure(refresh(provider, cred({ tokenEndpoint: `${dead}/token`, resource: `${dead}/api` })));
    expect(codeOf(error)).toBe('REFRESH_FAILED');
    expect(provider.refresh.isDeadGrant(error)).toBe(false);
  });

  it('reports a redirect as REFRESH_FAILED and never follows it', async () => {
    behaviour.token = () => ({ status: 307, headers: { location: 'http://127.0.0.1:1/evil' } });
    const { provider } = make();
    const error = await failure(refresh(provider));
    expect(codeOf(error)).toBe('REFRESH_FAILED');
    expect(provider.refresh.isDeadGrant(error)).toBe(false);
  });

  it('maps an aborted request to REFRESH_FAILED', async () => {
    const { provider } = make();
    const controller = new AbortController();
    controller.abort();
    const error = await failure(provider.refresh.refresh(cred(), controller.signal));
    expect(codeOf(error)).toBe('REFRESH_FAILED');
    expect((error as Error).message).toContain('timed out');
  });

  it('re-validates the stored token endpoint before sending the refresh token', async () => {
    const { provider } = make();
    expect(codeOf(await failure(refresh(provider, cred({ tokenEndpoint: 'http://127.0.0.1:1/token' }))))).toBe(
      'OAUTH_FOREIGN_ENDPOINT',
    );
    expect(
      codeOf(
        await failure(
          refresh(
            provider,
            cred({ tokenEndpoint: 'http://auth.example.test/token', resource: 'http://auth.example.test/api' }),
          ),
        ),
      ),
    ).toBe('OAUTH_FOREIGN_ENDPOINT');
    // Same origin as the base URL but with credentials in it.
    const withUser = cred({ tokenEndpoint: `${base.replace('http://', 'http://u:p@')}/token` });
    expect(codeOf(await failure(refresh(provider, withUser)))).toBe('OAUTH_INSECURE_ENDPOINT');
    expect(codeOf(await failure(refresh(provider, cred({ tokenEndpoint: 'nonsense' }))))).toBe(
      'OAUTH_FOREIGN_ENDPOINT',
    );
    expect(codeOf(await failure(refresh(provider, cred({ resource: 'nonsense' }))))).toBe('OAUTH_FOREIGN_ENDPOINT');
    expect(recorded).toHaveLength(0);
  });

  it('decides when to refresh, which grants match and where the endpoint is', () => {
    const { provider } = make({ refreshMarginMs: 1_000 });
    const c = cred({ expiresAt: 10_000 });
    expect(provider.refresh.needsRefresh(c, 8_999)).toBe(false);
    expect(provider.refresh.needsRefresh(c, 9_000)).toBe(true);
    expect(make().provider.refresh.needsRefresh(cred({ expiresAt: 60_000 }), 0)).toBe(true);
    expect(make().provider.refresh.needsRefresh(cred({ expiresAt: 60_001 }), 0)).toBe(false);
    expect(provider.refresh.sameGrant(c, { ...c })).toBe(true);
    expect(provider.refresh.sameGrant(c, { ...c, accessToken: 'other' })).toBe(false);
    expect(provider.refresh.sameGrant(c, { ...c, refreshToken: 'other' })).toBe(false);
    expect(provider.refresh.endpointOf?.(c)).toBe(`${base}/token`);
  });

  it('exposes fixed ports, a timeout hint and no revoke by default', () => {
    const { provider } = make();
    expect(provider.loopbackPorts).toEqual([41001, 41002]);
    expect(provider.revoke).toBeUndefined();
    expect(provider.timeoutHint).toBeTruthy();
  });
});

describe('body read failures', () => {
  it('treats a dropped connection while reading discovery as NETWORK, with the cause', async () => {
    const reset = Object.assign(new TypeError('terminated'), {
      cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    });
    const broken = (): Response =>
      new Response(
        new ReadableStream({
          start(controller): void {
            controller.error(reset);
          },
        }),
        { status: 200 },
      );
    const { provider } = make({ fetch: async () => broken() });
    const caught = await failure(provider.prepare?.(signal()) ?? Promise.resolve());
    expect(codeOf(caught)).toBe('NETWORK');
    expect((caught as Error).cause).toBe(reset);
  });
});
