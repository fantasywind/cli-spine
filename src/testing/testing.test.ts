import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { defineNamespace } from '../namespace/index.js';
import { createFakeClock, createRecordingFetch, createTempEnv } from './index.js';

describe('testing helpers', () => {
  it('isolates a namespace in a temp folder', () => {
    const ns = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });
    const env = createTempEnv(ns);
    expect(ns.paths(env.processEnv).configDir.startsWith(env.root)).toBe(true);
    env.cleanup();
    expect(existsSync(env.root)).toBe(false);
  });

  it('fakes a clock and records fetch calls', async () => {
    const clock = createFakeClock(10);
    clock.advance(5);
    expect(clock.now()).toBe(15);
    clock.set(1);
    expect(clock.now()).toBe(1);
    const recording = createRecordingFetch(() => new Response('ok'));
    await recording.fetch('https://example.test/x', { method: 'POST', body: 'b', headers: { 'x-a': '1' } });
    expect(recording.requests).toEqual([
      {
        url: 'https://example.test/x',
        method: 'POST',
        headers: { 'content-type': 'text/plain;charset=UTF-8', 'x-a': '1' },
        body: 'b',
      },
    ]);
  });
});
