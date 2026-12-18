import type { StorageBackend } from '../storage/index.js';
import { CommandDefinitionError } from './errors.js';
import { pathsOf } from './registry.js';
import type { CommandDefinition, CommandSource, LoadContext } from './types.js';

/** Commands compiled into the tool. Clashes among them are programming errors. */
export const localSource = <Ctx, Env = undefined>(
  commands: readonly CommandDefinition<Ctx>[],
  id = 'local',
): CommandSource<Ctx, Env> => ({
  id,
  kind: 'local',
  load: async () => commands,
});

export interface CachedList<Item, Meta> {
  readonly format: 1;
  readonly savedAt: string;
  readonly meta: Meta;
  readonly items: readonly Item[];
}

export interface CachedListSnapshot<Item, Meta> {
  readonly items: readonly Item[];
  readonly meta: Meta;
  /** When the cache was written; null for the built-in fallback. */
  readonly savedAt: string | null;
  readonly fromCache: boolean;
}

export interface CachedListOptions<Ctx, Item, Meta, Env> {
  readonly id: string;
  readonly storage: StorageBackend;
  /** Storage key (a plain file-safe name) for the current profile or server. */
  readonly cacheKey: (env: Env) => string | Promise<string>;
  /** `null` when the item is not in the shape this version understands. */
  readonly decodeItem: (raw: unknown) => Item | null;
  readonly decodeMeta: (raw: unknown) => Meta | null;
  /** Say whether a readable cache still applies (for example, same server address). */
  readonly isValid: (cache: CachedList<Item, Meta>, env: Env) => boolean | Promise<boolean>;
  /** The built-in list, used whenever there is no usable cache. */
  readonly fallback: (env: Env) => { readonly items: readonly Item[]; readonly meta: Meta };
  readonly toCommands: (snapshot: CachedListSnapshot<Item, Meta>, env: Env) => readonly CommandDefinition<Ctx>[];
  readonly now?: () => Date;
}

export interface CachedListSource<Ctx, Item, Meta, Env> extends CommandSource<Ctx, Env> {
  /** Write a freshly fetched list. Only the tool's explicit sync command calls this; the core never fetches. */
  save(cacheKey: string, items: readonly Item[], meta: Meta): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Commands from a list the tool saved on disk, else a built-in list. It only
 * ever reads local storage: a missing, unreadable, outdated or invalid cache
 * is a cache miss, never an error, and nothing here touches the network.
 */
export const cachedListSource = <Ctx, Item, Meta, Env = undefined>(
  options: CachedListOptions<Ctx, Item, Meta, Env>,
): CachedListSource<Ctx, Item, Meta, Env> => {
  const readCache = async (env: Env): Promise<CachedList<Item, Meta> | null> => {
    try {
      const raw = await options.storage.read(await options.cacheKey(env));
      if (raw === null) return null;
      const parsed: unknown = JSON.parse(raw);
      if (
        !isRecord(parsed) ||
        parsed['format'] !== 1 ||
        typeof parsed['savedAt'] !== 'string' ||
        !Array.isArray(parsed['items'])
      )
        return null;
      const meta = options.decodeMeta(parsed['meta']);
      const items = (parsed['items'] as readonly unknown[]).map((item) => options.decodeItem(item));
      if (meta === null || items.some((item) => item === null)) return null;
      const cache: CachedList<Item, Meta> = {
        format: 1,
        savedAt: parsed['savedAt'],
        meta,
        items: items as readonly Item[],
      };
      return (await options.isValid(cache, env)) ? cache : null;
    } catch {
      return null;
    }
  };
  return {
    id: options.id,
    kind: 'remote',
    load: async (ctx: LoadContext<Env>) => {
      const cache = await readCache(ctx.env);
      const fromFallback = (): CachedListSnapshot<Item, Meta> => ({
        ...options.fallback(ctx.env),
        savedAt: null,
        fromCache: false,
      });
      if (cache === null) return options.toCommands(fromFallback(), ctx.env);
      try {
        return options.toCommands(
          { items: cache.items, meta: cache.meta, savedAt: cache.savedAt, fromCache: true },
          ctx.env,
        );
      } catch (error) {
        // A cache that does not turn into valid commands is a cache miss too.
        ctx.warn?.(
          `Source ${options.id}: the cached list was not usable (${error instanceof Error ? error.message : String(error)}); using the built-in list.`,
        );
        return options.toCommands(fromFallback(), ctx.env);
      }
    },
    save: async (cacheKey, items, meta) => {
      const body: CachedList<Item, Meta> = {
        format: 1,
        savedAt: (options.now?.() ?? new Date()).toISOString(),
        meta,
        items,
      };
      await options.storage.write(cacheKey, `${JSON.stringify(body)}\n`);
    },
  };
};

export interface ComposeOptions {
  /** `first-wins`: keep the earlier command; `error`: throw. */
  readonly onConflict: 'first-wins' | 'error';
}

/** Several sources as one, in order. */
export const composeSources = <Ctx, Env = undefined>(
  sources: readonly CommandSource<Ctx, Env>[],
  options: ComposeOptions,
): CommandSource<Ctx, Env> => ({
  id: sources.map((source) => source.id).join('+'),
  kind: sources.every((source) => source.kind === 'local') ? 'local' : 'remote',
  load: async (ctx) => {
    const lists = await Promise.all(sources.map((source) => source.load(ctx)));
    return lists.flat().reduce<readonly CommandDefinition<Ctx>[]>((kept, command) => {
      const mine = new Set(pathsOf(command).map((path) => path.join(' ')));
      const clash = kept.find((other) => pathsOf(other).some((path) => mine.has(path.join(' '))));
      if (clash === undefined) return [...kept, command];
      if (options.onConflict === 'error')
        throw new CommandDefinitionError(`Command "${command.path.join(' ')}" is defined by more than one source.`);
      return kept;
    }, []);
  },
});
