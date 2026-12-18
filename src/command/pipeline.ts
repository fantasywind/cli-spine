import { usageError } from '../errors/index.js';
import type { Translator } from '../i18n/index.js';
import type { Channel, CommandDefinition, CommandInput, CommandOutcome, Middleware } from './types.js';

export interface InvokeOptions<Ctx> {
  readonly command: CommandDefinition<Ctx>;
  /** Parsed but not yet validated: required fields may still be missing. */
  readonly input: CommandInput;
  readonly ctx: Ctx;
  readonly channel: Channel;
  readonly middleware?: readonly Middleware<Ctx>[];
  readonly translator: Translator;
  /** Runs after validation, before `execute`, with the validated input (the CLI's confirmation prompt). */
  readonly beforeExecute?: (input: CommandInput) => Promise<void>;
}

/**
 * The one way a command runs, for the CLI and for MCP: middleware chain (which
 * may fill in fields), then `args.validate`, then `beforeExecute`, then
 * `execute` with the validated value. A `CliError` thrown by `validate` or by
 * middleware reaches the caller untouched.
 */
export const invokeCommand = async <Ctx>(options: InvokeOptions<Ctx>): Promise<CommandOutcome> => {
  const { command, ctx, channel, translator } = options;
  const terminal = async (input: CommandInput): Promise<CommandOutcome> => {
    const result = command.args.validate(input, translator);
    if (!result.ok) throw usageError(result.issues.join('; '), { issues: result.issues });
    await options.beforeExecute?.(result.value);
    return command.execute(result.value, ctx);
  };
  const chain = (options.middleware ?? []).reduceRight<(input: CommandInput) => Promise<CommandOutcome>>(
    (next, middleware) => (input) =>
      middleware({ command, input, ctx, channel }, (override) => next(override ?? input)),
    terminal,
  );
  return chain(options.input);
};
