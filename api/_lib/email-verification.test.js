import { describe, expect, it, vi } from 'vitest';
import { issueEmailVerification, redeemEmailVerification } from './email-verification.js';
import { buildEmailVerificationEmail } from './email/verify-email.js';
import { hashToken } from './auth.js';

const env = { RESEND_API_KEY: 're_test', AUTH_EMAIL_FROM: 'Anclora <no-reply@example.test>', AUTH_APP_URL: 'https://shiftimport.example.test', NODE_ENV: 'test' };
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
const pending = (t) => (/FROM users WHERE id/.test(t) ? [{ email: 'person@example.test', email_unverified: true }] : []);

describe('email verification issue', () => {
  it('e-mails a single fragment link and stores only its hash', async () => {
    const sent = [];
    const sql = fakeSql(pending);
    const result = await issueEmailVerification(sql, { id: 'u1' }, { locale: 'en' }, { environment: env, token: 'tok-1', send: async ({ message }) => { sent.push(message); } });
    expect(result.status).toBe('SENT');
    expect(sent[0].to).toBe('person@example.test');
    expect(sent[0].text).toContain('https://shiftimport.example.test/verify-email#token=tok-1');
    const insert = sql.log.find((q) => /INSERT INTO email_verification_tokens/.test(q.text));
    expect(insert.values).toContain(hashToken('tok-1'));
    expect(JSON.stringify(sql.log)).not.toContain('"tok-1"');
  });

  it('does nothing for accounts with no verification pending (legacy and social accounts)', async () => {
    const send = vi.fn();
    const sql = fakeSql((t) => (/FROM users WHERE id/.test(t) ? [{ email: 'p@x.test', email_unverified: false }] : []));
    expect((await issueEmailVerification(sql, { id: 'u1' }, {}, { environment: env, send })).status).toBe('NOT_PENDING');
    expect(send).not.toHaveBeenCalled();
  });

  it('throttles repeated sends and invalidates an undelivered token', async () => {
    const send = vi.fn();
    const throttled = fakeSql((t) => (/FROM users WHERE id/.test(t) ? pending(t) : /FROM email_verification_tokens/.test(t) ? [{ 1: 1 }] : []));
    expect((await issueEmailVerification(throttled, { id: 'u1' }, {}, { environment: env, send })).status).toBe('THROTTLED');
    expect(send).not.toHaveBeenCalled();
    const failing = fakeSql(pending);
    const result = await issueEmailVerification(failing, { id: 'u1' }, {}, { environment: env, token: 'tok-2', send: async () => { throw new Error('x tok-2'); } });
    expect(result).toEqual({ status: 'DELIVERY_FAILED', code: 'EMAIL_SEND_FAILED' });
    expect(failing.log.some((q) => /SET used_at = NOW\(\) WHERE token_hash/.test(q.text))).toBe(true);
  });
});

describe('email verification redeem', () => {
  it('consumes the token and clears the pending flag in one statement', async () => {
    const sql = fakeSql((t) => (/WITH consumed AS/.test(t) ? [{ user_id: 'u1' }] : []));
    expect(await redeemEmailVerification(sql, { token: 'tok' })).toEqual({ verified: true, userId: 'u1' });
    expect(sql.log[0].text).toMatch(/used_at IS NULL AND expires_at > NOW\(\)/);
    expect(sql.log[0].text).toMatch(/email_unverified = FALSE/);
  });
  it('rejects used, expired and unknown tokens', async () => {
    expect(await redeemEmailVerification(fakeSql(() => []), { token: 'tok' })).toEqual({ verified: false });
  });
});

describe('verification e-mail', () => {
  it('uses a fragment link in both languages', () => {
    for (const locale of ['es', 'en']) {
      const m = buildEmailVerificationEmail({ appUrl: 'https://x.test', token: 'a/b', locale });
      expect(m.text).toContain('https://x.test/verify-email#token=a%2Fb');
      expect(m.html).toContain('#token=a%2Fb');
    }
  });
});
