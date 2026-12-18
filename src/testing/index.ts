/**
 * Helpers for testing a CLI built on cli-spine. Unstable: not covered by the
 * semantic-versioning promise.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Namespace, ProcessEnv } from '../namespace/index.js';

export interface TempEnv {
  /** A process environment whose config, cache and state folders point into a fresh temp folder. */
  readonly processEnv: ProcessEnv;
  readonly root: string;
  cleanup(): void;
}

/** A throwaway environment for `namespace`, isolated from the real home folder. */
export const createTempEnv = (namespace: Namespace, extra: ProcessEnv = {}): TempEnv => {
  const root = mkdtempSync(join(tmpdir(), `${namespace.name}-test-`));
  return {
    root,
    processEnv: {
      HOME: root,
      [`${namespace.envPrefix}_CONFIG_DIR`]: join(root, 'config'),
      [`${namespace.envPrefix}_CACHE_DIR`]: join(root, 'cache'),
      [`${namespace.envPrefix}_STATE_DIR`]: join(root, 'state'),
      ...extra,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
};

export interface FakeClock {
  now(): number;
  advance(ms: number): void;
  set(ms: number): void;
}

export const createFakeClock = (start = 0): FakeClock => {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
    set: (ms) => {
      current = ms;
    },
  };
};

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface RecordingFetch {
  readonly fetch: typeof fetch;
  readonly requests: readonly RecordedRequest[];
}

/** A `fetch` that answers from `handler` and records every request. */
export const createRecordingFetch = (
  handler: (request: RecordedRequest) => Response | Promise<Response>,
): RecordingFetch => {
  const requests: RecordedRequest[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const recorded: RecordedRequest = {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body: await request.text(),
    };
    requests.push(recorded);
    return handler(recorded);
  };
  return { fetch: impl as typeof fetch, requests };
};
