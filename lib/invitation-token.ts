import { randomBytes } from 'node:crypto';

/** Length of the raw entropy behind an invite token, before base64url encoding. */
const TOKEN_BYTES = 24;

/**
 * An unguessable invite token. Kept out of `lib/invitations.ts`, which client components
 * import, because `node:crypto` cannot be bundled for the browser.
 */
export function createInvitationToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}
