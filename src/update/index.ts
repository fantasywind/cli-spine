import { join } from 'node:path';
import type { NoticeSource } from '../command/types.js';
import { readJsonFile, writePrivateFile } from '../fs/index.js';
import { createMessages, createTranslator, type Messages } from '../i18n/index.js';
import type { Namespace, ProcessEnv } from '../namespace/index.js';

export interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Dot-separated identifiers after `-`; numbers stay numbers. Empty for a release. */
  readonly prerelease: readonly (string | number)[];
}

const SEMVER =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Parse `x.y.z`, with an optional leading `v`, `-prerelease` and `+build` (ignored). Null when it is not semver. */
export const parseVersion = (text: string): Version | null => {
  const match = SEMVER.exec(text.trim());
  if (match === null) return null;
  const [major, minor, patch] = [match[1], match[2], match[3]].map((part) => Number(part));
  if (major === undefined || minor === undefined || patch === undefined) return null;
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease = (match[4] ?? '')
    .split('.')
    .filter((part) => part !== '')
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  return { major, minor, patch, prerelease };
};

const compareIdentifier = (a: string | number, b: string | number): number => {
  if (typeof a === 'number' && typeof b === 'number') return Math.sign(a - b);
  // Numbers rank below words.
  if (typeof a === 'number') return -1;
  if (typeof b === 'number') return 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

const comparePrerelease = (a: readonly (string | number)[], b: readonly (string | number)[]): number => {
  // A release outranks any of its prereleases.
  if (a.length === 0 || b.length === 0) return Math.sign(b.length - a.length);
  const shared = a.slice(0, b.length).map((item, index) => compareIdentifier(item, b[index] ?? 0));
  return shared.find((order) => order !== 0) ?? Math.sign(a.length - b.length);
};

/** Semver precedence: -1, 0 or 1. Throws `TypeError` for text that is not a version. */
export const compareVersions = (a: string, b: string): -1 | 0 | 1 => {
  const [left, right] = [parseVersion(a), parseVersion(b)];
  if (left === null || right === null) throw new TypeError(`Not a semver version: ${left === null ? a : b}`);
  const order =
    Math.sign(left.major - right.major) ||
    Math.sign(left.minor - right.minor) ||
    Math.sign(left.patch - right.patch) ||
    comparePrerelease(left.prerelease, right.prerelease);
  return order < 0 ? -1 : order > 0 ? 1 : 0;
};

/**
 * Whether `latest` is worth telling a `current` user about: a higher version,
 * but a prerelease is never offered to someone on a release. False when either
 * is not semver.
 */
export const isUpgrade = (latest: string, current: string): boolean => {
  const [next, now] = [parseVersion(latest), parseVersion(current)];
  if (next === null || now === null) return false;
  if (next.prerelease.length > 0 && now.prerelease.length === 0) return false;
  return compareVersions(latest, current) > 0;
};

export const DEFAULT_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CHECK_TIMEOUT_MS = 3000;
const STATE_FILE = 'update-check.json';

/** What a source reports: the newest version and, optionally, the oldest one still supported. */
export interface LatestInfo {
  readonly latest: string;
  readonly minimum?: string;
}

/** Fetches the newest version; a plain string is the latest version. Null or undefined when unknown. */
export type UpdateSource = () => Promise<string | LatestInfo | null | undefined>;

export interface UpdateNotifierOptions {
  readonly namespace: Namespace;
  /** The running version. */
  readonly currentVersion: string;
  /** Default: English. */
  readonly messages?: Messages;
  /** Quiet period after a reminder; also how often `check` asks the source. Default 24 hours. */
  readonly intervalMs?: number;
  /** What the reminder tells people to run; default `<name> update`. */
  readonly updateCommand?: string;
  readonly processEnv?: ProcessEnv;
  /** Whether stderr is a terminal; default `process.stderr.isTTY`. */
  readonly isTty?: () => boolean;
  readonly now?: () => number;
  /** Default: `update-check.json` in the namespace's state folder. */
  readonly stateFile?: string;
  /** How long `check` waits for the source. Default 3 seconds. */
  readonly checkTimeoutMs?: number;
}

export interface UpdateNotifier extends NoticeSource {
  /** Report the newest (and oldest supported) version from any source, such as an API response header. Never throws. */
  observe(latest: string, minimum?: string): void;
  /** Ask `source` for the newest version unless that was done within the interval. Never throws; waits at most `checkTimeoutMs`. */
  check(source: UpdateSource): Promise<void>;
  /**
   * The reminder to show now, or null. At most one per interval: returning it
   * records it as shown. Null when reminders are off (`<PREFIX>_NO_UPDATE_CHECK=1`,
   * a `CI` variable, stderr not a terminal unless `requireTty` is false).
   */
  pendingNotice(options?: { readonly requireTty?: boolean }): string | null;
}

interface State {
  readonly latest?: string;
  readonly minimum?: string;
  readonly checkedAt?: number;
  readonly notifiedAt?: number;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && parseVersion(value) !== null ? value : undefined;
const time = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** A broken or foreign state file reads as empty: a reminder is never worth failing a command. */
const readState = (path: string): State => {
  try {
    const raw = readJsonFile(path, { onCorrupt: 'empty', code: 'UPDATE_STATE_CORRUPT', message: 'update state' });
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const [latest, minimum] = [text(record['latest']), text(record['minimum'])];
    const [checkedAt, notifiedAt] = [time(record['checkedAt']), time(record['notifiedAt'])];
    return {
      ...(latest === undefined ? {} : { latest }),
      ...(minimum === undefined ? {} : { minimum }),
      ...(checkedAt === undefined ? {} : { checkedAt }),
      ...(notifiedAt === undefined ? {} : { notifiedAt }),
    };
  } catch {
    return {};
  }
};

const isOn = (value: string | undefined): boolean => value !== undefined && ['1', 'true'].includes(value.toLowerCase());

/** Remind people, rarely and quietly, that a newer version of the tool exists. Nothing here ever throws or blocks a command. */
export const createUpdateNotifier = (options: UpdateNotifierOptions): UpdateNotifier => {
  const { namespace, currentVersion } = options;
  const processEnv = options.processEnv ?? process.env;
  const intervalMs = options.intervalMs ?? DEFAULT_UPDATE_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const isTty = options.isTty ?? ((): boolean => process.stderr.isTTY === true);
  const translator = createTranslator(namespace.name, options.messages ?? createMessages('en'));
  const command = options.updateCommand ?? `${namespace.name} update`;
  const file = options.stateFile ?? join(namespace.paths(processEnv).stateDir, STATE_FILE);
  // Read once; changes are kept here and written through.
  let loaded: State | undefined;
  const state = (): State => (loaded ??= readState(file));
  const save = (next: State): void => {
    loaded = next;
    try {
      writePrivateFile(file, `${JSON.stringify(next)}\n`);
    } catch {
      // Not saved: the reminder may come again next run, which is harmless.
    }
  };

  const disabled = (): boolean => isOn(namespace.env('NO_UPDATE_CHECK', processEnv)) || processEnv['CI'] !== undefined;
  const elapsed = (since: number | undefined): number =>
    // A clock that went backwards counts as long ago, so nothing stays quiet forever.
    since === undefined || since > now() ? Number.POSITIVE_INFINITY : now() - since;

  const observe = (latest: string, minimum?: string): void => {
    try {
      if (disabled() || parseVersion(latest) === null) return;
      const known = state();
      const next: State = {
        ...(known.notifiedAt === undefined ? {} : { notifiedAt: known.notifiedAt }),
        latest,
        ...(minimum !== undefined && parseVersion(minimum) !== null ? { minimum } : {}),
        checkedAt: now(),
      };
      // Responses can arrive on every call; the file is rewritten when something changed or the record is stale.
      if (next.latest !== known.latest || next.minimum !== known.minimum || elapsed(known.checkedAt) >= intervalMs) {
        save(next);
      } else {
        loaded = next;
      }
    } catch {
      // Never fail the caller.
    }
  };

  const check = async (source: UpdateSource): Promise<void> => {
    try {
      if (disabled() || elapsed(state().checkedAt) < intervalMs) return;
      const timer: { id?: NodeJS.Timeout } = {};
      const found = await Promise.race([
        source(),
        new Promise<null>((resolve) => {
          timer.id = setTimeout(() => resolve(null), options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
          timer.id.unref();
        }),
      ]).finally(() => clearTimeout(timer.id));
      const info = typeof found === 'string' ? { latest: found } : found;
      if (info === null || info === undefined) {
        // Remember the attempt so an offline machine does not retry on every command.
        save({ ...state(), checkedAt: now() });
        return;
      }
      observe(info.latest, info.minimum);
    } catch {
      try {
        save({ ...state(), checkedAt: now() });
      } catch {
        // Nothing more to do.
      }
    }
  };

  const pendingNotice = (callOptions: { readonly requireTty?: boolean } = {}): string | null => {
    try {
      if (disabled() || ((callOptions.requireTty ?? true) && !isTty())) return null;
      const known = state();
      const unsupported =
        known.minimum !== undefined &&
        parseVersion(currentVersion) !== null &&
        compareVersions(currentVersion, known.minimum) < 0;
      const outdated = known.latest !== undefined && isUpgrade(known.latest, currentVersion);
      if ((!unsupported && !outdated) || elapsed(known.notifiedAt) < intervalMs) return null;
      save({ ...known, notifiedAt: now() });
      return unsupported
        ? translator.t('update.required', { current: currentVersion, minimum: known.minimum ?? '', command })
        : translator.t('update.available', { current: currentVersion, latest: known.latest ?? '', command });
    } catch {
      return null;
    }
  };

  return { observe, check, pendingNotice };
};
