import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defineCommand,
  fromJsonSchema,
  type ArgSpec,
  type CommandDefinition,
  type Middleware,
} from '../command/index.js';
import { CliError, createErrorMap, isCliError } from '../errors/index.js';
import { createMessages } from '../i18n/index.js';
import { commands, namespace, type Ctx } from '../../test/support/command-kit.js';
import { createUpdateNotifier } from '../update/index.js';
import { createMcpServer, defaultToolName, type CreateMcpServerOptions } from './index.js';

const base = (overrides: Partial<CreateMcpServerOptions<Ctx>> = {}): CreateMcpServerOptions<Ctx> => ({
  namespace,
  version: '9.9.9',
  commands: commands(),
  createContext: () => ({ calls: [] }),
  errorMap: createErrorMap('standard'),
  messages: createMessages('en'),
  ...overrides,
});

const connect = async (options: CreateMcpServerOptions<Ctx>): Promise<Client> => {
  const server = await createMcpServer(options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
};

const textOf = (result: Awaited<ReturnType<Client['callTool']>>): readonly string[] =>
  (result.content as readonly { type: string; text: string }[]).map((item) => item.text);

describe('createMcpServer over InMemoryTransport', () => {
  it('appends the update reminder to the tool result text, once per interval', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spine-mcp-update-'));
    try {
      const notifier = createUpdateNotifier({
        namespace,
        currentVersion: '1.0.0',
        processEnv: {},
        isTty: () => false,
        stateFile: join(dir, 'update.json'),
      });
      notifier.observe('1.1.0');
      const client = await connect(base({ notifier }));
      const first = textOf(await client.callTool({ name: 'acme_status', arguments: {} }));
      expect(first.at(-1)).toBe('acme 1.1.0 is available (you have 1.0.0). Run acme update to update.');
      const second = textOf(await client.callTool({ name: 'acme_status', arguments: {} }));
      expect(second.some((text) => text.includes('is available'))).toBe(false);
      expect(second).toEqual(first.slice(0, -1));
      await client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('also appends it to an error result, and a failing notifier changes nothing', async () => {
    const client = await connect(base({ notifier: { pendingNotice: () => 'NOTICE' } }));
    const failed = await client.callTool({ name: 'acme_doc_show', arguments: {} });
    expect([failed.isError, textOf(failed).at(-1)]).toEqual([true, 'NOTICE']);
    const broken = await connect(
      base({
        notifier: {
          pendingNotice: () => {
            throw new Error('boom');
          },
        },
      }),
    );
    expect(textOf(await broken.callTool({ name: 'acme_status', arguments: {} }))).not.toContain('NOTICE');
  });

  it('lists only mcp commands, with schemas and annotations', async () => {
    const client = await connect(base());
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'acme_doc_list',
      'acme_doc_remove',
      'acme_doc_show',
      'acme_status',
    ]);
    const list = tools.find((tool) => tool.name === 'acme_doc_list');
    expect(list).toMatchObject({
      description: 'List documents\n\nLists every document the organization can see.',
      inputSchema: { type: 'object', required: ['org'], properties: { limit: { type: 'integer', default: 10 } } },
      annotations: {
        title: 'acme doc list',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    });
    expect(tools.find((tool) => tool.name === 'acme_doc_remove')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(client.getServerVersion()).toMatchObject({ name: 'acme', version: '9.9.9' });
  });

  it('calls a tool: summary, notes and JSON text, plus structuredContent', async () => {
    const client = await connect(base());
    const result = await client.callTool({ name: 'acme_doc_list', arguments: { org: 'x' } });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toEqual(['listed', '{"org":"x","limit":10}']);
    expect(result.structuredContent).toEqual({ org: 'x', limit: 10 });
  });

  it('wraps non-object data and includes notes; exitCode outcomes are not errors', async () => {
    const client = await connect(base());
    const status = await client.callTool({ name: 'acme_status', arguments: {} });
    expect(status.isError).toBeUndefined();
    expect(textOf(status)).toEqual(['pending', 'needs confirmation', '{"state":"pending"}']);
    expect(status.structuredContent).toEqual({ state: 'pending' });
    const scalar = defineCommand<Ctx>({
      path: ['n'],
      summary: 's',
      args: fromJsonSchema({ type: 'object' }),
      mcp: true,
      execute: async () => ({ data: 5 }),
    });
    const other = await connect(base({ commands: [scalar] }));
    expect((await other.callTool({ name: 'acme_n', arguments: {} })).structuredContent).toEqual({ result: 5 });
  });

  it('wraps non-plain objects and keeps the text a string', async () => {
    const of = (value: unknown): CommandDefinition<Ctx> =>
      defineCommand<Ctx>({
        path: ['v'],
        summary: 's',
        args: fromJsonSchema({ type: 'object' }),
        mcp: true,
        execute: async () => ({ data: value }),
      });
    const date = new Date('2026-01-02T03:04:05.000Z');
    const dated = await (await connect(base({ commands: [of(date)] }))).callTool({ name: 'acme_v', arguments: {} });
    expect(dated.structuredContent).toEqual({ result: date });
    const proto = await (
      await connect(base({ commands: [of(Object.create(null) as object)] }))
    ).callTool({
      name: 'acme_v',
      arguments: {},
    });
    expect(proto.structuredContent).toEqual({});
    const fn = await (await connect(base({ commands: [of(() => 1)] }))).callTool({ name: 'acme_v', arguments: {} });
    expect(textOf(fn)).toEqual(['null']);
    expect(fn.isError).toBeUndefined();
  });

  it('runs middleware before validation on this channel, so it can fill a required field', async () => {
    const channels: string[] = [];
    const fill: Middleware<Ctx> = async (call, next) => {
      channels.push(call.channel);
      return next({ org: 'auto', ...call.input });
    };
    const client = await connect(base({ middleware: [fill] }));
    const result = await client.callTool({ name: 'acme_doc_list', arguments: {} });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ org: 'auto', limit: 10 });
    expect(channels).toEqual(['mcp']);
  });

  it('reports validation failures as isError with structuredContent.error', async () => {
    const client = await connect(base());
    const result = await client.callTool({ name: 'acme_doc_list', arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: { code: 'USAGE', message: 'Missing required org.', details: { issues: ['Missing required org.'] } },
    });
    expect(textOf(result)).toEqual(['USAGE: Missing required org.']);
  });

  it('applies publicCode and redacts details', async () => {
    const leaky = defineCommand<Ctx>({
      path: ['leak'],
      summary: 's',
      args: fromJsonSchema({ type: 'object' }),
      mcp: true,
      execute: async () => {
        throw new CliError('NOT_LOGGED_IN', 'sign in', {
          details: { accessToken: 'abc', header: 'Bearer abc.def', fine: 1 },
        });
      },
    });
    const client = await connect(
      base({
        commands: [leaky],
        errorMap: createErrorMap('standard', { NOT_LOGGED_IN: { exitCode: 4, publicCode: 'UNAUTHENTICATED' } }),
      }),
    );
    const result = await client.callTool({ name: 'acme_leak', arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'sign in',
        details: { accessToken: '[redacted]', header: 'Bearer [redacted]', fine: 1 },
      },
    });
    const plain = defineCommand<Ctx>({
      path: ['plain'],
      summary: 's',
      args: fromJsonSchema({ type: 'object' }),
      mcp: true,
      execute: async () => {
        throw new Error('boom');
      },
    });
    const other = await connect(base({ commands: [plain] }));
    expect((await other.callTool({ name: 'acme_plain', arguments: {} })).structuredContent).toEqual({
      error: { code: 'ERROR', message: 'boom', details: {} },
    });
  });

  it('passes a CliError thrown by validate through with its details', async () => {
    const args: ArgSpec = {
      fields: [],
      jsonSchema: () => ({ type: 'object' }),
      validate: () => {
        throw new CliError('POLICY', 'denied', { details: { rule: 'r1' } });
      },
    };
    const guarded = defineCommand<Ctx>({
      path: ['guarded'],
      summary: 's',
      args,
      mcp: true,
      execute: async () => ({ data: 1 }),
    });
    const result = await (
      await connect(base({ commands: [guarded] }))
    ).callTool({ name: 'acme_guarded', arguments: {} });
    expect(result.structuredContent).toEqual({ error: { code: 'POLICY', message: 'denied', details: { rule: 'r1' } } });
  });

  it('gives createContext the raw input and the command, and runs destructive tools without prompting', async () => {
    const seen: unknown[] = [];
    const client = await connect(
      base({ createContext: (input, command) => (seen.push([input, command.path]), { calls: [] }) }),
    );
    const result = await client.callTool({ name: 'acme_doc_remove', arguments: { id: 'a' } });
    expect(result.structuredContent).toEqual({ removed: 'a' });
    expect(seen).toEqual([[{ id: 'a' }, ['doc', 'remove']]]);
  });

  it('rejects unknown tools at the protocol level', async () => {
    const client = await connect(base());
    await expect(client.callTool({ name: 'acme_nope', arguments: {} })).rejects.toThrow(/Unknown tool/);
  });

  it('supports custom names and descriptions, and throws on duplicates', async () => {
    const client = await connect(
      base({
        toolName: (command) => `x.${command.path.join('.')}`,
        toolDescription: (command) => `D:${command.summary}`,
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === 'x.status')?.description).toBe('D:Show status');
    const dash = defineCommand<Ctx>({
      path: ['my-group', 'do-it'],
      summary: 's',
      args: fromJsonSchema({ type: 'object' }),
      mcp: true,
      execute: async () => ({ data: 1 }),
    });
    expect(defaultToolName(namespace, dash)).toBe('acme_my_group_do_it');
    const clash: CommandDefinition<Ctx> = { ...dash, path: ['my_group', 'do_it'] };
    await expect(createMcpServer(base({ commands: [dash, clash] }))).rejects.toThrow(/acme_my_group_do_it/);
  });
});

describe('silent outcomes, instructions and server name', () => {
  const quiet = defineCommand<Ctx>({
    path: ['quiet'],
    summary: 'Prints nothing',
    args: fromJsonSchema({ type: 'object', properties: {} }),
    mcp: true,
    execute: async () => ({ data: { hidden: true }, silent: true, summary: 'done', notes: ['n'] }),
  });

  it('leaves the data out of a silent result and keeps summary and notes', async () => {
    const client = await connect(base({ commands: [quiet] }));
    const result = await client.callTool({ name: 'acme_quiet', arguments: {} });
    expect(textOf(result)).toEqual(['done', 'n']);
    expect(result.structuredContent).toBeUndefined();
    expect(result.isError).toBeFalsy();
    await client.close();
  });

  it('returns empty content for a silent result with nothing else to say', async () => {
    const bare = defineCommand<Ctx>({
      path: ['bare'],
      summary: 'Bare',
      args: fromJsonSchema({ type: 'object', properties: {} }),
      mcp: true,
      execute: async () => ({ data: 1, silent: true }),
    });
    const client = await connect(base({ commands: [bare] }));
    expect((await client.callTool({ name: 'acme_bare', arguments: {} })).content).toEqual([]);
    await client.close();
  });

  it('sends instructions and a separate server name; defaults to the client name', async () => {
    const custom = await connect(base({ instructions: 'Use acme wisely.', serverName: 'acme-mcp' }));
    expect(custom.getInstructions()).toBe('Use acme wisely.');
    expect(custom.getServerVersion()).toMatchObject({ name: 'acme-mcp', version: '9.9.9' });
    const plain = await connect(base());
    expect(plain.getInstructions()).toBeUndefined();
    expect(plain.getServerVersion()?.name).toBe(namespace.clientName);
    await custom.close();
    await plain.close();
  });
});

describe('MCP_UNAVAILABLE', () => {
  afterEach(() => {
    vi.doUnmock('@modelcontextprotocol/sdk/server/index.js');
    vi.resetModules();
  });

  it('turns a missing SDK into a CliError', async () => {
    vi.resetModules();
    vi.doMock('@modelcontextprotocol/sdk/server/index.js', () => {
      throw new Error("Cannot find package '@modelcontextprotocol/sdk'");
    });
    const { createMcpServer: fresh } = await import('./index.js');
    const error: unknown = await fresh(base()).catch((caught: unknown) => caught);
    expect(isCliError(error)).toBe(true);
    expect(error).toMatchObject({
      code: 'MCP_UNAVAILABLE',
      message: expect.stringContaining('@modelcontextprotocol/sdk'),
    });
  });
});

describe('startMcpStdio', () => {
  it('keeps console output off stdout', async () => {
    const worker = fileURLToPath(new URL('../../test/workers/mcp-stdio.ts', import.meta.url));
    const register = fileURLToPath(new URL('../../test/support/register.mjs', import.meta.url));
    const child = spawn(process.execPath, ['--import', register, '--no-warnings', worker], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const send = (message: unknown): void => void child.stdin.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'acme_noisy', arguments: {} } });
    await vi.waitFor(() => expect(stdout.split('\n').filter(Boolean).length).toBeGreaterThanOrEqual(2), {
      timeout: 20_000,
      interval: 50,
    });
    child.kill();
    const lines = stdout.split('\n').filter(Boolean);
    const messages = lines.map((line) => JSON.parse(line) as { id?: number; result?: { structuredContent?: unknown } });
    expect(messages.find((message) => message.id === 2)?.result?.structuredContent).toEqual({ ok: true });
    expect(stdout).not.toMatch(/NOISE/);
    expect(stderr).toContain('LOG-NOISE');
    expect(stderr).toContain('INFO-NOISE');
    expect(stderr).toContain('DEBUG-NOISE');
  }, 30_000);
});

describe('forbidden argument keys', () => {
  it('are dropped before middleware and validation see them', async () => {
    const seen: Record<string, unknown>[] = [];
    const client = await connect(base({ middleware: [async (call, next) => (seen.push({ ...call.input }), next())] }));
    const args = JSON.parse('{"id":"x","__proto__":{"p":1},"constructor":"c","prototype":"p"}') as Record<
      string,
      unknown
    >;
    const result = await client.callTool({ name: 'acme_doc_show', arguments: args });
    expect(result.isError).not.toBe(true);
    expect(seen.map((input) => Object.keys(input))).toEqual([['id']]);
  });
});
