import type { Readable, Writable } from 'node:stream';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { FORBIDDEN_KEYS } from '../command/rules.js';
import {
  invokeCommand,
  type CommandDefinition,
  type CommandInput,
  type Middleware,
  type NoticeSource,
} from '../command/index.js';
import { CliError, resolveError, type ResolvedErrorMap } from '../errors/index.js';
import { createMessages, createTranslator, type Messages, type Translator } from '../i18n/index.js';
import type { Namespace } from '../namespace/index.js';

export interface CreateMcpServerOptions<Ctx> {
  readonly namespace: Namespace;
  readonly version: string;
  /** Only commands with `mcp: true` become tools. */
  readonly commands: readonly CommandDefinition<Ctx>[];
  readonly createContext: (input: CommandInput, command: CommandDefinition<Ctx>) => Ctx | Promise<Ctx>;
  readonly middleware?: readonly Middleware<Ctx>[];
  readonly errorMap: ResolvedErrorMap;
  readonly messages: Messages;
  /** Default: `<namespace>_<path words>` with `-` turned into `_`. */
  readonly toolName?: (command: CommandDefinition<Ctx>) => string;
  /** Default: the summary, then the description. */
  readonly toolDescription?: (command: CommandDefinition<Ctx>) => string;
  /**
   * An update reminder, appended as the last text of a tool result when one is
   * pending (the notifier decides how often, so once per interval at most).
   * stderr is not used: the terminal check is skipped, the other disabling
   * conditions still apply.
   */
  readonly notifier?: NoticeSource;
  /** Sent to clients in the initialize response, as guidance on how to use the tools. */
  readonly instructions?: string;
  /** The server name clients see. Default: `namespace.clientName` (which is also the OAuth client name). */
  readonly serverName?: string;
}

export const defaultToolName = <Ctx>(namespace: Namespace, command: CommandDefinition<Ctx>): string =>
  [namespace.name, ...command.path].map((part) => part.replace(/-/g, '_')).join('_');

const defaultDescription = <Ctx>(command: CommandDefinition<Ctx>): string =>
  command.description === undefined ? command.summary : `${command.summary}\n\n${command.description}`;

const isPlainObject = (data: unknown): data is Record<string, unknown> => {
  if (typeof data !== 'object' || data === null) return false;
  const proto: unknown = Object.getPrototypeOf(data);
  return (proto === Object.prototype || proto === null) && typeof (data as { toJSON?: unknown }).toJSON !== 'function';
};

const asObject = (data: unknown): Record<string, unknown> => (isPlainObject(data) ? data : { result: data ?? null });

/** Drops top-level keys that would reach the prototype chain, before middleware or validation see them. */
const withoutForbiddenKeys = (args: Readonly<Record<string, unknown>>): CommandInput =>
  Object.fromEntries(Object.entries(args).filter(([key]) => !FORBIDDEN_KEYS.has(key)));

const unavailable = (translator: Translator, cause: unknown): CliError =>
  new CliError('MCP_UNAVAILABLE', translator.t('mcp.unavailable'), { cause });

/**
 * An MCP server whose tools are the commands marked `mcp: true`. Uses the
 * SDK's low-level `Server`, not `McpServer.registerTool`, so a call runs the
 * same way as on the command line: middleware, then `args.validate`, then
 * `execute`. The SDK is loaded on demand; without it this rejects with
 * `MCP_UNAVAILABLE`.
 */
export const createMcpServer = async <Ctx>(options: CreateMcpServerOptions<Ctx>): Promise<Server> => {
  const translator = createTranslator(options.namespace.name, options.messages);
  const name =
    options.toolName ?? ((command: CommandDefinition<Ctx>): string => defaultToolName(options.namespace, command));
  const describe = options.toolDescription ?? defaultDescription;
  const tools = options.commands.filter((command) => command.mcp).map((command) => ({ command, name: name(command) }));
  const seen = new Set<string>();
  tools.forEach((tool) => {
    if (seen.has(tool.name)) throw new TypeError(`Two commands map to the MCP tool name "${tool.name}".`);
    seen.add(tool.name);
  });

  const sdk = await (async () => {
    try {
      const [{ Server: McpLowLevelServer }, types] = await Promise.all([
        import('@modelcontextprotocol/sdk/server/index.js'),
        import('@modelcontextprotocol/sdk/types.js'),
      ]);
      return { McpLowLevelServer, types };
    } catch (cause) {
      throw unavailable(translator, cause);
    }
  })();
  const { ListToolsRequestSchema, CallToolRequestSchema, McpError, ErrorCode } = sdk.types;

  const list: readonly Tool[] = tools.map(({ command, name: toolName }) => ({
    name: toolName,
    description: describe(command),
    inputSchema: { ...command.args.jsonSchema(), type: 'object' } as Tool['inputSchema'],
    annotations: {
      title: `${options.namespace.name} ${command.path.join(' ')}`,
      readOnlyHint: command.annotations.readOnly,
      destructiveHint: command.annotations.destructive,
      idempotentHint: command.annotations.idempotent,
      openWorldHint: command.annotations.openWorld,
    },
  }));
  const byName = new Map(tools.map((tool) => [tool.name, tool.command]));

  const withNotice = (result: CallToolResult): CallToolResult => {
    try {
      const notice = options.notifier?.pendingNotice({ requireTty: false });
      if (notice === undefined || notice === null || notice === '') return result;
      return { ...result, content: [...result.content, { type: 'text' as const, text: notice }] };
    } catch {
      return result;
    }
  };

  const call = async (command: CommandDefinition<Ctx>, input: CommandInput): Promise<CallToolResult> => {
    try {
      const ctx = await options.createContext(input, command);
      const outcome = await invokeCommand<Ctx>({
        command,
        input,
        ctx,
        channel: 'mcp',
        translator,
        ...(options.middleware === undefined ? {} : { middleware: options.middleware }),
      });
      const lead = [
        ...(outcome.summary === undefined ? [] : [{ type: 'text' as const, text: outcome.summary }]),
        ...(outcome.notes ?? []).map((note) => ({ type: 'text' as const, text: note })),
      ];
      // A silent outcome has no result: only its summary and notes are sent.
      if (outcome.silent === true) return { content: lead };
      return {
        content: [...lead, { type: 'text' as const, text: JSON.stringify(outcome.data ?? null) ?? 'null' }],
        structuredContent: asObject(outcome.data),
      };
    } catch (error) {
      const { code, message, details } = resolveError(error, options.errorMap);
      return {
        isError: true,
        content: [{ type: 'text', text: `${code}: ${message}` }],
        structuredContent: { error: { code, message, details } },
      };
    }
  };

  const server = new sdk.McpLowLevelServer(
    { name: options.serverName ?? options.namespace.clientName, version: options.version },
    {
      capabilities: { tools: {} },
      ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...list] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const command = byName.get(request.params.name);
    if (command === undefined) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
    return withNotice(await call(command, withoutForbiddenKeys(request.params.arguments ?? {})));
  });
  return server;
};

export interface StartMcpStdioOptions {
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly messages?: Messages;
}

/**
 * Serve over stdio. stdout belongs to the protocol, so `console.log`, `info`
 * and `debug` are redirected to stderr from here on.
 */
export const startMcpStdio = async (server: Server, options: StartMcpStdioOptions = {}): Promise<void> => {
  const translator = createTranslator('cli', options.messages ?? createMessages('en'));
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js').catch((cause: unknown) => {
    throw unavailable(translator, cause);
  });
  const toStderr = (...args: readonly unknown[]): void => {
    console.error(...args);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  await server.connect(new StdioServerTransport(options.stdin, options.stdout));
};
