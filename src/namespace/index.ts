import { homedir } from 'node:os';
import { join } from 'node:path';

export type ProcessEnv = Readonly<Record<string, string | undefined>>;

export interface NamespaceSpec {
  /** Command name: help text, MCP tool prefix, `{cli}` in messages. */
  readonly name: string;
  /** Environment variable prefix, e.g. `ACME` for `ACME_CONFIG_DIR`. */
  readonly envPrefix: string;
  /** Folder name under the config, cache and state homes; defaults to `name`. */
  readonly dirName?: string;
  /** OAuth client name, MCP server name and login page title; defaults to `name`. */
  readonly clientName?: string;
  /** Name shown in help headers; defaults to `name`. */
  readonly displayName?: string;
}

export interface NamespacePaths {
  readonly configDir: string;
  readonly cacheDir: string;
  readonly stateDir: string;
}

export interface Namespace {
  readonly name: string;
  readonly envPrefix: string;
  readonly dirName: string;
  readonly clientName: string;
  readonly displayName: string;
  /** `${envPrefix}_${suffix}`, trimmed; blank counts as unset. */
  env(suffix: string, processEnv: ProcessEnv): string | undefined;
  paths(processEnv: ProcessEnv): NamespacePaths;
}

const NAME = /^[a-z][a-z0-9-]*$/;
const PREFIX = /^[A-Z][A-Z0-9_]*$/;

const nonBlank = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
};

/** Describe one CLI: its names, environment prefix and where its files live. */
export const defineNamespace = (spec: NamespaceSpec): Namespace => {
  if (!NAME.test(spec.name)) throw new TypeError(`Namespace name must match ${NAME.source}: ${spec.name}`);
  if (!PREFIX.test(spec.envPrefix)) throw new TypeError(`Env prefix must match ${PREFIX.source}: ${spec.envPrefix}`);
  const dirName = spec.dirName ?? spec.name;
  if (dirName.includes('/') || dirName.includes('\\') || dirName === '..' || dirName === '.' || dirName === '') {
    throw new TypeError(`dirName must be a single folder name: ${dirName}`);
  }
  const env = (suffix: string, processEnv: ProcessEnv): string | undefined =>
    nonBlank(processEnv[`${spec.envPrefix}_${suffix}`]);
  const home = (processEnv: ProcessEnv, xdg: string, fallback: string): string =>
    nonBlank(processEnv[xdg]) ?? join(nonBlank(processEnv['HOME']) ?? homedir(), fallback);
  return {
    name: spec.name,
    envPrefix: spec.envPrefix,
    dirName,
    clientName: spec.clientName ?? spec.name,
    displayName: spec.displayName ?? spec.name,
    env,
    paths: (processEnv) => ({
      configDir: env('CONFIG_DIR', processEnv) ?? join(home(processEnv, 'XDG_CONFIG_HOME', '.config'), dirName),
      cacheDir: env('CACHE_DIR', processEnv) ?? join(home(processEnv, 'XDG_CACHE_HOME', '.cache'), dirName),
      stateDir:
        env('STATE_DIR', processEnv) ?? join(home(processEnv, 'XDG_STATE_HOME', join('.local', 'state')), dirName),
    }),
  };
};
