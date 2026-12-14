import { randomBytes } from 'node:crypto';
import { hashToken } from './auth.js';
import { createEmailTransport } from './email/transport.js';
import { buildEmailVerificationEmail } from './email/verify-email.js';

export const VERIFICATION_TTL_HOURS = 24;
export const VERIFICATION_MIN_INTERVAL_SECONDS = 60;

/**
 * Sends (or re-sends) the verification link of an account that still has verification pending. Only the newest
 * link stays valid. Delivery problems never throw: registration and resend answer the same way regardless, and
 * the outcome is only used for content-free operational logging (no token, link or address is ever logged).
 */
export async function issueEmailVerification(sql, user, { locale = 'es' } = {}, {
  environment = process.env,
  send = undefined,
  now = new Date(),
  token = randomBytes(32).toString('base64url'),
} = {}) {
  const pending = await sql`SELECT email, email_unverified FROM users WHERE id = ${user.id}`;
  if (!pending[0] || pending[0].email_unverified !== true) return { status: 'NOT_PENDING' };

  const recent = await sql`
    SELECT 1 FROM email_verification_tokens
    WHERE user_id = ${user.id} AND created_at > ${new Date(now.getTime() - VERIFICATION_MIN_INTERVAL_SECONDS * 1000).toISOString()}
    LIMIT 1
  `;
  if (recent.length > 0) return { status: 'THROTTLED' };

  const tokenHash = hashToken(token);
  const expiresAt = new Date(now.getTime() + VERIFICATION_TTL_HOURS * 3600 * 1000);
  await sql.transaction((txn) => [
    txn`UPDATE email_verification_tokens SET used_at = NOW() WHERE user_id = ${user.id} AND used_at IS NULL`,
    txn`INSERT INTO email_verification_tokens (token_hash, user_id, expires_at) VALUES (${tokenHash}, ${user.id}, ${expiresAt.toISOString()})`,
  ]);

  try {
    const transport = createEmailTransport({ environment, send });
    const message = buildEmailVerificationEmail({ appUrl: transport.config.appUrl, token, locale, expiresInHours: VERIFICATION_TTL_HOURS });
    await transport.send({ to: pending[0].email, ...message });
    return { status: 'SENT' };
  } catch (error) {
    await sql`UPDATE email_verification_tokens SET used_at = NOW() WHERE token_hash = ${tokenHash} AND used_at IS NULL`;
    return { status: 'DELIVERY_FAILED', code: error?.code === 'EMAIL_CONFIG_INVALID' ? error.code : 'EMAIL_SEND_FAILED' };
  }
}

/** Consumes a verification token exactly once and clears the pending flag in the same statement. */
export async function redeemEmailVerification(sql, { token }) {
  const rows = await sql`
    WITH consumed AS (
      UPDATE email_verification_tokens SET used_at = NOW()
      WHERE token_hash = ${hashToken(String(token ?? ''))} AND used_at IS NULL AND expires_at > NOW()
      RETURNING user_id
    )
    UPDATE users SET email_unverified = FALSE, updated_at = NOW()
    FROM consumed
    WHERE users.id = consumed.user_id AND users.account_status = 'ACTIVE'
    RETURNING users.id AS user_id
  `;
  return rows[0]?.user_id ? { verified: true, userId: rows[0].user_id } : { verified: false };
}
