import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorMap } from '../errors/index.js';
import { createMessages } from '../i18n/index.js';
import { createFileStorage, type StorageBackend } from '../storage/index.js';
import { namespace, OUTPUT, type Ctx } from '../../test/support/command-kit.js';
import {
  cachedListSource,
  CommandDefinitionError,
  composeSources,
  defineCommand,
  fromJsonSchema,
  localSource,
  runCli,
  type CommandDefinition,
  type LoadContext,
} from './index.js';

interface Item {
  readonly name: string;
}
interface Meta {
  readonly server: string;
}
interface Env {
  readonly profile: string;
  readonly server: string;
}

const command = (name: string): CommandDefinition<Ctx> =>
  defineCommand<Ctx>({
    path: ['tool', name],
    summary: `tool ${name}`,
    args: fromJsonSchema({ type: 'object', properties: {} }),
    mcp: false,
    execute: async () => ({ data: name }),
  });

const env: Env = { profile: 'default', server: 'https://one.invalid' };
const load = (value: Env = env): LoadContext<Env> => ({ globals: {}, processEnv: {}, purpose: 'dispatch', env: value });
const names = (list: readonly CommandDefinition<Ctx>[]): readonly string[] => list.map((item) => item.path.join(' '));

describe('cachedListSource', () => {
  let dir: string;
  let storage: StorageBackend;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-spine-source-'));
    storage = createFileStorage(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const build = (
    overrides: { isValid?: () => boolean | Promise<boolean> } = {},
  ): ReturnType<typeof cachedListSource<Ctx, Item, Meta, Env>> =>
    cachedListSource<Ctx, Item, Meta, Env>({
      id: 'remote-tools',
      storage,
      cacheKey: async (e) => `tools-${e.profile}`,
      decodeItem: (raw) =>
        typeof raw === 'object' && raw !== null && typeof (raw as Item).name === 'string'
          ? { name: (raw as Item).name }
          : null,
      decodeMeta: (raw) =>
        typeof raw === 'object' && raw !== null && typeof (raw as Meta).server === 'string'
          ? { server: (raw as Meta).server }
          : null,
      isValid: overrides.isValid ?? ((cache, e) => cache.meta.server === e.server),
      fallback: () => ({ items: [{ name: 'builtin' }], meta: { server: 'none' } }),
      toCommands: ({ items, fromCache }) => items.map((item) => command(`${item.name}${fromCache ? '-cached' : ''}`)),
      now: () => new Date('2026-01-02T03:04:05.000Z'),
    });

  it('uses the fallback without a cache', async () => {
    expect(names(await build().load(load()))).toEqual(['tool builtin']);
  });

  it('serves a saved list and writes the documented format', async () => {
    const source = build();
    await source.save('tools-default', [{ name: 'a' }, { name: 'b' }], { server: env.server });
    expect(JSON.parse(readFileSync(join(dir, 'tools-default.json'), 'utf8'))).toEqual({
      format: 1,
      savedAt: '2026-01-02T03:04:05.000Z',
      meta: { server: env.server },
      items: [{ name: 'a' }, { name: 'b' }],
    });
    expect(names(await source.load(load()))).toEqual(['tool a-cached', 'tool b-cached']);
  });

  it('passes the snapshot (savedAt, meta) to toCommands', async () => {
    const seen: unknown[] = [];
    const source = cachedListSource<Ctx, Item, Meta, Env>({
      id: 's',
      storage,
      cacheKey: (e) => `tools-${e.profile}`,
      decodeItem: (raw) => raw as Item,
      decodeMeta: (raw) => raw as Meta,
      isValid: () => true,
      fallback: () => ({ items: [], meta: { server: 'x' } }),
      toCommands: (snapshot) => (seen.push(snapshot), []),
      now: () => new Date(0),
    });
    await source.load(load());
    await source.save('tools-default', [{ name: 'q' }], { server: 'y' });
    await source.load(load());
    expect(seen).toEqual([
      { items: [], meta: { server: 'x' }, savedAt: null, fromCache: false },
      { items: [{ name: 'q' }], meta: { server: 'y' }, savedAt: '1970-01-01T00:00:00.000Z', fromCache: true },
    ]);
  });

  it('falls back when isValid says no (sync or async) or the cache key differs', async () => {
    await build().save('tools-default', [{ name: 'a' }], { server: 'https://other.invalid' });
    expect(names(await build().load(load()))).toEqual(['tool builtin']);
    expect(names(await build({ isValid: async () => false }).load(load()))).toEqual(['tool builtin']);
    expect(names(await build({ isValid: () => true }).load(load()))).toEqual(['tool a-cached']);
    expect(names(await build({ isValid: () => true }).load(load({ ...env, profile: 'other' })))).toEqual([
      'tool builtin',
    ]);
  });

  it.each([
    ['broken JSON', '{nope'],
    ['not an object', '[]'],
    [
      'other format version',
      JSON.stringify({ format: 2, savedAt: 's', meta: { server: env.server }, items: [{ name: 'a' }] }),
    ],
    ['no savedAt', JSON.stringify({ format: 1, meta: { server: env.server }, items: [] })],
    ['items not an array', JSON.stringify({ format: 1, savedAt: 's', meta: { server: env.server }, items: {} })],
    [
      'undecodable item',
      JSON.stringify({ format: 1, savedAt: 's', meta: { server: env.server }, items: [{ name: 'a' }, 5] }),
    ],
    ['undecodable meta', JSON.stringify({ format: 1, savedAt: 's', meta: 7, items: [] })],
  ])('treats a corrupt cache as a miss: %s', async (_label, body) => {
    writeFileSync(join(dir, 'tools-default.json'), body);
    expect(names(await build().load(load()))).toEqual(['tool builtin']);
  });

  it('treats a throwing isValid or storage as a miss', async () => {
    await build().save('tools-default', [{ name: 'a' }], { server: env.server });
    expect(
      names(
        await build({
          isValid: () => {
            throw new Error('x');
          },
        }).load(load()),
      ),
    ).toEqual(['tool builtin']);
    const broken: StorageBackend = {
      ...storage,
      read: async () => {
        throw new Error('disk');
      },
    };
    const source = cachedListSource<Ctx, Item, Meta, Env>({
      id: 'b',
      storage: broken,
      cacheKey: () => 'k',
      decodeItem: () => null,
      decodeMeta: () => null,
      isValid: () => true,
      fallback: () => ({ items: [], meta: { server: '' } }),
      toCommands: () => [command('fb')],
    });
    expect(names(await source.load(load()))).toEqual(['tool fb']);
  });

  it('saves atomically: no temp files, the old content survives a failed write', async () => {
    const source = build();
    await source.save('tools-default', [{ name: 'a' }], { server: env.server });
    expect(readdirSync(dir)).toEqual(['tools-default.json']);
    const failing = cachedListSource<Ctx, Item, Meta, Env>({
      id: 'f',
      storage: {
        ...storage,
        write: async () => {
          throw new Error('disk full');
        },
      },
      cacheKey: () => 'tools-default',
      decodeItem: () => null,
      decodeMeta: () => null,
      isValid: () => true,
      fallback: () => ({ items: [], meta: { server: '' } }),
      toCommands: () => [],
    });
    await expect(failing.save('tools-default', [{ name: 'z' }], { server: '' })).rejects.toThrow('disk full');
    expect(names(await source.load(load()))).toEqual(['tool a-cached']);
    expect(readdirSync(dir)).toEqual(['tools-default.json']);
  });

  it('never calls fetch, including when help is shown and the cache is stale', async () => {
    await build().save('tools-default', [{ name: 'a' }], { server: 'stale' });
    const fetchSpy = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const out: string[] = [];
      const code = await runCli<Ctx, Env>(['--help'], {
        namespace,
        version: '1',
        sources: build(),
        loadContext: () => env,
        createContext: () => ({ calls: [] }),
        io: { stdout: { write: (c) => out.push(c) }, stderr: { write: () => undefined } },
        output: OUTPUT,
        errorMap: createErrorMap('standard'),
        messages: createMessages('en'),
        processEnv: {},
      });
      expect(code).toBe(0);
      expect(out.join('')).toContain('tool builtin');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('localSource and composeSources', () => {
  it('serves its commands as a local source', async () => {
    const source = localSource<Ctx>([command('a')]);
    expect([
      source.id,
      source.kind,
      names(await source.load({ globals: {}, processEnv: {}, purpose: 'help', env: undefined })),
    ]).toEqual(['local', 'local', ['tool a']]);
  });

  it('combines sources in order; first-wins keeps the earlier clash, error throws', async () => {
    const early = localSource<Ctx>([command('a'), command('b')], 'early');
    const late: ReturnType<typeof localSource<Ctx>> = {
      ...localSource<Ctx>([command('b'), command('c')], 'late'),
      kind: 'remote',
    };
    const context = { globals: {}, processEnv: {}, purpose: 'dispatch' as const, env: undefined };
    const merged = composeSources([early, late], { onConflict: 'first-wins' });
    expect([merged.id, merged.kind, names(await merged.load(context))]).toEqual([
      'early+late',
      'remote',
      ['tool a', 'tool b', 'tool c'],
    ]);
    await expect(composeSources([early, late], { onConflict: 'error' }).load(context)).rejects.toBeInstanceOf(
      CommandDefinitionError,
    );
    expect(composeSources([early], { onConflict: 'error' }).kind).toBe('local');
  });
});

describe('cachedListSource: bad cache and decodeItem', () => {
  const memory = (stored: string | null): StorageBackend =>
    ({ kind: 'memory', read: async () => stored, write: async () => undefined }) as unknown as StorageBackend;
  const cache = JSON.stringify({ format: 1, savedAt: 'x', meta: { server: 's' }, items: [{ name: 'bad name' }] });
  const make = (
    stored: string | null,
    toCommands: (fromCache: boolean) => readonly CommandDefinition<Ctx>[],
    decodeItem: (raw: unknown) => Item | null = (raw) => raw as Item,
  ): ReturnType<typeof cachedListSource<Ctx, Item, Meta, Env>> =>
    cachedListSource<Ctx, Item, Meta, Env>({
      id: 'remote-tools',
      storage: memory(stored),
      cacheKey: () => 'k',
      decodeItem,
      decodeMeta: (raw) => raw as Meta,
      isValid: () => true,
      fallback: () => ({ items: [{ name: 'builtin' }], meta: { server: 'none' } }),
      toCommands: (snapshot) => toCommands(snapshot.fromCache),
    });

  it('falls back and warns when the cached list does not become commands', async () => {
    const warnings: string[] = [];
    const source = make(cache, (fromCache) => {
      if (fromCache) throw new CommandDefinitionError('Command path must be words');
      return [command('builtin')];
    });
    const list = await source.load({ ...load(), warn: (message) => void warnings.push(message) });
    expect(names(list)).toEqual(['tool builtin']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('remote-tools');
  });

  it('still throws when the built-in list itself is bad', async () => {
    const source = make(null, () => {
      throw new CommandDefinitionError('broken');
    });
    await expect(source.load(load())).rejects.toThrow('broken');
  });

  it('hands decodeItem only the item', async () => {
    const seen: number[] = [];
    const source = make(
      cache,
      () => [command('x')],
      ((...args: unknown[]): Item => (seen.push(args.length), args[0] as Item)) as (raw: unknown) => Item | null,
    );
    await source.load(load());
    expect(seen).toEqual([1]);
  });
});
