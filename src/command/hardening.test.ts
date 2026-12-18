import { describe, expect, it, vi } from 'vitest';
import { createMessages, createTranslator } from '../i18n/index.js';
import { commands, namespace, OUTPUT, run, type Ctx } from '../../test/support/command-kit.js';
import {
  CommandDefinitionError,
  createRegistry,
  defineCommand,
  envGlobals,
  fieldsFromJsonSchema,
  fromJsonSchema,
  isCommandDefinitionError,
  kebab,
  localSource,
  parseArgs,
  resolveGlobals,
  type CommandDefinition,
  type CommandSource,
  type FieldInfo,
} from './index.js';

const translator = createTranslator(namespace.name, createMessages('en'));
const data = (text: string): Record<string, unknown> => JSON.parse(text.trim()) as Record<string, unknown>;

const reader = defineCommand<Ctx>({
  path: ['read'],
  summary: 'Reads its own input',
  args: fromJsonSchema({
    type: 'object',
    properties: { query: { type: 'string' }, verbose: { type: 'boolean' } },
  }),
  parseInput: async (tokens) => ({ tokens: [...tokens] }),
  mcp: false,
  execute: async (input) => ({ data: input }),
});
const strictFormat = defineCommand<Ctx>({
  path: ['fmt'],
  summary: 'Has a format field',
  args: fromJsonSchema({ type: 'object', properties: { format: { type: 'string' } } }),
  mcp: false,
  execute: async (input) => ({ data: input }),
});
const shadowing = defineCommand<Ctx>({
  path: ['export'],
  summary: 'Shadows --profile',
  args: fromJsonSchema({ type: 'object', properties: { profile: { type: 'string' } } }),
  shadowGlobals: ['profile'],
  mcp: false,
  execute: async (input) => ({ data: input }),
});
const extra: readonly CommandSource<Ctx>[] = [localSource<Ctx>([...commands(), reader, strictFormat, shadowing])];

describe('P0-1: custom parser flags keep the first pass boundary', () => {
  it.each([
    [
      ['--query', '-h'],
      ['--query', '-h'],
    ],
    [
      ['--query', '-v'],
      ['--query', '-v'],
    ],
    [
      ['--query', '-o'],
      ['--query', '-o'],
    ],
    [
      ['--query', '-p', 'prod'],
      ['--query', '-p', 'prod'],
    ],
    [['--query'], ['--query']],
    [
      ['--query=x', '--verbose'],
      ['--query=x', '--verbose'],
    ],
    [['--no-verbose'], ['--no-verbose']],
  ])('%j travels to parseInput untouched', async (argv, expected) => {
    const result = await run(['read', '-o', 'json', ...argv], {
      sourceList: extra,
      globalFlags: [{ name: 'profile', short: 'p', type: 'string', description: 'p' }],
    });
    expect(result.code).toBe(0);
    expect(data(result.out)).toEqual({ tokens: expected });
  });

  it('does not run parseInput for --help or --version through parseArgs', async () => {
    const parseInput = vi.fn(async () => ({}));
    const command = { ...reader, parseInput };
    const globals = resolveGlobals([], translator);
    const io = { processEnv: {}, readStdin: async (): Promise<string> => '' };
    expect((await parseArgs(command, ['--help'], { globals, translator, io })).help).toBe(true);
    expect((await parseArgs(command, ['--version'], { globals, translator, io })).version).toBe(true);
    expect(parseInput).not.toHaveBeenCalled();
    await parseArgs(command, ['--query', 'x'], { globals, translator, io });
    expect(parseInput).toHaveBeenCalledTimes(1);
  });
});

describe('P0-2: --version', () => {
  it.each([[['--version', '--help', '--bogus']], [['-v', '-h', '--output=nope']]])(
    '%j prints help, not the version',
    async (argv) => {
      const result = await run(argv);
      expect(result.code).toBe(0);
      expect(result.out).not.toBe('acme 1.2.3\n');
      expect(result.out).toContain('doc');
    },
  );

  it.each([
    [['doc', 'show', '--version', '--bogus']],
    [['doc', 'show', '--output=nope', '-v']],
    [['doc', 'show', '--version', 'a', 'b']],
    [['doc', 'show', '--version', '--yes']],
    [['doc', 'import', '--version', '--output=nope']],
    [['--version', '--bogus']],
    [['--version', 'extra']],
  ])('%j is a usage error', async (argv) => {
    expect((await run(argv)).code).toBe(2);
  });

  it.each([[['doc', 'show', '--version']], [['doc', 'show', 'a', '-v']], [['doc', 'import', '--version']], [['-v']]])(
    '%j prints the version',
    async (argv) => {
      const result = await run(argv);
      expect([result.code, result.out]).toEqual([0, 'acme 1.2.3\n']);
    },
  );
});

describe('P1-1: leading words', () => {
  it('copes with a huge number of positional words', async () => {
    const result = await run(['doc', 'show', ...Array.from({ length: 30000 }, () => 'x')]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('Unexpected arguments');
  });
});

describe('P1-2: built-in booleans before the command', () => {
  it('reads --yes=true and --no-yes', async () => {
    const yes = await run(['--yes=true', 'doc', 'remove', 'x', '-o', 'json']);
    expect([yes.code, data(yes.out)]).toEqual([0, { removed: 'x' }]);
    const no = await run(['--no-yes', 'doc', 'remove', 'x']);
    expect(no.code).toBe(2);
  });

  it.each([[['--help=false']], [['--no-help']], [['--version=false']], [['--no-version']]])(
    '%j in front of a command runs it',
    async (front) => {
      const result = await run([...front, 'doc', 'show', 'a', '-o', 'json']);
      expect(data(result.out)).toEqual({ id: 'a' });
    },
  );

  it("--help=true in front of a command prints that command's help", async () => {
    const result = await run(['--help=true', 'doc', 'show']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Show a document');
  });
});

describe('P1-3: output follows the matched command', () => {
  it("a command's own format field does not pick the error format", async () => {
    const result = await run(['fmt', '--format', 'json', '--bad'], { sourceList: extra });
    expect(result.code).toBe(2);
    expect(result.err.startsWith('Error [USAGE]')).toBe(true);
  });

  it('a shadowed --output does not pick the error format', async () => {
    const result = await run(['doc', 'download', 'x', '--output', 'json', '--bad']);
    expect(result.code).toBe(2);
    expect(result.err.startsWith('Error [USAGE]')).toBe(true);
  });

  it('a shadowed tool flag is not handed to the output spec on a parse error', async () => {
    const seen: Readonly<Record<string, unknown>>[] = [];
    await run(['export', '--profile', 'public', '--bad'], {
      sourceList: extra,
      globalFlags: [{ name: 'profile', type: 'string', description: 'p' }],
      output: (globals) => (seen.push(globals), OUTPUT),
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((globals) => globals['profile'] === undefined)).toBe(true);
  });
});

describe('P1-4: root, group and help leftovers', () => {
  it.each([
    [['--yes']],
    [['--yes', '--version']],
    [['doc', '--yes']],
    [['help', '--yes']],
    [['doc', '--version']],
    [['help', '--version']],
    [['--version', '--']],
    [['doc', '--']],
    [['help', '--']],
    [['--']],
    [['help', '--bogus']],
    [['help', 'doc', '--bogus']],
    [['help', 'doc', 'show', '--bogus']],
  ])('%j is a usage error', async (argv) => {
    expect((await run(argv)).code).toBe(2);
  });

  it('says exactly what is wrong', async () => {
    const globalFlags = [
      { name: 'profile', type: 'string' as const, description: 'p' },
      { name: 'flag', type: 'boolean' as const, description: 'f' },
    ];
    expect((await run(['--foo'], { globalFlags })).err).toContain('Unknown option --foo');
    expect((await run(['--profile'], { globalFlags })).err).toContain('--profile needs a value');
    expect((await run(['--flag=bad'], { globalFlags })).err).toContain('--flag takes true or false');
    expect((await run(['--', 'x'], { globalFlags })).err).toContain('Unexpected arguments: -- x');
  });

  it('an explicit --help forgives the rest', async () => {
    expect((await run(['--help', '--version'])).code).toBe(0);
    expect((await run(['doc', '--help', '--version'])).code).toBe(0);
    expect((await run(['help', 'doc', 'show', '--help', '--bogus'])).code).toBe(0);
  });
});

describe('P1-5: CommandDefinitionError brand', () => {
  it('recognises the error across package copies', () => {
    expect(isCommandDefinitionError(new CommandDefinitionError('x'))).toBe(true);
    expect(
      isCommandDefinitionError(
        Object.assign(new Error('x'), { [Symbol.for('cli-spine.CommandDefinitionError')]: true }),
      ),
    ).toBe(true);
    expect(isCommandDefinitionError(new Error('x'))).toBe(false);
    expect(isCommandDefinitionError(null)).toBe(false);
  });

  it('runCli rethrows a branded error from another copy', async () => {
    const foreign = Object.assign(new Error('bad definition'), {
      [Symbol.for('cli-spine.CommandDefinitionError')]: true,
    });
    const source: CommandSource<Ctx> = {
      id: 'x',
      kind: 'remote',
      load: async () => {
        throw foreign;
      },
    };
    await expect(run(['doc'], { sourceList: [source] })).rejects.toBe(foreign);
  });
});

describe('P1-6: own properties only', () => {
  it('reads shorts and input through own properties', () => {
    const [field] = fieldsFromJsonSchema(
      { type: 'object', properties: { toString: { type: 'string' } } },
      { shorts: {} },
    );
    expect(field?.short).toBeUndefined();
    const spec = fromJsonSchema({ type: 'object', properties: { toString: { type: 'string' } } }, { shorts: {} });
    expect(spec.validate({})).toEqual({ ok: true, value: {} });
    const json = fromJsonSchema({
      type: 'object',
      properties: { toString: { type: 'object' } },
      required: ['toString'],
    });
    expect(json.validate({}).ok).toBe(false);
  });

  it('collects a repeated flag whose key is an Object.prototype name', async () => {
    const command = defineCommand<Ctx>({
      path: ['own'],
      summary: 'own',
      args: fromJsonSchema({
        type: 'object',
        properties: { toString: { type: 'array', items: { type: 'string' } } },
      }),
      mcp: false,
      execute: async (input) => ({ data: input }),
    });
    const result = await run(['own', '--to-string', 'a', '--to-string', 'b', '-o', 'json'], {
      sourceList: [localSource<Ctx>([command])],
    });
    expect(data(result.out)).toEqual({ toString: ['a', 'b'] });
  });

  it.each(['__proto__', 'constructor', 'prototype'])('rejects "%s" as a field key', (key) => {
    const schema = JSON.parse(`{"type":"object","properties":{"${key}":{"type":"string"}}}`) as Parameters<
      typeof fieldsFromJsonSchema
    >[0];
    expect(() => fieldsFromJsonSchema(schema)).toThrow(CommandDefinitionError);
    const base = commands()[0] as CommandDefinition<Ctx>;
    const field: FieldInfo = {
      key,
      flag: 'odd',
      type: 'string',
      required: false,
      description: '',
      enumValues: null,
      defaultValue: undefined,
    };
    const forged = { ...base, args: { ...base.args, fields: [field] }, positionals: [] };
    expect(() =>
      createRegistry([{ command: forged, origin: 'local' }], { globals: resolveGlobals([], translator) }),
    ).toThrow(CommandDefinitionError);
    expect(() => defineCommand({ ...forged })).toThrow(CommandDefinitionError);
  });

  it('does not read a blank-prototype environment name', () => {
    const globals = resolveGlobals([{ name: 'odd', type: 'string', description: 'o', env: 'toString' }], translator);
    expect(envGlobals(globals, {})).toEqual({});
  });
});

describe('P1-7: enum values through anyOf, oneOf and arrays', () => {
  const enums = (property: Record<string, unknown>): readonly string[] | null =>
    fieldsFromJsonSchema({ type: 'object', properties: { p: property } })[0]?.enumValues ?? null;

  it('unwraps a nullable enum', () => {
    expect(enums({ anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }] })).toEqual(['a', 'b']);
    expect(enums({ oneOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }] })).toEqual(['a', 'b']);
  });

  it('reads a nullable array of enum items', () => {
    const field = fieldsFromJsonSchema({
      type: 'object',
      properties: { p: { type: ['array', 'null'], items: { type: 'string', enum: ['a', 'b'] } } },
    })[0];
    expect([field?.type, field?.enumValues]).toEqual(['string[]', ['a', 'b']]);
  });

  it('collects string consts from anyOf / oneOf', () => {
    expect(enums({ anyOf: [{ const: 'a' }, { const: 'b' }] })).toEqual(['a', 'b']);
    expect(
      enums({
        oneOf: [
          { type: 'string', const: 'a' },
          { type: 'string', const: 'b' },
        ],
      }),
    ).toEqual(['a', 'b']);
    expect(enums({ anyOf: [{ const: 'a' }, { type: 'string' }] })).toBeNull();
  });

  it('validates against them', () => {
    const spec = fromJsonSchema({
      type: 'object',
      properties: { p: { anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }] } },
    });
    expect(spec.validate({ p: 'a' }).ok).toBe(true);
    expect(spec.validate({ p: 'z' }).ok).toBe(false);
  });
});

describe('P1-8: global flag keys and names', () => {
  it('rejects two flags that share a camelCase key', () => {
    expect(() =>
      resolveGlobals(
        [
          { name: 'a-1', type: 'string', description: 'x' },
          { name: 'a1', type: 'string', description: 'y' },
        ],
        translator,
      ),
    ).toThrow(CommandDefinitionError);
  });

  it.each(['a--b', 'a-', 'a-B', '-a', '1a'])('rejects the name "%s"', (name) => {
    expect(() => resolveGlobals([{ name, type: 'string', description: 'x' }], translator)).toThrow(
      CommandDefinitionError,
    );
  });

  it('accepts ordinary names', () => {
    expect(resolveGlobals([{ name: 'dry-run-2', type: 'boolean', description: 'x' }], translator).at(-1)?.key).toBe(
      'dryRun2',
    );
  });
});

describe('P1-10: definition checks', () => {
  const base = commands()[0] as CommandDefinition<Ctx>;
  const field = (patch: Partial<FieldInfo>): FieldInfo => ({
    key: 'k',
    flag: 'k',
    type: 'string',
    required: false,
    description: '',
    enumValues: null,
    defaultValue: undefined,
    ...patch,
  });
  const withFields = (...fields: FieldInfo[]): CommandDefinition<Ctx> => ({
    ...base,
    args: { ...base.args, fields },
    positionals: [],
  });
  const globals = resolveGlobals([], translator);

  it('kebab never starts with a dash', () => {
    expect(kebab('UserId')).toBe('user-id');
    expect(kebab('_id')).toBe('id');
    expect(kebab('orgId')).toBe('org-id');
  });

  it.each([
    [{ flag: '-user-id' }],
    [{ flag: 'a=b' }],
    [{ flag: '' }],
    [{ flag: 'has space' }],
    [{ short: '1' }],
    [{ short: '-f' }],
    [{ short: 'ab' }],
  ])('rejects the field %j', (patch) => {
    const command = withFields(field(patch));
    expect(() => defineCommand({ ...command })).toThrow(CommandDefinitionError);
    expect(() => createRegistry([{ command, origin: 'local' }], { globals })).toThrow(CommandDefinitionError);
  });

  it('checks path segments in the registry too, and skips a bad remote command', () => {
    const odd = [
      { ...base, path: ['a b'] },
      { ...base, path: [] },
      { ...base, aliases: [['x y']] },
    ];
    odd.forEach((command) => {
      expect(() => createRegistry([{ command, origin: 'local' }], { globals })).toThrow(CommandDefinitionError);
    });
    const warnings: string[] = [];
    const registry = createRegistry([{ command: { ...base, path: [] }, origin: 'remote' }], {
      globals,
      onWarning: (message) => void warnings.push(message),
    });
    expect(registry.commands).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(defineCommand({ ...base, path: ['ok', 'x_1'] }).path).toEqual(['ok', 'x_1']);
  });
});

describe('P2', () => {
  it('integer rejects values beyond the safe range', async () => {
    const result = await run(['doc', 'list', '--org', 'x', '--limit', '9007199254740993']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--limit needs a whole number');
    const ok = await run(['doc', 'list', '--org', 'x', '--limit', '9007199254740991', '-o', 'json']);
    expect(data(ok.out)['limit']).toBe(9007199254740991);
  });
});

describe('R5: help <cmd> and <cmd> --version are strict', () => {
  const customRun = (argv: readonly string[]): ReturnType<typeof run> => run(argv, { sourceList: extra });

  it.each([
    [['help', 'doc', 'show', 'extra']],
    [['help', 'doc', 'show', '--']],
    [['help', 'doc', 'show', '--', '--bogus']],
    [['help', 'doc', 'remove', '--yes']],
    [['--yes', 'help', 'doc', 'remove']],
    [['help', 'doc', 'show', '--version']],
    [['help', 'doc', 'list', '--limit', '1']],
    [['help', 'doc', 'list', '--limit', 'abc']],
    [['help', 'read', '--bogus']],
    [['help', 'read', '--query', '-v']],
    [['help', 'doc', 'show', 'lsit']],
  ])('%j is a usage error', async (argv) => {
    expect((await customRun(argv)).code).toBe(2);
  });

  it('help <cmd> still prints help', async () => {
    const result = await customRun(['help', 'doc', 'show']);
    expect([result.code, result.out]).toEqual([0, expect.stringContaining('acme doc show')]);
    expect((await customRun(['help', 'read', '--output', 'json'])).code).toBe(0);
  });

  it.each([
    [['doc', 'remove', 'a', '--version', '--yes']],
    [['--yes', 'doc', 'remove', 'a', '--version']],
    [['doc', 'show', 'a', '--version', '--']],
    [['read', '--version', '--']],
    [['read', '--version', '--', 'x']],
    [['read', '--version', 'extra']],
    [['read', '--version', '--query']],
  ])('%j is a usage error', async (argv) => {
    expect((await customRun(argv)).code).toBe(2);
  });

  it('<custom> --version accepts declared flags and the values of undeclared ones', async () => {
    for (const argv of [
      ['read', '--version', '--query', 'x'],
      ['read', '--version', '--undeclared', 'x'],
      ['read', '--version', '--verbose'],
    ]) {
      expect(await customRun(argv)).toMatchObject({ code: 0, out: 'acme 1.2.3\n' });
    }
  });
});

describe('R5: prototype keys and nullable enums', () => {
  it('fromJsonSchema drops forbidden unknown keys', () => {
    const spec = fromJsonSchema({ type: 'object', properties: { a: { type: 'string' } } });
    const input = JSON.parse('{"a":"x","__proto__":{"p":1},"constructor":2,"prototype":3,"keep":4}') as Record<
      string,
      unknown
    >;
    const result = spec.validate(input);
    expect(result.ok && Object.keys(result.value)).toEqual(['a', 'keep']);
  });

  it.each(['constructor', 'prototype'])('rejects a global flag named %s', (name) => {
    expect(() => resolveGlobals([{ name, type: 'string', description: 'x' }], translator)).toThrow(
      CommandDefinitionError,
    );
  });

  const field = (property: Record<string, unknown>): Pick<FieldInfo, 'type' | 'enumValues'> | undefined =>
    fieldsFromJsonSchema({ type: 'object', properties: { p: property } }).map(({ type, enumValues }) => ({
      type,
      enumValues,
    }))[0];

  it('an untyped enum with null is a string with choices', () => {
    expect(field({ enum: ['a', 'b', null] })).toEqual({ type: 'string', enumValues: ['a', 'b'] });
    expect(field({ enum: [null] })).toEqual({ type: 'json', enumValues: null });
  });

  it('mixed containers get no choices', () => {
    expect(
      field({
        anyOf: [
          { type: 'string', enum: ['a'] },
          { type: 'array', items: { type: 'string', enum: ['b'] } },
        ],
      }),
    ).toEqual({ type: 'json', enumValues: null });
    expect(field({ type: ['array', 'string'], items: { enum: ['a'] } })).toEqual({ type: 'json', enumValues: null });
  });
});

describe('R5: help layout', () => {
  const layout = defineCommand<Ctx>({
    path: ['layout'],
    summary: 'Layout',
    args: fromJsonSchema(
      {
        type: 'object',
        properties: {
          second: { type: 'string', description: 'Second' },
          first: { type: 'string', description: 'First' },
          color: { type: 'boolean', default: true, description: 'Color' },
        },
      },
      { shorts: { color: 'c' } },
    ),
    positionals: ['first', 'second'],
    mcp: false,
    execute: async (input) => ({ data: input }),
  });

  it('lists arguments in positional order and keeps -c off --no-color', async () => {
    const out = (await run(['layout', '--help'], { sourceList: [localSource<Ctx>([layout])] })).out;
    expect(out.indexOf('<first>')).toBeLessThan(out.indexOf('<second>'));
    expect(out).toContain('--no-color');
    expect(out).not.toContain('-c, --no-color');
  });
});
