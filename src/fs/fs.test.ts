import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isLooserThanPrivate, readJsonFile, writePrivateFile } from './index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cli-spine-fs-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const options = { onCorrupt: 'throw', code: 'BROKEN', message: 'broken' } as const;

describe('writePrivateFile', () => {
  it('writes large content fully with private modes', () => {
    const path = join(dir, 'sub', 'big.json');
    const data = 'x'.repeat(5_000_000);
    writePrivateFile(path, data);
    expect(readFileSync(path, 'utf8')).toHaveLength(5_000_000);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(isLooserThanPrivate(join(dir, 'sub'))).toBe(false);
  });

  it('tightens the folder when asked', () => {
    chmodSync(dir, 0o755);
    expect(isLooserThanPrivate(dir)).toBe(true);
    writePrivateFile(join(dir, 'a'), '1', { enforceDirMode: true });
    expect(isLooserThanPrivate(dir)).toBe(false);
    expect(isLooserThanPrivate(join(dir, 'missing'))).toBe(false);
  });
});

describe('readJsonFile', () => {
  it('returns undefined for a missing file and the value otherwise', () => {
    expect(readJsonFile(join(dir, 'none.json'), options)).toBeUndefined();
    writeFileSync(join(dir, 'a.json'), '{"a":1}');
    expect(readJsonFile(join(dir, 'a.json'), options)).toEqual({ a: 1 });
    writeFileSync(join(dir, 'n.json'), 'null');
    expect(readJsonFile(join(dir, 'n.json'), options)).toBeNull();
  });

  it('raises the given code for broken JSON, or ignores it when asked', () => {
    writeFileSync(join(dir, 'b.json'), '{');
    expect(() => readJsonFile(join(dir, 'b.json'), options)).toThrow(expect.objectContaining({ code: 'BROKEN' }));
    expect(readJsonFile(join(dir, 'b.json'), { ...options, onCorrupt: 'empty' })).toBeUndefined();
  });

  it('raises the given code for a folder instead of treating it as missing', () => {
    mkdirSync(join(dir, 'd.json'));
    expect(() => readJsonFile(join(dir, 'd.json'), options)).toThrow(expect.objectContaining({ code: 'BROKEN' }));
  });
});
