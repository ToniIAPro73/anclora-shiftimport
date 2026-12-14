import { randomBytes } from 'node:crypto';
import { destroyAllSessions, hashToken } from './auth.js';
import { hashPassword } from './passwords.js';
import { createEmailTransport } from './email/transport.js';
import { buildPasswordResetEmail } from './email/password-reset.js';

export const RESET_TTL_MINUTES = 30;
/** One recovery e-mail per account per window: keeps this endpoint from being used to flood a mailbox. */
export const RESET_MIN_INTERVAL_SECONDS = 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Issues a single-use recovery token and e-mails it. It never throws for "unknown e-mail", "inactive account",
 * "throttled" or "delivery failed": the HTTP layer answers identically in every case (anti-enumeration), and
 * the outcome here is for tests and for content-free operational logging only. Tokens and addresses are never
 * logged. Only the newest token per account stays valid, so older e-mails stop working.
 */
export async function requestPasswordReset(sql, { email, locale = 'es' }, {
  environment = process.env,
  send = undefined,
  now = new Date(),
  token = randomBytes(32).toString('base64url'),
} = {}) {
  const normalizedEmail = String(email ?? '').trim().toLowerCase();
  if (!EMAIL_RE.test(normalizedEmail) || normalizedEmail.length > 320) return { status: 'IGNORED' };

  const users = await sql`SELECT id, account_status FROM users WHERE lower(email) = ${normalizedEmail}`;
  const user = users[0];
  // Suspended and pending-invitation accounts must not regain access through recovery.
  if (!user || user.account_status !== 'ACTIVE') return { status: 'IGNORED' };

  const recent = await sql`
    SELECT 1 FROM password_reset_tokens
    WHERE user_id = ${user.id} AND created_at > ${new Date(now.getTime() - RESET_MIN_INTERVAL_SECONDS * 1000).toISOString()}
    LIMIT 1
  `;
  if (recent.length > 0) return { status: 'THROTTLED' };

  const tokenHash = hashToken(token);
  const expiresAt = new Date(now.getTime() + RESET_TTL_MINUTES * 60 * 1000);
  await sql.transaction((txn) => [
    txn`UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ${user.id} AND used_at IS NULL`,
    txn`INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES (${tokenHash}, ${user.id}, ${expiresAt.toISOString()})`,
  ]);

  try {
    const transport = createEmailTransport({ environment, send });
    const message = buildPasswordResetEmail({ appUrl: transport.config.appUrl, token, locale, expiresInMinutes: RESET_TTL_MINUTES });
    await transport.send({ to: normalizedEmail, ...message });
    return { status: 'SENT' };
  } catch (error) {
    // An undelivered token is useless and must not linger as a live credential.
    await sql`UPDATE password_reset_tokens SET used_at = NOW() WHERE token_hash = ${tokenHash} AND used_at IS NULL`;
    return { status: 'DELIVERY_FAILED', code: error?.code === 'EMAIL_CONFIG_INVALID' ? error.code : 'EMAIL_SEND_FAILED' };
  }
}

/**
 * Redeems a recovery token exactly once. Consuming the token and changing the password are one statement, so two
 * concurrent redemptions cannot both succeed; afterwards every other pending token and every session of the
 * account is revoked.
 */
export async function redeemPasswordReset(sql, { token, newPassword }) {
  const rows = await sql`
    WITH consumed AS (
      UPDATE password_reset_tokens SET used_at = NOW()
      WHERE token_hash = ${hashToken(token)} AND used_at IS NULL AND expires_at > NOW()
      RETURNING user_id
    )
    -- Opening an e-mailed recovery link proves control of the mailbox, so it also settles a pending verification.
    UPDATE users SET password_hash = ${hashPassword(newPassword)}, email_unverified = FALSE, updated_at = NOW()
    FROM consumed
    WHERE users.id = consumed.user_id AND users.account_status = 'ACTIVE'
    RETURNING users.id AS user_id
  `;
  const userId = rows[0]?.user_id;
  if (!userId) return { redeemed: false };
  await sql`UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ${userId} AND used_at IS NULL`;
  await destroyAllSessions(sql, userId);
  return { redeemed: true, userId };
}
