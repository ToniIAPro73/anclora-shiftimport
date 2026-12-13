import { describe, expect, it, vi } from 'vitest';

vi.mock('../_lib/auth.js', () => ({
  clearSessionCookieHeader: () => 'anclora_session=; Max-Age=0',
  destroySession: vi.fn(async () => undefined),
  getSql: () => ({}),
  parseSessionToken: () => 'tok',
}));
vi.mock('../_lib/identity/oidc.js', () => ({ buildEndSessionUrl: vi.fn(async () => 'https://identity.example.test/session/end?client_id=anclora-shiftimport') }));

const { default: handler } = await import('./logout.js');

function run(headers, env = {}) {
  Object.assign(process.env, {
    ANCLORA_IDENTITY_MODE: 'on', ANCLORA_IDENTITY_ISSUER_URL: 'https://identity.example.test',
    ANCLORA_IDENTITY_CLIENT_SECRET: 's'.repeat(32), ANCLORA_IDENTITY_REDIRECT_URI: 'https://app.example.test/cb',
    ANCLORA_IDENTITY_POST_LOGOUT_REDIRECT_URI: 'https://app.example.test/login', ...env,
  });
  const res = { headers: {}, statusCode: 0, body: '' };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.send = (body) => { res.body = body; };
  return handler({ method: 'POST', headers }, res).then(() => ({ ...res, json: JSON.parse(res.body) }));
}

describe('logout', () => {
  it('ends only the local session for password and social sessions', async () => {
    const res = await run({ cookie: 'anclora_session=tok' });
    expect(res.json).toEqual({ ok: true });
  });

  it('also returns the central end-session URL for sessions opened through Identity', async () => {
    const res = await run({ cookie: 'anclora_session=tok; anclora_shiftimport_identity_sso=1' });
    expect(res.json.idpLogoutUrl).toContain('identity.example.test/session/end');
    expect(String(res.headers['set-cookie'])).toMatch(/anclora_shiftimport_identity_sso=;/);
  });

  it('still signs out locally when the integration was switched off meanwhile', async () => {
    const res = await run({ cookie: 'anclora_session=tok; anclora_shiftimport_identity_sso=1' }, { ANCLORA_IDENTITY_MODE: 'off' });
    expect(res.statusCode).toBe(200);
    expect(res.json).toEqual({ ok: true });
  });
});
