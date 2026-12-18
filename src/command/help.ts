import type { Translator } from '../i18n/index.js';
import type { Namespace } from '../namespace/index.js';
import { displayWidth } from '../output/index.js';
import type { GlobalFlag } from './globals.js';
import type { CommandDefinition, FieldInfo, HelpOptions } from './types.js';

export interface HelpEnv<Ctx> {
  readonly namespace: Namespace;
  readonly version: string;
  readonly translator: Translator;
  readonly globals: readonly GlobalFlag[];
  readonly options?: HelpOptions<Ctx> | undefined;
}

type Row = readonly [string, string];

const pad = (text: string, width: number): string => `${text}${' '.repeat(Math.max(0, width - displayWidth(text)))}`;

const table = (rows: readonly Row[]): readonly string[] => {
  const width = Math.max(0, ...rows.map(([name]) => displayWidth(name)));
  return rows.map(([name, text]) => `  ${pad(name, width)}${text === '' ? '' : `  ${text}`}`.trimEnd());
};

const section = (title: string, lines: readonly string[]): readonly string[] =>
  lines.length === 0 ? [] : ['', title, ...lines];

const withShort = (label: string, short: string | undefined, anyShort: boolean): string =>
  short !== undefined ? `-${short}, ${label}` : anyShort ? `    ${label}` : label;

const valueHint = (field: FieldInfo): string => {
  if (field.enumValues !== null) return field.enumValues.join('|');
  return `<${field.type === 'string[]' ? 'string' : field.type}>${field.type === 'string[]' ? '...' : ''}`;
};

const fieldLabel = (field: FieldInfo): string =>
  field.type === 'boolean'
    ? field.defaultValue === true
      ? `--no-${field.flag}`
      : `--${field.flag}`
    : `--${field.flag} ${valueHint(field)}`;

/** `-c` sets a flag to true, so it cannot sit beside a `--no-` label of a default-true boolean. */
const shortFor = (field: FieldInfo): string | undefined =>
  field.type === 'boolean' && field.defaultValue === true ? undefined : field.short;

const fieldText = (field: FieldInfo, t: Translator): string =>
  [
    field.description,
    ...(field.required ? [`[${t.t('help.required')}]`] : []),
    ...(field.defaultValue !== undefined
      ? [
          `[${t.t('help.default', { value: typeof field.defaultValue === 'string' ? field.defaultValue : JSON.stringify(field.defaultValue) })}]`,
        ]
      : []),
  ]
    .filter((part) => part !== '')
    .join(' ');

const globalLabel = (flag: GlobalFlag): string => {
  const hint = flag.builtin === 'output' ? ' <table|json>' : flag.type === 'string' ? ' <string>' : '';
  return `--${flag.name}${hint}`;
};

const globalRows = (globals: readonly GlobalFlag[]): readonly Row[] => {
  const anyShort = globals.some((flag) => flag.short !== undefined);
  return globals.map((flag) => [withShort(globalLabel(flag), flag.short, anyShort), flag.description] as const);
};

const commandRows = <Ctx>(
  commands: readonly CommandDefinition<Ctx>[],
  options: HelpOptions<Ctx> | undefined,
): readonly string[] => {
  const width = Math.max(0, ...commands.map((command) => displayWidth(command.path.join(' '))));
  return commands.flatMap((command) => [
    `  ${pad(command.path.join(' '), width)}  ${command.summary}`.trimEnd(),
    ...(options?.commandLines?.(command) ?? []).map((line) => `  ${' '.repeat(width)}  ${line}`),
  ]);
};

export const renderRootHelp = <Ctx>(env: HelpEnv<Ctx>, commands: readonly CommandDefinition<Ctx>[]): string => {
  const { namespace, translator: t } = env;
  return [
    env.options?.header ?? `${namespace.displayName} ${env.version}`,
    ...section(t.t('help.usage'), [
      `  ${namespace.name} ${t.t('help.commandPlaceholder')} ${t.t('help.optionsPlaceholder')}`,
    ]),
    ...section(t.t('help.commands'), commandRows(commands, env.options)),
    ...section(t.t('help.globalOptions'), table(globalRows(env.globals))),
    '',
    t.t('help.more'),
    ...(env.options?.footer === undefined ? [] : ['', env.options.footer]),
  ].join('\n');
};

export const renderGroupHelp = <Ctx>(
  env: HelpEnv<Ctx>,
  prefix: readonly string[],
  commands: readonly CommandDefinition<Ctx>[],
): string => {
  const { translator: t } = env;
  return [
    t.t('help.groupTitle', { group: prefix.join(' ') }),
    '',
    ...commandRows(commands, env.options),
    '',
    t.t('help.more'),
  ].join('\n');
};

export const renderCommandHelp = <Ctx>(env: HelpEnv<Ctx>, command: CommandDefinition<Ctx>): string => {
  const { namespace, translator: t } = env;
  const label = `${namespace.name} ${command.path.join(' ')}`;
  const positional = command.positionals.flatMap((key) => {
    const field = command.args.fields.find((candidate) => candidate.key === key);
    return field === undefined ? [] : [field];
  });
  const options = command.args.fields.filter((field) => !command.positionals.includes(field.key));
  const shadowed = new Set(command.shadowGlobals ?? []);
  const globals = env.globals.filter(
    (flag) => !shadowed.has(flag.name) && (flag.builtin !== 'yes' || command.confirm === 'destructive'),
  );
  const anyShort = options.some((field) => shortFor(field) !== undefined);
  const usage = [
    label,
    ...command.positionals.map((key) => `<${key}>`),
    ...(options.length > 0 ? [t.t('help.optionsPlaceholder')] : []),
  ].join(' ');
  return [
    `${label} — ${command.summary}`,
    ...(command.description === undefined ? [] : ['', command.description]),
    ...section(t.t('help.usage'), [`  ${usage}`]),
    ...section(
      t.t('help.aliases'),
      (command.aliases ?? []).map((alias) => `  ${namespace.name} ${alias.join(' ')}`),
    ),
    ...section(
      t.t('help.arguments'),
      table(positional.map((field) => [`<${field.key}>`, fieldText(field, t)] as const)),
    ),
    ...section(
      t.t('help.options'),
      table(
        options.map((field) => [withShort(fieldLabel(field), shortFor(field), anyShort), fieldText(field, t)] as const),
      ),
    ),
    ...section(t.t('help.globalOptions'), table(globalRows(globals))),
  ].join('\n');
};
