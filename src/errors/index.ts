const BRAND = Symbol.for('cli-spine.CliError');

export interface CliErrorOptions {
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
  /** Overrides the error map for this one error. */
  readonly exitCode?: number;
}

/**
 * An error meant for the person or agent running the CLI. `code` is stable
 * and machine-readable; `message` is for people.
 *
 * Use {@link isCliError} instead of `instanceof`: the ESM and the CommonJS
 * copy of this package may both be loaded, and each has its own class.
 */
export class CliError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly exitCode: number | undefined;

  constructor(code: string, message: string, options: CliErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'CliError';
    this.code = code;
    this.details = options.details ?? {};
    this.exitCode = options.exitCode;
    Object.defineProperty(this, BRAND, { value: true });
  }
}

export const isCliError = (value: unknown): value is CliError =>
  typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[BRAND] === true;

/** Every error code cli-spine itself raises. Part of the public API. */
export const CORE_ERROR_CODES = [
  'USAGE',
  'UNKNOWN_COMMAND',
  'CANCELLED',
  'NOT_LOGGED_IN',
  'CREDENTIALS_CORRUPT',
  'CONFIG_CORRUPT',
  'LOCK_TIMEOUT',
  'LOCK_LOST',
  'LOCK_NESTED',
  'AUTH_DENIED',
  'AUTH_TIMEOUT',
  'LOGIN_PORT_BUSY',
  'NETWORK',
  'REFRESH_FAILED',
  'OAUTH_DISCOVERY_FAILED',
  'OAUTH_ISSUER_MISMATCH',
  'OAUTH_FOREIGN_ENDPOINT',
  'OAUTH_INSECURE_ENDPOINT',
  'OAUTH_REGISTRATION_FAILED',
  'OAUTH_INVALID_RESPONSE',
  'OAUTH_TOKEN_FAILED',
  'OAUTH_STALE_CLIENT',
  'MCP_UNAVAILABLE',
] as const;

export type CoreErrorCode = (typeof CORE_ERROR_CODES)[number];

export interface ErrorMapEntry {
  readonly exitCode: number;
  /** The code shown to the outside, when it must differ from the internal one. */
  readonly publicCode?: string;
}

export type ErrorMap = Readonly<Record<string, ErrorMapEntry>>;

export interface ResolvedErrorMap {
  readonly entries: ErrorMap;
}

const MINIMAL: ErrorMap = {
  USAGE: { exitCode: 2 },
  UNKNOWN_COMMAND: { exitCode: 2 },
};

const STANDARD: ErrorMap = {
  ...MINIMAL,
  NOT_LOGGED_IN: { exitCode: 4 },
  NETWORK: { exitCode: 5 },
  REFRESH_FAILED: { exitCode: 5 },
  OAUTH_DISCOVERY_FAILED: { exitCode: 5 },
};

/**
 * Build the code → exit code table. `standard` gives auth failures 4 and
 * network failures 5; `minimal` maps only usage errors (2). Anything not in
 * the table exits 1.
 */
export const createErrorMap = (base: 'standard' | 'minimal', overrides: ErrorMap = {}): ResolvedErrorMap => ({
  entries: { ...(base === 'standard' ? STANDARD : MINIMAL), ...overrides },
});

export interface ResolvedError {
  readonly code: string;
  readonly message: string;
  readonly exitCode: number;
  readonly details: Readonly<Record<string, unknown>>;
}

/** Turn anything thrown into the code, message, exit code and redacted details to report. */
export const resolveError = (error: unknown, map: ResolvedErrorMap): ResolvedError => {
  if (isCliError(error)) {
    const entry = Object.prototype.hasOwnProperty.call(map.entries, error.code) ? map.entries[error.code] : undefined;
    return {
      code: entry?.publicCode ?? error.code,
      message: redactText(error.message),
      exitCode: error.exitCode ?? entry?.exitCode ?? 1,
      details: redact(error.details) as Readonly<Record<string, unknown>>,
    };
  }
  const message = redactText(error instanceof Error ? error.message : printable(error));
  const entry = map.entries['ERROR'];
  return { code: entry?.publicCode ?? 'ERROR', message, exitCode: entry?.exitCode ?? 1, details: {} };
};

const printable = (value: unknown): string => {
  try {
    return String(value);
  } catch {
    return '[unprintable error]';
  }
};

export const usageError = (message: string, details?: Readonly<Record<string, unknown>>): CliError =>
  new CliError('USAGE', message, details === undefined ? {} : { details });

const SECRET_KEY =
  /token|secret|password|passwd|authorization|cookie|verifier|auth(orization)?[-_]?code|credential|api[-_]?key|private[-_]?key/i;
const BEARER = /\b(Bearer|Basic)[ \t]+(?:"[^\s"]+"?|'[^\s']+'?|[^\s"',;)]+)/gi;
// Up to the last `@` of the authority, so a password with an `@` in it is covered.
const URL_USERINFO = /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/)[^/\\\s?#"']+@/gi;
// `code` and `state` only after `?`, `&` or `#`; the rest also at the start of
// form-encoded text, inside quotes or brackets, and with a quoted value.
const SECRET_PARAM =
  /((?:[?&#]|&amp;)(?:code|state)=|(?:^|[?&#\s"'(;,]|&amp;)(?:[a-z0-9_-]*token|code[-_]?verifier|auth(?:orization)?[-_]?code|(?:x[-_])?api[-_]?key|[a-z0-9_-]*secret|[a-z0-9_-]*passw(?:or)?d|private[-_]?key|authorization)=)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^&#\s"']*)/gim;
const MAX_DEPTH = 8;

/** Mask bearer and basic credentials, URL userinfo and secret query parameters inside free text. */
export const redactText = (text: string): string =>
  text.replace(BEARER, '$1 [redacted]').replace(URL_USERINFO, '$1[redacted]@').replace(SECRET_PARAM, '$1[redacted]');

const redactValue = (value: unknown, depth: number, seen: WeakSet<object>): unknown => {
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value !== 'object' || value === null) return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  seen.add(value);
  const result = Array.isArray(value)
    ? value.map((item) => redactValue(item, depth + 1, seen))
    : Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [
          redactText(key),
          SECRET_KEY.test(key) ? '[redacted]' : redactValue(inner, depth + 1, seen),
        ]),
      );
  seen.delete(value);
  return result;
};

/**
 * A copy of `value` safe to print: values under secret-looking keys become
 * `[redacted]`, bearer tokens inside strings are masked, nesting is cut at
 * eight levels and cycles are named rather than followed.
 */
export const redact = (value: unknown): unknown => redactValue(value, 0, new WeakSet());
