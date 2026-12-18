import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { browserCommandFor, openInBrowser } from './browser.js';
import { challengeOf, confirmationCodeOf, newPkce } from './pkce.js';

describe('pkce', () => {
  it('matches the RFC 7636 appendix B vector', () => {
    expect(challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('creates a verifier whose challenge matches, and a fresh one each time', () => {
    const a = newPkce();
    const b = newPkce();
    expect(a.method).toBe('S256');
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.challenge).toBe(challengeOf(a.verifier));
    expect(a.verifier).not.toBe(b.verifier);
  });

  it('derives a 6-character upper-case confirmation code', () => {
    expect(confirmationCodeOf('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe('0D299B');
  });
});

describe('browser', () => {
  it('picks the command per platform and never goes through cmd.exe', () => {
    expect(browserCommandFor('https://x.test/a?b=1&c=2', 'darwin')).toMatchObject({
      command: 'open',
      args: ['https://x.test/a?b=1&c=2'],
    });
    expect(browserCommandFor('https://x.test/a?b=1&c=2', 'linux')).toMatchObject({ command: 'xdg-open' });
    const win = browserCommandFor('https://x.test/a?b=1&c=2', 'win32');
    expect(win).toEqual({
      command: 'rundll32',
      args: ['url.dll,FileProtocolHandler', 'https://x.test/a?b=1&c=2'],
      windowsVerbatimArguments: false,
    });
  });

  const fakeSpawn = (event: 'spawn' | 'error'): ((c: string, a: readonly string[], o: SpawnOptions) => ChildProcess) =>
    vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      queueMicrotask(() => child.emit(event, new Error('boom')));
      return child as unknown as ChildProcess;
    });

  it('resolves true when the program starts and false when it cannot', async () => {
    const ok = fakeSpawn('spawn');
    await expect(openInBrowser('https://x.test/', { platform: 'linux', spawn: ok })).resolves.toBe(true);
    expect(ok).toHaveBeenCalledWith('xdg-open', ['https://x.test/'], expect.objectContaining({ stdio: 'ignore' }));
    await expect(openInBrowser('https://x.test/', { platform: 'linux', spawn: fakeSpawn('error') })).resolves.toBe(
      false,
    );
  });

  it('refuses anything that is not an http(s) URL and survives a throwing spawn', async () => {
    await expect(openInBrowser('file:///etc/passwd')).resolves.toBe(false);
    await expect(openInBrowser('not a url')).resolves.toBe(false);
    const throwing = (): ChildProcess => {
      throw new Error('nope');
    };
    await expect(openInBrowser('https://x.test/', { spawn: throwing })).resolves.toBe(false);
  });
});
