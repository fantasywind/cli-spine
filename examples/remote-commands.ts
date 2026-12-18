// Commands that come from a catalogue the tool synced earlier: read from disk, never fetched while running.
import { createErrorMap, createMessages, defineNamespace, DEFAULT_OUTPUT_SPEC } from 'cli-spine';
import {
  cachedListSource,
  composeSources,
  defineCommand,
  fromJsonSchema,
  localSource,
  runCli,
} from 'cli-spine/command';
import type { CommandDefinition } from 'cli-spine/command';
import { createFileStorage } from 'cli-spine/storage';

interface Item {
  readonly name: string;
  readonly summary: string;
}
interface Meta {
  readonly server: string;
}

const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });
const storage = createFileStorage(namespace.paths(process.env).cacheDir);

const toCommand = (item: Item): CommandDefinition<undefined> =>
  defineCommand<undefined>({
    path: ['remote', item.name],
    summary: item.summary,
    args: fromJsonSchema({ type: 'object', properties: {} }),
    mcp: false,
    execute: async () => ({ data: { ran: item.name } }),
  });

const isItem = (raw: unknown): Item | null =>
  typeof raw === 'object' &&
  raw !== null &&
  typeof (raw as Item).name === 'string' &&
  typeof (raw as Item).summary === 'string'
    ? { name: (raw as Item).name, summary: (raw as Item).summary }
    : null;

/** Only the tool's own `sync` command writes the cache, with `catalogue.save(...)`. */
export const catalogue = cachedListSource<undefined, Item, Meta, undefined>({
  id: 'catalogue',
  storage,
  cacheKey: () => 'catalogue',
  decodeItem: isItem,
  decodeMeta: (raw) =>
    typeof raw === 'object' && raw !== null && typeof (raw as Meta).server === 'string'
      ? { server: (raw as Meta).server }
      : null,
  isValid: (cache) => cache.meta.server === 'https://api.example.com',
  fallback: () => ({
    items: [{ name: 'ping', summary: 'Check the server' }],
    meta: { server: 'https://api.example.com' },
  }),
  toCommands: (snapshot) => snapshot.items.map(toCommand),
});

const about = defineCommand<undefined>({
  path: ['about'],
  summary: 'About this tool',
  args: fromJsonSchema({ type: 'object', properties: {} }),
  mcp: false,
  execute: async () => ({ data: { name: 'demo' } }),
});

export const main = (argv: readonly string[]): Promise<number> =>
  runCli<undefined>(argv, {
    namespace,
    version: '1.0.0',
    // On a clash the earlier source wins, so a local command beats a synced one.
    sources: composeSources([localSource([about]), catalogue], { onConflict: 'first-wins' }),
    createContext: () => undefined,
    io: { stdout: process.stdout, stderr: process.stderr },
    output: DEFAULT_OUTPUT_SPEC,
    errorMap: createErrorMap('minimal'),
    messages: createMessages('en'),
    onSourceWarning: (message) => process.stderr.write(`warning: ${message}\n`),
  });
