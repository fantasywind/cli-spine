const BRAND = Symbol.for('cli-spine.CommandDefinitionError');

/** A mistake in how commands or flags were defined; raised while loading, so it fails during development. */
export class CommandDefinitionError extends Error {
  readonly [BRAND] = true;

  constructor(message: string) {
    super(message);
    this.name = 'CommandDefinitionError';
  }
}

/** True for a {@link CommandDefinitionError}, also one thrown by another copy of this package. */
export const isCommandDefinitionError = (value: unknown): value is CommandDefinitionError =>
  typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[BRAND] === true;
