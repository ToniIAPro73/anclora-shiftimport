import { describe, expect, it } from 'vitest';
import { linkExternalIdentityToUser, loginWithExternalIdentity, unlinkExternalIdentity } from './identity.js';

function fakeSql(answer) {
  const log = [];
  const sql = (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    log.push({ text, values });
    return Promise.resolve(answer(text, values) ?? []);
  };
  sql.log = log;
  return sql;
}
const google = { provider: 'google', providerAccountId: 'g-1', email: 'Person@Example.test', displayName: 'Person' };
const inserted = (sql) => sql.log.filter((q) => /INSERT INTO (oauth_identities|users)/.test(q.text));

describe('social sign-in never links by e-mail', () => {
  it('signs in an identity that is already linked', async () => {
    const sql = fakeSql((t) => (/FROM oauth_identities oi/.test(t) ? [{ id: 'u1', email: 'p@x.test', account_status: 'ACTIVE' }] : []));
    expect((await loginWithExternalIdentity(sql, google)).id).toBe('u1');
    expect(inserted(sql)).toHaveLength(0);
  });

  it('refuses to attach to an existing local account with the same verified e-mail', async () => {
    const sql = fakeSql((t) => (/FROM users WHERE lower\(email\)/.test(t) ? [{ id: 'u9', email: 'person@example.test', account_status: 'ACTIVE' }] : []));
    await expect(loginWithExternalIdentity(sql, google)).rejects.toMatchObject({ code: 'ACCOUNT_EXISTS_NOT_LINKED' });
    expect(inserted(sql)).toHaveLength(0);
  });

  it('keeps suspended accounts out with the existing error', async () => {
    const sql = fakeSql((t) => (/FROM users WHERE lower\(email\)/.test(t) ? [{ id: 'u9', account_status: 'SUSPENDED' }] : []));
    await expect(loginWithExternalIdentity(sql, google)).rejects.toMatchObject({ code: 'ACCOUNT_NOT_ACTIVE' });
  });

  it('still registers a brand-new passwordless user when no local account uses that e-mail', async () => {
    const sql = fakeSql((t) => (/INSERT INTO users/.test(t) ? [{ id: 'new', email: 'person@example.test', display_name: 'Person' }] : []));
    expect((await loginWithExternalIdentity(sql, google)).id).toBe('new');
    expect(inserted(sql).map((q) => q.text.match(/INSERT INTO (\w+)/)[1])).toEqual(['users', 'oauth_identities']);
  });
});

describe('explicit social link', () => {
  it('links a free provider account to the signed-in user', async () => {
    const sql = fakeSql(() => []);
    await linkExternalIdentityToUser(sql, 'u1', google);
    expect(inserted(sql)).toHaveLength(1);
  });

  it('refuses a provider account that belongs to another user', async () => {
    const sql = fakeSql((t) => (/WHERE provider = \? AND provider_account_id/.test(t) ? [{ user_id: 'someone-else' }] : []));
    await expect(linkExternalIdentityToUser(sql, 'u1', google)).rejects.toMatchObject({ code: 'IDENTITY_LINKED_TO_ANOTHER_ACCOUNT' });
    expect(inserted(sql)).toHaveLength(0);
  });

  it('is idempotent-safe when it is already linked to this same user', async () => {
    const sql = fakeSql((t) => (/WHERE provider = \? AND provider_account_id/.test(t) ? [{ user_id: 'u1' }] : []));
    await expect(linkExternalIdentityToUser(sql, 'u1', google)).rejects.toMatchObject({ code: 'IDENTITY_ALREADY_LINKED_TO_YOU' });
  });

  it('allows one provider account per provider per user', async () => {
    const sql = fakeSql((t) => (/WHERE user_id = \? AND provider = \?/.test(t) ? [{ 1: 1 }] : []));
    await expect(linkExternalIdentityToUser(sql, 'u1', google)).rejects.toMatchObject({ code: 'PROVIDER_ALREADY_LINKED' });
  });
});

describe('last sign-in method protection', () => {
  const state = (row) => fakeSql((t) => (/SELECT \(u\.password_hash/.test(t) ? [row] : []));
  it('allows unlinking while a password remains', async () => {
    const sql = state({ has_password: true, other_social: 0, linked: 1 });
    await unlinkExternalIdentity(sql, 'u1', 'google');
    expect(sql.log.some((q) => /DELETE FROM oauth_identities/.test(q.text))).toBe(true);
  });
  it('allows unlinking while another provider remains', async () => {
    const sql = state({ has_password: false, other_social: 1, linked: 1 });
    await unlinkExternalIdentity(sql, 'u1', 'google');
    expect(sql.log.some((q) => /DELETE FROM oauth_identities/.test(q.text))).toBe(true);
  });
  it('refuses to remove the only way to sign in', async () => {
    const sql = state({ has_password: false, other_social: 0, linked: 1 });
    await expect(unlinkExternalIdentity(sql, 'u1', 'google')).rejects.toMatchObject({ code: 'LAST_SIGN_IN_METHOD' });
    expect(sql.log.some((q) => /DELETE FROM/.test(q.text))).toBe(false);
  });
  it('reports a provider that is not linked', async () => {
    await expect(unlinkExternalIdentity(state({ has_password: true, other_social: 0, linked: 0 }), 'u1', 'github')).rejects.toMatchObject({ code: 'NOT_LINKED' });
  });
});
