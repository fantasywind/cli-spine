import { usageError } from '../errors/index.js';
import type { Translator } from '../i18n/index.js';
import { FORMAT_SYNONYM, type BuiltinFlag, type GlobalFlag } from './globals.js';
import type { CommandDefinition, FieldInfo, FieldType, ParseIo } from './types.js';

type Sink = { readonly kind: 'field' | 'global' | 'builtin'; readonly key: string };

export interface FlagSlot {
  readonly name: string;
  readonly short?: string;
  readonly type: FieldType;
  readonly sink: Sink;
  /** Consumed (with its value) but not recorded. */
  readonly skip?: boolean;
  /** Consumed with its value (same boundary as any other slot) but handed on untouched in `rest`, unconverted. */
  readonly passthrough?: boolean;
}

export interface RestToken {
  readonly token: string;
  readonly index: number;
}

export interface ParsedTokens {
  readonly input: Readonly<Record<string, unknown>>;
  readonly globals: Readonly<Record<string, unknown>>;
  readonly builtin: { readonly help: boolean; readonly version: boolean; readonly yes: boolean };
  readonly positionals: readonly string[];
  /** Tokens that were not recognised (not parsed in `strict` mode), with their place in the input. */
  readonly rest: readonly RestToken[];
  /** A `--` separator was met. */
  readonly separator: boolean;
}

/** `strict`: unknown flags fail; `strip`: unknown tokens pass through; `scan`: like strip, and bad values pass through too. */
export type ParseMode = 'strict' | 'strip' | 'scan';

export const BUILTIN_OUTPUTS: readonly string[] = ['table', 'json'];

/** Own data property, so a key like `__proto__` can never reach the prototype. */
const put = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};

const convert = (type: FieldType, raw: string, flag: string, t: Translator): unknown => {
  switch (type) {
    case 'number': {
      const value = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(value))
        throw usageError(t.t('usage.invalidNumber', { flag, value: raw }));
      return value;
    }
    case 'integer': {
      const value = Number(raw);
      if (raw.trim() === '' || !Number.isSafeInteger(value))
        throw usageError(t.t('usage.invalidInteger', { flag, value: raw }));
      return value;
    }
    case 'boolean':
      if (raw === 'true') return true;
      if (raw === 'false') return false;
      throw usageError(t.t('usage.invalidBoolean', { flag, value: raw }));
    case 'json':
      try {
        return JSON.parse(raw) as unknown;
      } catch (error) {
        throw usageError(
          t.t('usage.invalidJson', { flag, reason: error instanceof Error ? error.message : 'invalid JSON' }),
        );
      }
    default:
      return raw;
  }
};

export const fieldSlot = (field: FieldInfo, passthrough = false): FlagSlot => ({
  name: field.flag,
  type: field.type,
  sink: { kind: 'field', key: field.key },
  ...(passthrough ? { passthrough } : {}),
  ...(field.short === undefined ? {} : { short: field.short }),
});

export const globalSlot = (flag: GlobalFlag, skip = false): FlagSlot => ({
  name: flag.name,
  type: flag.type,
  sink:
    flag.builtin === 'help' || flag.builtin === 'version' || flag.builtin === 'yes'
      ? { kind: 'builtin', key: flag.builtin }
      : { kind: 'global', key: flag.key },
  ...(flag.short === undefined ? {} : { short: flag.short }),
  ...(skip ? { skip } : {}),
});

/**
 * Slots for the flags the first pass looks at: the tool's own, plus the
 * built-ins (`--output` / `--format`, help, version, yes) just to step over
 * them, in any spelling the flag syntax allows.
 */
export const scanSlots = (globals: readonly GlobalFlag[]): readonly FlagSlot[] =>
  globals.flatMap((flag) =>
    flag.builtin === null
      ? [globalSlot(flag)]
      : flag.builtin === 'output'
        ? [
            globalSlot(flag, true),
            {
              name: FORMAT_SYNONYM,
              type: 'string' as const,
              sink: { kind: 'global' as const, key: 'output' },
              skip: true,
            },
          ]
        : [globalSlot(flag, true)],
  );

/** Slots for every global flag but those in `exclude`, for reading help / version / format when no command matched. */
export const allGlobalSlots = (
  globals: readonly GlobalFlag[],
  exclude: readonly BuiltinFlag[] = [],
): readonly FlagSlot[] => [
  ...globals.filter((flag) => flag.builtin === null || !exclude.includes(flag.builtin)).map((flag) => globalSlot(flag)),
  { name: FORMAT_SYNONYM, type: 'string', sink: { kind: 'global', key: 'output' } },
];

/**
 * Slots while parsing one command: its own fields, then the global flags it
 * has not shadowed. With `passthrough` (a command that reads its own input)
 * the fields only mark where a value belongs to a flag; they are not read.
 */
export const commandSlots = <Ctx>(
  command: CommandDefinition<Ctx>,
  globals: readonly GlobalFlag[],
  passthrough = false,
): readonly FlagSlot[] => {
  const shadowed = new Set(command.shadowGlobals ?? []);
  const fields = command.args.fields.map((field) => fieldSlot(field, passthrough));
  const kept = globals.filter(
    (flag) => !shadowed.has(flag.name) && (flag.builtin !== 'yes' || command.confirm === 'destructive'),
  );
  // From the declared fields even when a custom parser reads them, so a field
  // called `format` is never taken for the `--output` synonym.
  const fieldFlags = new Set(command.args.fields.map((field) => field.flag));
  const synonym: readonly FlagSlot[] =
    shadowed.has(FORMAT_SYNONYM) || fieldFlags.has(FORMAT_SYNONYM)
      ? []
      : [{ name: FORMAT_SYNONYM, type: 'string', sink: { kind: 'global', key: 'output' } }];
  return [...fields, ...kept.map((flag) => globalSlot(flag)), ...synonym];
};

export interface ParseTokensOptions {
  readonly slots: readonly FlagSlot[];
  readonly mode: ParseMode;
  /** The command's path, for messages. */
  readonly command: string;
  readonly translator: Translator;
  /** Extra accepted values of `--output`, besides table and json. */
  readonly outputNames?: readonly string[];
}

/** Read flags out of `tokens` into the field input, the global values and the built-in switches. */
export const parseTokens = (tokens: readonly string[], options: ParseTokensOptions): ParsedTokens => {
  const { slots, mode, translator: t } = options;
  const byLong = new Map(slots.map((slot) => [slot.name, slot]));
  const byShort = new Map(slots.flatMap((slot) => (slot.short === undefined ? [] : [[slot.short, slot] as const])));
  const input: Record<string, unknown> = {};
  const globals: Record<string, unknown> = {};
  let separator = false;
  const builtin = { help: false, version: false, yes: false };
  const positionals: string[] = [];
  const rest: RestToken[] = [];
  const keep = (token: string, index: number): void => {
    rest.push({ token, index });
  };

  let index = 0;
  while (index < tokens.length) {
    const start = index;
    const token = tokens[index] ?? '';
    index += 1;
    if (token === '--') {
      separator = true;
      const after = tokens.slice(index);
      if (mode === 'strict') positionals.push(...after);
      else [token, ...after].forEach((item, offset) => keep(item, start + offset));
      break;
    }
    const long = token.startsWith('--') && token.length > 2;
    const short = !long && /^-[^-\d]/.test(token);
    if (!long && !short) {
      if (mode === 'strict') positionals.push(token);
      else keep(token, start);
      continue;
    }
    const body = token.slice(long ? 2 : 1);
    const equals = body.indexOf('=');
    const name = equals === -1 ? body : body.slice(0, equals);
    const inline = equals === -1 ? undefined : body.slice(equals + 1);
    const direct = long ? byLong.get(name) : byShort.get(name);
    const positive =
      long && direct === undefined && name.startsWith('no-') && inline === undefined
        ? byLong.get(name.slice(3))
        : undefined;
    const negated = positive !== undefined && positive.type === 'boolean';
    const slot = direct ?? (negated ? positive : undefined);
    if (slot === undefined) {
      if (mode === 'strict') throw usageError(t.t('usage.unknownFlag', { flag: name, command: options.command }));
      keep(token, start);
      continue;
    }
    if (slot.passthrough === true) {
      const following = tokens[index];
      const valued = slot.type !== 'boolean' && inline === undefined && following !== undefined;
      if (valued && !following.startsWith('--')) index += 1;
      tokens.slice(start, index).forEach((item, offset) => keep(item, start + offset));
      continue;
    }
    try {
      const next = tokens[index];
      const takesNext = slot.type !== 'boolean' && inline === undefined;
      if (takesNext && (next === undefined || next.startsWith('--')))
        throw usageError(t.t('usage.missingValue', { flag: slot.name }));
      const raw = takesNext ? next : inline;
      if (takesNext) index += 1;
      if (slot.skip === true) continue;
      const value: unknown =
        slot.type === 'boolean'
          ? negated
            ? false
            : raw === undefined
              ? true
              : convert('boolean', raw, slot.name, t)
          : convert(slot.type, raw ?? '', slot.name, t);
      if (
        slot.sink.kind === 'global' &&
        slot.sink.key === 'output' &&
        !BUILTIN_OUTPUTS.includes(value as string) &&
        !(options.outputNames ?? []).includes(value as string)
      ) {
        const extra = options.outputNames ?? [];
        throw usageError(
          extra.length === 0
            ? t.t('usage.invalidOutput', { value: String(value) })
            : t.t('usage.invalidOutputModes', {
                value: String(value),
                choices: [...BUILTIN_OUTPUTS, ...extra].join(t.t('help.listSeparator')),
              }),
        );
      }
      if (slot.sink.kind === 'builtin') builtin[slot.sink.key as 'help' | 'version' | 'yes'] = value === true;
      else if (slot.sink.kind === 'global') put(globals, slot.sink.key, value);
      else
        put(
          input,
          slot.sink.key,
          slot.type === 'string[]'
            ? [...(Object.hasOwn(input, slot.sink.key) ? (input[slot.sink.key] as readonly unknown[]) : []), value]
            : value,
        );
    } catch (error) {
      if (mode !== 'scan') throw error;
      tokens.slice(start, index).forEach((item, offset) => keep(item, start + offset));
    }
  }
  return { input, globals, builtin, positionals, rest, separator };
};

/**
 * The rest of the line behind `<command> --version`. Held to the command's
 * own rules, except that `--yes` is not accepted (nothing runs) and a bare
 * `--` is an error. A command with `parseInput` cannot have undeclared flags
 * checked (its parser does not run), but declared flags are still validated
 * and a stray positional word is refused.
 */
export const checkVersionTokens = <Ctx>(
  command: CommandDefinition<Ctx>,
  tokens: readonly string[],
  options: {
    readonly globals: readonly GlobalFlag[];
    readonly translator: Translator;
    readonly outputNames?: readonly string[];
  },
): void => {
  const { translator: t } = options;
  const custom = command.parseInput !== undefined;
  const slots = commandSlots(command, options.globals, false).filter(
    (slot) => !(slot.sink.kind === 'builtin' && slot.sink.key === 'yes'),
  );
  const parsed = parseTokens(tokens, {
    slots,
    mode: custom ? 'strip' : 'strict',
    command: command.path.join(' '),
    translator: t,
    ...(options.outputNames === undefined ? {} : { outputNames: options.outputNames }),
  });
  const extra = (args: readonly string[]): never => {
    throw usageError(t.t('usage.extraArguments', { args: args.join(' ') }));
  };
  if (!custom) {
    // Positionals are bound (and counted) by parseArgs; only a trailing `--` is left to refuse.
    if (parsed.separator && tokens[tokens.length - 1] === '--') extra(['--']);
    return;
  }
  if (parsed.separator) extra(tokens.slice(tokens.indexOf('--')));
  // A word that does not follow an undeclared flag cannot be that flag's value.
  const stray = parsed.rest.filter((item, position) => {
    if (item.token.startsWith('-')) return false;
    const before = parsed.rest[position - 1];
    return !(before !== undefined && before.index === item.index - 1 && before.token.startsWith('-'));
  });
  if (stray.length > 0) extra(stray.map((item) => item.token));
};

export interface ParseOptions {
  readonly globals: readonly GlobalFlag[];
  readonly translator: Translator;
  readonly io: ParseIo;
  readonly outputNames?: readonly string[];
}

export interface ParsedArgs {
  readonly input: Readonly<Record<string, unknown>>;
  /** Values of the global flags found on the command line (no environment defaults). */
  readonly globals: Readonly<Record<string, unknown>>;
  readonly help: boolean;
  readonly version: boolean;
  readonly yes: boolean;
}

const bindPositionals = <Ctx>(
  command: CommandDefinition<Ctx>,
  values: readonly string[],
  t: Translator,
): Readonly<Record<string, unknown>> => {
  const fields = command.args.fields;
  const names = command.positionals;
  const lastIsList =
    names.length > 0 && fields.find((field) => field.key === names[names.length - 1])?.type === 'string[]';
  const limit = lastIsList ? Number.POSITIVE_INFINITY : names.length;
  if (values.length > limit) throw usageError(t.t('usage.extraArguments', { args: values.slice(limit).join(' ') }));
  return Object.fromEntries(
    names.flatMap((key, position) => {
      const field = fields.find((candidate) => candidate.key === key);
      const type: FieldType = field?.type ?? 'string';
      const flag = field?.flag ?? key;
      if (type === 'string[]' && position === names.length - 1) {
        const tail = values.slice(position);
        return tail.length === 0 ? [] : [[key, tail] as const];
      }
      const raw = values[position];
      if (raw === undefined) return [];
      return [[key, type === 'string[]' ? [raw] : convert(type, raw, flag, t)] as const];
    }),
  );
};

/**
 * Turn the tokens after the command path into its input. Only converts
 * types: required fields and enums are checked later, once middleware has had
 * its say. A command with `parseInput` gets whatever is left after the global
 * flags are taken out; its own flags travel with their values untouched, split
 * where the first pass splits them. With `--help` nothing is read into input
 * (and `parseInput` never runs); with `--version` the tokens are still
 * checked, but `parseInput` does not run.
 */
export const parseArgs = async <Ctx>(
  command: CommandDefinition<Ctx>,
  tokens: readonly string[],
  options: ParseOptions,
): Promise<ParsedArgs> => {
  const label = command.path.join(' ');
  const custom = command.parseInput !== undefined;
  const parsed = parseTokens(tokens, {
    slots: commandSlots(command, options.globals, custom),
    mode: custom ? 'strip' : 'strict',
    command: label,
    translator: options.translator,
    ...(options.outputNames === undefined ? {} : { outputNames: options.outputNames }),
  });
  const asked = parsed.builtin.help || parsed.builtin.version;
  const input: Readonly<Record<string, unknown>> =
    command.parseInput === undefined
      ? parsed.builtin.help
        ? {}
        : { ...parsed.input, ...bindPositionals(command, parsed.positionals, options.translator) }
      : asked
        ? {}
        : await command.parseInput(
            parsed.rest.map((item) => item.token),
            options.io,
          );
  return {
    input,
    globals: parsed.globals,
    help: parsed.builtin.help,
    version: parsed.builtin.version,
    yes: parsed.builtin.yes,
  };
};
