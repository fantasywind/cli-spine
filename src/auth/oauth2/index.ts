import { CliError, isCliError } from '../../errors/index.js';
import type { RefreshSpec } from '../../credentials/index.js';
import { createMessages, createTranslator, type Translator } from '../../i18n/index.js';
import { isNetworkFailure } from '../../retry/index.js';
import type { AuthProvider } from '../login.js';

export interface OAuth2Credential {
  readonly clientId: string;
  readonly resource: string;
  readonly tokenEndpoint: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
  readonly scope: string;
}

export interface OAuth2ProviderOptions {
  readonly baseUrl: string;
  readonly clientName: string;
  readonly scopes: readonly string[];
  /** Fixed loopback ports; the client is registered with one redirect URI per port. */
  readonly ports: readonly number[];
  readonly loadClientId: () => Promise<string | undefined>;
  /** `undefined` forgets the stored client. */
  readonly saveClientId: (id: string | undefined) => Promise<void>;
  /** Register a new client even though one is stored. */
  readonly forceNewClient?: boolean;
  readonly fetch?: typeof fetch;
  /** Refresh this long before expiry. Default 60 s. */
  readonly refreshMarginMs?: number;
  /** HTTP statuses that mean the grant is gone. Default 400 and 401. */
  readonly deadGrantStatuses?: readonly number[];
  /** On a dead grant, delete the stored credential (default) or keep it. */
  readonly onDeadGrant?: 'remove' | 'keep';
  /** Passed to `freshCredential` as the refresh timeout. */
  readonly refreshTimeoutMs?: number;
  readonly translator?: Translator;
  readonly now?: () => number;
}

interface Endpoints {
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string | undefined;
  readonly resource: string;
}

interface Prepared extends Endpoints {
  readonly clientId: string;
}

type Json = Readonly<Record<string, unknown>>;

const CLIENT_ERRORS: ReadonlySet<string> = new Set(['invalid_client', 'unauthorized_client']);
const DEAD_GRANT_ERRORS: ReadonlySet<string> = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client']);
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const redirectUriFor = (port: number): string => `http://127.0.0.1:${port}/callback`;
const reasonOf = (error: unknown): string => {
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause instanceof Error && cause.message !== '') return cause.message;
  return error instanceof Error ? error.message : 'unknown error';
};
const stripSlash = (value: string): string => value.replace(/\/+$/, '');

/**
 * The body as a JSON object; `null` when it is not one. A body cut off by a
 * timeout or a dropped connection is a failure of the request, not of the format.
 */
const readJson = async (response: Response, failure: (error: unknown) => Error): Promise<Json | null> => {
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw failure(error);
  }
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Json) : null;
  } catch {
    return null;
  }
};

const oauthErrorOf = (body: Json | null): string | undefined => {
  const value = body?.['error'];
  return typeof value === 'string' ? value : undefined;
};

/** Where the discovery documents live (RFC 8414 / RFC 9728: the well-known segment goes between host and path). */
const wellKnown = (baseUrl: string, name: string): string => {
  const base = new URL(baseUrl);
  const path = base.pathname === '/' ? '' : base.pathname.replace(/\/$/, '');
  return `${base.origin}/.well-known/${name}${path}`;
};

export const oauth2Provider = (options: OAuth2ProviderOptions): AuthProvider<OAuth2Credential> => {
  const t = options.translator ?? createTranslator('cli', createMessages('en'));
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  if (
    options.ports.length === 0 ||
    !options.ports.every((port) => Number.isInteger(port) && port >= 1 && port <= 65_535)
  )
    throw new RangeError('ports must be a non-empty list of port numbers from 1 to 65535');
  const marginMs = options.refreshMarginMs ?? 60_000;
  if (!(Number.isFinite(marginMs) && marginMs >= 0))
    throw new RangeError('refreshMarginMs must be a finite number, zero or more');
  const deadStatuses = options.deadGrantStatuses ?? [400, 401];
  /** Empty when the base URL does not parse; every request checks it first and fails then. */
  const origin = ((): string => {
    try {
      return new URL(options.baseUrl).origin;
    } catch {
      return '';
    }
  })();

  let forceNew = options.forceNewClient === true;
  let prepared: Prepared | undefined;
  /** A client registered during this login; saved only once the login succeeded. */
  let pendingClientId: string | undefined;

  const isSecure = (url: URL): boolean =>
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));

  const assertSecure = (value: string): URL => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new CliError('OAUTH_INSECURE_ENDPOINT', t.t('oauth.insecureEndpoint', { url: value }), {
        details: { url: value },
      });
    }
    if (!isSecure(url) || url.username !== '' || url.password !== '') {
      throw new CliError('OAUTH_INSECURE_ENDPOINT', t.t('oauth.insecureEndpoint', { url: value }), {
        details: { url: value },
      });
    }
    return url;
  };

  /** Same origin as the base URL, and https unless it is a loopback host. */
  const assertTrusted = (value: string, key: string): void => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new CliError('OAUTH_FOREIGN_ENDPOINT', t.t('oauth.foreignEndpoint', { origin, keys: key }), {
        details: { keys: [key] },
      });
    }
    if (url.origin !== origin) {
      throw new CliError('OAUTH_FOREIGN_ENDPOINT', t.t('oauth.foreignEndpoint', { origin, keys: key }), {
        details: { keys: [key], url: value },
      });
    }
    if (!isSecure(url) || url.username !== '' || url.password !== '')
      throw new CliError('OAUTH_INSECURE_ENDPOINT', t.t('oauth.insecureEndpoint', { url: value }), {
        details: { url: value },
      });
  };

  /** Connection failures become `NETWORK`; anything else is the step's own failure. */
  const requestFailure =
    (url: string, failure: (reason: string) => CliError) =>
    (error: unknown): CliError => {
      if (isNetworkFailure(error)) {
        return new CliError('NETWORK', t.t('network.unreachable', { url, reason: reasonOf(error) }), {
          cause: error,
          details: { url },
        });
      }
      const step = failure(reasonOf(error));
      return new CliError(step.code, step.message, { cause: error, details: step.details });
    };

  /** A request that never follows redirects; connection failures become `NETWORK`. */
  const send = async (url: string, init: RequestInit, failure: (reason: string) => CliError): Promise<Response> => {
    try {
      return await doFetch(url, { ...init, redirect: 'error' });
    } catch (error) {
      throw requestFailure(url, failure)(error);
    }
  };

  const getJson = async (url: string, signal: AbortSignal): Promise<Json> => {
    const failure = (reason: string): CliError =>
      new CliError('OAUTH_DISCOVERY_FAILED', t.t('oauth.discoveryFailed', { url, reason }), { details: { url } });
    const response = await send(url, { headers: { accept: 'application/json' }, signal }, failure);
    if (!response.ok) throw failure(`HTTP ${response.status}`);
    const body = await readJson(response, requestFailure(url, failure));
    if (body === null) throw failure('not a JSON object');
    return body;
  };

  const requireString = (
    body: Json,
    field: string,
    code: 'OAUTH_INVALID_RESPONSE' = 'OAUTH_INVALID_RESPONSE',
  ): string => {
    const value = body[field];
    if (typeof value !== 'string' || value === '')
      throw new CliError(code, t.t('oauth.invalidResponse', { field }), { details: { field } });
    return value;
  };

  const discover = async (signal: AbortSignal): Promise<Endpoints> => {
    assertSecure(options.baseUrl);
    const server = await getJson(wellKnown(options.baseUrl, 'oauth-authorization-server'), signal);
    const issuer = requireString(server, 'issuer');
    if (stripSlash(issuer) !== stripSlash(new URL(options.baseUrl).href))
      throw new CliError('OAUTH_ISSUER_MISMATCH', t.t('oauth.issuerMismatch', { origin, issuer }), {
        details: { issuer },
      });
    const protectedResource = await getJson(wellKnown(options.baseUrl, 'oauth-protected-resource'), signal);

    const authorizationEndpoint = requireString(server, 'authorization_endpoint');
    const tokenEndpoint = requireString(server, 'token_endpoint');
    const registration = server['registration_endpoint'];
    const registrationEndpoint = typeof registration === 'string' && registration !== '' ? registration : undefined;
    const resource = requireString(protectedResource, 'resource');

    const named: readonly (readonly [string, string | undefined])[] = [
      ['authorization_endpoint', authorizationEndpoint],
      ['token_endpoint', tokenEndpoint],
      ['registration_endpoint', registrationEndpoint],
      ['resource', resource],
    ];
    const present = named.filter((entry): entry is readonly [string, string] => entry[1] !== undefined);
    const foreign = present.filter(([, value]) => {
      try {
        return new URL(value).origin !== origin;
      } catch {
        return true;
      }
    });
    if (foreign.length > 0) {
      const keys = foreign.map(([key]) => key);
      throw new CliError('OAUTH_FOREIGN_ENDPOINT', t.t('oauth.foreignEndpoint', { origin, keys: keys.join(', ') }), {
        details: { keys },
      });
    }
    present.forEach(([key, value]) => assertTrusted(value, key));
    return { authorizationEndpoint, tokenEndpoint, registrationEndpoint, resource };
  };

  const register = async (endpoints: Endpoints, signal: AbortSignal): Promise<string> => {
    if (endpoints.registrationEndpoint === undefined) {
      throw new CliError(
        'OAUTH_REGISTRATION_FAILED',
        t.t('oauth.registrationFailed', { reason: 'no registration_endpoint' }),
      );
    }
    const failure = (reason: string): CliError =>
      new CliError('OAUTH_REGISTRATION_FAILED', t.t('oauth.registrationFailed', { reason }));
    const response = await send(
      endpoints.registrationEndpoint,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          client_name: options.clientName,
          redirect_uris: options.ports.map(redirectUriFor),
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
        signal,
      },
      failure,
    );
    if (!response.ok) throw failure(`HTTP ${response.status}`);
    const body = await readJson(response, requestFailure(endpoints.registrationEndpoint, failure));
    if (body === null) throw failure('not a JSON object');
    return requireString(body, 'client_id');
  };

  const requirePrepared = (): Prepared => {
    if (prepared === undefined)
      throw new Error('oauth2Provider: prepare() must run before authorizeUrl() and exchange()');
    return prepared;
  };

  const credentialFrom = (
    body: Json,
    base: Pick<OAuth2Credential, 'clientId' | 'resource' | 'tokenEndpoint'>,
    previousRefresh: string | undefined,
    fallbackScope: string,
  ): OAuth2Credential => {
    const refresh = body['refresh_token'];
    const refreshToken = typeof refresh === 'string' && refresh !== '' ? refresh : previousRefresh;
    if (refreshToken === undefined)
      throw new CliError('OAUTH_INVALID_RESPONSE', t.t('oauth.invalidResponse', { field: 'refresh_token' }), {
        details: { field: 'refresh_token' },
      });
    const expiresIn = body['expires_in'];
    return {
      clientId: base.clientId,
      resource: base.resource,
      tokenEndpoint: base.tokenEndpoint,
      accessToken: requireString(body, 'access_token'),
      refreshToken,
      expiresAt:
        now() +
        (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn >= 0 ? expiresIn : 3_600) * 1_000,
      scope: typeof body['scope'] === 'string' ? body['scope'] : fallbackScope,
    };
  };

  const isStaleClient = (error: unknown): boolean => {
    // Either the token endpoint said so, or the callback came back with the same `error=`.
    if (!isCliError(error) || (error.code !== 'OAUTH_TOKEN_FAILED' && error.code !== 'AUTH_DENIED')) return false;
    // A pre-registered client (no registration endpoint) cannot be replaced: report the error as it is.
    if (prepared !== undefined && prepared.registrationEndpoint === undefined) return false;
    const oauthError = error.details['oauthError'];
    return typeof oauthError === 'string' && CLIENT_ERRORS.has(oauthError);
  };

  const refresh: RefreshSpec<OAuth2Credential> = {
    needsRefresh: (credential, nowMs) => credential.expiresAt - nowMs <= marginMs,
    sameGrant: (a, b) => a.refreshToken === b.refreshToken && a.accessToken === b.accessToken,
    endpointOf: (credential) => credential.tokenEndpoint,
    ...(options.onDeadGrant === undefined ? {} : { onDeadGrant: options.onDeadGrant }),
    ...(options.refreshTimeoutMs === undefined ? {} : { timeoutMs: options.refreshTimeoutMs }),
    isDeadGrant: (error) => isCliError(error) && error.code === 'REFRESH_FAILED' && error.details['deadGrant'] === true,
    refresh: async (credential, signal) => {
      // The stored endpoint receives the refresh token: it must still be ours.
      // Both come from the credentials file; the base URL is the one the user trusts now.
      const endpoint = credential.tokenEndpoint;
      assertSecure(options.baseUrl);
      const originOf = (value: string): string | undefined => {
        try {
          return new URL(value).origin;
        } catch {
          return undefined;
        }
      };
      const foreign = (
        [
          ['token_endpoint', endpoint],
          ['resource', credential.resource],
        ] as const
      )
        .filter(([, value]) => originOf(value) !== origin)
        .map(([key]) => key);
      if (foreign.length > 0) {
        throw new CliError(
          'OAUTH_FOREIGN_ENDPOINT',
          t.t('oauth.foreignEndpoint', { origin, keys: foreign.join(', ') }),
          { details: { keys: foreign, url: endpoint } },
        );
      }
      assertTrusted(endpoint, 'token_endpoint');
      assertTrusted(credential.resource, 'resource');
      const refreshFailure = (error: unknown): CliError => {
        const name = (error as { name?: unknown } | null)?.name;
        const timedOut = name === 'AbortError' || name === 'TimeoutError' || signal.aborted;
        return new CliError(
          'REFRESH_FAILED',
          timedOut
            ? t.t('refresh.timeout', { endpoint })
            : t.t('refresh.network', { endpoint, reason: reasonOf(error) }),
          { cause: error, details: { endpoint } },
        );
      };
      let response: Response;
      try {
        response = await doFetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: credential.refreshToken,
            client_id: credential.clientId,
            resource: credential.resource,
          }),
          redirect: 'error',
          signal,
        });
      } catch (error) {
        throw refreshFailure(error);
      }
      const body = await readJson(response, refreshFailure);
      if (!response.ok) {
        const oauthError = oauthErrorOf(body);
        const deadGrant =
          deadStatuses.includes(response.status) || (oauthError !== undefined && DEAD_GRANT_ERRORS.has(oauthError));
        throw new CliError('REFRESH_FAILED', t.t('refresh.failed', { status: response.status }), {
          details: { status: response.status, deadGrant, ...(oauthError === undefined ? {} : { oauthError }) },
        });
      }
      if (body === null)
        throw new CliError('OAUTH_INVALID_RESPONSE', t.t('oauth.invalidResponse', { field: 'access_token' }), {
          details: { field: 'access_token' },
        });
      return credentialFrom(body, credential, credential.refreshToken, credential.scope);
    },
  };

  return {
    loopbackPorts: options.ports,
    refresh,
    isStaleClient,
    timeoutHint: t.t('auth.timeoutStaleClientHint'),
    invalidateClient: async () => {
      forceNew = true;
      prepared = undefined;
      pendingClientId = undefined;
      await options.saveClientId(undefined);
    },
    commit: async () => {
      const id = pendingClientId;
      if (id === undefined) return;
      await options.saveClientId(id);
      pendingClientId = undefined;
      forceNew = false;
    },
    prepare: async (signal) => {
      const endpoints = await discover(signal);
      const stored = forceNew ? undefined : (pendingClientId ?? (await options.loadClientId()));
      const clientId = stored !== undefined && stored !== '' ? stored : await register(endpoints, signal);
      if (stored === undefined || stored === '') pendingClientId = clientId;
      prepared = { ...endpoints, clientId };
    },
    authorizeUrl: ({ redirectUri, state, pkce }) => {
      const p = requirePrepared();
      const url = new URL(p.authorizationEndpoint);
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: p.clientId,
        redirect_uri: redirectUri,
        resource: p.resource,
        scope: options.scopes.join(' '),
        code_challenge: pkce.challenge,
        code_challenge_method: pkce.method,
        state,
      });
      // Ours replace any parameter of the same name the endpoint URL already carries.
      params.forEach((value, key) => url.searchParams.set(key, value));
      return url.toString();
    },
    exchange: async ({ code, verifier, redirectUri }, signal) => {
      const p = requirePrepared();
      const failure = (reason: string): CliError =>
        new CliError('OAUTH_TOKEN_FAILED', t.t('oauth.tokenFailed', { reason }));
      const response = await send(
        p.tokenEndpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            client_id: p.clientId,
            redirect_uri: redirectUri,
            resource: p.resource,
            code_verifier: verifier,
          }),
          signal,
        },
        failure,
      );
      const body = await readJson(response, requestFailure(p.tokenEndpoint, failure));
      if (!response.ok) {
        const oauthError = oauthErrorOf(body);
        throw new CliError(
          'OAUTH_TOKEN_FAILED',
          t.t('oauth.tokenFailed', {
            reason: `HTTP ${response.status}${oauthError === undefined ? '' : `: ${oauthError}`}`,
          }),
          {
            details: { status: response.status, ...(oauthError === undefined ? {} : { oauthError }) },
          },
        );
      }
      if (body === null) throw failure('not a JSON object');
      return credentialFrom(
        body,
        { clientId: p.clientId, resource: p.resource, tokenEndpoint: p.tokenEndpoint },
        undefined,
        options.scopes.join(' '),
      );
    },
  };
};
