import type { ProcessEnv } from '../namespace/index.js';
import type { Translator } from '../i18n/index.js';
import { CommandDefinitionError } from './errors.js';
import { FORBIDDEN_KEYS } from './rules.js';
import type { GlobalFlagSpec } from './types.js';

export type BuiltinFlag = 'output' | 'help' | 'version' | 'yes';

/** A global flag, built-in or the tool's own, ready for parsing and help. */
export interface GlobalFlag {
  readonly name: string;
  readonly short?: string;
  readonly type: 'string' | 'boolean';
  readonly description: string;
  readonly env?: string;
  readonly defaultValue?: string | boolean;
  readonly choices?: readonly string[];
  readonly builtin: BuiltinFlag | null;
  /** Key under which the value is reported to the tool. */
  readonly key: string;
}

export const camelCase = (name: string): string =>
  name.replace(/-([a-z0-9])/g, (_, char: string) => char.toUpperCase());

/** `--format` is always accepted as another way to write `--output`. */
export const FORMAT_SYNONYM = 'format';

const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SHORT = /^[A-Za-z]$/;

/** The built-in flags followed by the tool's; throws on a clash among them. */
export const resolveGlobals = (tool: readonly GlobalFlagSpec[], translator: Translator): readonly GlobalFlag[] => {
  const builtins: readonly GlobalFlag[] = [
    {
      name: 'output',
      short: 'o',
      type: 'string',
      description: translator.t('help.flag.output'),
      builtin: 'output',
      key: 'output',
    },
    {
      name: 'help',
      short: 'h',
      type: 'boolean',
      description: translator.t('help.flag.help'),
      builtin: 'help',
      key: 'help',
    },
    {
      name: 'version',
      short: 'v',
      type: 'boolean',
      description: translator.t('help.flag.version'),
      builtin: 'version',
      key: 'version',
    },
    { name: 'yes', type: 'boolean', description: translator.t('help.flag.yes'), builtin: 'yes', key: 'yes' },
  ];
  const own: readonly GlobalFlag[] = tool.map((spec) => {
    if (!NAME.test(spec.name))
      throw new CommandDefinitionError(`Global flag name must match ${NAME.source}: ${spec.name}`);
    if (FORBIDDEN_KEYS.has(spec.name) || FORBIDDEN_KEYS.has(camelCase(spec.name)))
      throw new CommandDefinitionError(`Global flag name cannot be "${spec.name}".`);
    if (spec.short !== undefined && !SHORT.test(spec.short))
      throw new CommandDefinitionError(`Global flag short must be one letter: ${spec.short}`);
    return {
      name: spec.name,
      type: spec.type,
      description: spec.description,
      builtin: null,
      key: camelCase(spec.name),
      ...(spec.short === undefined ? {} : { short: spec.short }),
      ...(spec.env === undefined ? {} : { env: spec.env }),
      ...(spec.defaultValue === undefined ? {} : { defaultValue: spec.defaultValue }),
      ...(spec.choices === undefined ? {} : { choices: spec.choices }),
    };
  });
  const all = [...builtins, ...own];
  all.forEach((flag, index) => {
    const clash = all
      .slice(0, index)
      .find(
        (other) =>
          other.name === flag.name ||
          (flag.short !== undefined && other.short === flag.short) ||
          other.key === flag.key,
      );
    if (clash !== undefined || flag.name === FORMAT_SYNONYM) {
      throw new CommandDefinitionError(
        `Global flag --${flag.name}${flag.short === undefined ? '' : ` / -${flag.short}`} clashes with another global flag.`,
      );
    }
  });
  return all;
};

const TRUE = new Set(['1', 'true', 'yes', 'on']);

/** Values for the tool's global flags that come from the environment; a blank variable counts as unset. */
export const envGlobals = (globals: readonly GlobalFlag[], processEnv: ProcessEnv): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    globals.flatMap((flag) => {
      const raw =
        flag.env === undefined || !Object.hasOwn(processEnv, flag.env) ? undefined : processEnv[flag.env]?.trim();
      if (raw === undefined || raw === '') return [];
      return [[flag.key, flag.type === 'boolean' ? TRUE.has(raw.toLowerCase()) : raw] as const];
    }),
  );
