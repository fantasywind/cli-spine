import { createServer, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { isCliError } from '../errors/index.js';
import { createMessages, createTranslator } from '../i18n/index.js';
import { listenLoopback, type LoopbackListener } from './loopback.js';

const messages = createTranslator('demo', createMessages('en'));
const open: LoopbackListener[] = [];

const start = async (extra: Partial<Parameters<typeof listenLoopback>[0]> = {}): Promise<LoopbackListener> => {
  const listener = await listenLoopback({
    ports: 'random',
    state: 'good-state',
    messages,
    clientName: 'Demo <CLI>',
    ...extra,
  });
  open.push(listener);
  return listener;
};

interface Reply {
  readonly status: number;
  readonly body: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

const get = (port: number, path: string, options: { method?: string; host?: string } = {}): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: { host: options.host ?? `127.0.0.1:${port}` },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: res.headers }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });

const rejection = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

afterEach(() => {
  open.splice(0).forEach((l) => l.close());
});

describe('listenLoopback', () => {
  it('binds 127.0.0.1 and reports the redirect URI', async () => {
    const l = await start();
    expect(l.redirectUri).toBe(`http://127.0.0.1:${l.port}/callback`);
  });

  it('resolves with the code for a valid callback and sets the safety headers', async () => {
    const l = await start();
    const reply = await get(l.port, '/callback?code=abc&state=good-state');
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.headers['referrer-policy']).toBe('no-referrer');
    expect(reply.headers['content-security-policy']).toContain("default-src 'none'");
    expect(reply.headers['connection']).toBe('close');
    expect(reply.body).toContain('Demo &lt;CLI&gt;');
    expect(reply.body).not.toContain('<CLI>');
    await expect(l.result).resolves.toEqual({ code: 'abc' });
  });

  it('answers 400 to a wrong Host and keeps waiting', async () => {
    const l = await start();
    expect((await get(l.port, '/callback?code=a&state=good-state', { host: 'evil.test' })).status).toBe(400);
    expect((await get(l.port, '/callback?code=a&state=good-state', { host: `localhost:${l.port}` })).status).toBe(400);
    expect((await get(l.port, '/callback?code=ok&state=good-state')).status).toBe(200);
    await expect(l.result).resolves.toEqual({ code: 'ok' });
  });

  it('rejects POST, a wrong path and a wrong state without ending the wait', async () => {
    const l = await start();
    expect((await get(l.port, '/callback?code=a&state=good-state', { method: 'POST' })).status).toBe(400);
    expect((await get(l.port, '/other?code=a&state=good-state')).status).toBe(404);
    expect((await get(l.port, '/callback?code=a&state=bad')).status).toBe(400);
    expect((await get(l.port, '/callback?code=a')).status).toBe(400);
    expect((await get(l.port, '/callback?code=ok&state=good-state')).status).toBe(200);
    await expect(l.result).resolves.toEqual({ code: 'ok' });
  });

  it('ignores error= with a wrong state', async () => {
    const l = await start();
    expect((await get(l.port, '/callback?error=access_denied&state=bad')).status).toBe(400);
    expect((await get(l.port, '/callback?code=ok&state=good-state')).status).toBe(200);
    await expect(l.result).resolves.toEqual({ code: 'ok' });
  });

  it('turns error=access_denied with the right state into AUTH_DENIED', async () => {
    const l = await start();
    const reply = await get(l.port, '/callback?error=access_denied&state=good-state');
    expect(reply.status).toBe(200);
    const error = await rejection(l.result);
    expect(isCliError(error) && error.code).toBe('AUTH_DENIED');
  });

  it('reports other errors with the oauth error name, cleaned and escaped', async () => {
    const l = await start();
    const description = encodeURIComponent(`<script>x</script>\u001b[31m${'z'.repeat(400)}`);
    const reply = await get(l.port, `/callback?error=invalid_client&error_description=${description}&state=good-state`);
    expect(reply.body).not.toContain('<script>');
    expect(reply.body).not.toContain('\u001b');
    const error = await rejection(l.result);
    expect(isCliError(error) && error.code).toBe('AUTH_DENIED');
    expect(isCliError(error) && error.details['oauthError']).toBe('invalid_client');
    expect((error as Error).message.length).toBeLessThan(400);
    expect((error as Error).message).not.toContain('\u001b');
  });

  it('answers 400 to every request after the first valid callback, and escapes quotes', async () => {
    const l = await start({ clientName: `A"B'C&` });
    const first = await get(l.port, '/callback?code=one&state=good-state');
    expect(first.body).toContain('A&quot;B&#39;C&amp;');
    const second = await get(l.port, '/callback?code=two&state=good-state').catch(() => undefined);
    if (second !== undefined) {
      expect(second.status).toBe(400);
      expect(second.body).not.toContain('signed in');
    }
    await expect(l.result).resolves.toEqual({ code: 'one' });
  });

  it('survives a malformed request target', async () => {
    const l = await start();
    const raw = await new Promise<string>((resolve) => {
      const socket = createConnection(l.port, '127.0.0.1', () =>
        socket.write(`GET http://[bad/callback HTTP/1.1\r\nHost: 127.0.0.1:${l.port}\r\n\r\n`),
      );
      let data = '';
      socket.on('data', (c) => (data += c.toString()));
      socket.on('close', () => resolve(data));
      socket.on('error', () => resolve(data));
      setTimeout(() => socket.destroy(), 500);
    });
    expect(raw === '' || /HTTP\/1\.1 4\d\d/.test(raw)).toBe(true);
    expect((await get(l.port, '/callback?code=ok&state=good-state')).status).toBe(200);
  });

  it('times out with AUTH_TIMEOUT and appends the hint', async () => {
    const l = await start({ timeoutMs: 30, timeoutHint: 'Register again.' });
    const error = await rejection(l.result);
    expect(isCliError(error) && error.code).toBe('AUTH_TIMEOUT');
    expect((error as Error).message).toContain('Register again.');
  });

  it('times out without a hint when none is given', async () => {
    const l = await start({ timeoutMs: 30 });
    const error = await rejection(l.result);
    expect((error as Error).message).not.toContain('Register');
  });

  it('rejects with CANCELLED when closed early', async () => {
    const l = await start();
    l.close();
    const error = await rejection(l.result);
    expect(isCliError(error) && error.code).toBe('CANCELLED');
  });

  it('honours a custom callback path', async () => {
    const l = await start({ callbackPath: '/cb' });
    expect(l.redirectUri.endsWith('/cb')).toBe(true);
    expect((await get(l.port, '/callback?code=a&state=good-state')).status).toBe(404);
    expect((await get(l.port, '/cb?code=a&state=good-state')).status).toBe(200);
  });

  it('tries fixed ports in order and fails with LOGIN_PORT_BUSY when all are taken', async () => {
    const blockers = await Promise.all(
      [0, 0].map(
        () =>
          new Promise<{ close: () => void; port: number }>((resolve) => {
            const s = createServer();
            s.listen(0, '127.0.0.1', () =>
              resolve({ close: () => s.close(), port: (s.address() as { port: number }).port }),
            );
          }),
      ),
    );
    try {
      const [a, b] = blockers as [(typeof blockers)[number], (typeof blockers)[number]];
      const error = await rejection(listenLoopback({ ports: [a.port, b.port], state: 's', messages, clientName: 'x' }));
      expect(isCliError(error) && error.code).toBe('LOGIN_PORT_BUSY');
      a.close();
      await new Promise((r) => setTimeout(r, 50));
      const l = await start({ ports: [a.port, b.port] });
      expect(l.port).toBe(a.port);
    } finally {
      blockers.forEach((b) => b.close());
    }
  });
});

describe('listenLoopback state', () => {
  it('refuses an empty state', async () => {
    await expect(
      listenLoopback({ ports: [0], state: '', messages: createTranslator('x', createMessages('en')), clientName: 'x' }),
    ).rejects.toThrow(RangeError);
  });
});

describe('listenLoopback options', () => {
  const messages = createTranslator('x', createMessages('en'));
  it.each([{ timeoutMs: Number.NaN }, { timeoutMs: 0 }, { callbackPath: 'callback' }])('refuses %j', async (extra) => {
    await expect(listenLoopback({ ports: [0], state: 'state-1', messages, clientName: 'x', ...extra })).rejects.toThrow(
      RangeError,
    );
  });
});
