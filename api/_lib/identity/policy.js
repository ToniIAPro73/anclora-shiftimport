import { isEmailEnabled } from './config.js';

/**
 * Pure decision for an Identity callback. It NEVER links by e-mail match: an existing local
 * account is only reachable through (a) a link already created, or (b) an explicit link made by
 * its authenticated owner who also proves control of the Identity account.
 *
 * @returns {{ action: 'login'|'link'|'create'|'deny', reason?: string, userId?: string }}
 */
export function decideIdentitySignIn({ config, claims, intent, linkedUserId, sessionUserId, localUserByEmail }) {
  const email = String(claims?.email ?? '').trim().toLowerCase();
  if (!claims?.sub || !email || claims.email_verified !== true) return { action: 'deny', reason: 'email_unverified' };
  if (!isEmailEnabled(config, email)) return { action: 'deny', reason: 'not_enabled' };

  if (intent === 'link') {
    // The link is made by the signed-in local owner; a stale or foreign session is refused.
    if (!sessionUserId) return { action: 'deny', reason: 'session_required' };
    if (linkedUserId && linkedUserId !== sessionUserId) return { action: 'deny', reason: 'already_linked' };
    return { action: 'link', userId: sessionUserId };
  }

  if (linkedUserId) return { action: 'login', userId: linkedUserId };
  // An account that already exists with this e-mail is never claimed by e-mail match.
  if (localUserByEmail) return { action: 'deny', reason: 'not_linked' };
  if (config.jitUsers) return { action: 'create' };
  return { action: 'deny', reason: 'no_local_account' };
}

/** Error codes shown to the user on /login?identity=<code> (no PII, no internals). */
export const IDENTITY_ERROR_CODES = [
  'email_unverified', 'not_enabled', 'session_required', 'already_linked', 'not_linked',
  'no_local_account', 'account_unavailable', 'invalid_state', 'cancelled', 'error', 'link_failed',
];
