import { CommandDefinitionError } from './errors.js';
import { fieldProblem, pathProblem } from './rules.js';
import type { CommandDefinition, CommandSpec } from './types.js';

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
