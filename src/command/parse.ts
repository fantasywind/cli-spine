import { usageError } from '../errors/index.js';
import type { Translator } from '../i18n/index.js';
import { FORMAT_SYNONYM, type GlobalFlag } from './globals.js';
import type { CommandDefinition, FieldInfo, FieldType, ParseIo } from './types.js';

type Sink = { readonly kind: 'field' | 'global' | 'builtin'; readonly key: string };

export interface FlagSlot {
  readonly name: string;
  readonly short?: string;
  readonly type: FieldType;
  readonly sink: Sink;
  /** Consumed (with its value) but not recorded. */
  readonly skip?: boolean;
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
}

/** `strict`: unknown flags fail; `strip`: unknown tokens pass through; `scan`: like strip, and bad values pass through too. */
export type ParseMode = 'strict' | 'strip' | 'scan';

const OUTPUTS: readonly string[] = ['table', 'json'];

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
      if (raw.trim() === '' || !Number.isInteger(value))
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

export const fieldSlot = (field: FieldInfo): FlagSlot => ({
  name: field.flag,
  type: field.type,
  sink: { kind: 'field', key: field.key },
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

/** Slots for the flags the first pass looks at: the tool's own, plus `--output` / `--format` just to step over them. */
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
        : [],
  );

/** Slots for every global flag, for reading help / version / format when no command matched. */
export const allGlobalSlots = (globals: readonly GlobalFlag[]): readonly FlagSlot[] => [
  ...globals.map((flag) => globalSlot(flag)),
  { name: FORMAT_SYNONYM, type: 'string', sink: { kind: 'global', key: 'output' } },
];

/** Slots while parsing one command: its own fields, then the global flags it has not shadowed. */
export const commandSlots = <Ctx>(
  command: CommandDefinition<Ctx>,
  globals: readonly GlobalFlag[],
  withFields: boolean,
): readonly FlagSlot[] => {
  const shadowed = new Set(command.shadowGlobals ?? []);
  const fields = withFields ? command.args.fields.map(fieldSlot) : [];
  const kept = globals.filter(
    (flag) => !shadowed.has(flag.name) && (flag.builtin !== 'yes' || command.confirm === 'destructive'),
  );
  // From the declared fields even when a custom parser reads them, so a field
  // called `format` is never taken for the `--output` synonym.
  const fieldFlags = new Set(command.args.fields.map((field) => fieldSlot(field).name));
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
}

/** Read flags out of `tokens` into the field input, the global values and the built-in switches. */
export const parseTokens = (tokens: readonly string[], options: ParseTokensOptions): ParsedTokens => {
  const { slots, mode, translator: t } = options;
  const byLong = new Map(slots.map((slot) => [slot.name, slot]));
  const byShort = new Map(slots.flatMap((slot) => (slot.short === undefined ? [] : [[slot.short, slot] as const])));
  const input: Record<string, unknown> = {};
  const globals: Record<string, unknown> = {};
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
      if (slot.sink.kind === 'global' && slot.sink.key === 'output' && !OUTPUTS.includes(value as string)) {
        throw usageError(t.t('usage.invalidOutput', { value: String(value) }));
      }
      if (slot.sink.kind === 'builtin') builtin[slot.sink.key as 'help' | 'version' | 'yes'] = value === true;
      else if (slot.sink.kind === 'global') globals[slot.sink.key] = value;
      else
        input[slot.sink.key] =
          slot.type === 'string[]'
            ? [...((input[slot.sink.key] as readonly unknown[] | undefined) ?? []), value]
            : value;
    } catch (error) {
      if (mode !== 'scan') throw error;
      tokens.slice(start, index).forEach((item, offset) => keep(item, start + offset));
    }
  }
  return { input, globals, builtin, positionals, rest };
};

export interface ParseOptions {
  readonly globals: readonly GlobalFlag[];
  readonly translator: Translator;
  readonly io: ParseIo;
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
 * flags are taken out.
 */
export const parseArgs = async <Ctx>(
  command: CommandDefinition<Ctx>,
  tokens: readonly string[],
  options: ParseOptions,
): Promise<ParsedArgs> => {
  const label = command.path.join(' ');
  const custom = command.parseInput !== undefined;
  const parsed = parseTokens(tokens, {
    slots: commandSlots(command, options.globals, !custom),
    mode: custom ? 'strip' : 'strict',
    command: label,
    translator: options.translator,
  });
  const input =
    command.parseInput === undefined
      ? { ...parsed.input, ...bindPositionals(command, parsed.positionals, options.translator) }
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
