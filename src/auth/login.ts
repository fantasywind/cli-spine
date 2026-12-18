import { randomBytes } from 'node:crypto';
import type { CredentialStore, RefreshSpec } from '../credentials/index.js';
import { CliError, isCliError } from '../errors/index.js';
import type { Translator } from '../i18n/index.js';
import { openInBrowser } from './browser.js';
import { listenLoopback } from './loopback.js';
import { confirmationCodeOf, newPkce, type Pkce } from './pkce.js';

export interface AuthorizeInput {
  readonly redirectUri: string;
  readonly state: string;
  readonly pkce: Pkce;
  readonly port: number;
}

export interface ExchangeInput {
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
}

export interface AuthProvider<C> {
  /** Discovery and (when needed) registration; the provider persists what it learns. */
  prepare?(signal: AbortSignal): Promise<void>;
  authorizeUrl(input: AuthorizeInput): string;
  exchange(input: ExchangeInput, signal: AbortSignal): Promise<C>;
  /** Whether a failed exchange means the registered client is gone. */
  isStaleClient?(error: unknown): boolean;
  /** Forget the client so the next `prepare` registers a new one. */
  invalidateClient?(): Promise<void>;
  readonly loopbackPorts: 'random' | readonly number[];
  readonly showConfirmationCode?: boolean;
  /** Appended to the `AUTH_TIMEOUT` message (for example how to register the app again). */
  readonly timeoutHint?: string;
  readonly refresh: RefreshSpec<C>;
  /** Called once the new credential is saved: persist what `prepare` learned (a new client id). */
  commit?(): Promise<void>;
  revoke?(credential: C, signal: AbortSignal): Promise<void>;
}

export interface LoopbackLoginOptions<C> {
  readonly provider: AuthProvider<C>;
  readonly store: CredentialStore<C>;
  readonly profile: string;
  readonly messages: Translator;
  readonly announce: (text: string) => void;
  /** Shown on the page the browser lands on. Default `cli`. */
  readonly clientName?: string;
  readonly openBrowser?: (url: string) => Promise<boolean>;
  /** Waiting for the browser. Default 5 minutes. */
  readonly timeoutMs?: number;
  /** Each of `prepare`, `exchange` and `revoke`. Default 30 s. */
  readonly requestTimeoutMs?: number;
  /** Runs with the new credential before it is saved (for example to look up the account). */
  readonly afterExchange?: (credential: C) => Promise<C>;
  /** Best-effort revoke of the credential this login replaces. */
  readonly revokePrevious?: boolean;
}

const REQUEST_TIMEOUT_MS = 30_000;
const BROWSER_TIMEOUT_MS = 5_000;

const positiveMs = (value: number | undefined, name: string): void => {
  if (value !== undefined && !(Number.isFinite(value) && value > 0))
    throw new RangeError(`${name} must be a positive finite number`);
};

const requestSignal = (ms: number | undefined): AbortSignal => AbortSignal.timeout(ms ?? REQUEST_TIMEOUT_MS);

/** A browser that does not answer in time counts as not opened. */
const openWithin = async (open: (url: string) => Promise<boolean>, url: string): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), BROWSER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => open(url))
        .catch(() => false),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const staleReason = (error: unknown): string => {
  if (isCliError(error)) {
    const oauthError = error.details['oauthError'];
    if (typeof oauthError === 'string') return oauthError;
  }
  return error instanceof Error ? error.message : 'unknown error';
};

/** One authorization round trip: the credential straight from the exchange. */
const authorizeOnce = async <C>(options: LoopbackLoginOptions<C>): Promise<C> => {
  const { provider, messages: t } = options;
  await provider.prepare?.(requestSignal(options.requestTimeoutMs));
  const pkce = newPkce();
  const state = randomBytes(16).toString('base64url');
  const listener = await listenLoopback({
    ports: provider.loopbackPorts,
    state,
    messages: t,
    clientName: options.clientName ?? t.cli,
    ...(provider.timeoutHint === undefined ? {} : { timeoutHint: provider.timeoutHint }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  try {
    const url = provider.authorizeUrl({ redirectUri: listener.redirectUri, state, pkce, port: listener.port });
    // The URL and the code first: opening a browser can take seconds, or fail.
    options.announce(t.t('auth.openUrl', { url }));
    if (provider.showConfirmationCode === true) {
      options.announce(t.t('auth.confirmationCode', { code: confirmationCodeOf(pkce.challenge), port: listener.port }));
    }
    await openWithin(options.openBrowser ?? openInBrowser, url);
    const { code } = await listener.result;
    return await provider.exchange(
      { code, verifier: pkce.verifier, redirectUri: listener.redirectUri },
      requestSignal(options.requestTimeoutMs),
    );
  } finally {
    listener.close();
  }
};

/**
 * The browser login with PKCE, then saving the credential.
 *
 * A client the server no longer knows (the exchange fails with a stale-client
 * error, or the callback carries `error=invalid_client`) is forgotten and the
 * whole flow runs once more: the authorization code is spent, so the person
 * has to approve again. A second failure is `OAUTH_STALE_CLIENT`.
 */
export const runLoopbackLogin = async <C>(options: LoopbackLoginOptions<C>): Promise<C> => {
  const { provider, store, profile, messages: t } = options;
  positiveMs(options.timeoutMs, 'timeoutMs');
  positiveMs(options.requestTimeoutMs, 'requestTimeoutMs');
  // An authorization code can be redeemed once: refuse a damaged file before spending it.
  await store.assertReadable();

  const attempt = async (retried: boolean): Promise<C> => {
    try {
      return await authorizeOnce(options);
    } catch (error) {
      if (provider.invalidateClient === undefined || provider.isStaleClient?.(error) !== true) throw error;
      if (retried) {
        throw new CliError('OAUTH_STALE_CLIENT', t.t('oauth.staleClient', { reason: staleReason(error) }), {
          cause: error,
        });
      }
      options.announce(t.t('auth.staleClientRetry'));
      await provider.invalidateClient();
      return attempt(true);
    }
  };

  const exchanged = await attempt(false);
  // A failure here leaves the stored credential untouched.
  const credential = options.afterExchange === undefined ? exchanged : await options.afterExchange(exchanged);

  const previous = await store.transact(async (tx) => {
    const old = tx.read(profile);
    tx.save(profile, credential);
    return old;
  });
  // The login succeeded: keep a newly registered client before anything slow.
  await Promise.resolve()
    .then(() => provider.commit?.())
    .catch(() => undefined);
  // Outside the lock: the network is never awaited while holding it.
  if (
    options.revokePrevious === true &&
    provider.revoke !== undefined &&
    previous !== null &&
    !provider.refresh.sameGrant(previous, credential)
  ) {
    await Promise.resolve()
      .then(() => provider.revoke?.(previous, requestSignal(options.requestTimeoutMs)))
      .catch(() => undefined);
  }
  return credential;
};

export interface LogoutOptions<C> {
  readonly provider: AuthProvider<C>;
  readonly store: CredentialStore<C>;
  readonly profile: string;
  /** Also revoke at the server (best effort, after the local credential is gone). */
  readonly revoke?: boolean;
  readonly requestTimeoutMs?: number;
}

export const logout = async <C>(options: LogoutOptions<C>): Promise<{ readonly removed: boolean }> => {
  const { provider, store, profile } = options;
  positiveMs(options.requestTimeoutMs, 'requestTimeoutMs');
  const previous = await store.transact(async (tx) => {
    const old = tx.read(profile);
    if (old !== null) tx.remove(profile);
    return old;
  });
  if (previous === null) return { removed: false };
  if (options.revoke === true && provider.revoke !== undefined) {
    await Promise.resolve()
      .then(() => provider.revoke?.(previous, requestSignal(options.requestTimeoutMs)))
      .catch(() => undefined);
  }
  return { removed: true };
};
