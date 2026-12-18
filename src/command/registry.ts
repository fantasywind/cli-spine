import { CommandDefinitionError } from './errors.js';
import type { GlobalFlag } from './globals.js';
import { fieldProblem, pathProblem } from './rules.js';
import type { CommandDefinition } from './types.js';

export interface RegistryEntry<Ctx> {
  readonly command: CommandDefinition<Ctx>;
  /** `local` clashes throw; a `remote` command that clashes is skipped with a warning. */
  readonly origin: 'local' | 'remote';
  readonly sourceId?: string;
}

export interface RegistryOptions {
  readonly globals: readonly GlobalFlag[];
  readonly reservedWords?: readonly string[];
  readonly onWarning?: (message: string) => void;
}

export interface CommandMatch<Ctx> {
  readonly command: CommandDefinition<Ctx>;
  /** How many leading tokens were the command's path. */
  readonly length: number;
}

export interface Registry<Ctx> {
  readonly commands: readonly CommandDefinition<Ctx>[];
  /** Longest path (or alias path) that starts `bare`. */
  match(bare: readonly string[]): CommandMatch<Ctx> | null;
  /** Visible commands below `prefix`, each once. */
  children(prefix: readonly string[]): readonly CommandDefinition<Ctx>[];
  /** Close command paths to what was typed. */
  suggest(bare: readonly string[], limit?: number): readonly string[];
}

export const pathsOf = <Ctx>(command: CommandDefinition<Ctx>): readonly (readonly string[])[] => [
  command.path,
  ...(command.aliases ?? []),
];

const keyOf = (path: readonly string[]): string => path.join(' ');

const startsWith = (path: readonly string[], prefix: readonly string[]): boolean =>
  prefix.every((word, index) => path[index] === word);

const distance = (a: string, b: string): number =>
  [...a]
    .reduce<readonly number[]>(
      (previous, charA, i) =>
        [...b].reduce<number[]>(
          (row, charB, j) => {
            row.push(
              Math.min((row[j] ?? 0) + 1, (previous[j + 1] ?? 0) + 1, (previous[j] ?? 0) + (charA === charB ? 0 : 1)),
            );
            return row;
          },
          [i + 1],
        ),
      Array.from({ length: b.length + 1 }, (_, i) => i),
    )
    .at(-1) ?? 0;

const problemWith = <Ctx>(command: CommandDefinition<Ctx>, options: RegistryOptions): string | null => {
  const label = keyOf(command.path);
  const badPath =
    pathProblem(command.path, 'Command path') ??
    (command.aliases ?? []).map((alias) => pathProblem(alias, `Alias of "${label}"`)).find((p) => p !== null) ??
    null;
  if (badPath !== null) return badPath;
  const reserved = options.reservedWords ?? [];
  const word = pathsOf(command).find((path) => reserved.includes(path[0] ?? ''));
  if (word !== undefined) return `Command "${label}" starts with the reserved word "${word[0]}".`;
  const shadowed = new Set(command.shadowGlobals ?? []);
  const live = options.globals.filter(
    (flag) => !shadowed.has(flag.name) && (flag.builtin !== 'yes' || command.confirm === 'destructive'),
  );
  const fields = command.args.fields;
  if (command.confirm === 'destructive' && fields.some((field) => field.key === 'yes' || field.flag === 'yes')) {
    return `Command "${label}": "yes" is the core's confirmation flag and cannot be a field.`;
  }
  const seenFlags = new Set<string>();
  const seenShorts = new Set<string>();
  for (const field of fields) {
    const bad = fieldProblem(label, field);
    if (bad !== null) return bad;
    if (seenFlags.has(field.flag)) return `Command "${label}": flag --${field.flag} is defined twice.`;
    seenFlags.add(field.flag);
    if (field.short !== undefined) {
      if (seenShorts.has(field.short)) return `Command "${label}": flag -${field.short} is defined twice.`;
      seenShorts.add(field.short);
    }
    const byName = live.find((flag) => flag.name === field.flag);
    if (byName !== undefined)
      return `Command "${label}": --${field.flag} clashes with the global flag --${byName.name}; list "${byName.name}" in shadowGlobals to override it.`;
    const byShort = field.short === undefined ? undefined : live.find((flag) => flag.short === field.short);
    if (byShort !== undefined)
      return `Command "${label}": -${field.short} clashes with the global flag -${byShort.short}; list "${byShort.name}" in shadowGlobals to override it.`;
  }
  const lost = command.positionals.find((key) => !fields.some((field) => field.key === key));
  return lost === undefined ? null : `Command "${label}": positional "${lost}" is not a field.`;
};

/**
 * Index commands by path and alias path. A mistake in a local command throws a
 * {@link CommandDefinitionError}; the same mistake in a remote command only
 * drops that command and reports it through `onWarning`.
 */
export const createRegistry = <Ctx>(
  entries: readonly RegistryEntry<Ctx>[],
  options: RegistryOptions,
): Registry<Ctx> => {
  const warn = options.onWarning ?? ((): void => undefined);
  const accepted = entries.reduce<readonly RegistryEntry<Ctx>[]>((kept, entry) => {
    const where = entry.sourceId === undefined ? '' : ` (source ${entry.sourceId})`;
    const fail = (message: string): readonly RegistryEntry<Ctx>[] => {
      if (entry.origin === 'local') throw new CommandDefinitionError(message);
      warn(`${message}${where} Skipped.`);
      return kept;
    };
    const problem = problemWith(entry.command, options);
    if (problem !== null) return fail(problem);
    const mine = new Set(pathsOf(entry.command).map(keyOf));
    const clashes = kept.filter((other) => pathsOf(other.command).some((path) => mine.has(keyOf(path))));
    if (clashes.length === 0) return [...kept, entry];
    const message = `Command "${keyOf(entry.command.path)}" has the same path as ${clashes
      .map((other) => `"${keyOf(other.command.path)}"`)
      .join(', ')}.`;
    if (entry.origin === 'local' && clashes.every((other) => other.origin === 'remote')) {
      warn(`${message} The local command replaces the remote one.`);
      return [...kept.filter((other) => !clashes.includes(other)), entry];
    }
    return fail(message);
  }, []);
  const commands = accepted.map((entry) => entry.command);
  const candidates = commands.flatMap((command) => pathsOf(command).map((path) => ({ command, path })));
  const visible = commands.filter((command) => command.hidden !== true);
  return {
    commands,
    match: (bare) => {
      const hit = candidates
        .filter((candidate) => candidate.path.length <= bare.length && startsWith(bare, candidate.path))
        .reduce<(typeof candidates)[number] | undefined>(
          (best, candidate) => (best === undefined || candidate.path.length > best.path.length ? candidate : best),
          undefined,
        );
      return hit === undefined ? null : { command: hit.command, length: hit.path.length };
    },
    children: (prefix) =>
      visible.filter((command) =>
        pathsOf(command).some((path) => path.length > prefix.length && startsWith(path, prefix)),
      ),
    suggest: (bare, limit = 3) => {
      const typed = keyOf(bare);
      return visible
        .flatMap((command) => {
          const best = Math.min(...pathsOf(command).map((path) => distance(typed, keyOf(path))));
          const prefixed = pathsOf(command).some((path) => keyOf(path).startsWith(typed) && typed.length >= 2);
          return best <= Math.max(2, Math.floor(typed.length / 3)) || prefixed
            ? [{ path: keyOf(command.path), best: prefixed ? 0 : best }]
            : [];
        })
        .sort((a, b) => a.best - b.best || a.path.localeCompare(b.path))
        .slice(0, limit)
        .map((item) => item.path);
    },
  };
};
