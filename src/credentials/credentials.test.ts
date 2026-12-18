import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runWorker } from '../../test/support/spawn.js';
import { createFileStorage } from '../storage/index.js';
import { CredentialStore, flatCodec, freshCredential, wrappedCodec, type RefreshSpec } from './index.js';

interface Cred {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
}
const isCred = (value: unknown): value is Cred =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Cred).accessToken === 'string' &&
  typeof (value as Cred).refreshToken === 'string' &&
  typeof (value as Cred).expiresAt === 'number';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cli-spine-cred-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const file = (): string => join(dir, 'credentials.json');
const flatStore = (staleMs = 60_000): CredentialStore<Cred> =>
  new CredentialStore({ storage: createFileStorage(dir), codec: flatCodec(isCred), lock: { staleMs, pollMs: 5 } });
const cred = (name: string, expiresInMs = 3_600_000): Cred => ({
  accessToken: `${name}-access`,
  refreshToken: `${name}-refresh`,
  expiresAt: Date.now() + expiresInMs,
});
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('CredentialStore', () => {
  it('reads nothing when there is no file', async () => {
    expect(await flatStore().readAll()).toEqual({});
    expect(await flatStore().read('default')).toBeNull();
  });

  it('saves per profile, keeps other profiles, and writes 0600 in a 0700 folder', async () => {
    const nested = join(dir, 'nested');
    const store = new CredentialStore({ storage: createFileStorage(nested), codec: flatCodec(isCred) });
    await store.save('a', cred('a'));
    await store.save('b', cred('b'));
    await store.remove('a');
    expect(Object.keys(await store.readAll())).toEqual(['b']);
    expect(statSync(join(nested, 'credentials.json')).mode & 0o777).toBe(0o600);
    expect(statSync(nested).mode & 0o777).toBe(0o700);
    expect(readdirSync(nested).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock'))).toEqual([]);
  });

  it('tightens an existing 0644 file to 0600 on write, and leaves the folder mode alone by default', async () => {
    chmodSync(dir, 0o755);
    writeFileSync(file(), '{}', { mode: 0o644 });
    await flatStore().save('a', cred('a'));
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o755);
  });

  it('enforces the folder mode when asked', async () => {
    chmodSync(dir, 0o755);
    const store = new CredentialStore({
      storage: createFileStorage(dir, { enforceDirMode: true }),
      codec: flatCodec(isCred),
    });
    await store.save('a', cred('a'));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('keeps unknown top-level fields and unreadable entries in the wrapped layout', async () => {
    writeFileSync(file(), JSON.stringify({ version: 3, sessions: { old: { accessToken: 'x' }, ok: cred('ok') } }));
    const store = new CredentialStore({ storage: createFileStorage(dir), codec: wrappedCodec('sessions', isCred) });
    expect(await store.read('old')).toBeNull();
    await store.save('new', cred('new'));
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as Record<string, Record<string, unknown>>;
    expect(raw['version']).toBe(3);
    expect(Object.keys(raw['sessions'] ?? {}).sort()).toEqual(['new', 'ok', 'old']);
    await store.remove('old');
    const after = JSON.parse(readFileSync(file(), 'utf8')) as Record<string, Record<string, unknown>>;
    expect(Object.keys(after['sessions'] ?? {}).sort()).toEqual(['new', 'ok']);
  });

  it('keeps unreadable entries in the flat layout', async () => {
    writeFileSync(file(), JSON.stringify({ legacy: { token: 'x' } }));
    await flatStore().save('a', cred('a'));
    expect(Object.keys(JSON.parse(readFileSync(file(), 'utf8')) as object).sort()).toEqual(['a', 'legacy']);
  });

  const corruptCases: readonly (readonly [string, string, 'flat' | 'wrapped'])[] = [
    ['an empty file', '', 'flat'],
    ['only whitespace', '  \n', 'flat'],
    ['truncated JSON', '{"a": {"accessToken": "x"', 'flat'],
    ['a byte order mark', '\ufeff{}', 'flat'],
    ['an array', '[]', 'flat'],
    ['a string', '"x"', 'flat'],
    ['null', 'null', 'flat'],
    ['sessions null', '{"sessions": null}', 'wrapped'],
    ['sessions an array', '{"sessions": []}', 'wrapped'],
    ['no sessions', '{"other": {}}', 'wrapped'],
  ];

  it.each(corruptCases)('refuses %s and never overwrites it', async (_label, content, layout) => {
    writeFileSync(file(), content);
    const store =
      layout === 'flat'
        ? flatStore()
        : new CredentialStore({ storage: createFileStorage(dir), codec: wrappedCodec('sessions', isCred) });
    await expect(store.readAll()).rejects.toMatchObject({ code: 'CREDENTIALS_CORRUPT', details: { location: file() } });
    await expect(store.save('a', cred('a'))).rejects.toMatchObject({ code: 'CREDENTIALS_CORRUPT' });
    await expect(store.assertReadable()).rejects.toMatchObject({ code: 'CREDENTIALS_CORRUPT' });
    expect(readFileSync(file(), 'utf8')).toBe(content);
  });

  it('reports a folder where the file should be, without touching it', async () => {
    mkdirSync(file());
    await expect(flatStore().readAll()).rejects.toMatchObject({ code: 'EISDIR' });
    expect(statSync(file()).isDirectory()).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('reports an unreadable file instead of treating it as empty', async () => {
    writeFileSync(file(), JSON.stringify({ a: cred('a') }), { mode: 0o000 });
    await expect(flatStore().readAll()).rejects.toMatchObject({ code: 'EACCES' });
    chmodSync(file(), 0o600);
  });

  it('ignores a leftover temp file from a crashed writer', async () => {
    writeFileSync(join(dir, 'credentials.json.123.abc.tmp'), '{"half');
    const value = cred('a');
    await flatStore().save('a', value);
    expect(await flatStore().read('a')).toEqual(value);
  });

  it('leaves the old file and no temp file when the rename fails', async () => {
    await flatStore().save('a', cred('a'));
    const before = readFileSync(file(), 'utf8');
    const storage = createFileStorage(dir, { fileName: () => 'target' });
    mkdirSync(join(dir, 'target'));
    writeFileSync(join(dir, 'target', 'keep'), 'x');
    await expect(storage.write('x', 'data')).rejects.toThrow();
    expect(readFileSync(file(), 'utf8')).toBe(before);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('writes nothing when a transaction throws', async () => {
    await flatStore().save('a', cred('a'));
    const before = readFileSync(file(), 'utf8');
    await expect(
      flatStore().transact(async (tx) => {
        tx.save('b', cred('b'));
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(readFileSync(file(), 'utf8')).toBe(before);
  });

  it('rejects storage keys that leave the folder', () => {
    const storage = createFileStorage(dir);
    expect(() => storage.lock('../x')).toThrow(TypeError);
    expect(() => storage.describe('a/b')).toThrow(TypeError);
    expect(() => storage.describe('a\0b')).toThrow(TypeError);
  });
});

const fakeSpec = (overrides: Partial<RefreshSpec<Cred>> = {}): RefreshSpec<Cred> & { calls: number } => {
  const spec = {
    calls: 0,
    needsRefresh: (c: Cred, now: number) => c.expiresAt - now < 60_000,
    sameGrant: (a: Cred, b: Cred) => a.accessToken === b.accessToken && a.refreshToken === b.refreshToken,
    isDeadGrant: (error: unknown) => (error as { dead?: boolean }).dead === true,
    refresh: async (c: Cred) => {
      spec.calls += 1;
      return { ...cred(`${c.refreshToken}+`), refreshToken: `${c.refreshToken}+` };
    },
    ...overrides,
  };
  return spec;
};

describe('freshCredential', () => {
  it('returns a valid credential without taking the lock', async () => {
    const value = cred('p');
    await flatStore().save('p', value);
    const spec = fakeSpec();
    expect(await freshCredential(flatStore(), 'p', spec)).toEqual(value);
    expect(spec.calls).toBe(0);
  });

  it('raises NOT_LOGGED_IN without creating a lock when nothing is stored', async () => {
    await expect(freshCredential(flatStore(), 'p', fakeSpec())).rejects.toMatchObject({ code: 'NOT_LOGGED_IN' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refreshes an expiring credential and saves it', async () => {
    await flatStore().save('p', cred('p', 1_000));
    const spec = fakeSpec();
    const result = await freshCredential(flatStore(), 'p', spec);
    expect(result.refreshToken).toBe('p-refresh+');
    expect((await flatStore().read('p'))?.refreshToken).toBe('p-refresh+');
    expect(spec.calls).toBe(1);
  });

  it('after a 401, skips the refresh when another process already replaced the grant', async () => {
    const rejected = cred('old');
    await flatStore().save('p', cred('new'));
    const spec = fakeSpec();
    expect((await freshCredential(flatStore(), 'p', spec, { rejected })).accessToken).toBe('new-access');
    expect(spec.calls).toBe(0);
  });

  it('after a 401, refreshes when the stored grant is still the rejected one', async () => {
    const rejected = cred('same');
    await flatStore().save('p', rejected);
    const spec = fakeSpec();
    await freshCredential(flatStore(), 'p', spec, { rejected });
    expect(spec.calls).toBe(1);
  });

  it('after a 401, still refreshes a replacement that is itself expiring', async () => {
    await flatStore().save('p', cred('replacement', 1_000));
    const spec = fakeSpec();
    await freshCredential(flatStore(), 'p', spec, { rejected: cred('old') });
    expect(spec.calls).toBe(1);
  });

  it('with a non-rotating refresh token, a new access token counts as already refreshed', async () => {
    const rejected = { accessToken: 'a1', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 };
    await flatStore().save('p', { ...rejected, accessToken: 'a2' });
    const spec = fakeSpec();
    expect((await freshCredential(flatStore(), 'p', spec, { rejected })).accessToken).toBe('a2');
    expect(spec.calls).toBe(0);
  });

  it('removes the credential on a dead grant by default', async () => {
    await flatStore().save('p', cred('p', 1_000));
    await flatStore().save('other', cred('other'));
    const spec = fakeSpec({ refresh: async () => Promise.reject(Object.assign(new Error('revoked'), { dead: true })) });
    await expect(freshCredential(flatStore(), 'p', spec)).rejects.toMatchObject({ code: 'NOT_LOGGED_IN' });
    expect(await flatStore().read('p')).toBeNull();
    expect(await flatStore().read('other')).not.toBeNull();
  });

  it('keeps the credential on a dead grant when asked', async () => {
    await flatStore().save('p', cred('p', 1_000));
    const spec = fakeSpec({
      onDeadGrant: 'keep',
      refresh: async () => Promise.reject(Object.assign(new Error('x'), { dead: true })),
    });
    await expect(freshCredential(flatStore(), 'p', spec)).rejects.toMatchObject({ code: 'NOT_LOGGED_IN' });
    expect(await flatStore().read('p')).not.toBeNull();
  });

  it('leaves the file untouched on any other failure', async () => {
    await flatStore().save('p', cred('p', 1_000));
    const before = readFileSync(file(), 'utf8');
    const spec = fakeSpec({ refresh: async () => Promise.reject(new Error('503')) });
    await expect(freshCredential(flatStore(), 'p', spec)).rejects.toThrow('503');
    expect(readFileSync(file(), 'utf8')).toBe(before);
  });

  it('answers only after the refreshed credential is on disk', async () => {
    await flatStore().save('p', cred('p', 0));
    const fresh = await freshCredential(flatStore(), 'p', fakeSpec());
    expect(JSON.parse(readFileSync(file(), 'utf8'))['p']).toEqual(fresh);
  });

  it('reports a failed write instead of returning a token that was never saved', async () => {
    await flatStore().save('p', cred('p', 0));
    const base = createFileStorage(dir);
    const broken = new CredentialStore<Cred>({
      storage: { ...base, write: async () => Promise.reject(new Error('disk full')) },
      codec: flatCodec(isCred),
      lock: { staleMs: 60_000 },
    });
    await expect(freshCredential(broken, 'p', fakeSpec())).rejects.toThrow('disk full');
  });

  it('refuses a nested transaction on the same store', async () => {
    const store = flatStore();
    await expect(store.transact(async () => store.save('p', cred('p')))).rejects.toMatchObject({ code: 'LOCK_NESTED' });
    expect(await store.read('p')).toBeNull();
  });

  it('refuses a refresh timeout that could outlast the lock', async () => {
    await flatStore().save('p', cred('p', 1_000));
    await expect(freshCredential(flatStore(10_000), 'p', fakeSpec({ timeoutMs: 8_000 }))).rejects.toThrow(RangeError);
  });

  it('two concurrent calls in one process refresh once', async () => {
    await flatStore().save('p', cred('p', 1_000));
    const spec = fakeSpec({
      refresh: async (c) => {
        spec.calls += 1;
        await sleep(100);
        return { ...cred('n'), refreshToken: `${c.refreshToken}+` };
      },
    });
    const store = flatStore();
    const [a, b] = await Promise.all([freshCredential(store, 'p', spec), freshCredential(store, 'p', spec)]);
    expect(spec.calls).toBe(1);
    expect(a.accessToken).toBe(b.accessToken);
  });

  it('on timeout, answers at once but keeps the lock until a late success is saved', async () => {
    await flatStore().save('p', cred('p', 1_000));
    let release: (value: Cred) => void = () => undefined;
    const spec = fakeSpec({
      timeoutMs: 200,
      refresh: () =>
        new Promise<Cred>((resolve) => {
          release = resolve;
        }),
    });
    const store = flatStore(2_000);
    const started = Date.now();
    await expect(freshCredential(store, 'p', spec)).rejects.toMatchObject({ code: 'REFRESH_FAILED' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(statSync(join(dir, 'credentials.lock')).isDirectory()).toBe(true);
    release(cred('late'));
    await sleep(100);
    expect((await store.read('p'))?.accessToken).toBe('late-access');
    await expect(store.save('q', cred('q'))).resolves.toBeUndefined();
  });

  it('gives the lock up after the hold limit and never writes a result that arrives later', async () => {
    await flatStore().save('p', cred('p', 1_000));
    let release: (value: Cred) => void = () => undefined;
    const spec = fakeSpec({
      timeoutMs: 100,
      refresh: () =>
        new Promise<Cred>((resolve) => {
          release = resolve;
        }),
    });
    const store = flatStore(1_000);
    await expect(freshCredential(store, 'p', spec)).rejects.toMatchObject({ code: 'REFRESH_FAILED' });
    await sleep(900);
    await store.save('p', cred('newer'));
    release(cred('too-late'));
    await sleep(100);
    expect((await store.read('p'))?.accessToken).toBe('newer-access');
  });
});

interface TokenServer {
  readonly url: string;
  readonly stats: { total: number; maxInFlight: number; inFlight: number; received: string[] };
  close(): Promise<void>;
}

/** A token endpoint that rotates refresh tokens and counts concurrent requests. */
const tokenServer = async (delayMs: (n: number) => number): Promise<TokenServer> => {
  const stats = { total: 0, maxInFlight: 0, inFlight: 0, received: [] as string[] };
  let valid = 'seed-refresh';
  const server: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on('end', () => {
      stats.total += 1;
      stats.inFlight += 1;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      stats.received.push(body);
      const n = stats.total;
      const ok = body === valid;
      if (ok) valid = `rotated-${n}`;
      setTimeout(() => {
        stats.inFlight -= 1;
        if (!ok) {
          response.writeHead(400).end();
          return;
        }
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ access: `access-${n}`, refresh: `rotated-${n}` }));
      }, delayMs(n));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`,
    stats,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
};

const seed = (): void => {
  writeFileSync(
    file(),
    JSON.stringify({ default: { accessToken: 'seed-access', refreshToken: 'seed-refresh', expiresAt: 0 } }),
  );
};

describe('refresh races across processes', () => {
  it('eight processes refreshing at once send the refresh token exactly once', async () => {
    seed();
    const server = await tokenServer(() => 150);
    try {
      const runs = Array.from({ length: 8 }, () => runWorker('fresh-credential.ts', [dir, server.url, '5000']));
      const results = await Promise.all(runs.map((run) => run.done));
      const answers = results.map(
        (result) => JSON.parse(result.stdout.trim()) as { ok: boolean; accessToken?: string },
      );
      expect(answers.every((answer) => answer.ok)).toBe(true);
      expect(new Set(answers.map((answer) => answer.accessToken))).toEqual(new Set(['access-1']));
      expect(server.stats.total).toBe(1);
      expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ default: { refreshToken: 'rotated-1' } });
    } finally {
      await server.close();
    }
  });

  it('after a timeout, a second process waits instead of sending the same token alongside', async () => {
    seed();
    const server = await tokenServer((n) => (n === 1 ? 1_500 : 10));
    try {
      const first = runWorker('fresh-credential.ts', [dir, server.url, '300']);
      const firstAnswer = await new Promise<string>((resolve) =>
        first.child.stdout?.once('data', (chunk: Buffer) => resolve(chunk.toString())),
      );
      expect(JSON.parse(firstAnswer)).toMatchObject({ ok: false, code: 'REFRESH_FAILED' });
      const second = runWorker('fresh-credential.ts', [dir, server.url, '5000']);
      const secondResult = await second.done;
      await first.done;
      expect(server.stats.maxInFlight).toBe(1);
      expect(server.stats.total).toBe(1);
      expect(JSON.parse(secondResult.stdout.trim())).toEqual({ ok: true, accessToken: 'access-1' });
    } finally {
      await server.close();
    }
  });

  it('a process killed mid-refresh is taken over at once; the spent token then reads as signed out', async () => {
    seed();
    const server = await tokenServer((n) => (n === 1 ? 5_000 : 10));
    try {
      const first = runWorker('fresh-credential.ts', [dir, server.url, '8000']);
      for (let i = 0; i < 200 && server.stats.total === 0; i += 1) await sleep(20);
      first.child.kill('SIGKILL');
      await first.done;
      const second = await runWorker('fresh-credential.ts', [dir, server.url, '5000']).done;
      expect(JSON.parse(second.stdout.trim())).toEqual({ ok: false, code: 'NOT_LOGGED_IN' });
      expect(server.stats.received).toEqual(['seed-refresh', 'seed-refresh']);
    } finally {
      await server.close();
    }
  });
});
