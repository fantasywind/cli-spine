import { CliError } from '../errors/index.js';
import { createMessages, createTranslator, type Translator } from '../i18n/index.js';
import { holdsLock, isLockStillOwned, resolveLockOptions, withDirLock, type LockOptions } from '../lock/index.js';
import type { StorageBackend } from '../storage/index.js';

export interface ConfigStoreOptions<T extends object> {
  readonly storage: StorageBackend;
  /** Storage key; default `config`. */
  readonly key?: string;
  /** Turn the parsed document into settings; throw when it is not shaped as one. */
  readonly validate: (raw: unknown) => T;
  readonly defaults: T;
  /** `throw` (default): a broken file is `CONFIG_CORRUPT`; `empty`: use the defaults. */
  readonly onCorrupt?: 'throw' | 'empty';
  readonly lock?: LockOptions;
  readonly translator?: Translator;
}

const defaultTranslator = createTranslator('cli', createMessages('en'));

/** Non-secret settings in one private document, changed by read-modify-write under a lock. */
export class ConfigStore<T extends object> {
  private readonly options: ConfigStoreOptions<T>;
  private readonly key: string;
  private readonly translator: Translator;

  constructor(options: ConfigStoreOptions<T>) {
    this.options = options;
    this.key = options.key ?? 'config';
    this.translator = options.translator ?? defaultTranslator;
    // Refuse bad lock options now rather than at the first update.
    resolveLockOptions({ ...options.lock });
  }

  get location(): string {
    return this.options.storage.describe(this.key);
  }

  async read(): Promise<T> {
    const text = await this.options.storage.read(this.key);
    // A copy, so a caller changing it cannot change the defaults.
    if (text === null) return structuredClone(this.options.defaults);
    try {
      return this.options.validate(JSON.parse(text) as unknown);
    } catch (error) {
      if (this.options.onCorrupt === 'empty') return structuredClone(this.options.defaults);
      throw new CliError('CONFIG_CORRUPT', this.translator.t('config.corrupt', { location: this.location }), {
        cause: error,
        details: { location: this.location },
      });
    }
  }

  /** Apply `change` to the current settings and save the result, under the lock. */
  async update(change: (current: T) => T): Promise<T> {
    const lock = this.options.storage.lock(this.key);
    if (holdsLock(lock.dir)) {
      throw new CliError('LOCK_NESTED', this.translator.t('lock.nested', { location: lock.dir, held: lock.dir }), {
        details: { location: lock.dir, held: lock.dir },
      });
    }
    return withDirLock(
      lock,
      async () => {
        const next = change(await this.read());
        if (!isLockStillOwned(lock.dir)) {
          throw new CliError('LOCK_LOST', this.translator.t('lock.lost', { location: lock.dir }), {
            details: { location: lock.dir },
          });
        }
        const text = JSON.stringify(next, null, 2) as string | undefined;
        if (text === undefined) throw new TypeError('The settings produced nothing to write');
        await this.options.storage.write(this.key, `${text}\n`);
        return next;
      },
      { ...this.options.lock, translator: this.options.lock?.translator ?? this.translator },
    );
  }
}
