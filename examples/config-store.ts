// Non-secret settings in one private file, changed under a lock.
import { defineNamespace } from 'cli-spine';
import { ConfigStore } from 'cli-spine/config';
import { createFileStorage } from 'cli-spine/storage';

interface Settings {
  readonly theme: 'light' | 'dark';
  readonly pageSize: number;
}

const DEFAULTS: Settings = { theme: 'light', pageSize: 20 };

const isSettings = (raw: unknown): Settings => {
  if (typeof raw !== 'object' || raw === null) throw new TypeError('settings is not an object');
  const { theme, pageSize } = raw as Record<string, unknown>;
  if ((theme !== 'light' && theme !== 'dark') || typeof pageSize !== 'number') {
    throw new TypeError('settings has the wrong shape');
  }
  return { theme, pageSize };
};

const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });

export const settings = new ConfigStore<Settings>({
  storage: createFileStorage(namespace.paths(process.env).configDir),
  validate: isSettings,
  defaults: DEFAULTS,
  onCorrupt: 'throw', // the default: a broken file is CONFIG_CORRUPT
});

export const useDarkTheme = (): Promise<Settings> => settings.update((current) => ({ ...current, theme: 'dark' }));
