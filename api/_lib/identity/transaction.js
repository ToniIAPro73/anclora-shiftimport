import { randomBytes } from 'node:crypto';

export const IDENTITY_TRANSACTION_COOKIE = 'anclora_shiftimport_identity_tx';
export const IDENTITY_SESSION_MARKER_COOKIE = 'anclora_shiftimport_identity_sso';
export const IDENTITY_TRANSACTION_TTL_MS = 10 * 60 * 1000;
const MARKER_TTL_SECONDS = 30 * 24 * 60 * 60;

const secureFlag = (req) => (req.headers?.['x-forwarded-proto'] === 'https' ? '; Secure' : '');
const random = () => randomBytes(32).toString('base64url');

/** One OIDC attempt: anti-CSRF state, replay-proof nonce, PKCE verifier and what the attempt is for. */
export function createIdentityTransaction(intent) {
  return { state: random(), nonce: random(), codeVerifier: random(), intent: intent === 'link' ? 'link' : 'login' };
}

export function identityTransactionCookie(req, transaction, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ ...transaction, expiresAt: now + IDENTITY_TRANSACTION_TTL_MS }), 'utf8').toString('base64url');
  return `${IDENTITY_TRANSACTION_COOKIE}=${payload}; Path=/api/auth/identity; HttpOnly; SameSite=Lax${secureFlag(req)}; Max-Age=${IDENTITY_TRANSACTION_TTL_MS / 1000}`;
}

export function clearIdentityTransactionCookie(req) {
  return `${IDENTITY_TRANSACTION_COOKIE}=; Path=/api/auth/identity; HttpOnly; SameSite=Lax${secureFlag(req)}; Expires=${new Date(0).toUTCString()}`;
}

/** Null for anything missing, malformed or expired: the caller treats that as an invalid state. */
export function parseIdentityTransaction(req, now = Date.now()) {
  for (const part of String(req.headers?.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key !== IDENTITY_TRANSACTION_COOKIE) continue;
    try {
      const parsed = JSON.parse(Buffer.from(decodeURIComponent(rest.join('=')), 'base64url').toString('utf8'));
      const ok = ['state', 'nonce', 'codeVerifier'].every((field) => typeof parsed?.[field] === 'string' && parsed[field])
        && (parsed.intent === 'login' || parsed.intent === 'link')
        && typeof parsed.expiresAt === 'number' && parsed.expiresAt > now;
      return ok ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Marks that the current local session came from Identity, so logout can also end the central session. */
export function identitySessionMarkerCookie(req) {
  return `${IDENTITY_SESSION_MARKER_COOKIE}=1; Path=/; HttpOnly; SameSite=Lax${secureFlag(req)}; Max-Age=${MARKER_TTL_SECONDS}`;
}

export function clearIdentitySessionMarkerCookie(req) {
  return `${IDENTITY_SESSION_MARKER_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${secureFlag(req)}; Expires=${new Date(0).toUTCString()}`;
}

export function hasIdentitySessionMarker(req) {
  return String(req.headers?.cookie ?? '').split(';').some((part) => part.trim() === `${IDENTITY_SESSION_MARKER_COOKIE}=1`);
}
