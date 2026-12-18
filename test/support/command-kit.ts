import { createErrorMap } from '../../src/errors/index.js';
import { createMessages, type Locale } from '../../src/i18n/index.js';
import { defineNamespace } from '../../src/namespace/index.js';
import { fromJsonSchema, defineCommand, localSource, runCli } from '../../src/command/index.js';
import type { CommandDefinition, CommandOutcome, CommandSource, RunCliOptions } from '../../src/command/index.js';
import type { OutputSpec } from '../../src/output/index.js';

export const namespace = defineNamespace({ name: 'acme', envPrefix: 'ACME', displayName: 'Acme CLI' });

export interface Ctx {
  readonly calls: string[];
}

export const outcome = (data: unknown, extra: Partial<CommandOutcome> = {}): CommandOutcome => ({ data, ...extra });

export const commands = (): readonly CommandDefinition<Ctx>[] => [
  defineCommand<Ctx>({
    path: ['doc', 'list'],
    aliases: [['d', 'ls']],
    summary: 'List documents',
    description: 'Lists every document the organization can see.',
    args: fromJsonSchema(
      {
        type: 'object',
        properties: {
          org: { type: 'string', description: 'Organization' },
          limit: { type: 'integer', description: 'Page size', default: 10 },
          tag: { type: 'array', items: { type: 'string' }, description: 'Tag filter' },
          verbose: { type: 'boolean', description: 'More detail' },
          filter: { type: 'object', description: 'Raw filter' },
          kind: { type: 'string', enum: ['a', 'b'], description: 'Kind' },
        },
        required: ['org'],
      },
      { shorts: { org: 'g' } },
    ),
    mcp: true,
    annotations: { readOnly: true, idempotent: true },
    auth: true,
    execute: async (input) => outcome(input, { text: `listed ${JSON.stringify(input)}`, summary: 'listed' }),
  }),
  defineCommand<Ctx>({
    path: ['doc', 'show'],
    summary: 'Show a document',
    args: fromJsonSchema({
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Document id' },
        rest: { type: 'array', items: { type: 'string' } },
      },
      required: ['id'],
    }),
    positionals: ['id'],
    mcp: true,
    execute: async (input) => outcome(input),
  }),
  defineCommand<Ctx>({
    path: ['doc', 'remove'],
    summary: 'Remove a document',
    args: fromJsonSchema({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }),
    positionals: ['id'],
    confirm: 'destructive',
    preview: async (input, c) => {
      c.calls.push('preview');
      return `Will remove ${String(input['id'])}`;
    },
    mcp: true,
    execute: async (input, c) => {
      c.calls.push('execute');
      return outcome({ removed: input['id'] });
    },
  }),
  defineCommand<Ctx>({
    path: ['doc', 'download'],
    summary: 'Download a document',
    args: fromJsonSchema(
      {
        type: 'object',
        properties: { id: { type: 'string' }, output: { type: 'string', description: 'Target file' } },
        required: ['id'],
      },
      { shorts: { output: 'o' } },
    ),
    positionals: ['id'],
    shadowGlobals: ['output'],
    mcp: false,
    execute: async (input) => outcome(input, { text: `saved to ${String(input['output'])}` }),
  }),
  defineCommand<Ctx>({
    path: ['doc', 'import'],
    summary: 'Import from stdin',
    args: fromJsonSchema({ type: 'object', properties: { body: { type: 'string' } }, required: ['body'] }),
    parseInput: async (tokens, io) => ({ body: (await io.readStdin()).trim(), extra: [...tokens] }),
    mcp: false,
    execute: async (input) => outcome(input),
  }),
  defineCommand<Ctx>({
    path: ['status'],
    summary: 'Show status',
    args: fromJsonSchema({ type: 'object', properties: {} }),
    mcp: true,
    execute: async () =>
      outcome(
        { state: 'pending' },
        { text: 'pending', exitCode: 3, notes: ['needs confirmation'], summary: 'pending' },
      ),
  }),
  defineCommand<Ctx>({
    path: ['debug'],
    summary: 'Hidden command',
    hidden: true,
    args: fromJsonSchema({ type: 'object', properties: {} }),
    mcp: false,
    execute: async () => outcome('ok'),
  }),
];

export const OUTPUT: OutputSpec = {
  defaultFormat: 'table',
  jsonIndent: 'never',
  helpStream: 'stdout',
  errorFormat: 'auto',
};

export interface Result {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly ctx: Ctx;
}

export interface RunOverrides extends Partial<RunCliOptions<Ctx, undefined>> {
  readonly locale?: Locale;
  readonly stdin?: string;
  readonly answer?: boolean | null;
  readonly sourceList?: readonly CommandSource<Ctx, undefined>[];
}

/** Run the CLI with in-memory streams. */
export const run = async (argv: readonly string[], overrides: RunOverrides = {}): Promise<Result> => {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: Ctx = { calls: [] };
  const { locale, stdin, answer, sourceList, ...rest } = overrides;
  const code = await runCli<Ctx>(argv, {
    namespace,
    version: '1.2.3',
    sources: sourceList ?? [localSource<Ctx>(commands())],
    createContext: () => ctx,
    io: {
      stdout: { write: (chunk) => out.push(chunk) },
      stderr: { write: (chunk) => err.push(chunk) },
      ...(answer === null || answer === undefined
        ? {}
        : { confirm: async (question: string) => (ctx.calls.push(`ask:${question}`), answer) }),
      ...(stdin === undefined ? {} : { readStdin: async () => stdin }),
    },
    output: OUTPUT,
    errorMap: createErrorMap('standard'),
    messages: createMessages(locale ?? 'en'),
    processEnv: {},
    ...rest,
  });
  return { code, out: out.join(''), err: err.join(''), ctx };
};
