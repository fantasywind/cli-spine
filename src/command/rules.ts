import type { FieldInfo } from './types.js';

/** One word of a command path. */
export const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** A long flag name as written after `--`. */
export const FLAG = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** A one-letter flag. */
export const SHORT_FLAG = /^[A-Za-z]$/;

/** Keys that would reach the prototype chain when used on a plain object. */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** What is wrong with a command path (or alias path), or null. */
export const pathProblem = (path: readonly string[], what: string): string | null =>
  path.length === 0 || !path.every((part) => SEGMENT.test(part))
    ? `${what} must be words of letters, digits, "-" or "_": "${path.join(' ')}"`
    : null;

/** What is wrong with a field's key, flag or short, or null. */
export const fieldProblem = (label: string, field: FieldInfo): string | null => {
  if (FORBIDDEN_KEYS.has(field.key)) return `Command "${label}": "${field.key}" cannot be a field key.`;
  if (!FLAG.test(field.flag)) return `Command "${label}": "${field.flag}" is not a usable flag name.`;
  if (field.short !== undefined && !SHORT_FLAG.test(field.short))
    return `Command "${label}": short flag must be one letter, got "${field.short}".`;
  return null;
};
