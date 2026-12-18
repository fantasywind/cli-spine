import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { CliError } from '../errors/index.js';

export interface WritePrivateFileOptions {
  /** chmod an existing parent folder to 0700 as well (new folders always are). */
  readonly enforceDirMode?: boolean;
}

const fsyncDir = (dir: string): void => {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Not every platform can open or fsync a folder; the rename is still atomic.
  }
};

/**
 * Replace `path` atomically with `data`, readable only by this user.
 *
 * A sibling temp file is created 0600 (`wx`, so the mode is set before any
 * byte lands and an existing file is never reused), written, fsynced and
 * renamed over the target. Readers see the old file or the new one, never a
 * partial write. Any failure removes the temp file and leaves the target as
 * it was.
 */
export const writePrivateFile = (path: string, data: string, options: WritePrivateFileOptions = {}): void => {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (options.enforceDirMode === true) chmodSync(dir, 0o700);
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      // writeFileSync on a descriptor loops until every byte is written.
      writeFileSync(fd, data, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // keep the original error
    }
    throw error;
  }
  fsyncDir(dir);
};

export interface ReadJsonOptions {
  /** `throw`: a file that does not parse is an error; `empty`: treat it as absent. */
  readonly onCorrupt: 'throw' | 'empty';
  /** Error code raised on a corrupt file. */
  readonly code: string;
  /** Message raised on a corrupt file. */
  readonly message: string;
}

/** Parse a JSON file. `undefined` when it does not exist. */
export const readJsonFile = (path: string, options: ReadJsonOptions): unknown => {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new CliError(options.code, options.message, { cause: error, details: { location: path } });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (options.onCorrupt === 'empty') return undefined;
    throw new CliError(options.code, options.message, { cause: error, details: { location: path } });
  }
};

/** Whether `path` is a folder whose mode lets anyone but its owner in. */
export const isLooserThanPrivate = (path: string): boolean => {
  try {
    return (statSync(path).mode & 0o077) !== 0;
  } catch {
    return false;
  }
};
