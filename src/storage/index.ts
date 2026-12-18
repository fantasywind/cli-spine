import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from '../fs/index.js';
import type { LockMode, LockRef } from '../lock/index.js';

/**
 * Where private documents (credentials, settings, caches) are kept.
 *
 * Asynchronous and keyed, with locking kept apart from storage, so a system
 * keychain can implement it later by storing each document as one item and
 * still locking through a file.
 */
export interface StorageBackend {
  readonly kind: string;
  read(key: string): Promise<string | null>;
  /** Must be atomic: a reader sees the old value or the new one. */
  write(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** The cross-process lock guarding read-modify-write of `key`. */
  lock(key: string): LockRef;
  /** Where `key` lives, for messages. */
  describe(key: string): string;
}

export interface FileStorageOptions {
  /** File for a key; default `${key}.json`. */
  readonly fileName?: (key: string) => string;
  /** Lock directory for a key; default `${key}.lock`. */
  readonly lockName?: (key: string) => string;
  /** `mkdir` to stay mutually exclusive with older programs that lock the same path by `mkdir`. */
  readonly lockMode?: LockMode;
  /** chmod an existing folder to 0700 on every write. */
  readonly enforceDirMode?: boolean;
}

// Keys name one file inside the folder: no separators, no `..`, no NUL.
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const checkKey = (key: string): string => {
  if (!KEY.test(key) || key.includes('..')) throw new TypeError(`Invalid storage key: ${key}`);
  return key;
};

/** Files in `dir`, each written atomically with mode 0600 in a 0700 folder. */
export const createFileStorage = (dir: string, options: FileStorageOptions = {}): StorageBackend => {
  const fileOf = (key: string): string => join(dir, (options.fileName ?? ((k: string) => `${k}.json`))(checkKey(key)));
  const lockMode = options.lockMode ?? 'staged';
  return {
    kind: 'file',
    read: async (key) => {
      const file = fileOf(key);
      try {
        return readFileSync(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    write: async (key, value) => {
      writePrivateFile(fileOf(key), value, { enforceDirMode: options.enforceDirMode === true });
    },
    remove: async (key) => {
      rmSync(fileOf(key), { force: true });
    },
    lock: (key) => ({
      dir: join(dir, (options.lockName ?? ((k: string) => `${k}.lock`))(checkKey(key))),
      mode: lockMode,
    }),
    describe: (key) => fileOf(key),
  };
};
