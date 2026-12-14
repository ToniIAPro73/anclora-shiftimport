import { getSql } from '../_lib/auth.js';
import { handleError, sendJson } from '../_lib/http.js';
import { resolveAcceptLanguageLocale } from '../_lib/invitations.js';
import { requestPasswordReset } from '../_lib/password-reset.js';

/**
 * Requests a password reset. Always answers 200 with the same generic message whether or not the e-mail exists,
 * the account is eligible, the request was throttled or delivery failed — the enumeration guard is the point.
 * The recovery link is sent by e-mail through the same transport as invitations; it is never logged.
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  try {
    const generic = { message: 'If that email is registered, a reset link has been sent.' };
    const outcome = await requestPasswordReset(getSql(), {
      email: req.body?.email,
      locale: resolveAcceptLanguageLocale(req.headers?.['accept-language']),
    });
    if (outcome.status === 'DELIVERY_FAILED') {
      // Content-free on purpose: no address, no token, no link.
      console.error(`[password-reset] delivery failed (${outcome.code})`);
    }
    return sendJson(res, 200, generic);
  } catch (error) {
    return handleError(res, error);
  }
}
