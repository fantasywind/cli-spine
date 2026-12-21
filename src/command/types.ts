import type { ResolvedErrorMap } from '../errors/index.js';
import type { Messages } from '../i18n/index.js';
import type { Namespace, ProcessEnv } from '../namespace/index.js';
import type { ErrorRenderer, OutputFormat, OutputSpec, Stream } from '../output/index.js';

export type FieldType = 'string' | 'number' | 'integer' | 'boolean' | 'string[]' | 'json';

/** One input of a command, as the parser, help and MCP see it. */
export interface FieldInfo {
  /** Property name in the input object (and the MCP argument name). */
  readonly key: string;
  /** Command line flag name, without the dashes (kebab-case of `key`). */
  readonly flag: string;
  readonly type: FieldType;
  readonly required: boolean;
  readonly description: string;
  readonly enumValues: readonly string[] | null;
  readonly defaultValue: unknown;
  /** One-letter flag, without the dash. */
  readonly short?: string;
}

export interface JsonObjectSchema {
  readonly type?: 'object';
  readonly properties?: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required?: readonly string[];
  readonly [key: string]: unknown;
}

export interface JsonSchemaProperty {
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly default?: unknown;
  readonly items?: JsonSchemaProperty;
  readonly anyOf?: readonly JsonSchemaProperty[];
  readonly oneOf?: readonly JsonSchemaProperty[];
  readonly [key: string]: unknown;
}

export type ValidationResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly issues: readonly string[] };

/** Where the issue messages of {@link ArgSpec.validate} get their words. */
export interface IssueTranslator {
  t(
    key: 'usage.missingRequired' | 'usage.invalidInput' | 'usage.invalidChoice' | 'validate.expectedType',
    params?: Readonly<Record<string, string | number>>,
  ): string;
}

export interface ArgSpec {
  readonly fields: readonly FieldInfo[];
  /** Required, type and enum checks; fills in defaults. Issues are worded by `translator` (English when omitted). May throw a `CliError` instead, which is passed on as is. */
  validate(input: Readonly<Record<string, unknown>>, translator?: IssueTranslator): ValidationResult;
  jsonSchema(): JsonObjectSchema;
}

export interface CommandAnnotations {
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  readonly openWorld: boolean;
}

export interface ParseIo {
  /** Reads all of stdin; rejects with a usage error when the tool gave no way to read it. */
  readonly readStdin: () => Promise<string>;
  readonly processEnv: ProcessEnv;
}

export type CommandInput = Readonly<Record<string, unknown>>;

export interface CommandOutcome {
  readonly data: unknown;
  /** Shown instead of JSON when the output format is table. */
  readonly text?: string;
  /** One line for MCP clients. */
  readonly summary?: string;
  /** Written to stderr (MCP: appended as text content). */
  readonly notes?: readonly string[];
  /** Non-zero but still a result, not an error (a confirmation handshake, say). */
  readonly exitCode?: number;
  /** Print no result to stdout (`notes` still go to stderr). MCP: the data is left out; summary and notes stay. */
  readonly silent?: boolean;
}

/** A usage example shown on the command's help page. */
export interface CommandExample {
  /** The line as typed, including the CLI name. */
  readonly command: string;
  /** One line saying what the example does. */
  readonly description?: string;
}

export interface CommandDefinition<Ctx> {
  readonly path: readonly string[];
  readonly aliases?: readonly (readonly string[])[];
  /** Short text: one line in the command lists. */
  readonly summary: string;
  /** Full text for the command's own help page (the summary when absent). MCP appends it to the summary. */
  readonly description?: string;
  /** Shown under "Examples" on the command's help page. */
  readonly examples?: readonly (string | CommandExample)[];
  readonly args: ArgSpec;
  readonly positionals: readonly string[];
  /** Replaces the default flag parser, e.g. to read `--input` or stdin. Receives the tokens left after global flags. */
  readonly parseInput?: (tokens: readonly string[], io: ParseIo) => Promise<Record<string, unknown>>;
  readonly annotations: CommandAnnotations;
  readonly confirm?: 'none' | 'destructive';
  readonly preview?: (input: CommandInput, ctx: Ctx) => Promise<string>;
  readonly mcp: boolean;
  /** Metadata only: the core never checks credentials. */
  readonly auth?: boolean;
  readonly hidden?: boolean;
  /** Global flag names this command redefines as its own fields. */
  readonly shadowGlobals?: readonly string[];
  readonly meta?: Readonly<Record<string, unknown>>;
  execute(input: CommandInput, ctx: Ctx): Promise<CommandOutcome>;
}

export interface CommandSpec<Ctx> extends Omit<CommandDefinition<Ctx>, 'positionals' | 'annotations' | 'confirm'> {
  readonly positionals?: readonly string[];
  /** Missing hints default to false; `destructive` defaults to true when `confirm` is `destructive`. */
  readonly annotations?: Partial<CommandAnnotations>;
  readonly confirm?: 'none' | 'destructive';
}

export type Channel = 'cli' | 'mcp';

export interface MiddlewareCall<Ctx> {
  readonly command: CommandDefinition<Ctx>;
  readonly input: CommandInput;
  readonly ctx: Ctx;
  readonly channel: Channel;
}

export type Middleware<Ctx> = (
  call: MiddlewareCall<Ctx>,
  next: (input?: CommandInput) => Promise<CommandOutcome>,
) => Promise<CommandOutcome>;

export interface LoadContext<Env> {
  readonly globals: Readonly<Record<string, unknown>>;
  readonly processEnv: ProcessEnv;
  readonly purpose: 'help' | 'dispatch' | 'mcp';
  /** What the tool's `loadContext` returned: light, and must not read credentials. */
  readonly env: Env;
  /** Report a problem that does not stop loading (the same channel as `onSourceWarning`). */
  readonly warn?: (message: string) => void;
}

/**
 * Supplies command definitions. Loading must work offline: never fetch here.
 * A `local` source's clashes are programming errors and throw; a `remote`
 * source's clashing commands are skipped with a warning so one bad list cannot
 * break the whole CLI.
 */
export interface CommandSource<Ctx, Env = undefined> {
  readonly id: string;
  readonly kind: 'local' | 'remote';
  load(ctx: LoadContext<Env>): Promise<readonly CommandDefinition<Ctx>[]>;
}

/**
 * A command group: the words that several commands share at the start of
 * their path (`opportunities` for `opportunities get`). Only help reads it.
 */
export interface CommandGroup {
  readonly path: readonly string[];
  /** One line in the parent's command list. */
  readonly summary: string;
  /** Full text for the group's help page (the summary when absent). */
  readonly description?: string;
  /** Other paths that reach the group, e.g. `[['opp']]` for `opportunities`. */
  readonly aliases?: readonly (readonly string[])[];
}

export interface GlobalFlagSpec {
  readonly name: string;
  readonly short?: string;
  readonly type: 'string' | 'boolean';
  readonly description: string;
  /** Shown in help as `[default x]`; the tool applies it, the core does not. */
  readonly defaultValue?: string | boolean;
  /** Shown in help as `[choices a, b]`; not checked by the core. */
  readonly choices?: readonly string[];
  /** Full name of an environment variable that supplies the value when the flag is absent (blank counts as unset). */
  readonly env?: string;
}

export interface CliIo {
  readonly stdout: Stream;
  readonly stderr: Stream;
  /** Asks a yes/no question; absent when there is nobody to ask. */
  readonly confirm?: (question: string) => Promise<boolean>;
  readonly readStdin?: () => Promise<string>;
}

export interface HelpOptions<Ctx> {
  /** The line under the usage line of the root help (default: the display name and version). */
  readonly header?: string;
  /** Extra lines (aliases, risk, MCP) under the description on a command's help page. Replaces the built-in alias line. */
  readonly commandLines?: (command: CommandDefinition<Ctx>) => readonly string[];
  /** Last lines of every help page (the root and group pages default to a hint about `--help`). */
  readonly footer?: string;
  /** Page width in columns; default is the terminal's (80 when not a terminal), at most 100. */
  readonly width?: number;
}

/** Where an update reminder comes from: `createUpdateNotifier` in `cli-spine/update` fits. */
export interface NoticeSource {
  /** The reminder to show now, recorded as shown; null when there is none. `requireTty: false` skips the stderr terminal check (MCP). */
  pendingNotice(options?: { readonly requireTty?: boolean }): string | null;
}

export interface RunCliOptions<Ctx, Env = undefined> {
  readonly namespace: Namespace;
  readonly version: string;
  readonly sources: CommandSource<Ctx, Env> | readonly CommandSource<Ctx, Env>[];
  readonly globalFlags?: readonly GlobalFlagSpec[];
  /**
   * Light context for loading sources. Gets the tool's own global flags; must not read credentials.
   *
   * It runs before the command is known, so it sees the first pass's values:
   * a flag the matched command later shadows (through `shadowGlobals` or a
   * field of the same name) is still read here as the tool's global flag.
   */
  readonly loadContext?: (globals: Readonly<Record<string, unknown>>) => Env | Promise<Env>;
  /** Context for running a command; sees the parsed input and the command. */
  readonly createContext: (
    globals: Readonly<Record<string, unknown>>,
    input: CommandInput,
    command: CommandDefinition<Ctx>,
  ) => Ctx | Promise<Ctx>;
  readonly io: CliIo;
  /** A function lets a global flag (say `--pretty`) change the spec. */
  readonly output: OutputSpec | ((globals: Readonly<Record<string, unknown>>) => OutputSpec);
  readonly errorMap: ResolvedErrorMap;
  readonly messages: Messages;
  readonly processEnv?: ProcessEnv;
  readonly middleware?: readonly Middleware<Ctx>[];
  readonly help?: HelpOptions<Ctx>;
  /** Command groups for the help pages; a group not listed gets no description. */
  readonly groups?: readonly CommandGroup[];
  /** After a command ran (even when it failed), a pending reminder is written to stderr, never stdout. */
  readonly notifier?: NoticeSource;
  /** `'json'` prints `{"name","version"}`; a function returns the whole line (a newline is added when missing). */
  readonly versionOutput?: 'text' | 'json' | ((info: { readonly name: string; readonly version: string }) => string);
  /**
   * Extra names for `--output` / `--format`, each mapped to a format, or to a
   * function that picks one (`stdoutIsTTY`). `table` and `json` always work.
   * The command sees the mapped format in `globals.output`.
   */
  readonly outputModes?: Readonly<
    Record<string, OutputFormat | ((env: { readonly stdoutIsTTY: boolean }) => OutputFormat)>
  >;
  /** Custom error text on stderr, for table and json alike; return null to use the default. */
  readonly renderError?: ErrorRenderer;
  /** First path words handed straight to `fallback`; commands may not use them. */
  readonly reservedWords?: readonly string[];
  /** Called with the raw argv for reserved words and when no command matches; return null to let the core report it. */
  readonly fallback?: (rawArgv: readonly string[]) => Promise<number | null>;
  /** Suggest close command names for an unknown one (default true). */
  readonly suggest?: boolean;
  /** Told when a remote source's command was skipped. */
  readonly onSourceWarning?: (message: string) => void;
}
