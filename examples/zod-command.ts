// Commands defined with zod: a list command, a destructive command that asks first, and a middleware.
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import { createErrorMap, createMessages, defineNamespace, DEFAULT_OUTPUT_SPEC, renderTable } from 'cli-spine';
import { defineCommand, localSource, runCli, type Middleware } from 'cli-spine/command';
import { fromZod } from 'cli-spine/zod';

interface Ctx {
  readonly notes: Map<string, string>;
}

const listSchema = z.object({
  limit: z.number().int().default(20).describe('How many notes to show'),
  tag: z.array(z.string()).optional().describe('Only notes with these tags'),
});

const list = defineCommand<Ctx>({
  path: ['note', 'list'],
  aliases: [['notes']],
  summary: 'List notes',
  args: fromZod(listSchema, { shorts: { limit: 'n' } }),
  annotations: { readOnly: true, idempotent: true },
  mcp: true,
  execute: async (input, ctx) => {
    const { limit } = listSchema.parse(input);
    const rows = [...ctx.notes].slice(0, limit).map(([id, title]) => ({ id, title }));
    return {
      data: rows,
      text: renderTable(
        [
          { title: 'ID', value: (row) => row.id },
          { title: 'TITLE', value: (row) => row.title },
        ],
        rows,
        { empty: 'No notes.' },
      ),
      summary: `${rows.length} notes`,
    };
  },
});

const remove = defineCommand<Ctx>({
  path: ['note', 'delete'],
  summary: 'Delete a note',
  args: fromZod(z.object({ id: z.string().describe('Note id') })),
  positionals: ['id'],
  confirm: 'destructive', // the CLI asks first, or needs --yes; MCP clients see destructiveHint
  preview: async (input, ctx) => `Note "${ctx.notes.get(String(input['id'])) ?? '?'}" will be deleted.`,
  mcp: true,
  execute: async (input, ctx) => ({ data: { deleted: ctx.notes.delete(String(input['id'])) } }),
});

const audit: Middleware<Ctx> = async (call, next) => {
  process.stderr.write(`[${call.channel}] ${call.command.path.join(' ')}\n`);
  return next();
};

const askYesNo = async (question: string): Promise<boolean> => {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
};

export const main = (argv: readonly string[]): Promise<number> =>
  runCli<Ctx>(argv, {
    namespace: defineNamespace({ name: 'notes', envPrefix: 'NOTES' }),
    version: '1.0.0',
    sources: localSource([list, remove]),
    createContext: () => ({ notes: new Map([['n1', 'First note']]) }),
    io: { stdout: process.stdout, stderr: process.stderr, confirm: askYesNo },
    output: DEFAULT_OUTPUT_SPEC,
    errorMap: createErrorMap('standard'),
    messages: createMessages('en'),
    middleware: [audit],
  });
