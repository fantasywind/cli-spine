import { describe, expect, it, vi } from 'vitest';
import { CliError, createErrorMap } from '../errors/index.js';
import { createMessages } from '../i18n/index.js';
import { commands, namespace, OUTPUT, outcome, run, type Ctx } from '../../test/support/command-kit.js';
import { displayWidth } from '../output/index.js';
import {
  CommandDefinitionError,
  createRegistry,
  defineCommand,
  defineGroup,
  fromJsonSchema,
  localSource,
  resolveGlobals,
  runCli,
  type ArgSpec,
  type CommandDefinition,
  type CommandSource,
  type Middleware,
} from './index.js';
import { createTranslator } from '../i18n/index.js';

const json = (text: string): unknown => JSON.parse(text.trim());
const input = (result: { out: string }): Record<string, unknown> => json(result.out) as Record<string, unknown>;

describe('parsing matrix', () => {
  it('reads --flag value, --flag=value, short flags and defaults', async () => {
    const a = await run(['doc', 'list', '--org', 'x', '--limit', '5', '-o', 'json']);
    expect(input(a)).toEqual({ org: 'x', limit: 5 });
    const b = await run(['doc', 'list', '--org=y', '-g', 'ignored-later', '--format=json']);
    expect(input(b)).toEqual({ org: 'ignored-later', limit: 10 });
    const c = await run(['doc', 'list', '-g=z', '-o=json']);
    expect(input(c)).toEqual({ org: 'z', limit: 10 });
  });

  it('handles booleans: bare, --no-x and =false', async () => {
    expect(input(await run(['doc', 'list', '--org', 'x', '--verbose', '-o', 'json']))).toMatchObject({ verbose: true });
    expect(input(await run(['doc', 'list', '--org', 'x', '--no-verbose', '-o', 'json']))).toMatchObject({
      verbose: false,
    });
    expect(input(await run(['doc', 'list', '--org', 'x', '--verbose=false', '-o', 'json']))).toMatchObject({
      verbose: false,
    });
    expect((await run(['doc', 'list', '--org', 'x', '--verbose=maybe'])).err).toContain(
      '--verbose takes true or false',
    );
  });

  it('collects repeated string[] flags and parses json fields', async () => {
    const result = await run([
      'doc',
      'list',
      '--org',
      'x',
      '--tag',
      'a',
      '--tag=b',
      '--filter',
      '{"n":[1,2]}',
      '-o',
      'json',
    ]);
    expect(input(result)).toMatchObject({ tag: ['a', 'b'], filter: { n: [1, 2] } });
    const bad = await run(['doc', 'list', '--org', 'x', '--filter', '{nope']);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--filter needs JSON');
  });

  it('treats everything after -- as positional and binds positionals', async () => {
    expect(input(await run(['doc', 'show', '-o', 'json', '--', '--weird']))).toEqual({ id: '--weird' });
    expect(input(await run(['doc', 'show', 'abc', '-o', 'json']))).toEqual({ id: 'abc' });
  });

  it('rejects unknown flags, extra positionals, missing values and bad numbers with exit 2', async () => {
    const unknown = await run(['doc', 'list', '--org', 'x', '--bogus']);
    expect([unknown.code, unknown.err]).toEqual([
      2,
      'Error [USAGE] Unknown option --bogus. Run acme doc list --help for its options.\n',
    ]);
    const extra = await run(['doc', 'show', 'a', 'b']);
    expect([extra.code, extra.err]).toContain('Error [USAGE] Unexpected arguments: b\n');
    const missing = await run(['doc', 'list', '--org']);
    expect(missing.err).toContain('--org needs a value');
    const flagAsValue = await run(['doc', 'list', '--org', '--verbose']);
    expect(flagAsValue.err).toContain('--org needs a value');
    expect((await run(['doc', 'list', '--org', 'x', '--limit', '1.5'])).err).toContain('--limit needs a whole number');
    expect((await run(['doc', 'list', '--org', 'x', '--limit', 'abc'])).code).toBe(2);
  });

  it('checks required fields and enums only after parsing', async () => {
    const missing = await run(['doc', 'list']);
    expect([missing.code, missing.err]).toEqual([2, 'Error [USAGE] Missing required org.\n']);
    const badEnum = await run(['doc', 'list', '--org', 'x', '--kind', 'z']);
    expect(badEnum.code).toBe(2);
    expect(badEnum.err).toContain('--kind takes one of a, b, got "z"');
  });

  it('accepts global flags before the command and rejects a bad --output', async () => {
    expect(input(await run(['-o', 'json', 'doc', 'list', '--org', 'x']))).toMatchObject({ org: 'x' });
    const bad = await run(['doc', 'list', '--org', 'x', '-o', 'xml']);
    expect([bad.code, bad.err]).toEqual([2, 'Error [USAGE] --output takes table or json, got "xml".\n']);
  });

  it('prints a JSON error envelope in json mode', async () => {
    const result = await run(['doc', 'list', '-o', 'json']);
    expect(json(result.err)).toEqual({
      error: {
        code: 'USAGE',
        message: 'Missing required org.',
        exitCode: 2,
        details: { issues: ['Missing required org.'] },
      },
    });
  });

  it('uses table text when given and JSON otherwise', async () => {
    expect((await run(['doc', 'list', '--org', 'x'])).out).toBe('listed {"org":"x","limit":10}\n');
    expect(json((await run(['doc', 'show', 'q'])).out)).toEqual({ id: 'q' });
  });
});

describe('aliases, longest path and registry checks', () => {
  it('matches alias paths like the real path', async () => {
    const result = await run(['d', 'ls', '--org', 'x', '-o', 'json']);
    expect(input(result)).toMatchObject({ org: 'x' });
  });

  const globals = resolveGlobals([], createTranslator('acme', createMessages('en')));
  const make = (
    path: readonly string[],
    extra: Partial<Parameters<typeof defineCommand<Ctx>>[0]> = {},
  ): CommandDefinition<Ctx> =>
    defineCommand<Ctx>({
      path,
      summary: path.join(' '),
      args: fromJsonSchema({ type: 'object', properties: {} }),
      mcp: false,
      execute: async () => ({ data: path.join(' ') }),
      ...extra,
    });
  const local = (command: CommandDefinition<Ctx>): { command: CommandDefinition<Ctx>; origin: 'local' } => ({
    command,
    origin: 'local',
  });

  it('prefers the longest matching path', () => {
    const registry = createRegistry([local(make(['a'])), local(make(['a', 'b'])), local(make(['a', 'b', 'c']))], {
      globals,
    });
    expect(registry.match(['a', 'b', 'x'])).toMatchObject({ length: 2 });
    expect(registry.match(['a', 'b', 'c', 'd'])).toMatchObject({ length: 3 });
    expect(registry.match(['z'])).toBeNull();
  });

  it('throws when two local commands share a path or an alias path', () => {
    expect(() => createRegistry([local(make(['a'])), local(make(['a']))], { globals })).toThrow(CommandDefinitionError);
    expect(() => createRegistry([local(make(['a'])), local(make(['b'], { aliases: [['a']] }))], { globals })).toThrow(
      /same path/,
    );
  });

  it('throws at load when a field clashes with a global flag, unless shadowGlobals lists it', () => {
    const field = (name: string, short?: string): ArgSpec =>
      fromJsonSchema(
        { type: 'object', properties: { [name]: { type: 'string' } } },
        short === undefined ? {} : { shorts: { [name]: short } },
      );
    expect(() => createRegistry([local(make(['a'], { args: field('output') }))], { globals })).toThrow(
      /clashes with the global flag --output/,
    );
    expect(() => createRegistry([local(make(['a'], { args: field('x', 'o') }))], { globals })).toThrow(/-o clashes/);
    expect(() => createRegistry([local(make(['a'], { args: field('help') }))], { globals })).toThrow(
      CommandDefinitionError,
    );
    expect(() =>
      createRegistry([local(make(['a'], { args: field('output'), shadowGlobals: ['output'] }))], { globals }),
    ).not.toThrow();
    expect(() =>
      createRegistry([local(make(['a'], { args: field('x', 'o'), shadowGlobals: ['output'] }))], { globals }),
    ).not.toThrow();
  });

  it('bans a "yes" field only on destructive commands', () => {
    const yes = fromJsonSchema({ type: 'object', properties: { yes: { type: 'boolean' } } });
    expect(() => make(['a'], { args: yes, confirm: 'destructive' })).toThrow(/"yes"/);
    expect(() => createRegistry([local(make(['a'], { args: yes }))], { globals })).not.toThrow();
  });

  it('rejects reserved first words, bad paths and unknown positionals', () => {
    expect(() => createRegistry([local(make(['auth', 'login']))], { globals, reservedWords: ['auth'] })).toThrow(
      /reserved/,
    );
    expect(() => make(['bad path'])).toThrow(CommandDefinitionError);
    expect(() => make(['a'], { positionals: ['nope'] })).toThrow(/not a field/);
  });

  it('skips clashing remote commands with a warning, and lets a local one replace a remote one', () => {
    const warnings: string[] = [];
    const registry = createRegistry(
      [
        local(make(['a'])),
        { command: make(['a']), origin: 'remote' as const, sourceId: 'net' },
        {
          command: make(['b'], { args: fromJsonSchema({ type: 'object', properties: { help: { type: 'string' } } }) }),
          origin: 'remote' as const,
        },
        { command: make(['c']), origin: 'remote' as const },
        local(make(['c'])),
      ],
      { globals, onWarning: (message) => warnings.push(message) },
    );
    expect(registry.commands.map((command) => command.path.join(' '))).toEqual(['a', 'c']);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain('source net');
    expect(warnings[2]).toContain('replaces the remote');
  });

  it('keeps the CLI alive when a remote source clashes, reporting through onSourceWarning', async () => {
    const remote: CommandSource<Ctx> = {
      id: 'remote',
      kind: 'remote',
      load: async () => [commands()[0] as CommandDefinition<Ctx>],
    };
    const warnings: string[] = [];
    const result = await run(['status'], {
      sourceList: [localSource<Ctx>(commands()), remote],
      onSourceWarning: (message) => warnings.push(message),
    });
    expect(result.code).toBe(3);
    expect(warnings).toHaveLength(1);
  });

  it('rethrows definition errors from runCli', async () => {
    const clash = localSource<Ctx>([...commands(), ...commands()]);
    await expect(run(['status'], { sourceList: [clash] })).rejects.toBeInstanceOf(CommandDefinitionError);
  });
});

describe('fallback, reserved words and unknown commands', () => {
  it('hands reserved words and unmatched input to fallback with the raw argv', async () => {
    const fallback = vi.fn(async (): Promise<number | null> => 7);
    const reserved = await run(['-o', 'json', 'auth', 'login', '--x'], { fallback, reservedWords: ['auth'] });
    expect(reserved.code).toBe(7);
    expect(fallback).toHaveBeenLastCalledWith(['-o', 'json', 'auth', 'login', '--x']);
    await run(['legacy', '--flag', 'v'], { fallback });
    expect(fallback).toHaveBeenLastCalledWith(['legacy', '--flag', 'v']);
  });

  it('does not call fallback for a matched command, and falls through when it returns null', async () => {
    const fallback = vi.fn(async (): Promise<number | null> => null);
    expect((await run(['status'], { fallback })).code).toBe(3);
    expect(fallback).not.toHaveBeenCalled();
    const unknown = await run(['nothing-here'], { fallback });
    expect(fallback).toHaveBeenCalledOnce();
    expect(unknown.code).toBe(2);
  });

  it('reports UNKNOWN_COMMAND with didYouMean details', async () => {
    const result = await run(['doc', 'lst', '-o', 'json']);
    expect(result.code).toBe(2);
    expect(json(result.err)).toMatchObject({
      error: { code: 'UNKNOWN_COMMAND', details: { command: 'doc lst', didYouMean: ['acme doc list'] } },
    });
    expect(result.err).toContain('Did you mean: acme doc list?');
    const none = await run(['zzzzzzzz', '-o', 'json']);
    expect(json(none.err)).toMatchObject({ error: { details: { didYouMean: [] } } });
    const quiet = await run(['doc', 'lst', '-o', 'json'], { suggest: false });
    expect(json(quiet.err)).toMatchObject({ error: { details: { didYouMean: [] } } });
  });
});

describe('help', () => {
  it('prints root, group and command help (en)', async () => {
    const root = await run([]);
    expect(root.code).toBe(0);
    expect(root.out).toMatchSnapshot('root en');
    expect(root.out).not.toContain('Hidden command');
    expect((await run(['doc'])).out).toMatchSnapshot('group en');
    expect((await run(['doc', 'list', '--help'])).out).toMatchSnapshot('command en');
    expect((await run(['doc', 'remove', '-h'])).out).toMatchSnapshot('destructive command en');
    expect((await run(['doc', 'download', '-h'])).out).toMatchSnapshot('shadowed command en');
  });

  it('prints zh-TW help', async () => {
    expect((await run([], { locale: 'zh-TW' })).out).toMatchSnapshot('root zh-TW');
    expect((await run(['doc', 'list', '--help'], { locale: 'zh-TW' })).out).toMatchSnapshot('command zh-TW');
    expect((await run(['doc'], { locale: 'zh-TW' })).out).toMatchSnapshot('group zh-TW');
  });

  it('writes help to the configured stream', async () => {
    const stderr = await run(['--help'], { output: { ...OUTPUT, helpStream: 'stderr' } });
    expect([stderr.out, stderr.err.startsWith('acme <command> [options]\n\nAcme CLI 1.2.3')]).toEqual(['', true]);
    expect((await run(['--help'])).err).toBe('');
  });

  it('treats `help [path]` like --help', async () => {
    expect((await run(['help', 'doc', 'list'])).out).toBe((await run(['doc', 'list', '--help'])).out);
    expect((await run(['help'])).out).toBe((await run([])).out);
    expect((await run(['help', 'doc'])).out).toBe((await run(['doc'])).out);
  });

  it('supports header, footer and commandLines', async () => {
    const result = await run([], {
      help: {
        header: 'HEAD',
        footer: 'FOOT',
        commandLines: (command) => (command.path[0] === 'status' ? ['extra line'] : []),
      },
    });
    expect(result.out.startsWith('acme <command> [options]\n\nHEAD\n')).toBe(true);
    expect(result.out.trimEnd().endsWith('FOOT')).toBe(true);
    const page = await run(['status', '-h'], {
      help: { commandLines: (command) => [`meta for ${command.path.join(' ')}`] },
    });
    expect(page.out).toContain('\nmeta for status\n');
    expect(page.out).not.toContain('Aliases:');
  });

  it('prints the version as text or json', async () => {
    expect((await run(['--version'])).out).toBe('acme 1.2.3\n');
    expect(json((await run(['-v'], { versionOutput: 'json' })).out)).toEqual({ name: 'acme', version: '1.2.3' });
  });
});

describe('destructive confirmation', () => {
  it('demands --yes when nobody can be asked, and never calls preview then', async () => {
    const result = await run(['doc', 'remove', 'a']);
    expect([result.code, result.err]).toEqual([
      2,
      'Error [USAGE] acme doc remove cannot be undone. Add --yes to run it without a prompt.\n',
    ]);
    expect(result.ctx.calls).toEqual([]);
  });

  it('runs with --yes without asking or previewing', async () => {
    const result = await run(['doc', 'remove', 'a', '--yes', '-o', 'json'], { answer: true });
    expect(input(result)).toEqual({ removed: 'a' });
    expect(result.ctx.calls).toEqual(['execute']);
  });

  it('asks interactively, showing the preview, and cancels on refusal', async () => {
    const refused = await run(['doc', 'remove', 'a'], { answer: false });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('Cancelled; nothing was changed.');
    expect(refused.ctx.calls[0]).toBe('preview');
    expect(refused.ctx.calls[1]).toBe(
      'ask:Will remove a\nacme doc remove: Remove a document. This cannot be undone. Continue?',
    );
    expect(refused.ctx.calls).not.toContain('execute');
    const accepted = await run(['doc', 'remove', 'a', '-o', 'json'], { answer: true });
    expect(accepted.ctx.calls.at(-1)).toBe('execute');
  });

  it('only offers --yes on destructive commands', async () => {
    expect((await run(['status', '--yes'])).err).toContain('Unknown option --yes');
  });

  it('validates before asking', async () => {
    const result = await run(['doc', 'remove'], { answer: true });
    expect(result.code).toBe(2);
    expect(result.ctx.calls).toEqual([]);
  });
});

describe('middleware and context', () => {
  it('lets middleware fill a required field before validation, in order', async () => {
    const order: string[] = [];
    const fill: Middleware<Ctx> = async (call, next) => {
      order.push(`fill:${call.channel}`);
      return next({ ...call.input, org: 'auto' });
    };
    const spy: Middleware<Ctx> = async (call, next) => {
      order.push(`spy:${String(call.input['org'])}`);
      return next();
    };
    const result = await run(['doc', 'list', '-o', 'json'], { middleware: [fill, spy] });
    expect(result.code).toBe(0);
    expect(input(result)).toMatchObject({ org: 'auto' });
    expect(order).toEqual(['fill:cli', 'spy:auto']);
  });

  it('lets middleware answer with an exitCode outcome without running the command', async () => {
    const handshake: Middleware<Ctx> = async () => ({ data: { status: 'CONFIRMATION_REQUIRED' }, exitCode: 3 });
    const result = await run(['doc', 'remove', 'a', '-o', 'json'], { middleware: [handshake], answer: true });
    expect([result.code, input(result)]).toEqual([3, { status: 'CONFIRMATION_REQUIRED' }]);
    expect(result.ctx.calls).toEqual([]);
  });

  it('writes an exitCode outcome to stdout, notes to stderr and returns the code', async () => {
    const result = await run(['status']);
    expect([result.code, result.out, result.err]).toEqual([3, 'pending\n', 'needs confirmation\n']);
    expect(json((await run(['status', '-o', 'json'])).out)).toEqual({ state: 'pending' });
  });

  it('gives createContext the globals, the input and the command', async () => {
    const seen: unknown[] = [];
    await run(['doc', 'show', 'q', '--profile', 'work'], {
      globalFlags: [{ name: 'profile', type: 'string', description: 'Profile', env: 'ACME_PROFILE' }],
      createContext: (globals, parsed, command) => {
        seen.push(globals, parsed, command.path);
        return { calls: [] };
      },
    });
    expect(seen).toEqual([{ profile: 'work' }, { id: 'q' }, ['doc', 'show']]);
  });

  it('reads tool globals from the environment (blank is unset) and lets flags win', async () => {
    const globalsSeen: unknown[] = [];
    const base = {
      globalFlags: [
        { name: 'profile', type: 'string' as const, description: 'p', env: 'ACME_PROFILE' },
        { name: 'dry-run', type: 'boolean' as const, description: 'd', env: 'ACME_DRY' },
      ],
      createContext: (g: Readonly<Record<string, unknown>>): Ctx => (globalsSeen.push(g), { calls: [] }),
    };
    await run(['status'], { ...base, processEnv: { ACME_PROFILE: ' env ', ACME_DRY: '1' } });
    await run(['status'], { ...base, processEnv: { ACME_PROFILE: '  ' } });
    await run(['status', '--profile', 'flag', '--no-dry-run'], {
      ...base,
      processEnv: { ACME_PROFILE: 'env', ACME_DRY: '1' },
    });
    expect(globalsSeen).toEqual([{ profile: 'env', dryRun: true }, {}, { profile: 'flag', dryRun: false }]);
  });

  it('lets a function pick the output spec from global flags', async () => {
    const options = {
      globalFlags: [{ name: 'pretty', type: 'boolean' as const, description: 'Indent JSON' }],
      output: (globals: Readonly<Record<string, unknown>>) => ({
        ...OUTPUT,
        jsonIndent: globals['pretty'] === true ? ('always' as const) : ('never' as const),
      }),
    };
    expect((await run(['status', '-o', 'json'], options)).out).toBe('{"state":"pending"}\n');
    expect((await run(['status', '-o', 'json', '--pretty'], options)).out).toBe('{\n  "state": "pending"\n}\n');
  });

  it('gives sources a loadContext env and the purpose', async () => {
    const seen: unknown[] = [];
    const source: CommandSource<Ctx, { readonly token: string }> = {
      id: 'x',
      kind: 'local',
      load: async (ctx) => {
        seen.push([ctx.env, ctx.purpose, ctx.globals]);
        return commands();
      },
    };
    const options = { runCli, namespace };
    void options;
    const out: string[] = [];
    const base = {
      namespace,
      version: '1',
      sources: source,
      loadContext: (g: Readonly<Record<string, unknown>>) => ({ token: String(g['profile']) }),
      globalFlags: [{ name: 'profile', type: 'string' as const, description: 'p' }],
      createContext: (): Ctx => ({ calls: [] }),
      io: { stdout: { write: (c: string) => out.push(c) }, stderr: { write: (): void => undefined } },
      output: OUTPUT,
      errorMap: createErrorMap('standard'),
      messages: createMessages('en'),
      processEnv: {},
    };
    await runCli(['--profile', 'p1', '--help'], base);
    await runCli(['--profile', 'p2', 'status'], base);
    expect(seen).toEqual([
      [{ token: 'p1' }, 'help', { profile: 'p1' }],
      [{ token: 'p2' }, 'dispatch', { profile: 'p2' }],
    ]);
  });
});

describe('parseInput', () => {
  it('replaces the default parser, receives the tokens left after global flags, and the stdin reader', async () => {
    const result = await run(['doc', 'import', '-o', 'json', 'one', '--two', 'x'], { stdin: ' hello \n' });
    expect(input(result)).toEqual({ body: 'hello', extra: ['one', '--two', 'x'] });
  });

  it('fails with a usage error when stdin cannot be read', async () => {
    expect((await run(['doc', 'import'])).code).toBe(2);
  });
});

describe('shadowGlobals', () => {
  it('lets the command own --output and -o, with --format for the output format', async () => {
    const own = await run(['doc', 'download', 'x', '-o', 'out.pdf']);
    expect([own.code, own.out]).toEqual([0, 'saved to out.pdf\n']);
    expect((await run(['doc', 'download', 'x', '--output', 'o.pdf'])).out).toBe('saved to o.pdf\n');
    const format = await run(['doc', 'download', 'x', '--output', 'o.pdf', '--format', 'json']);
    expect(input(format)).toEqual({ id: 'x', output: 'o.pdf' });
  });

  it('still rejects an unrelated clash without shadowing', async () => {
    const clash = defineCommand<Ctx>({
      path: ['bad'],
      summary: 's',
      args: fromJsonSchema({ type: 'object', properties: { version: { type: 'string' } } }),
      mcp: false,
      execute: async () => ({ data: 1 }),
    });
    await expect(run(['bad'], { sourceList: [localSource<Ctx>([clash])] })).rejects.toThrow(CommandDefinitionError);
  });
});

describe('errors', () => {
  const custom = (validate: ArgSpec['validate']): CommandDefinition<Ctx> =>
    defineCommand<Ctx>({
      path: ['x'],
      summary: 's',
      args: { fields: [], jsonSchema: () => ({ type: 'object' }), validate },
      mcp: false,
      execute: async () => ({ data: 1 }),
    });

  it('passes a CliError thrown by validate through with its details', async () => {
    const thrown = custom(() => {
      throw new CliError('NOT_LOGGED_IN', 'sign in first', { details: { token: 'secret', hint: 'x' } });
    });
    const result = await run(['x', '-o', 'json'], { sourceList: [localSource<Ctx>([thrown])] });
    expect(result.code).toBe(4);
    expect(json(result.err)).toEqual({
      error: {
        code: 'NOT_LOGGED_IN',
        message: 'sign in first',
        exitCode: 4,
        details: { token: '[redacted]', hint: 'x' },
      },
    });
  });

  it('prints stack traces only when <PREFIX>_DEBUG=1', async () => {
    const boom = defineCommand<Ctx>({
      path: ['boom'],
      summary: 's',
      args: fromJsonSchema({ type: 'object' }),
      mcp: false,
      execute: async () => {
        throw new Error('kaput');
      },
    });
    const quiet = await run(['boom'], { sourceList: [localSource<Ctx>([boom])] });
    expect([quiet.code, quiet.err]).toEqual([1, 'Error [ERROR] kaput\n']);
    const loud = await run(['boom'], { sourceList: [localSource<Ctx>([boom])], processEnv: { ACME_DEBUG: '1' } });
    expect(loud.err).toContain('at ');
  });

  it('redacts secrets in a debug stack trace', async () => {
    const leak = defineCommand<Ctx>({
      path: ['leak'],
      summary: 's',
      args: fromJsonSchema({ type: 'object' }),
      mcp: false,
      execute: async () => {
        throw new Error('GET https://u:pw@host/cb?code=abc failed with Bearer tok123');
      },
    });
    const loud = await run(['leak'], { sourceList: [localSource<Ctx>([leak])], processEnv: { ACME_DEBUG: '1' } });
    expect(loud.err).not.toMatch(/pw@|abc|tok123/);
  });
});

describe('runCli: flags before the command path', () => {
  it.each([
    [['-o', 'json', 'doc', 'show', 'x1']],
    [['--output', 'json', 'doc', 'show', 'x1']],
    [['--output=json', 'doc', 'show', 'x1']],
    [['--format', 'json', 'doc', 'show', 'x1']],
  ])('%j runs the command in JSON', async (argv) => {
    const result = await run(argv);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ id: 'x1' });
  });

  it('a stray flag with no command is a usage error, not the root help', async () => {
    const result = await run(['--bogus']);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    expect((await run(['--', 'doc'])).code).toBe(2);
    expect((await run(['--bogus', '--help'])).code).toBe(0);
  });

  it('shows help without running the command parser', async () => {
    const viaWord = await run(['help', 'doc', 'import']);
    expect(viaWord.code).toBe(0);
    expect(viaWord.out + viaWord.err).toContain('Import from stdin');
    const viaFlag = await run(['doc', 'import', '--help']);
    expect(viaFlag.code).toBe(0);
    expect(viaFlag.out + viaFlag.err).toContain('Import from stdin');
  });
});

describe('runCli: round-3 edge cases', () => {
  const custom = defineCommand<Ctx>({
    path: ['convert'],
    summary: 'Convert',
    args: fromJsonSchema({ type: 'object', properties: { format: { type: 'string' }, profile: { type: 'string' } } }),
    parseInput: async (tokens) => ({ tokens: [...tokens] }),
    shadowGlobals: ['profile'],
    mcp: false,
    execute: async (input) => ({ data: input }),
  });
  const query = defineCommand<Ctx>({
    path: ['find'],
    summary: 'Find',
    args: fromJsonSchema({ type: 'object', properties: { query: { type: 'string' } } }),
    mcp: false,
    execute: async (input) => ({ data: input }),
  });
  const sources = [localSource<Ctx>([...commands(), custom, query])];

  it('a custom parser gets its own --format', async () => {
    const result = await run(['convert', '--format', 'pdf'], { sourceList: sources });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ tokens: ['--format', 'pdf'] });
  });

  it('a shadowed tool flag does not reach the context as a global', async () => {
    const seen: Readonly<Record<string, unknown>>[] = [];
    await run(['convert', '--profile', 'mine'], {
      sourceList: sources,
      globalFlags: [{ name: 'profile', type: 'string', description: 'p' }],
      createContext: (globals) => (seen.push(globals), { calls: [] }),
    });
    expect(seen[0]?.['profile']).toBeUndefined();
  });

  it.each([[['--output', 'xml']], [['--version', '--bogus']], [['doc', '--bogus']], [['stray-word', '--version']]])(
    '%j is a usage error',
    async (argv) => {
      expect((await run(argv)).code).toBe(2);
    },
  );

  it('reads -h as the value of a string flag, and --version needs no parsing', async () => {
    expect(JSON.parse((await run(['find', '--query', '-h'], { sourceList: sources })).out)).toEqual({ query: '-h' });
    const version = await run(['doc', 'import', '--version']);
    expect([version.code, version.out]).toEqual([0, 'acme 1.2.3\n']);
  });

  it('asks the fallback only once', async () => {
    let calls = 0;
    await run(['legacy'], {
      reservedWords: ['legacy'],
      fallback: async () => {
        calls += 1;
        return null;
      },
    });
    expect(calls).toBe(1);
  });
});

describe('help layout', () => {
  const groups = [defineGroup({ path: ['doc'], summary: 'Documents: list, show and remove', aliases: [['d']] })];
  const lines = (out: string): readonly string[] => out.split('\n');

  it('lists only top-level items, sorted, with group summaries and aliases', async () => {
    const root = await run([], { groups });
    expect(lines(root.out)).toContain('  acme doc, d  Documents: list, show and remove');
    expect(lines(root.out)).toContain('  acme status  Show status');
    expect(root.out).not.toContain('doc list');
    const order = lines(root.out).filter((line) => line.startsWith('  acme '));
    expect(order.map((line) => line.trim().split(/\s+/)[1])).toEqual(['doc,', 'status']);
  });

  it('falls back to the names inside a group that has no description', async () => {
    expect((await run([])).out).toContain('  acme doc     list, show, remove, download, import');
  });

  it('prints a group page by its alias, with positionals and the group description', async () => {
    const page = await run(['d'], { groups });
    expect(page.out.startsWith('acme doc\n\nDocuments: list, show and remove\n\nAliases: acme d\n\nCommands\n')).toBe(
      true,
    );
    expect(page.out).toContain('  acme doc show <id>');
    expect(page.out).not.toContain('--yes');
    expect(page.out).toBe((await run(['doc'], { groups })).out);
  });

  it('runs commands through a group alias, and derives the alias when no group is defined', async () => {
    expect(input(await run(['d', 'show', 'x', '-o', 'json'], { groups }))).toEqual({ id: 'x' });
    const aliased = defineCommand<Ctx>({
      path: ['doc', 'list'],
      aliases: [['dd', 'list']],
      summary: 'List',
      args: fromJsonSchema({ type: 'object', properties: {} }),
      mcp: false,
      execute: async () => outcome(null),
    });
    const page = await run(['dd'], { sourceList: [localSource<Ctx>([aliased])] });
    expect(page.out.startsWith('acme doc\n\nAliases: acme dd\n\nCommands\n  acme doc list  List\n')).toBe(true);
  });

  it('shows the type, default, choices and required notes at the right edge', async () => {
    const page = await run(['doc', 'list', '-h']);
    const flagLines = lines(page.out).filter((line) => line.includes('--'));
    expect(flagLines.every((line) => [...line].length <= 80)).toBe(true);
    expect(page.out).toContain('--limit');
    expect(page.out).toMatch(/--org\s+Organization\s+\[string\] \[required\]\n/);
    expect(page.out).toMatch(/--limit\s+Page size\s+\[integer\] \[default 10\]\n/);
    expect(page.out).toMatch(/--kind\s+Kind\s+\[string\] \[choices a, b\]\n/);
    expect(page.out).toMatch(/--verbose\s+More detail\s+\[boolean\]\n/);
    expect(page.out).toMatch(/--tag\s+Tag filter\s+\[array\]\n/);
  });

  it('wraps long descriptions under the description column, notes on the last line', async () => {
    const long = defineCommand<Ctx>({
      path: ['wide'],
      summary: 'Wide',
      args: fromJsonSchema({
        type: 'object',
        properties: {
          note: {
            type: 'string',
            description: 'A very long description that has to wrap because it does not fit on one line of the page',
          },
          zh: {
            type: 'string',
            description: '階段篩選，可用於縮小查詢範圍並且只列出符合條件的項目，說明很長的時候會依終端機寬度自動換行',
          },
        },
      }),
      mcp: false,
      execute: async () => outcome(null),
    });
    const page = await run(['wide', '-h'], { sourceList: [localSource<Ctx>([long])] });
    const text = lines(page.out);
    expect(text.every((line) => displayWidth(line) <= 80)).toBe(true);
    const note = text.findIndex((line) => line.includes('--note'));
    expect(text[note + 1]?.startsWith('          ')).toBe(true);
    expect(text.slice(note, note + 3).join('\n')).toMatch(/\[string\]$/m);
    const zh = text.findIndex((line) => line.includes('--zh'));
    expect(text[zh + 1]).toMatch(/^ {2}\S*\s+\S/);
    expect(text.slice(zh, zh + 4).every((line) => displayWidth(line) <= 80)).toBe(true);
  });

  it('follows the width option and never goes past 100', async () => {
    const narrow = await run(['doc', 'list', '-h'], { help: { width: 60 } });
    expect(lines(narrow.out).every((line) => displayWidth(line) <= 60)).toBe(true);
    const wide = await run(['doc', 'list', '-h'], { help: { width: 300 } });
    expect(Math.max(...lines(wide.out).map((line) => displayWidth(line)))).toBe(100);
  });

  it('prints examples and falls back to the summary for the description', async () => {
    const example = defineCommand<Ctx>({
      path: ['ex'],
      summary: 'Only a summary',
      examples: ['acme ex --a', { command: 'acme ex --b', description: 'With b' }],
      args: fromJsonSchema({ type: 'object', properties: {} }),
      mcp: false,
      execute: async () => outcome(null),
    });
    const page = await run(['ex', '-h'], { sourceList: [localSource<Ctx>([example])] });
    expect(page.out).toBe(
      [
        'acme ex',
        '',
        'Only a summary',
        '',
        'Global options',
        '  -o, --output   Output format: table, json             [string] [default table]',
        '  -h, --help     Show help                                             [boolean]',
        '  -v, --version  Show the version                                      [boolean]',
        '',
        'Examples',
        '  $ acme ex --a',
        '  $ acme ex --b',
        '    With b',
        '',
      ].join('\n'),
    );
  });

  it('shows a tool flag with its default and choices', async () => {
    const page = await run([], {
      globalFlags: [
        { name: 'env', type: 'string', description: 'Environment', defaultValue: 'dev', choices: ['dev', 'prod'] },
      ],
    });
    expect(page.out).toMatch(/--env\s+Environment\s+\[string\] \[default dev\] \[choices dev, prod\]\n/);
  });

  it('checks group definitions', () => {
    expect(() => defineGroup({ path: [], summary: 'x' })).toThrow(CommandDefinitionError);
    expect(() => defineGroup({ path: ['a'], summary: 'x', aliases: [['b c']] })).toThrow(CommandDefinitionError);
  });
});

describe('update reminders', () => {
  const notifier = (notice: string | null): { pendingNotice: () => string | null; calls: number[] } => {
    const calls: number[] = [];
    return { calls, pendingNotice: () => (calls.push(1), notice) };
  };

  it('writes the reminder to stderr after a command, never to stdout', async () => {
    const source = notifier('kusa 2.0.0 is available');
    const ok = await run(['status', '-o', 'json'], { notifier: source });
    expect(ok.err).toBe('needs confirmation\nkusa 2.0.0 is available\n');
    expect(ok.out).not.toContain('kusa 2.0.0');
    const failed = await run(['doc', 'show', '-o', 'json'], { notifier: notifier('NOTICE') });
    expect(failed.code).toBe(2);
    expect(failed.err.endsWith('NOTICE\n')).toBe(true);
    expect(failed.out).toBe('');
  });

  it('stays quiet for help, version and unknown commands, and when nothing is pending', async () => {
    const source = notifier('NOTICE');
    await run([], { notifier: source });
    await run(['doc', '-h'], { notifier: source });
    await run(['--version'], { notifier: source });
    await run(['nope'], { notifier: source });
    expect(source.calls).toEqual([]);
    expect((await run(['status'], { notifier: notifier(null) })).err).toBe('needs confirmation\n');
  });

  it('never changes the exit code, even when the notifier throws', async () => {
    const result = await run(['status', '-o', 'json'], {
      notifier: {
        pendingNotice: () => {
          throw new Error('boom');
        },
      },
    });
    expect([result.code, result.err]).toEqual([3, 'needs confirmation\n']);
  });
});
