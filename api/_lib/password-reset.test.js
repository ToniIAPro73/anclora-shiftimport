import { describe, expect, it, vi } from 'vitest';
import { redeemPasswordReset, requestPasswordReset, RESET_MIN_INTERVAL_SECONDS } from './password-reset.js';
import { buildPasswordResetEmail } from './email/password-reset.js';
import { hashToken } from './auth.js';

const env = { RESEND_API_KEY: 're_test', AUTH_EMAIL_FROM: 'Anclora <no-reply@example.test>', AUTH_APP_URL: 'https://shiftimport.example.test', NODE_ENV: 'test' };

/** Tagged-template fake that records statements and answers from a scripted handler. */
function fakeSql(answer) {
  const log = [];
  const run = (strings, values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    log.push({ text, values });
    return Promise.resolve(answer(text, values) ?? []);
  };
  const sql = (strings, ...values) => run(strings, values);
  sql.transaction = async (build) => Promise.all(build((strings, ...values) => run(strings, values)));
  sql.log = log;
  return sql;
}

const activeUser = (text) => (/FROM users WHERE lower\(email\)/.test(text) ? [{ id: 'u1', account_status: 'ACTIVE' }] : []);

describe('password reset request', () => {
  it('e-mails one fragment link, keeps only the newest token valid, and never exposes the token elsewhere', async () => {
    const sent = [];
    const sql = fakeSql(activeUser);
    const result = await requestPasswordReset(sql, { email: ' Person@Example.test ', locale: 'es' }, {
      environment: env, token: 'tok-abc', send: async ({ message }) => { sent.push(message); return { id: 'm1' }; },
    });
    expect(result.status).toBe('SENT');
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('person@example.test');
    expect(sent[0].text).toContain('https://shiftimport.example.test/reset-password#token=tok-abc');
    expect(sent[0].text).not.toContain('?token=');
    const invalidate = sql.log.findIndex((q) => /SET used_at = NOW\(\) WHERE user_id/.test(q.text));
    const insert = sql.log.findIndex((q) => /INSERT INTO password_reset_tokens/.test(q.text));
    expect(invalidate).toBeGreaterThanOrEqual(0);
    expect(insert).toBeGreaterThan(invalidate);
    // Only the hash is stored.
    expect(sql.log[insert].values).toContain(hashToken('tok-abc'));
    expect(JSON.stringify(sql.log)).not.toContain('"tok-abc"');
  });

  it('does not log the token, link or address even when delivery fails', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sql = fakeSql(activeUser);
    const result = await requestPasswordReset(sql, { email: 'person@example.test' }, {
      environment: env, token: 'tok-secret', send: async () => { throw new Error('boom tok-secret'); },
    });
    expect(result).toEqual({ status: 'DELIVERY_FAILED', code: 'EMAIL_SEND_FAILED' });
    expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('tok-secret');
    // The undelivered token is invalidated instead of lingering as a live credential.
    expect(sql.log.some((q) => /SET used_at = NOW\(\) WHERE token_hash/.test(q.text))).toBe(true);
    spy.mockRestore();
  });

  it('reports a missing mail configuration without leaking details', async () => {
    const sql = fakeSql(activeUser);
    const result = await requestPasswordReset(sql, { email: 'person@example.test' }, { environment: { NODE_ENV: 'test' } });
    expect(result.status).toBe('DELIVERY_FAILED');
  });

  it('ignores unknown, malformed, suspended and pending accounts without sending anything', async () => {
    const send = vi.fn();
    for (const answer of [
      () => [],
      (text) => (/FROM users/.test(text) ? [{ id: 'u1', account_status: 'SUSPENDED' }] : []),
      (text) => (/FROM users/.test(text) ? [{ id: 'u1', account_status: 'PENDING_INVITATION' }] : []),
    ]) {
      expect((await requestPasswordReset(fakeSql(answer), { email: 'person@example.test' }, { environment: env, send })).status).toBe('IGNORED');
    }
    expect((await requestPasswordReset(fakeSql(activeUser), { email: 'not-an-email' }, { environment: env, send })).status).toBe('IGNORED');
    expect(send).not.toHaveBeenCalled();
  });

  it('throttles repeated requests for the same account', async () => {
    const send = vi.fn();
    const sql = fakeSql((text) => (/FROM users/.test(text) ? [{ id: 'u1', account_status: 'ACTIVE' }] : /FROM password_reset_tokens/.test(text) ? [{ 1: 1 }] : []));
    const result = await requestPasswordReset(sql, { email: 'person@example.test' }, { environment: env, send });
    expect(result.status).toBe('THROTTLED');
    expect(RESET_MIN_INTERVAL_SECONDS).toBeGreaterThan(0);
    expect(send).not.toHaveBeenCalled();
    expect(sql.log.some((q) => /INSERT INTO password_reset_tokens/.test(q.text))).toBe(false);
  });
});

describe('password reset redemption', () => {
  it('consumes the token and changes the password in one statement, then revokes other tokens and sessions', async () => {
    const sql = fakeSql((text) => (/WITH consumed AS/.test(text) ? [{ user_id: 'u1' }] : []));
    const result = await redeemPasswordReset(sql, { token: 'tok', newPassword: 'a-long-password' });
    expect(result).toEqual({ redeemed: true, userId: 'u1' });
    expect(sql.log[0].text).toMatch(/used_at IS NULL AND expires_at > NOW\(\)/);
    expect(sql.log.some((q) => /UPDATE password_reset_tokens SET used_at = NOW\(\) WHERE user_id/.test(q.text))).toBe(true);
    expect(sql.log.some((q) => /DELETE FROM sessions WHERE user_id/.test(q.text))).toBe(true);
  });

  it('rejects used, expired, unknown or ineligible tokens and leaves sessions alone', async () => {
    const sql = fakeSql(() => []);
    expect(await redeemPasswordReset(sql, { token: 'tok', newPassword: 'a-long-password' })).toEqual({ redeemed: false });
    expect(sql.log.some((q) => /DELETE FROM sessions/.test(q.text))).toBe(false);
  });
});

describe('password reset e-mail', () => {
  it('uses a fragment link, both languages, and expiry copy', () => {
    for (const locale of ['es', 'en']) {
      const message = buildPasswordResetEmail({ appUrl: 'https://x.test', token: 'a/b+c', locale });
      expect(message.text).toContain('https://x.test/reset-password#token=a%2Fb%2Bc');
      expect(message.html).toContain('#token=a%2Fb%2Bc');
      expect(message.text).toContain('30');
      expect(message.text).not.toMatch(/EMPLOYEE|ADMIN|OWNER|PLANNER/);
    }
    expect(buildPasswordResetEmail({ appUrl: 'https://x.test', token: 't', locale: 'en' }).subject).toMatch(/Reset/);
  });
});
