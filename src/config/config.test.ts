import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileStorage } from '../storage/index.js';
import { ConfigStore } from './index.js';

interface Settings {
  readonly env: string;
}
const validate = (raw: unknown): Settings => {
  if (typeof raw !== 'object' || raw === null || typeof (raw as Settings).env !== 'string') throw new TypeError('bad');
  return raw as Settings;
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cli-spine-config-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('ConfigStore', () => {
  const store = (onCorrupt?: 'throw' | 'empty'): ConfigStore<Settings> =>
    new ConfigStore({
      storage: createFileStorage(dir),
      validate,
      defaults: { env: 'dev' },
      ...(onCorrupt ? { onCorrupt } : {}),
    });

  it('returns defaults, updates under the lock, and reads back', async () => {
    expect(await store().read()).toEqual({ env: 'dev' });
    await store().update((current) => ({ ...current, env: 'prod' }));
    expect(await store().read()).toEqual({ env: 'prod' });
    expect(store().location).toBe(join(dir, 'config.json'));
  });

  it('throws CONFIG_CORRUPT by default and falls back to defaults when asked', async () => {
    writeFileSync(join(dir, 'config.json'), '{"env": 3}');
    await expect(store().read()).rejects.toMatchObject({ code: 'CONFIG_CORRUPT' });
    await expect(store().update((c) => c)).rejects.toMatchObject({ code: 'CONFIG_CORRUPT' });
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe('{"env": 3}');
    writeFileSync(join(dir, 'config.json'), 'not json');
    expect(await store('empty').read()).toEqual({ env: 'dev' });
  });

  it('serialises concurrent updates', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ env: '' }));
    await Promise.all(Array.from({ length: 10 }, (_, i) => store().update((c) => ({ env: `${c.env}${i % 10}` }))));
    expect((await store().read()).env).toHaveLength(10);
  });
});

const tempDir = (): string => mkdtempSync(join(tmpdir(), 'cfg-r5-'));

describe('round-5 details', () => {
  it('returns a copy of the defaults', async () => {
    const store = new ConfigStore({
      storage: createFileStorage(tempDir()),
      validate: (raw) => raw as { list: string[] },
      defaults: { list: [] as string[] },
    });
    (await store.read()).list.push('x');
    expect((await store.read()).list).toEqual([]);
  });

  it('refuses bad lock options at construction', () => {
    expect(
      () =>
        new ConfigStore({
          storage: createFileStorage(tempDir()),
          validate: (raw) => raw as object,
          defaults: {},
          lock: { staleMs: -1 },
        }),
    ).toThrow(RangeError);
  });
});
