import { CliError, isCliError, redactText, usageError } from '../errors/index.js';
import { createTranslator, type Translator } from '../i18n/index.js';
import { createOutput, type Output, type OutputFormat, type OutputSpec, type Stream } from '../output/index.js';
import { CommandDefinitionError, isCommandDefinitionError } from './errors.js';
import { envGlobals, resolveGlobals, type BuiltinFlag, type GlobalFlag } from './globals.js';
import { renderCommandHelp, renderGroupHelp, renderRootHelp, type HelpEnv } from './help.js';
import {
  allGlobalSlots,
  BUILTIN_OUTPUTS,
  checkVersionTokens,
  commandSlots,
  parseArgs,
  parseTokens,
  scanSlots,
  type RestToken,
} from './parse.js';
import { withGroupAliases } from './define.js';
import { invokeCommand } from './pipeline.js';
import { createRegistry, type RegistryEntry } from './registry.js';
import type { CommandInput, CommandSource, LoadContext, NoticeSource, RunCliOptions } from './types.js';

/** Built-in flags that do not belong where only help is printed. */
const HELP_EXCLUDED: readonly BuiltinFlag[] = ['yes', 'version'];

/**
 * The words of the command path: leading tokens that are not flags. (The
 * built-in switches, `--output`/`-o`/`--format` and the tool's own global
 * flags are already gone: the first pass consumes them.)
 */
const leadingWords = (rest: readonly RestToken[]): readonly RestToken[] => {
  const words: RestToken[] = [];
  for (const item of rest) {
    if (item.token.startsWith('-')) break;
    words.push(item);
  }
  return words;
};

/** Columns of the stream help goes to, when it is a terminal. */
const helpColumns = (stream: 'stdout' | 'stderr'): number | undefined => {
  const target = stream === 'stderr' ? process.stderr : process.stdout;
  return target.isTTY === true ? target.columns : undefined;
};

const isFormat = (value: unknown): value is OutputFormat => value === 'table' || value === 'json';

/** An update reminder goes to stderr only, and nothing it does can change the exit code. */
const showNotice = (notifier: NoticeSource | undefined, stderr: Stream): void => {
  try {
    const notice = notifier?.pendingNotice();
    if (notice !== undefined && notice !== null && notice !== '') stderr.write(`${notice}\n`);
  } catch {
    // A reminder is a courtesy; it never fails the command.
  }
};

/**
 * Run a CLI: find the command, parse, run it through middleware, validate,
 * confirm if irreversible, execute, print. Resolves to the exit code.
 *
 * Parsing is two-pass. The first pass reads only the tool's own global flags,
 * which is enough to load sources and match a command path (and to hand
 * reserved words or unmatched input to `fallback` with the raw argv). The
 * built-in flags are read once the command is known, so a command can shadow
 * them through `shadowGlobals`.
 */
export const runCli = async <Ctx, Env = undefined>(
  argv: readonly string[],
  options: RunCliOptions<Ctx, Env>,
): Promise<number> => {
  const { namespace, io } = options;
  const t: Translator = createTranslator(namespace.name, options.messages);
  const processEnv = options.processEnv ?? process.env;
  const specFor = (globals: Readonly<Record<string, unknown>>): OutputSpec =>
    typeof options.output === 'function' ? options.output(globals) : options.output;
  const outputFor = (globals: Readonly<Record<string, unknown>>, format: OutputFormat): Output =>
    createOutput(io, specFor(globals), format, t, options.renderError);
  const modes = options.outputModes ?? {};
  const outputNames = Object.keys(modes);
  outputNames.forEach((name) => {
    if (BUILTIN_OUTPUTS.includes(name) || name === '')
      throw new CommandDefinitionError(`outputModes cannot redefine "${name}".`);
  });
  const nameOpt = outputNames.length === 0 ? {} : { outputNames };
  /** Maps a custom `--output` name to its format; table and json (and anything else) pass through. */
  const resolveMode = (globals: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => {
    const raw = globals['output'];
    if (typeof raw !== 'string' || !Object.hasOwn(modes, raw)) return globals;
    const mode = modes[raw];
    const resolved = typeof mode === 'function' ? mode({ stdoutIsTTY: io.stdout.isTTY === true }) : mode;
    return { ...globals, output: resolved };
  };
  const sources: readonly CommandSource<Ctx, Env>[] = Array.isArray(options.sources)
    ? options.sources
    : [options.sources as CommandSource<Ctx, Env>];
  let known: Readonly<Record<string, unknown>> = {};
  let format: OutputFormat | undefined;
  let commandRan = false;

  try {
    const globals: readonly GlobalFlag[] = resolveGlobals(options.globalFlags ?? [], t);
    const scan = parseTokens(argv, { slots: scanSlots(globals), mode: 'scan', command: '', translator: t, ...nameOpt });
    const toolGlobals = { ...envGlobals(globals, processEnv), ...resolveMode(scan.globals) };
    known = toolGlobals;
    const words = leadingWords(scan.rest);
    const first = words[0]?.token;

    let fallbackTried = false;
    const tryFallback = async (): Promise<number | null> => {
      if (options.fallback === undefined || fallbackTried) return null;
      fallbackTried = true;
      return options.fallback(argv);
    };
    const printVersion = (): number => {
      const info = { name: namespace.name, version: options.version };
      const mode = options.versionOutput;
      const text =
        typeof mode === 'function'
          ? mode(info)
          : mode === 'json'
            ? JSON.stringify(info)
            : `${info.name} ${info.version}`;
      io.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
      return 0;
    };
    /**
     * Where no command runs (version, root or group help), every other token
     * must still be a known global flag with a valid value; an explicit
     * `--help` forgives the rest.
     */
    const rejectLeftovers = (
      pathIndexes: ReadonlySet<number>,
      forgiving: boolean,
      exclude: readonly BuiltinFlag[],
    ): void => {
      if (forgiving) return;
      const left = parseTokens(
        argv.filter((_, index) => !pathIndexes.has(index)),
        { slots: allGlobalSlots(globals, exclude), mode: 'strict', command: '', translator: t, ...nameOpt },
      );
      const args = [...(left.separator ? ['--'] : []), ...left.positionals];
      if (args.length > 0) throw usageError(t.t('usage.extraArguments', { args: args.join(' ') }));
    };

    if (first !== undefined && (options.reservedWords ?? []).includes(first)) {
      const code = await tryFallback();
      if (code !== null) return code;
    }

    const lenient = parseTokens(argv, {
      slots: allGlobalSlots(globals),
      mode: 'scan',
      command: '',
      translator: t,
      ...nameOpt,
    });
    const lenientFormat = resolveMode(lenient.globals)['output'];
    format = isFormat(lenientFormat) ? lenientFormat : undefined;
    const defaultFormat = (): OutputFormat => format ?? specFor(known).defaultFormat;

    // An explicit --help wins over --version.
    if (words.length === 0 && lenient.builtin.version && !lenient.builtin.help) {
      rejectLeftovers(new Set(), false, ['yes']);
      return printVersion();
    }

    const asksHelp = lenient.builtin.help || words.length === 0 || first === 'help';
    const warn = options.onSourceWarning ?? ((message: string): void => void io.stderr.write(`${message}\n`));
    const load: LoadContext<Env> = {
      warn,
      globals: toolGlobals,
      processEnv,
      purpose: asksHelp ? 'help' : 'dispatch',
      env: (await options.loadContext?.(toolGlobals)) as Env,
    };
    const entries: readonly RegistryEntry<Ctx>[] = (
      await Promise.all(sources.map((source) => source.load(load).then((list) => ({ source, list }))))
    ).flatMap(({ source, list }) =>
      withGroupAliases(list, options.groups ?? []).map((command) => ({
        command,
        origin: source.kind,
        sourceId: source.id,
      })),
    );
    const registry = createRegistry(entries, {
      globals,
      ...(options.reservedWords === undefined ? {} : { reservedWords: options.reservedWords }),
      onWarning: warn,
    });
    const helpEnv = (): HelpEnv<Ctx> => ({
      namespace,
      version: options.version,
      translator: t,
      globals,
      options: options.help,
      groups: options.groups,
      columns: helpColumns(specFor(known).helpStream),
      defaultOutput: specFor(known).defaultFormat,
    });
    const visible = registry.commands.filter((command) => command.hidden !== true);

    const direct = registry.match(words.map((word) => word.token));
    const helpWord = direct === null && first === 'help';
    const target = helpWord ? words.slice(1) : words;
    const match = helpWord ? registry.match(target.map((word) => word.token)) : direct;

    if (match === null) {
      const code = await tryFallback();
      if (code !== null) return code;
      const out = outputFor(known, defaultFormat());
      const names = target.map((word) => word.token);
      const pathIndexes = new Set(words.map((word) => word.index));
      if (names.length === 0) {
        rejectLeftovers(pathIndexes, lenient.builtin.help, HELP_EXCLUDED);
        out.help(renderRootHelp(helpEnv(), visible));
        return 0;
      }
      const children = registry.children(names);
      if (children.length > 0) {
        rejectLeftovers(pathIndexes, lenient.builtin.help, HELP_EXCLUDED);
        out.help(renderGroupHelp(helpEnv(), names, children));
        return 0;
      }
      const didYouMean =
        options.suggest === false ? [] : registry.suggest(names).map((path) => `${namespace.name} ${path}`);
      const message = [
        t.t('usage.unknownCommand', { command: names.join(' ') }),
        ...(didYouMean.length > 0 ? [t.t('usage.didYouMean', { suggestions: didYouMean.join(', ') })] : []),
      ].join(' ');
      throw new CliError('UNKNOWN_COMMAND', message, { details: { command: names.join(' '), didYouMean } });
    }

    const used = new Set(target.slice(0, match.length).map((word) => word.index));
    const tokens = argv.filter((_, index) => !used.has(index));
    const custom = match.command.parseInput !== undefined;
    // Help and version need no parsing, so a command's own parser (stdin,
    // required input) never stands in their way. Scanned with the command's
    // fields, so `--query -h` reads -h as the value of --query.
    const early = parseTokens(tokens, {
      slots: commandSlots(match.command, globals, custom),
      mode: 'scan',
      command: match.command.path.join(' '),
      translator: t,
      ...nameOpt,
    });
    // Output flags as this command reads them, not the first pass's: the
    // command may shadow `--output` or own a `--format` field.
    known = { ...envGlobals(globals, processEnv), ...resolveMode(early.globals) };
    const earlyFormat = resolveMode(early.globals)['output'];
    format = isFormat(earlyFormat) ? earlyFormat : undefined;
    if (helpWord || early.builtin.help) {
      // `help <command> …` is not an explicit --help: it is held to the rules
      // of `help <group>` (no extra words, `--`, `--yes`, `--version` or unknown flags).
      if (!early.builtin.help) {
        rejectLeftovers(new Set([...used, ...(words[0] === undefined ? [] : [words[0].index])]), false, HELP_EXCLUDED);
      }
      outputFor(known, defaultFormat()).help(renderCommandHelp(helpEnv(), match.command));
      return 0;
    }
    const parseOptions = {
      globals,
      translator: t,
      ...nameOpt,
      io: {
        processEnv,
        readStdin:
          io.readStdin ??
          (async (): Promise<string> => {
            throw usageError('stdin is not available');
          }),
      },
    };
    // --version still holds the rest of the line to the command's rules.
    if (early.builtin.version) {
      checkVersionTokens(match.command, tokens, { globals, translator: t, ...nameOpt });
    }
    const parsed = await parseArgs(match.command, tokens, parseOptions);
    if (early.builtin.version) return printVersion();
    // Not the first pass's values: a flag the command shadows belongs to the command.
    const parsedGlobals = resolveMode(parsed.globals);
    const allGlobals = { ...envGlobals(globals, processEnv), ...parsedGlobals };
    known = allGlobals;
    const parsedFormat = parsedGlobals['output'];
    format = isFormat(parsedFormat) ? parsedFormat : specFor(allGlobals).defaultFormat;
    const out = outputFor(allGlobals, format);
    const command = match.command;

    commandRan = true;
    const ctx = await options.createContext(allGlobals, parsed.input, command);
    const label = `${namespace.name} ${command.path.join(' ')}`;
    const confirmFirst = async (input: CommandInput): Promise<void> => {
      if (command.confirm !== 'destructive' || parsed.yes) return;
      if (io.confirm === undefined) throw usageError(t.t('usage.confirmNonInteractive', { command: label }));
      const detail = command.preview === undefined ? undefined : await command.preview(input, ctx);
      const question = t.t('confirm.question', { command: label, summary: command.summary });
      if (!(await io.confirm(detail === undefined ? question : `${detail}\n${question}`)))
        throw new CliError('CANCELLED', t.t('cancelled'));
    };
    const outcome = await invokeCommand<Ctx>({
      command,
      input: parsed.input,
      ctx,
      channel: 'cli',
      translator: t,
      beforeExecute: confirmFirst,
      ...(options.middleware === undefined ? {} : { middleware: options.middleware }),
    });
    out.result(outcome);
    return outcome.exitCode ?? 0;
  } catch (error) {
    if (isCommandDefinitionError(error)) throw error;
    if (
      !isCliError(error) &&
      namespace.env('DEBUG', processEnv) === '1' &&
      error instanceof Error &&
      error.stack !== undefined
    ) {
      io.stderr.write(`${redactText(error.stack)}\n`);
    }
    return outputFor(known, format ?? specFor(known).defaultFormat).error(error, options.errorMap);
  } finally {
    if (commandRan) showNotice(options.notifier, io.stderr);
  }
};
