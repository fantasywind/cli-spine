import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * State that must be shared between the ESM and the CommonJS copy of this
 * package when both are loaded into one process (the dual-package hazard).
 * It lives on `globalThis` under a registry symbol, so either copy finds the
 * same object.
 */
const KEY = Symbol.for('cli-spine.state.v1');

export interface SharedState {
  /** Lock tokens this process holds right now, keyed by lock directory. Removed on release. */
  readonly heldLocks: Map<string, string>;
  /** The locks the current async flow entered: lock directory → token. */
  readonly flowLocks: AsyncLocalStorage<ReadonlyMap<string, string>>;
}

type GlobalWithState = typeof globalThis & { [KEY]?: SharedState };

export const sharedState = (): SharedState => {
  const host = globalThis as GlobalWithState;
  const existing = host[KEY];
  if (existing !== undefined) return existing;
  const created: SharedState = { heldLocks: new Map(), flowLocks: new AsyncLocalStorage() };
  host[KEY] = created;
  return created;
};
