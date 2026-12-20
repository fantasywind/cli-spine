import { CommandDefinitionError } from './errors.js';
import { fieldProblem, pathProblem } from './rules.js';
import type { CommandDefinition, CommandGroup, CommandSpec } from './types.js';

const checkPath = (path: readonly string[], what: string): void => {
  const problem = pathProblem(path, what);
  if (problem !== null) throw new CommandDefinitionError(problem);
};

/** Fill in the defaults and check the definition; throws {@link CommandDefinitionError} on a mistake. */
export const defineCommand = <Ctx>(spec: CommandSpec<Ctx>): CommandDefinition<Ctx> => {
  const label = spec.path.join(' ');
  checkPath(spec.path, 'Command path');
  (spec.aliases ?? []).forEach((alias) => checkPath(alias, `Alias of "${label}"`));
  spec.args.fields.forEach((field) => {
    const problem = fieldProblem(label, field);
    if (problem !== null) throw new CommandDefinitionError(problem);
  });
  const confirm = spec.confirm ?? 'none';
  const keys = spec.args.fields.map((field) => field.key);
  const missing = (spec.positionals ?? []).find((key) => !keys.includes(key));
  if (missing !== undefined)
    throw new CommandDefinitionError(`Command "${label}": positional "${missing}" is not a field.`);
  if (confirm === 'destructive' && spec.args.fields.some((field) => field.key === 'yes' || field.flag === 'yes')) {
    throw new CommandDefinitionError(
      `Command "${label}": "yes" is the core's confirmation flag and cannot be a field.`,
    );
  }
  return {
    ...spec,
    positionals: spec.positionals ?? [],
    confirm,
    annotations: {
      readOnly: false,
      destructive: confirm === 'destructive',
      idempotent: false,
      openWorld: false,
      ...spec.annotations,
    },
  };
};

/** Check a group's paths; throws {@link CommandDefinitionError} on a mistake. */
export const defineGroup = (spec: CommandGroup): CommandGroup => {
  const label = spec.path.join(' ');
  checkPath(spec.path, 'Group path');
  (spec.aliases ?? []).forEach((alias) => checkPath(alias, `Alias of group "${label}"`));
  return spec;
};

const startsWith = (path: readonly string[], prefix: readonly string[]): boolean =>
  prefix.every((word, index) => path[index] === word);

/**
 * Give every command below a group the group's alias paths, so a group alias
 * (`opp` for `opportunities`) routes the same as the full words. Aliases a
 * command already has are not repeated.
 */
export const withGroupAliases = <Ctx>(
  commands: readonly CommandDefinition<Ctx>[],
  groups: readonly CommandGroup[],
): readonly CommandDefinition<Ctx>[] =>
  commands.map((command) => {
    const known = new Set([command.path, ...(command.aliases ?? [])].map((path) => path.join(' ')));
    const derived = groups
      .filter((group) => startsWith(command.path, group.path))
      .flatMap((group) => (group.aliases ?? []).map((alias) => [...alias, ...command.path.slice(group.path.length)]))
      .filter(
        (path, index, all) =>
          !known.has(path.join(' ')) && all.findIndex((other) => other.join(' ') === path.join(' ')) === index,
      );
    return derived.length === 0 ? command : { ...command, aliases: [...(command.aliases ?? []), ...derived] };
  });
