import { clearSessionCookieHeader, destroySession, getSql, parseSessionToken } from '../_lib/auth.js';
import { describeErrorForLog, handleError, sendJson } from '../_lib/http.js';
import { readIdentityConfig } from '../_lib/identity/config.js';
import { buildEndSessionUrl } from '../_lib/identity/oidc.js';
import { clearIdentitySessionMarkerCookie, hasIdentitySessionMarker } from '../_lib/identity/transaction.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  try {
    await destroySession(getSql(), parseSessionToken(req));
    const cookies = [clearSessionCookieHeader(req)];
    let idpLogoutUrl;
    // Only sessions that were opened through Anclora Identity also end the central session.
    // Password and social sessions, and every other app's own session, are left untouched.
    if (hasIdentitySessionMarker(req)) {
      cookies.push(clearIdentitySessionMarkerCookie(req));
      try {
        const config = readIdentityConfig();
        if (config) idpLogoutUrl = await buildEndSessionUrl(config);
      } catch (error) {
        // Identity being unavailable must never block the local sign-out.
        console.error('[identity] central logout unavailable', JSON.stringify(describeErrorForLog(error)));
      }
    }
    res.setHeader('Set-Cookie', cookies);
    return sendJson(res, 200, { ok: true, ...(idpLogoutUrl ? { idpLogoutUrl } : {}) });
  } catch (error) {
    return handleError(res, error);
  }
}
