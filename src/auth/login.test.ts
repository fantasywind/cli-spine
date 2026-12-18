import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CredentialStore, flatCodec } from '../credentials/index.js';
import { CliError, isCliError } from '../errors/index.js';
import { createMessages, createTranslator } from '../i18n/index.js';
import { createFileStorage } from '../storage/index.js';
import { logout, runLoopbackLogin, type AuthProvider } from './login.js';

interface Cred {
  readonly access: string;
  readonly refresh: string;
}

const isCred = (v: unknown): v is Cred => typeof v === 'object' && v !== null && 'access' in v && 'refresh' in v;
const messages = createTranslator('demo', createMessages('en'));

let dir = '';
let store: CredentialStore<Cred>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cli-spine-login-'));
  store = new CredentialStore<Cred>({
    storage: createFileStorage(dir),
    codec: flatCodec(isCred),
    translator: messages,
  });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** What the "browser" appends to the redirect URI on each attempt. */
type Script = (state: string, attempt: number) => string;
const approve: Script = (state) => `code=the-code&state=${state}`;

const browser =
  (script: Script): ((url: string) => Promise<boolean>) =>
  async (url) => {
    const u = new URL(url);
    const redirect = u.searchParams.get('redirect_uri') ?? '';
    const state = u.searchParams.get('state') ?? '';
    const attempt = ++counter.n;
    void fetch(`${redirect}?${script(state, attempt)}`).catch(() => undefined);
    return true;
  };
const counter = { n: 0 };
beforeEach(() => {
  counter.n = 0;
});

interface Fake extends AuthProvider<Cred> {
  readonly calls: string[];
}

const fakeProvider = (overrides: Partial<AuthProvider<Cred>> & { exchangeResults?: (Cred | Error)[] } = {}): Fake => {
  const calls: string[] = [];
  const results = overrides.exchangeResults ?? [{ access: 'a1', refresh: 'r1' }];
  const { exchangeResults: _ignored, ...rest } = overrides;
  return {
    calls,
    loopbackPorts: 'random',
    refresh: {
      needsRefresh: () => false,
      sameGrant: (a, b) => a.refresh === b.refresh,
      refresh: async (c) => c,
      isDeadGrant: () => false,
    },
    prepare: async () => void calls.push('prepare'),
    authorizeUrl: ({ redirectUri, state, pkce }) =>
      `http://auth.test/authorize?${new URLSearchParams({ redirect_uri: redirectUri, state, challenge: pkce.challenge })}`,
    exchange: async () => {
      calls.push('exchange');
      const next = results.shift() ?? { access: 'late', refresh: 'late' };
      if (next instanceof Error) throw next;
      return next;
    },
    ...rest,
  };
};

const stale = (): CliError =>
  new CliError('OAUTH_TOKEN_FAILED', 'stale', { details: { oauthError: 'invalid_client' } });
const isStale = (e: unknown): boolean => isCliError(e) && e.details['oauthError'] === 'invalid_client';

const login = (
  provider: AuthProvider<Cred>,
  script: Script = approve,
  extra: Record<string, unknown> = {},
): Promise<Cred> =>
  runLoopbackLogin({
    provider,
    store,
    profile: 'p',
    messages,
    announce: (t) => announced.push(t),
    openBrowser: browser(script),
    ...extra,
  });
const announced: string[] = [];
beforeEach(() => {
  announced.length = 0;
});

describe('runLoopbackLogin', () => {
  it('runs prepare, exchange and saves the credential', async () => {
    const provider = fakeProvider({ showConfirmationCode: true });
    await expect(login(provider)).resolves.toEqual({ access: 'a1', refresh: 'r1' });
    expect(provider.calls).toEqual(['prepare', 'exchange']);
    expect(await store.read('p')).toEqual({ access: 'a1', refresh: 'r1' });
    expect(announced.some((t) => t.includes('http://auth.test/authorize'))).toBe(true);
    expect(announced.some((t) => /Confirmation code [0-9A-F]{6}/.test(t))).toBe(true);
  });

  it('prints the plain URL message when the browser cannot be opened', async () => {
    const provider = fakeProvider();
    const run = login(provider, approve, { openBrowser: async (url: string) => (void browser(approve)(url), false) });
    await run;
    expect(announced[0]).toContain('Sign in with the browser');
  });

  it('treats a browser that never answers as not opened', async () => {
    const provider = fakeProvider();
    let seen = '';
    const run = login(provider, approve, {
      openBrowser: (url: string) => {
        seen = url;
        void browser(approve)(url);
        return new Promise<boolean>(() => undefined);
      },
    });
    await run;
    expect(seen).not.toBe('');
    expect(announced[0]).toContain('Sign in with the browser');
  }, 15_000);

  it('refuses a corrupt credentials file before doing anything', async () => {
    await writeFile(join(dir, 'credentials.json'), '{ nope');
    const provider = fakeProvider();
    const error = await login(provider).catch((e: unknown) => e);
    expect(isCliError(error) && error.code).toBe('CREDENTIALS_CORRUPT');
    expect(provider.calls).toEqual([]);
  });

  it('does not save anything when afterExchange fails', async () => {
    const provider = fakeProvider({ commit: vi.fn(async () => undefined) });
    await expect(
      login(provider, approve, { afterExchange: async () => Promise.reject(new Error('who are you')) }),
    ).rejects.toThrow('who are you');
    expect(await store.read('p')).toBeNull();
    expect(provider.commit).not.toHaveBeenCalled();
  });

  it('saves what afterExchange returns and then commits', async () => {
    const order: string[] = [];
    const provider = fakeProvider({
      commit: async () => {
        order.push(`commit:${(await store.read('p'))?.access ?? 'none'}`);
      },
    });
    await expect(
      login(provider, approve, { afterExchange: async (c: Cred) => ({ ...c, access: 'decorated' }) }),
    ).resolves.toMatchObject({ access: 'decorated' });
    expect(order).toEqual(['commit:decorated']);
  });

  it('forgets a stale client and runs the whole flow once more', async () => {
    const invalidate = vi.fn(async () => undefined);
    const provider = fakeProvider({
      exchangeResults: [stale(), { access: 'a2', refresh: 'r2' }],
      isStaleClient: isStale,
      invalidateClient: invalidate,
    });
    await expect(login(provider)).resolves.toMatchObject({ access: 'a2' });
    expect(provider.calls).toEqual(['prepare', 'exchange', 'prepare', 'exchange']);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(announced.some((t) => t.includes('registering again'))).toBe(true);
  });

  it('retries when the callback itself reports invalid_client', async () => {
    const invalidate = vi.fn(async () => undefined);
    const provider = fakeProvider({
      isStaleClient: isStale,
      invalidateClient: invalidate,
    });
    const script: Script = (state, attempt) =>
      attempt === 1 ? `error=invalid_client&state=${state}` : approve(state, attempt);
    await expect(login(provider, script)).resolves.toMatchObject({ access: 'a1' });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(provider.calls).toEqual(['prepare', 'prepare', 'exchange']);
  });

  it('does not retry on a callback error=invalid_client with a wrong state', async () => {
    const invalidate = vi.fn(async () => undefined);
    const provider = fakeProvider({ isStaleClient: isStale, invalidateClient: invalidate });
    const script: Script = (state, attempt) =>
      attempt === 1 ? `error=invalid_client&state=forged` : approve(state, attempt);
    // The forged callback is ignored (400); a second, genuine one is not sent, so only a timeout ends it.
    const error = await login(provider, script, { timeoutMs: 200 }).catch((e: unknown) => e);
    expect(isCliError(error) && error.code).toBe('AUTH_TIMEOUT');
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('gives up with OAUTH_STALE_CLIENT when the second attempt is stale as well', async () => {
    const provider = fakeProvider({
      exchangeResults: [stale(), stale()],
      isStaleClient: isStale,
      invalidateClient: async () => undefined,
    });
    const error = await login(provider).catch((e: unknown) => e);
    expect(isCliError(error) && error.code).toBe('OAUTH_STALE_CLIENT');
    expect(provider.calls.filter((c) => c === 'exchange')).toHaveLength(2);
    expect(await store.read('p')).toBeNull();
  });

  it('does not retry without invalidateClient', async () => {
    const provider = fakeProvider({ exchangeResults: [stale()], isStaleClient: isStale });
    const error = await login(provider).catch((e: unknown) => e);
    expect(isCliError(error) && error.code).toBe('OAUTH_TOKEN_FAILED');
    expect(provider.calls.filter((c) => c === 'exchange')).toHaveLength(1);
  });

  it('passes AUTH_DENIED through', async () => {
    const provider = fakeProvider();
    const error = await login(provider, (state) => `error=access_denied&state=${state}`).catch((e: unknown) => e);
    expect(isCliError(error) && error.code).toBe('AUTH_DENIED');
  });

  it('appends the provider timeout hint', async () => {
    const provider = fakeProvider({ timeoutHint: 'Use --new-client.' });
    const error = await login(provider, () => 'nothing=1', { timeoutMs: 100, openBrowser: async () => true }).catch(
      (e: unknown) => e,
    );
    expect(isCliError(error) && error.code).toBe('AUTH_TIMEOUT');
    expect((error as Error).message).toContain('Use --new-client.');
  });

  it('revokes the previous credential outside the lock, and only when it is another grant', async () => {
    await store.save('p', { access: 'old', refresh: 'old-r' });
    let lockFree = false;
    const revoked: Cred[] = [];
    const provider = fakeProvider({
      revoke: async (c) => {
        revoked.push(c);
        await store.transact(async () => undefined);
        lockFree = true;
      },
    });
    await login(provider, approve, { revokePrevious: true });
    expect(revoked).toEqual([{ access: 'old', refresh: 'old-r' }]);
    expect(lockFree).toBe(true);
    expect(await store.read('p')).toEqual({ access: 'a1', refresh: 'r1' });
  });

  it('does not revoke without revokePrevious, and swallows a failing revoke', async () => {
    await store.save('p', { access: 'old', refresh: 'old-r' });
    const revoke = vi.fn(async () => Promise.reject(new Error('down')));
    await login(fakeProvider({ revoke }), approve);
    expect(revoke).not.toHaveBeenCalled();
    await store.save('p', { access: 'old2', refresh: 'old-r2' });
    await expect(
      login(fakeProvider({ revoke, exchangeResults: [{ access: 'n', refresh: 'n' }] }), approve, {
        revokePrevious: true,
      }),
    ).resolves.toBeTruthy();
    expect(revoke).toHaveBeenCalledTimes(1);
  });
});

describe('logout', () => {
  it('removes the credential and reports it', async () => {
    await store.save('p', { access: 'a', refresh: 'r' });
    await expect(logout({ provider: fakeProvider(), store, profile: 'p' })).resolves.toEqual({ removed: true });
    expect(await store.read('p')).toBeNull();
    await expect(logout({ provider: fakeProvider(), store, profile: 'p' })).resolves.toEqual({ removed: false });
  });

  it('revokes only on request, outside the lock, and ignores a failing revoke', async () => {
    await store.save('p', { access: 'a', refresh: 'r' });
    const revoke = vi.fn(async () => {
      await store.transact(async () => undefined);
    });
    await logout({ provider: fakeProvider({ revoke }), store, profile: 'p', revoke: true });
    expect(revoke).toHaveBeenCalledTimes(1);
    await store.save('p', { access: 'a', refresh: 'r' });
    await logout({ provider: fakeProvider({ revoke }), store, profile: 'p' });
    expect(revoke).toHaveBeenCalledTimes(1);
    await store.save('p', { access: 'a', refresh: 'r' });
    const failing = vi.fn(async () => Promise.reject(new Error('down')));
    await expect(
      logout({ provider: fakeProvider({ revoke: failing }), store, profile: 'p', revoke: true }),
    ).resolves.toEqual({ removed: true });
  });
});
