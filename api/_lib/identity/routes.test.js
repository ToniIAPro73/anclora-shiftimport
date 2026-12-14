import { describe, expect, it, vi } from 'vitest';
import { readIdentityConfig } from './config.js';
import { createIdentityRoutes, isSameOriginRequest } from './routes.js';
import { createIdentityTransaction, identityTransactionCookie } from './transaction.js';

const baseEnv = {
  ANCLORA_IDENTITY_MODE: 'on',
  ANCLORA_IDENTITY_ISSUER_URL: 'https://identity.example.test',
  ANCLORA_IDENTITY_CLIENT_SECRET: 's'.repeat(32),
  ANCLORA_IDENTITY_REDIRECT_URI: 'https://app.example.test/api/auth/identity/callback',
  ANCLORA_IDENTITY_POST_LOGOUT_REDIRECT_URI: 'https://app.example.test/login',
};

function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: undefined, ended: false };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.send = (body) => { res.body = body; res.ended = true; };
  res.writeHead = (code, headers) => { res.statusCode = code; Object.assign(res.headers, Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))); };
  res.end = () => { res.ended = true; };
  return res;
}
const json = (res) => JSON.parse(res.body);

function build({ env = baseEnv, store = {}, oidc = {}, ctx = null, extra = {} } = {}) {
  const createSession = vi.fn(async () => ({ token: 'tok', expiresAt: new Date(Date.now() + 1000) }));
  const deps = {
    getSql: () => ({}),
    readConfig: () => readIdentityConfig(env),
    resolveContext: async () => ctx,
    createSession,
    rateLimit: async () => true,
    store: {
      findLinkBySubject: async () => null, findLinkForUser: async () => null, findLocalUserByEmail: async () => null,
      insertLink: vi.fn(async () => undefined), createPasswordlessUser: vi.fn(async () => ({ id: 'new-user' })),
      hasAlternativeSignIn: async () => true, deleteLinkForUser: vi.fn(async () => true), ...store,
    },
    oidc: {
      buildAuthorizationUrl: vi.fn(async () => new URL('https://identity.example.test/auth?x=1')),
      exchangeCallback: vi.fn(async () => ({ sub: 'sub-1', email: 'user@example.test', email_verified: true, name: 'User' })),
      ...oidc,
    },
    ...extra,
  };
  return { handler: createIdentityRoutes(deps), deps, createSession };
}

const secureHeaders = { 'x-forwarded-proto': 'https', host: 'app.example.test' };
const cookieFor = (intent) => identityTransactionCookie({ headers: secureHeaders }, { ...createIdentityTransaction(intent), state: 'st', nonce: 'no', codeVerifier: 'cv' }).split(';')[0];
const callbackReq = (intent, over = {}) => ({
  method: 'GET', url: '/api/auth/identity/callback?code=c&state=st', query: { action: 'callback' },
  headers: { ...secureHeaders, cookie: cookieFor(intent), ...over },
});
const location = (res) => res.headers.location;

describe('integration switch', () => {
  it('does not exist while off: every action but status answers 404, status says disabled', async () => {
    const { handler } = build({ env: { ...baseEnv, ANCLORA_IDENTITY_MODE: 'off' } });
    for (const action of ['start', 'callback', 'link-start', 'link-state', 'unlink']) {
      const res = fakeRes();
      await handler({ method: 'GET', url: `/x/${action}`, query: { action }, headers: {} }, res);
      expect(res.statusCode).toBe(404);
    }
    const status = fakeRes();
    await handler({ method: 'GET', url: '/api/auth/identity/status', query: { action: 'status' }, headers: {} }, status);
    expect(json(status)).toEqual({ enabled: false });
  });

  it('fails closed on an incomplete configuration and ignores unknown actions', async () => {
    const incomplete = build({ env: { ...baseEnv, ANCLORA_IDENTITY_CLIENT_SECRET: '' } });
    const res = fakeRes();
    await incomplete.handler({ method: 'GET', url: '/x', query: { action: 'start' }, headers: {} }, res);
    expect(res.statusCode).toBe(404);
    const unknown = fakeRes();
    await build().handler({ method: 'GET', url: '/x', query: { action: '__proto__' }, headers: {} }, unknown);
    expect(unknown.statusCode).toBe(404);
  });

  it('offers the QA channel only on request in qa mode', async () => {
    const { handler } = build({ env: { ...baseEnv, ANCLORA_IDENTITY_MODE: 'qa', ANCLORA_IDENTITY_QA_ALLOWLIST: 'qa@example.test' } });
    const plain = fakeRes();
    await handler({ method: 'GET', url: '/api/auth/identity/status', query: { action: 'status' }, headers: {} }, plain);
    const qa = fakeRes();
    await handler({ method: 'GET', url: '/api/auth/identity/status?channel=qa', query: { action: 'status' }, headers: {} }, qa);
    expect([json(plain).enabled, json(qa).enabled]).toEqual([false, true]);
  });
});

describe('start and link-start', () => {
  it('start redirects to Identity with a state cookie scoped to the Identity routes', async () => {
    const { handler, deps } = build();
    const res = fakeRes();
    await handler({ method: 'GET', url: '/x', query: { action: 'start' }, headers: secureHeaders }, res);
    expect(res.statusCode).toBe(302);
    expect(location(res)).toContain('identity.example.test');
    expect(String(res.headers['set-cookie'])).toMatch(/Path=\/api\/auth\/identity; HttpOnly/);
    expect(deps.oidc.buildAuthorizationUrl.mock.calls[0][2]).toEqual({ forceLogin: false });
  });

  it('link-start requires same-origin, a session and an enabled e-mail, then forces a fresh login', async () => {
    const ctx = { user: { id: 'u1', email: 'owner@example.test' } };
    const crossSite = fakeRes();
    await build({ ctx }).handler({ method: 'POST', url: '/x', query: { action: 'link-start' }, headers: { ...secureHeaders, origin: 'https://evil.example' } }, crossSite);
    expect(crossSite.statusCode).toBe(403);

    const anonymous = fakeRes();
    await build().handler({ method: 'POST', url: '/x', query: { action: 'link-start' }, headers: { ...secureHeaders, origin: 'https://app.example.test' } }, anonymous);
    expect(anonymous.statusCode).toBe(401);

    const qa = build({ ctx, env: { ...baseEnv, ANCLORA_IDENTITY_MODE: 'qa', ANCLORA_IDENTITY_QA_ALLOWLIST: 'someone.else@example.test' } });
    const denied = fakeRes();
    await qa.handler({ method: 'POST', url: '/x', query: { action: 'link-start' }, headers: { ...secureHeaders, origin: 'https://app.example.test' } }, denied);
    expect(denied.statusCode).toBe(403);

    const ok = build({ ctx });
    const res = fakeRes();
    await ok.handler({ method: 'POST', url: '/x', query: { action: 'link-start' }, headers: { ...secureHeaders, origin: 'https://app.example.test' } }, res);
    expect(res.statusCode).toBe(200);
    expect(json(res).url).toContain('identity.example.test');
    expect(ok.deps.oidc.buildAuthorizationUrl.mock.calls[0][2]).toEqual({ forceLogin: true });
  });

  it('isSameOriginRequest compares Origin with the forwarded host', () => {
    expect(isSameOriginRequest({ headers: { origin: 'https://app.example.test', host: 'app.example.test' } })).toBe(true);
    expect(isSameOriginRequest({ headers: { host: 'app.example.test' } })).toBe(false);
    expect(isSameOriginRequest({ headers: { origin: 'null', host: 'app.example.test' } })).toBe(false);
  });
});

describe('callback', () => {
  it('rejects a missing, expired or mismatched transaction without exchanging the code', async () => {
    const { handler, deps } = build();
    const res = fakeRes();
    await handler({ method: 'GET', url: '/x?code=c&state=st', query: { action: 'callback' }, headers: secureHeaders }, res);
    expect(location(res)).toBe('/login?identity=invalid_state');
    expect(deps.oidc.exchangeCallback).not.toHaveBeenCalled();
  });

  it('treats an exchange failure (bad nonce, replayed code, bad signature) as an invalid state', async () => {
    const { handler, createSession } = build({ oidc: { exchangeCallback: async () => { throw new Error('nonce mismatch'); } } });
    const res = fakeRes();
    await handler(callbackReq('login'), res);
    expect(location(res)).toBe('/login?identity=invalid_state');
    expect(createSession).not.toHaveBeenCalled();
  });

  it('opens a session through an existing link and marks it as an Identity session', async () => {
    const { handler, createSession } = build({ store: { findLinkBySubject: async () => ({ user_id: 'u1', account_status: 'ACTIVE' }) } });
    const res = fakeRes();
    await handler(callbackReq('login'), res);
    expect(location(res)).toBe('/app');
    expect(createSession).toHaveBeenCalledWith(expect.anything(), 'u1');
    expect(res.headers['set-cookie'].join('\n')).toMatch(/anclora_session=/);
    expect(res.headers['set-cookie'].join('\n')).toMatch(/anclora_shiftimport_identity_sso=1/);
  });

  it('refuses suspended or pending accounts', async () => {
    const { handler, createSession } = build({ store: { findLinkBySubject: async () => ({ user_id: 'u1', account_status: 'SUSPENDED' }) } });
    const res = fakeRes();
    await handler(callbackReq('login'), res);
    expect(location(res)).toBe('/login?identity=account_unavailable');
    expect(createSession).not.toHaveBeenCalled();
  });

  it('never claims an existing account by verified e-mail match', async () => {
    const { handler, createSession, deps } = build({ store: { findLocalUserByEmail: async () => ({ id: 'someone' }) } });
    const res = fakeRes();
    await handler(callbackReq('login'), res);
    expect(location(res)).toBe('/login?identity=not_linked');
    expect(createSession).not.toHaveBeenCalled();
    expect(deps.store.insertLink).not.toHaveBeenCalled();
  });

  it('answers no_local_account without JIT and creates a membership-less user with JIT', async () => {
    const without = build();
    const denied = fakeRes();
    await without.handler(callbackReq('login'), denied);
    expect(location(denied)).toBe('/login?identity=no_local_account');

    const jit = build({ env: { ...baseEnv, ANCLORA_IDENTITY_JIT_USERS: 'true' } });
    const res = fakeRes();
    await jit.handler(callbackReq('login'), res);
    expect(jit.deps.store.createPasswordlessUser).toHaveBeenCalledWith(expect.anything(), { email: 'user@example.test', displayName: 'User' });
    expect(jit.deps.store.insertLink).toHaveBeenCalled();
    expect(location(res)).toBe('/app');
  });

  it('refuses an unverified e-mail and a disabled account in qa mode', async () => {
    const unverified = build({ oidc: { exchangeCallback: async () => ({ sub: 's', email: 'user@example.test', email_verified: false }) } });
    const res = fakeRes();
    await unverified.handler(callbackReq('login'), res);
    expect(location(res)).toBe('/login?identity=email_unverified');

    const qa = build({ env: { ...baseEnv, ANCLORA_IDENTITY_MODE: 'qa', ANCLORA_IDENTITY_QA_ALLOWLIST: 'qa@example.test' } });
    const res2 = fakeRes();
    await qa.handler(callbackReq('login'), res2);
    expect(location(res2)).toBe('/login?identity=not_enabled');
  });

  it('links for the signed-in owner and sends link failures back inside the app', async () => {
    const ok = build({ ctx: { user: { id: 'u1', email: 'owner@example.test' } } });
    const res = fakeRes();
    await ok.handler(callbackReq('link'), res);
    expect(ok.deps.store.insertLink).toHaveBeenCalledWith(expect.anything(), { userId: 'u1', issuer: 'https://identity.example.test', subject: 'sub-1', email: 'user@example.test' });
    expect(location(res)).toBe('/app?identity=linked');

    const noSession = build();
    const res2 = fakeRes();
    await noSession.handler(callbackReq('link'), res2);
    expect(location(res2)).toBe('/app?identity=session_required');

    const stolen = build({ ctx: { user: { id: 'u1', email: 'owner@example.test' } }, store: { findLinkBySubject: async () => ({ user_id: 'u2', account_status: 'ACTIVE' }) } });
    const res3 = fakeRes();
    await stolen.handler(callbackReq('link'), res3);
    expect(location(res3)).toBe('/app?identity=already_linked');
    expect(stolen.deps.store.insertLink).not.toHaveBeenCalled();
  });

  it('clears the one-time transaction cookie on every outcome (no replay)', async () => {
    const { handler } = build();
    const res = fakeRes();
    await handler(callbackReq('login'), res);
    expect(String(res.headers['set-cookie'])).toMatch(/anclora_shiftimport_identity_tx=;/);
  });
});

describe('unlink and link-state', () => {
  const ctx = { user: { id: 'u1', email: 'owner@example.test' } };
  const post = { method: 'POST', url: '/x', query: { action: 'unlink' }, headers: { ...secureHeaders, origin: 'https://app.example.test' } };

  it('never leaves the account without a way to sign in', async () => {
    const blocked = build({ ctx, store: { hasAlternativeSignIn: async () => false } });
    const res = fakeRes();
    await blocked.handler(post, res);
    expect(res.statusCode).toBe(409);
    expect(json(res).code).toBe('LAST_SIGN_IN_METHOD');
    expect(blocked.deps.store.deleteLinkForUser).not.toHaveBeenCalled();
  });

  it('unlinks when another method exists and reports the link state', async () => {
    const ok = build({ ctx });
    const res = fakeRes();
    await ok.handler(post, res);
    expect(json(res)).toEqual({ unlinked: true });

    const state = build({ ctx, store: { findLinkForUser: async () => ({ email: 'user@example.test' }) } });
    const res2 = fakeRes();
    await state.handler({ method: 'GET', url: '/x', query: { action: 'link-state' }, headers: secureHeaders }, res2);
    expect(json(res2)).toEqual({ available: true, linked: true, identityEmail: 'user@example.test', registerUrl: expect.stringMatching(/\/register\/anclora-shiftimport$/), canUnlink: true });
  });
});
