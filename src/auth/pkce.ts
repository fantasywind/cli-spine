import { createHash, randomBytes } from 'node:crypto';

export interface Pkce {
  readonly verifier: string;
  readonly challenge: string;
  readonly method: 'S256';
}

/** The S256 challenge of `verifier` (RFC 7636 §4.2). */
export const challengeOf = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');

/** RFC 7636 verifier (32 random bytes, base64url) and its S256 challenge. */
export const newPkce = (): Pkce => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: challengeOf(verifier), method: 'S256' };
};

/**
 * Six characters derived from the challenge. The authorization page shows the
 * same code, so the person can tell their own request from one somebody else
 * started: SHA-256(challenge) as hex, first 6 characters, upper case.
 */
export const confirmationCodeOf = (challenge: string): string =>
  createHash('sha256').update(challenge).digest('hex').slice(0, 6).toUpperCase();
