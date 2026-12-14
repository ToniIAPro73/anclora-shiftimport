import { getSql, requireAuthenticatedContext, resolveContext } from '../../_lib/auth.js';
import { handleError, sendJson, setNoStoreSecurityHeaders } from '../../_lib/http.js';
import { resolveAcceptLanguageLocale } from '../../_lib/invitations.js';
import { issueEmailVerification, redeemEmailVerification } from '../../_lib/email-verification.js';

/**
 * POST /api/auth/email/verify   { token }  — anyone holding the e-mailed link (no session needed: it is usually
 *                                            opened on another device); single use.
 * POST /api/auth/email/resend              — signed-in account with verification pending; answers the same way
 *                                            whether or not an e-mail was actually sent.
 */
export default async function handler(req, res) {
  setNoStoreSecurityHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'Method not allowed' });
  }
  try {
    const sql = getSql();
    const action = String(req.query?.action ?? '');
    if (action === 'verify') {
      const token = String(req.body?.token ?? '').trim();
      if (!token) return sendJson(res, 400, { error: 'Verification token is required' });
      const result = await redeemEmailVerification(sql, { token });
      if (!result.verified) return sendJson(res, 400, { error: 'This verification link is invalid or has expired', code: 'VERIFICATION_LINK_INVALID' });
      return sendJson(res, 200, { verified: true });
    }
    if (action === 'resend') {
      const ctx = requireAuthenticatedContext(await resolveContext(req, sql));
      const outcome = await issueEmailVerification(sql, ctx.user, { locale: resolveAcceptLanguageLocale(req.headers?.['accept-language']) });
      if (outcome.status === 'DELIVERY_FAILED') console.error(`[email-verification] delivery failed (${outcome.code})`);
      return sendJson(res, 200, { sent: outcome.status === 'SENT' || outcome.status === 'THROTTLED', alreadyVerified: outcome.status === 'NOT_PENDING' });
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    return handleError(res, error);
  }
}
