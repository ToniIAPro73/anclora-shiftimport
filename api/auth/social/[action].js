import { getSql, requireAuthenticatedContext, resolveContext } from '../../_lib/auth.js';
import { handleError, sendJson, setNoStoreSecurityHeaders } from '../../_lib/http.js';
import { readProviderOAuthConfig } from '../../_lib/oauth/config.js';
import { listSocialProviders, unlinkExternalIdentity } from '../../_lib/oauth/identity.js';

const PROVIDERS = ['google', 'github'];
const configured = (provider) => {
  try { return Boolean(readProviderOAuthConfig(provider)); } catch { return false; }
};

/**
 * GET  /api/auth/social/state            — which providers are available and linked for the signed-in account.
 * POST /api/auth/social/unlink {provider} — removes a link, never the last independent sign-in method.
 * Linking itself starts at /api/auth/oauth/<provider>/start?intent=link (session + provider round trip).
 */
export default async function handler(req, res) {
  setNoStoreSecurityHeaders(res);
  try {
    const sql = getSql();
    const ctx = requireAuthenticatedContext(await resolveContext(req, sql));
    const action = String(req.query?.action ?? '');
    if (action === 'state' && req.method === 'GET') {
      const linked = await listSocialProviders(sql, ctx.user.id);
      return sendJson(res, 200, {
        emailVerified: ctx.user.emailVerified !== false,
        providers: PROVIDERS.map((provider) => ({
          provider,
          available: configured(provider),
          linked: linked.some((l) => l.provider === provider),
        })),
      });
    }
    if (action === 'unlink' && req.method === 'POST') {
      const provider = String(req.body?.provider ?? '');
      if (!PROVIDERS.includes(provider)) return sendJson(res, 400, { error: 'Unknown provider' });
      try {
        await unlinkExternalIdentity(sql, ctx.user.id, provider);
      } catch (error) {
        if (error?.code === 'LAST_SIGN_IN_METHOD') return sendJson(res, 409, { error: 'Keep at least one way to sign in', code: 'LAST_SIGN_IN_METHOD' });
        if (error?.code === 'NOT_LINKED') return sendJson(res, 404, { error: 'This provider is not linked', code: 'NOT_LINKED' });
        throw error;
      }
      return sendJson(res, 200, { unlinked: true });
    }
    res.setHeader('Allow', 'GET, POST');
    return sendJson(res, 405, { error: 'Method not allowed' });
  } catch (error) {
    return handleError(res, error);
  }
}
