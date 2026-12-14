import { createSession, getSql, parseSessionToken, resolveContext, sessionCookieHeader } from '../auth.js';
import { getClientIp, recordKeyAttempt } from '../rate-limit.js';
import { describeErrorForLog, sendJson, setNoStoreSecurityHeaders } from '../http.js';
import { isEmailEnabled, isIdentityOffered, readIdentityConfig } from './config.js';
import { decideIdentitySignIn } from './policy.js';
import * as store from './store.js';
import * as oidcClient from './oidc.js';
import {
  clearIdentitySessionMarkerCookie, clearIdentityTransactionCookie, createIdentityTransaction,
  identitySessionMarkerCookie, identityTransactionCookie, parseIdentityTransaction,
} from './transaction.js';

const RATE_WINDOW_MINUTES = 5;
const RATE_MAX_ATTEMPTS = 20;

function redirect(res, location, cookies = []) {
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  res.writeHead(302, { Location: location });
  res.end();
}

/** State-changing calls must come from this site (browsers always send Origin on fetch POST). */
export function isSameOriginRequest(req) {
  const origin = req.headers?.origin;
  const host = req.headers?.['x-forwarded-host'] ?? req.headers?.host;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * All Identity routes behind one handler (`/api/auth/identity/<action>`), with its collaborators
 * injectable so every branch is unit-tested without a network or a database.
 */
export function createIdentityRoutes(overrides = {}) {
  const deps = {
    getSql, readConfig: () => readIdentityConfig(), resolveContext, createSession, store, oidc: oidcClient,
    rateLimit: recordKeyAttempt, now: () => Date.now(), ...overrides,
  };

  async function limited(req, res, sql, scope) {
    const allowed = await deps.rateLimit(sql, `identity-${scope}:${getClientIp(req)}`, {
      windowMinutes: RATE_WINDOW_MINUTES, maxAttempts: RATE_MAX_ATTEMPTS,
    });
    if (!allowed) res.status(429).end();
    return !allowed;
  }

  const routes = {
    // Public: tells the login screen whether to offer the button. Never leaks configuration.
    async status(req, res, config) {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      const channel = new URL(req.url, 'http://internal').searchParams.get('channel');
      return sendJson(res, 200, { enabled: isIdentityOffered(config, channel) });
    },

    async start(req, res, config) {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      const sql = deps.getSql();
      if (await limited(req, res, sql, 'start')) return undefined;
      const transaction = createIdentityTransaction('login');
      const url = await deps.oidc.buildAuthorizationUrl(config, transaction, { forceLogin: false });
      return redirect(res, url.toString(), [identityTransactionCookie(req, transaction, deps.now())]);
    },

    // Authenticated + same-origin: the signed-in owner asks to link and must re-authenticate in Identity.
    async 'link-start'(req, res, config) {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'Cross-site request refused', code: 'CROSS_SITE' });
      const sql = deps.getSql();
      const ctx = await deps.resolveContext(req, sql);
      if (!ctx) return sendJson(res, 401, { error: 'Authentication required' });
      if (!isEmailEnabled(config, ctx.user.email)) return sendJson(res, 403, { error: 'Not enabled for this account', code: 'NOT_ENABLED' });
      if (await limited(req, res, sql, 'link-start')) return undefined;
      const transaction = createIdentityTransaction('link');
      const url = await deps.oidc.buildAuthorizationUrl(config, transaction, { forceLogin: true });
      res.setHeader('Set-Cookie', identityTransactionCookie(req, transaction, deps.now()));
      return sendJson(res, 200, { url: url.toString() });
    },

    async 'link-state'(req, res, config) {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      const sql = deps.getSql();
      const ctx = await deps.resolveContext(req, sql);
      if (!ctx) return sendJson(res, 401, { error: 'Authentication required' });
      const link = await deps.store.findLinkForUser(sql, config.issuer, ctx.user.id);
      const available = Boolean(link) || isEmailEnabled(config, ctx.user.email);
      return sendJson(res, 200, {
        available,
        linked: Boolean(link),
        identityEmail: link?.email ?? null,
        // Where a user without an Identity account can create one (verified e-mail registration; grants no ShiftImport access).
        registerUrl: `${config.issuer}/register/${config.clientId}`,
        canUnlink: Boolean(link) && await deps.store.hasAlternativeSignIn(sql, ctx.user.id),
      });
    },

    async unlink(req, res, config) {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'Cross-site request refused', code: 'CROSS_SITE' });
      const sql = deps.getSql();
      const ctx = await deps.resolveContext(req, sql);
      if (!ctx) return sendJson(res, 401, { error: 'Authentication required' });
      // Never leave the account without a way in.
      if (!(await deps.store.hasAlternativeSignIn(sql, ctx.user.id))) {
        return sendJson(res, 409, { error: 'Add a password or another sign-in method before unlinking', code: 'LAST_SIGN_IN_METHOD' });
      }
      const removed = await deps.store.deleteLinkForUser(sql, config.issuer, ctx.user.id);
      return sendJson(res, 200, { unlinked: removed });
    },

    async callback(req, res, config) {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      const sql = deps.getSql();
      const clearTx = clearIdentityTransactionCookie(req);
      const transaction = parseIdentityTransaction(req, deps.now());
      const landing = (code) => (transaction?.intent === 'link' ? `/app?identity=${code}` : `/login?identity=${code}`);
      const fail = (code) => redirect(res, landing(code), [clearTx]);

      if (await limited(req, res, sql, 'callback')) return undefined;
      const query = new URL(req.url, 'http://internal').searchParams;
      if (query.get('error')) return fail('cancelled');
      if (!transaction || !query.get('code') || !query.get('state')) return fail('invalid_state');

      let claims;
      try {
        const callbackUrl = new URL(config.redirectUri);
        query.forEach((value, key) => callbackUrl.searchParams.set(key, value));
        claims = await deps.oidc.exchangeCallback(config, callbackUrl, transaction);
      } catch (error) {
        console.error('[identity] code exchange failed', JSON.stringify(describeErrorForLog(error)));
        return fail('invalid_state');
      }

      try {
        const email = String(claims.email ?? '').trim().toLowerCase();
        const subject = claims.sub;
        const link = await deps.store.findLinkBySubject(sql, config.issuer, subject);
        const sessionCtx = transaction.intent === 'link' ? await deps.resolveContext(req, sql) : null;
        const localUser = !link && email ? await deps.store.findLocalUserByEmail(sql, email) : null;
        const decision = decideIdentitySignIn({
          config, claims: { sub: subject, email, email_verified: claims.email_verified }, intent: transaction.intent,
          linkedUserId: link?.user_id ?? null, sessionUserId: sessionCtx?.user?.id ?? null, localUserByEmail: localUser,
        });
        if (decision.action === 'deny') return fail(decision.reason);

        if (decision.action === 'link') {
          await deps.store.insertLink(sql, { userId: decision.userId, issuer: config.issuer, subject, email });
          return redirect(res, '/app?identity=linked', [clearTx]);
        }

        let user;
        if (decision.action === 'login') {
          if (link.account_status !== 'ACTIVE') return fail('account_unavailable');
          user = { id: decision.userId };
        } else {
          user = await deps.store.createPasswordlessUser(sql, { email, displayName: String(claims.name ?? '').trim() || email });
          await deps.store.insertLink(sql, { userId: user.id, issuer: config.issuer, subject, email });
        }
        const { token, expiresAt } = await deps.createSession(sql, user.id);
        return redirect(res, '/app', [sessionCookieHeader(req, token, expiresAt), identitySessionMarkerCookie(req), clearTx]);
      } catch (error) {
        console.error('[identity] callback failed', JSON.stringify(describeErrorForLog(error)));
        return fail(transaction.intent === 'link' ? 'link_failed' : 'error');
      }
    },
  };

  return async function handler(req, res) {
    setNoStoreSecurityHeaders(res);
    let action = req.query?.action;
    if (!action) action = new URL(req.url, 'http://internal').pathname.split('/').filter(Boolean).pop();
    const route = Object.prototype.hasOwnProperty.call(routes, action) ? routes[action] : null;
    let config = null;
    try {
      config = deps.readConfig();
    } catch {
      config = null;
    }
    // Off, unknown route or incomplete configuration: the integration simply does not exist.
    if (!route || (!config && action !== 'status')) return res.status(404).end();
    try {
      return await route(req, res, config);
    } catch (error) {
      console.error('[identity] route failed', JSON.stringify(describeErrorForLog(error)));
      return sendJson(res, 500, { error: 'Unexpected API error' });
    }
  };
}

function methodNotAllowed(res, allow) {
  res.setHeader('Allow', allow);
  return sendJson(res, 405, { error: 'Method not allowed' });
}

export { parseSessionToken };
