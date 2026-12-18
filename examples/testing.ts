// Test a CLI without touching the real home folder, clock or network.
import { defineNamespace, type Namespace } from 'cli-spine';
import { createFakeClock, createRecordingFetch, createTempEnv } from 'cli-spine/testing';

const namespace: Namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });

export const demo = async (): Promise<void> => {
  const env = createTempEnv(namespace, { DEMO_PROFILE: 'test' });
  try {
    // Pass `env.processEnv` to runCli or namespace.paths(): everything lands under env.root.
    console.log(namespace.paths(env.processEnv).configDir); // <env.root>/config

    const clock = createFakeClock(1_000);
    clock.advance(60_000);
    console.log(clock.now()); // 61000

    const api = createRecordingFetch(() => Response.json({ ok: true }));
    await api.fetch('https://api.example.com/items', { method: 'POST', body: '{}' });
    console.log(api.requests.map((request) => `${request.method} ${request.url}`)); // [ 'POST https://api.example.com/items' ]
  } finally {
    env.cleanup();
  }
};
