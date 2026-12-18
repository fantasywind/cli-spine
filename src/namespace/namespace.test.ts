import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defineNamespace } from './index.js';

describe('defineNamespace', () => {
  const ns = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });

  it('defaults names', () => {
    expect([ns.dirName, ns.clientName, ns.displayName]).toEqual(['demo', 'demo', 'demo']);
  });

  it('resolves paths: override, XDG, home; blank counts as unset', () => {
    expect(ns.paths({ DEMO_CONFIG_DIR: '/c', HOME: '/h' }).configDir).toBe('/c');
    expect(ns.paths({ DEMO_CONFIG_DIR: '  ', XDG_CONFIG_HOME: '/x', HOME: '/h' }).configDir).toBe(join('/x', 'demo'));
    expect(ns.paths({ HOME: '/h' })).toEqual({
      configDir: join('/h', '.config', 'demo'),
      cacheDir: join('/h', '.cache', 'demo'),
      stateDir: join('/h', '.local', 'state', 'demo'),
    });
    expect(ns.env('PROFILE', { DEMO_PROFILE: ' work ' })).toBe('work');
    expect(ns.env('PROFILE', { DEMO_PROFILE: '' })).toBeUndefined();
  });

  it('rejects bad names', () => {
    expect(() => defineNamespace({ name: 'Bad', envPrefix: 'X' })).toThrow(TypeError);
    expect(() => defineNamespace({ name: 'ok', envPrefix: 'lower' })).toThrow(TypeError);
    expect(() => defineNamespace({ name: 'ok', envPrefix: 'OK', dirName: '../x' })).toThrow(TypeError);
  });
});
