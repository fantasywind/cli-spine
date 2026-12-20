import type { MessageKey, Translator } from '../i18n/index.js';
import type { Namespace } from '../namespace/index.js';
import type { OutputFormat } from '../output/index.js';
import type { GlobalFlag } from './globals.js';
import { layoutRows, pageWidth, wrapText, type LayoutRow } from './layout.js';
import { pathsOf } from './registry.js';
import type { CommandDefinition, CommandExample, CommandGroup, FieldInfo, FieldType, HelpOptions } from './types.js';

export interface HelpEnv<Ctx> {
  readonly namespace: Namespace;
  readonly version: string;
  readonly translator: Translator;
  readonly globals: readonly GlobalFlag[];
  readonly options?: HelpOptions<Ctx> | undefined;
  readonly groups?: readonly CommandGroup[] | undefined;
  /** Terminal columns when known; `options.width` wins. */
  readonly columns?: number | undefined;
  /** What `--output` defaults to, shown beside the flag. */
  readonly defaultOutput?: OutputFormat | undefined;
}

type Path = readonly string[];

const widthOf = <Ctx>(env: HelpEnv<Ctx>): number =>
  env.options?.width === undefined ? pageWidth(env.columns) : pageWidth(env.options.width);

const section = (title: string, lines: readonly string[]): readonly string[] =>
  lines.length === 0 ? [] : ['', title, ...lines];

const paragraph = (text: string | undefined, width: number): readonly string[] =>
  text === undefined || text === '' ? [] : ['', ...wrapText(text, width)];

const startsWith = (path: Path, prefix: Path): boolean => prefix.every((word, index) => path[index] === word);

const sameWords = (a: Path, b: Path): boolean => a.length === b.length && startsWith(a, b);

const notes = (parts: readonly string[]): string => parts.map((part) => `[${part}]`).join(' ');

const TYPE_KEYS: Readonly<Record<FieldType, MessageKey>> = {
  string: 'help.type.string',
  number: 'help.type.number',
  integer: 'help.type.integer',
  boolean: 'help.type.boolean',
  'string[]': 'help.type.array',
  json: 'help.type.json',
};

const defaultText = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

const withShort = (label: string, short: string | undefined, anyShort: boolean): string =>
  short !== undefined ? `-${short}, ${label}` : anyShort ? `    ${label}` : label;

const fieldLabel = (field: FieldInfo): string =>
  field.type === 'boolean' && field.defaultValue === true ? `--no-${field.flag}` : `--${field.flag}`;

/** `-c` sets a flag to true, so it cannot sit beside a `--no-` label of a default-true boolean. */
const shortFor = (field: FieldInfo): string | undefined =>
  field.type === 'boolean' && field.defaultValue === true ? undefined : field.short;

const fieldNotes = (field: FieldInfo, t: Translator): string =>
  notes([
    t.t(TYPE_KEYS[field.type]),
    ...(field.required ? [t.t('help.required')] : []),
    ...(field.defaultValue !== undefined ? [t.t('help.default', { value: defaultText(field.defaultValue) })] : []),
    ...(field.enumValues !== null
      ? [t.t('help.choices', { values: field.enumValues.join(t.t('help.listSeparator')) })]
      : []),
  ]);

const globalNotes = <Ctx>(flag: GlobalFlag, env: HelpEnv<Ctx>): string => {
  const t = env.translator;
  const defaultValue = flag.builtin === 'output' ? env.defaultOutput : flag.defaultValue;
  return notes([
    t.t(flag.type === 'boolean' ? 'help.type.boolean' : 'help.type.string'),
    ...(defaultValue === undefined ? [] : [t.t('help.default', { value: defaultText(defaultValue) })]),
    ...(flag.choices === undefined
      ? []
      : [t.t('help.choices', { values: flag.choices.join(t.t('help.listSeparator')) })]),
  ]);
};

const globalRows = <Ctx>(globals: readonly GlobalFlag[], env: HelpEnv<Ctx>): readonly LayoutRow[] => {
  const anyShort = globals.some((flag) => flag.short !== undefined);
  return globals.map((flag) => ({
    left: withShort(`--${flag.name}`, flag.short, anyShort),
    text: flag.description,
    right: globalNotes(flag, env),
  }));
};

const exampleLines = (examples: readonly (string | CommandExample)[]): readonly string[] =>
  examples.flatMap((example) => {
    const { command, description } = typeof example === 'string' ? { command: example } : example;
    return [`  $ ${command}`, ...(description === undefined ? [] : [`    ${description}`])];
  });

/** One entry of a listing: a command, or a group of commands, at one level of the path. */
interface Item {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly text: string;
  readonly positionals: readonly string[];
}

const uniq = (words: readonly string[]): readonly string[] => [...new Set(words)];

/** Words at `index` of the paths that name the same thing as `path`: same length, differing only at `index`. */
const aliasWordsAt = (paths: readonly Path[], canonical: Path, index: number): readonly string[] =>
  paths
    .filter((path) => path.length === canonical.length && path.every((word, i) => i === index || word === canonical[i]))
    .map((path) => path[index] ?? '')
    .filter((word) => word !== '' && word !== canonical[index]);

const findGroup = (groups: readonly CommandGroup[] | undefined, path: Path): CommandGroup | undefined =>
  groups?.find((group) => sameWords(group.path, path));

const itemsUnder = <Ctx>(
  env: HelpEnv<Ctx>,
  prefix: Path,
  entries: readonly { readonly command: CommandDefinition<Ctx>; readonly path: Path }[],
): readonly Item[] => {
  const index = prefix.length;
  const names = uniq(
    entries.flatMap(({ path }) => (startsWith(path, prefix) && path[index] !== undefined ? [path[index] ?? ''] : [])),
  );
  return names.map((name): Item => {
    const full = [...prefix, name];
    const below = entries.filter(({ path }) => startsWith(path, full));
    const leaf = below.find(({ path }) => path.length === full.length);
    if (leaf !== undefined) {
      return {
        name,
        aliases: uniq(aliasWordsAt(leaf.command.aliases ?? [], leaf.command.path, index)),
        text: leaf.command.summary,
        positionals: leaf.command.positionals,
      };
    }
    const group = findGroup(env.groups, full);
    const fromCommands = below.flatMap(({ command }) => aliasWordsAt(command.aliases ?? [], command.path, index));
    const fromGroup = (group?.aliases ?? [])
      .filter((alias) => alias.length === full.length && startsWith(alias, prefix))
      .map((alias) => alias[index] ?? '');
    const childNames = uniq(below.map(({ path }) => path[index + 1] ?? '')).join(
      env.translator.t('help.listSeparator'),
    );
    return {
      name,
      aliases: uniq([...fromGroup, ...fromCommands]),
      text: group?.summary ?? childNames,
      positionals: [],
    };
  });
};

const itemRows = <Ctx>(env: HelpEnv<Ctx>, prefix: Path, items: readonly Item[]): readonly LayoutRow[] =>
  items.map((item) => {
    const words = [env.namespace.name, ...prefix, [item.name, ...item.aliases].join(', ')].join(' ');
    const positionals = item.positionals.map((key) => `<${key}>`);
    return { left: [words, ...positionals].join(' '), text: item.text };
  });

const visibleEntries = <Ctx>(
  commands: readonly CommandDefinition<Ctx>[],
): readonly { command: CommandDefinition<Ctx>; path: Path }[] =>
  commands.map((command) => ({ command, path: command.path }));

const byName = (a: Item, b: Item): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const footerLines = <Ctx>(env: HelpEnv<Ctx>, width: number, fallback: boolean): readonly string[] => {
  const text = env.options?.footer ?? (fallback ? env.translator.t('help.more') : undefined);
  return text === undefined ? [] : ['', ...wrapText(text, width)];
};

/** `--yes` belongs to destructive commands, so lists leave it out. */
const listingGlobals = <Ctx>(env: HelpEnv<Ctx>): readonly GlobalFlag[] =>
  env.globals.filter((flag) => flag.builtin !== 'yes');

const globalSection = <Ctx>(env: HelpEnv<Ctx>, globals: readonly GlobalFlag[], width: number): readonly string[] =>
  section(env.translator.t('help.globalOptions'), layoutRows(globalRows(globals, env), width));

export const renderRootHelp = <Ctx>(env: HelpEnv<Ctx>, commands: readonly CommandDefinition<Ctx>[]): string => {
  const { namespace, translator: t } = env;
  const width = widthOf(env);
  const items = [...itemsUnder(env, [], visibleEntries(commands))].sort(byName);
  return [
    `${namespace.name} ${t.t('help.commandPlaceholder')} ${t.t('help.optionsPlaceholder')}`,
    ...paragraph(env.options?.header ?? `${namespace.displayName} ${env.version}`, width),
    ...section(t.t('help.commands'), layoutRows(itemRows(env, [], items), width)),
    ...globalSection(env, listingGlobals(env), width),
    ...footerLines(env, width, true),
  ].join('\n');
};

/** The group's own path: through its metadata or an alias path of its commands, else as typed. */
const canonicalGroup = <Ctx>(
  env: HelpEnv<Ctx>,
  typed: Path,
  commands: readonly CommandDefinition<Ctx>[],
): { readonly path: Path; readonly group: CommandGroup | undefined } => {
  const byMeta = env.groups?.find(
    (group) => sameWords(group.path, typed) || (group.aliases ?? []).some((alias) => sameWords(alias, typed)),
  );
  if (byMeta !== undefined) return { path: byMeta.path, group: byMeta };
  const viaAlias = commands.find((command) =>
    pathsOf(command).some(
      (path) => path.length === command.path.length && startsWith(path, typed) && !startsWith(command.path, typed),
    ),
  );
  const path = viaAlias === undefined ? typed : viaAlias.path.slice(0, typed.length);
  return { path, group: findGroup(env.groups, path) };
};

export const renderGroupHelp = <Ctx>(
  env: HelpEnv<Ctx>,
  typed: readonly string[],
  commands: readonly CommandDefinition<Ctx>[],
): string => {
  const { namespace, translator: t } = env;
  const width = widthOf(env);
  const { path, group } = canonicalGroup(env, typed, commands);
  const entries = commands.map((command) => ({
    command,
    path: startsWith(command.path, path)
      ? command.path
      : (pathsOf(command).find((candidate) => startsWith(candidate, typed)) ?? command.path),
  }));
  const prefix = entries.some((entry) => startsWith(entry.path, path)) ? path : typed;
  const inferred = commands.flatMap((command) =>
    (command.aliases ?? [])
      .filter(
        (alias) =>
          alias.length === command.path.length &&
          startsWith(command.path, path) &&
          !startsWith(alias, path) &&
          alias.slice(path.length).every((word, i) => word === command.path[path.length + i]),
      )
      .map((alias) => alias.slice(0, path.length)),
  );
  const aliases = uniq(
    [...(group?.aliases ?? []).filter((alias) => !sameWords(alias, path)), ...inferred].map((alias) => alias.join(' ')),
  );
  return [
    `${namespace.name} ${path.join(' ')}`,
    ...paragraph(group?.description ?? group?.summary, width),
    ...(aliases.length === 0
      ? []
      : [
          '',
          t.t('help.aliasesLine', {
            aliases: aliases.map((alias) => `${namespace.name} ${alias}`).join(t.t('help.listSeparator')),
          }),
        ]),
    ...section(t.t('help.commands'), layoutRows(itemRows(env, prefix, itemsUnder(env, prefix, entries)), width)),
    ...globalSection(env, listingGlobals(env), width),
    ...footerLines(env, width, true),
  ].join('\n');
};

export const renderCommandHelp = <Ctx>(env: HelpEnv<Ctx>, command: CommandDefinition<Ctx>): string => {
  const { namespace, translator: t } = env;
  const width = widthOf(env);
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
  const meta =
    env.options?.commandLines !== undefined
      ? env.options.commandLines(command)
      : (command.aliases ?? []).length === 0
        ? []
        : [
            t.t('help.aliasesLine', {
              aliases: (command.aliases ?? [])
                .map((alias) => `${namespace.name} ${alias.join(' ')}`)
                .join(t.t('help.listSeparator')),
            }),
          ];
  return [
    usage,
    ...paragraph(command.description ?? command.summary, width),
    ...(meta.length === 0 ? [] : ['', ...meta]),
    ...section(
      t.t('help.arguments'),
      layoutRows(
        positional.map((field) => ({ left: `<${field.key}>`, text: field.description, right: fieldNotes(field, t) })),
        width,
      ),
    ),
    ...section(
      t.t('help.options'),
      layoutRows(
        options.map((field) => ({
          left: withShort(fieldLabel(field), shortFor(field), anyShort),
          text: field.description,
          right: fieldNotes(field, t),
        })),
        width,
      ),
    ),
    ...globalSection(env, globals, width),
    ...section(t.t('help.examples'), exampleLines(command.examples ?? [])),
    ...footerLines(env, width, false),
  ].join('\n');
};
