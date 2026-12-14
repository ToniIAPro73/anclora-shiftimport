import { getSql } from '../_lib/auth.js';
import { handleError, sendJson } from '../_lib/http.js';
import { redeemPasswordReset } from '../_lib/password-reset.js';

/**
 * Redeems a password reset token: single-use, short-lived, atomic, and it revokes every other pending token and
 * every active session of the account — a stolen or forgotten-open session must not survive a password reset.
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  try {
    const token = String(req.body?.token ?? '').trim();
    const newPassword = String(req.body?.newPassword ?? '');

    if (!token) {
      return sendJson(res, 400, { error: 'Reset token is required' });
    }
    if (newPassword.length < 8) {
      return sendJson(res, 400, { error: 'Password must be at least 8 characters' });
    }

    const result = await redeemPasswordReset(getSql(), { token, newPassword });
    if (!result.redeemed) {
      return sendJson(res, 400, { error: 'This reset link is invalid or has expired' });
    }
    return sendJson(res, 200, { message: 'Password updated' });
  } catch (error) {
    return handleError(res, error);
  }
}
