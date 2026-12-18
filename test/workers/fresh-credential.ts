// Calls freshCredential against a token server; prints the access token it ends up with.
import { CredentialStore, flatCodec, freshCredential } from '../../src/credentials/index.js';
import { createFileStorage } from '../../src/storage/index.js';

interface Cred {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
}
const isCred = (value: unknown): value is Cred =>
  typeof value === 'object' && value !== null && typeof (value as Cred).refreshToken === 'string';

const [dir, tokenUrl, timeoutArg] = process.argv.slice(2);
const store = new CredentialStore<Cred>({
  storage: createFileStorage(dir!),
  codec: flatCodec(isCred),
  lock: { staleMs: 20_000, pollMs: 5 },
});
try {
  const cred = await freshCredential(store, 'default', {
    needsRefresh: (c, now) => c.expiresAt - now < 1_000,
    sameGrant: (a, b) => a.refreshToken === b.refreshToken,
    isDeadGrant: (error) => (error as { dead?: boolean }).dead === true,
    timeoutMs: Number(timeoutArg ?? 5_000),
    refresh: async (c) => {
      // Deliberately ignores the abort signal.
      const response = await fetch(tokenUrl!, { method: 'POST', body: c.refreshToken });
      if (response.status === 400) throw Object.assign(new Error('dead'), { dead: true });
      const body = (await response.json()) as { access: string; refresh: string };
      return { accessToken: body.access, refreshToken: body.refresh, expiresAt: Date.now() + 3_600_000 };
    },
  });
  process.stdout.write(`${JSON.stringify({ ok: true, accessToken: cred.accessToken })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, code: (error as { code?: string }).code })}\n`);
}
