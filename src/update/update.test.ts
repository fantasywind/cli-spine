import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createMessages } from '../i18n/index.js';
import { defineNamespace } from '../namespace/index.js';
import { compareVersions, createUpdateNotifier, isUpgrade, parseVersion, type UpdateNotifierOptions } from './index.js';

const namespace = defineNamespace({ name: 'kusa', envPrefix: 'KUSA' });
const HOUR = 60 * 60 * 1000;
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const setup = (overrides: Partial<UpdateNotifierOptions> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'spine-update-'));
  dirs.push(dir);
  const clock = { at: 1_000_000 };
  const stateFile = join(dir, 'state', 'update-check.json');
  const make = (extra: Partial<UpdateNotifierOptions> = {}) =>
    createUpdateNotifier({
      namespace,
      currentVersion: '0.4.0',
      processEnv: {},
      isTty: () => true,
      now: () => clock.at,
      stateFile,
      ...overrides,
      ...extra,
    });
  return { clock, stateFile, make };
};

describe('versions', () => {
  it('parses x.y.z with v, prerelease and build', () => {
    expect(parseVersion('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseVersion('v1.2.3-beta.2+build.5')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: ['beta', 2] });
    ['1.2', '1.2.x', 'latest', '', '01.2.3x'].forEach((text) => expect(parseVersion(text), text).toBeNull());
  });

  it('orders by semver precedence', () => {
    const ordered = [
      '0.9.9',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.10.0',
      '2.0.0',
    ];
    ordered.slice(1).forEach((version, index) => {
      expect(compareVersions(ordered[index] ?? '', version), `${ordered[index]} < ${version}`).toBe(-1);
      expect(compareVersions(version, ordered[index] ?? '')).toBe(1);
    });
    expect(compareVersions('1.0.0+a', '1.0.0+b')).toBe(0);
    expect(() => compareVersions('x', '1.0.0')).toThrow(TypeError);
  });

  it('offers a higher version, but a prerelease only to someone on a prerelease', () => {
    expect(isUpgrade('0.5.0', '0.4.0')).toBe(true);
    expect(isUpgrade('0.4.0', '0.4.0')).toBe(false);
    expect(isUpgrade('0.3.0', '0.4.0')).toBe(false);
    expect(isUpgrade('0.5.0-beta.1', '0.4.0')).toBe(false);
    expect(isUpgrade('0.5.0-beta.2', '0.5.0-beta.1')).toBe(true);
    expect(isUpgrade('0.5.0', '0.5.0-beta.1')).toBe(true);
    expect(isUpgrade('junk', '0.4.0')).toBe(false);
  });
});

describe('createUpdateNotifier', () => {
  it('says nothing until a newer version is known, and nothing when already current', () => {
    const { make } = setup();
    const notifier = make();
    expect(notifier.pendingNotice()).toBeNull();
    notifier.observe('0.4.0');
    expect(notifier.pendingNotice()).toBeNull();
    notifier.observe('not a version');
    expect(notifier.pendingNotice()).toBeNull();
  });

  it('reminds once per interval, then again after it', () => {
    const { make, clock } = setup();
    const notifier = make();
    notifier.observe('0.5.0');
    expect(notifier.pendingNotice()).toBe('kusa 0.5.0 is available (you have 0.4.0). Run kusa update to update.');
    expect(notifier.pendingNotice()).toBeNull();
    clock.at += 24 * HOUR - 1;
    expect(notifier.pendingNotice()).toBeNull();
    clock.at += 1;
    expect(notifier.pendingNotice()).not.toBeNull();
  });

  it('keeps its record across processes', () => {
    const { make, clock } = setup();
    make().observe('0.5.0');
    expect(make().pendingNotice()).not.toBeNull();
    expect(make().pendingNotice()).toBeNull();
    clock.at += 25 * HOUR;
    expect(make().pendingNotice()).not.toBeNull();
  });

  it('honours a custom interval, update command and locale', () => {
    const { make, clock } = setup();
    const notifier = make({ intervalMs: 1000, updateCommand: 'npm i -g kusa', messages: createMessages('zh-TW') });
    notifier.observe('0.5.0');
    expect(notifier.pendingNotice()).toBe('kusa 0.5.0 已推出（目前 0.4.0），執行 npm i -g kusa 更新');
    clock.at += 1000;
    expect(notifier.pendingNotice()).not.toBeNull();
  });

  it('words a version below the minimum differently', () => {
    const { make } = setup();
    const notifier = make();
    notifier.observe('0.6.0', '0.5.0');
    expect(notifier.pendingNotice()).toBe(
      'kusa 0.4.0 is no longer supported (minimum 0.5.0). Run kusa update to update.',
    );
  });

  it('is off with the opt-out variable, in CI and when stderr is not a terminal', () => {
    const base = setup();
    const quiet = (extra: Partial<UpdateNotifierOptions>): string | null => {
      const notifier = base.make(extra);
      notifier.observe('0.5.0');
      return notifier.pendingNotice();
    };
    expect(quiet({ processEnv: { KUSA_NO_UPDATE_CHECK: '1' } })).toBeNull();
    expect(quiet({ processEnv: { CI: 'true' } })).toBeNull();
    expect(quiet({ processEnv: { CI: '' } })).toBeNull();
    expect(quiet({ isTty: () => false })).toBeNull();
    expect(quiet({ processEnv: { KUSA_NO_UPDATE_CHECK: '0' } })).not.toBeNull();
  });

  it('can skip the terminal check for MCP, which still honours the opt-outs', () => {
    const { make } = setup({ isTty: () => false });
    const notifier = make();
    notifier.observe('0.5.0');
    expect(notifier.pendingNotice()).toBeNull();
    expect(notifier.pendingNotice({ requireTty: false })).not.toBeNull();
    const off = make({ processEnv: { KUSA_NO_UPDATE_CHECK: '1' } });
    expect(off.pendingNotice({ requireTty: false })).toBeNull();
  });

  it('does not fail on a corrupt or foreign state file, and replaces it on the next write', () => {
    const { make, stateFile } = setup();
    const notifier = make();
    notifier.observe('0.5.0');
    ['{not json', '[]', '"x"', '{"latest":42,"notifiedAt":"soon"}'].forEach((junk) => {
      writeFileSync(stateFile, junk);
      const fresh = make();
      expect(fresh.pendingNotice()).toBeNull();
      fresh.observe('0.5.0');
      expect(fresh.pendingNotice()).not.toBeNull();
      expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toMatchObject({ latest: '0.5.0' });
    });
  });

  it('does not fail when the state cannot be written', () => {
    const { make } = setup({ stateFile: '/dev/null/nope/state.json' });
    const notifier = make();
    notifier.observe('0.5.0');
    expect(notifier.pendingNotice()).not.toBeNull();
    // Kept in memory, so it is still once per interval.
    expect(notifier.pendingNotice()).toBeNull();
  });

  it('recovers when the clock moves back', () => {
    const { make, clock } = setup();
    const notifier = make();
    notifier.observe('0.5.0');
    expect(notifier.pendingNotice()).not.toBeNull();
    clock.at -= 5 * HOUR;
    expect(notifier.pendingNotice()).not.toBeNull();
  });

  it('writes the file only when something changed', () => {
    const { make, stateFile, clock } = setup();
    const notifier = make();
    notifier.observe('0.5.0');
    const first = readFileSync(stateFile, 'utf8');
    clock.at += HOUR;
    notifier.observe('0.5.0');
    expect(readFileSync(stateFile, 'utf8')).toBe(first);
    notifier.observe('0.6.0');
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toMatchObject({ latest: '0.6.0' });
  });
});

describe('check', () => {
  it('asks the source once per interval and keeps the answer for the next reminder', async () => {
    const { make, clock } = setup();
    const notifier = make();
    let calls = 0;
    const source = async (): Promise<string> => (calls++, '0.5.0');
    await notifier.check(source);
    await notifier.check(source);
    expect(calls).toBe(1);
    expect(notifier.pendingNotice()).not.toBeNull();
    clock.at += 25 * HOUR;
    await notifier.check(async () => ({ latest: '0.6.0', minimum: '0.4.0' }));
    expect(notifier.pendingNotice()).toContain('0.6.0');
  });

  it('survives a failing, empty or slow source, and does not ask again at once', async () => {
    const { make } = setup();
    for (const source of [
      async (): Promise<string> => Promise.reject(new Error('offline')),
      async (): Promise<null> => null,
      (): Promise<string> => new Promise(() => undefined),
    ]) {
      const notifier = make({ checkTimeoutMs: 20 });
      await expect(notifier.check(source)).resolves.toBeUndefined();
      expect(notifier.pendingNotice()).toBeNull();
      let again = 0;
      await notifier.check(async () => (again++, '0.5.0'));
      expect(again).toBe(0);
      rmSync(join(dirs[0] ?? '', 'state'), { recursive: true, force: true });
    }
  });

  it('does not call the source when reminders are off', async () => {
    const { make } = setup();
    let calls = 0;
    await make({ processEnv: { CI: '1' } }).check(async () => (calls++, '0.5.0'));
    expect(calls).toBe(0);
  });
});
