/** A mistake in how commands or flags were defined; raised while loading, so it fails during development. */
export class CommandDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandDefinitionError';
  }
}
