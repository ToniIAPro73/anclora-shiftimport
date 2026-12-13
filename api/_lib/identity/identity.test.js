import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEmailEnabled, isIdentityOffered, readIdentityConfig, readIdentityMode } from './config.js';
import { decideIdentitySignIn } from './policy.js';
import { createIdentityTransaction, identityTransactionCookie, parseIdentityTransaction } from './transaction.js';

const env = {
  ANCLORA_IDENTITY_MODE: 'qa',
  ANCLORA_IDENTITY_ISSUER_URL: 'https://identity.example.test/',
  ANCLORA_IDENTITY_CLIENT_SECRET: 's'.repeat(32),
  ANCLORA_IDENTITY_REDIRECT_URI: 'https://app.example.test/api/auth/identity/callback',
  ANCLORA_IDENTITY_POST_LOGOUT_REDIRECT_URI: 'https://app.example.test/login',
  ANCLORA_IDENTITY_QA_ALLOWLIST: 'QA@Example.test, other@example.test',
};
const claims = (over = {}) => ({ sub: 'sub-1', email: 'qa@example.test', email_verified: true, ...over });

describe('identity switches', () => {
  it('is off by default and for unknown modes', () => {
    expect(readIdentityMode({})).toBe('off');
    expect(readIdentityMode({ ANCLORA_IDENTITY_MODE: 'yes' })).toBe('off');
    expect(readIdentityConfig({})).toBeNull();
    expect(readIdentityConfig({ ...env, ANCLORA_IDENTITY_MODE: 'off' })).toBeNull();
  });

  it('fails closed when the configuration is incomplete', () => {
    expect(readIdentityConfig({ ...env, ANCLORA_IDENTITY_CLIENT_SECRET: '' })).toBeNull();
    expect(readIdentityConfig({ ...env, ANCLORA_IDENTITY_POST_LOGOUT_REDIRECT_URI: '' })).toBeNull();
  });

  it('normalises the issuer and the QA allowlist', () => {
    const config = readIdentityConfig(env);
    expect(config.issuer).toBe('https://identity.example.test');
    expect(config.clientId).toBe('anclora-shiftimport');
    expect(isEmailEnabled(config, 'qa@example.test')).toBe(true);
    expect(isEmailEnabled(config, ' OTHER@example.test ')).toBe(true);
    expect(isEmailEnabled(config, 'real.user@example.test')).toBe(false);
    expect(isEmailEnabled(readIdentityConfig({ ...env, ANCLORA_IDENTITY_MODE: 'on' }), 'real.user@example.test')).toBe(true);
  });

  it('offers the button to everyone only in `on` mode, and to the QA channel in `qa` mode', () => {
    const qa = readIdentityConfig(env);
    expect(isIdentityOffered(qa, null)).toBe(false);
    expect(isIdentityOffered(qa, 'qa')).toBe(true);
    expect(isIdentityOffered(readIdentityConfig({ ...env, ANCLORA_IDENTITY_MODE: 'on' }), null)).toBe(true);
    expect(isIdentityOffered(null, 'qa')).toBe(false);
  });
});

describe('decideIdentitySignIn — never links by e-mail match', () => {
  const config = readIdentityConfig({ ...env, ANCLORA_IDENTITY_MODE: 'on' });
  const login = { config, intent: 'login', linkedUserId: null, sessionUserId: null, localUserByEmail: null };

  it('requires a verified e-mail', () => {
    expect(decideIdentitySignIn({ ...login, claims: claims({ email_verified: false }) })).toEqual({ action: 'deny', reason: 'email_unverified' });
    expect(decideIdentitySignIn({ ...login, claims: claims({ email_verified: 'true' }) }).reason).toBe('email_unverified');
    expect(decideIdentitySignIn({ ...login, claims: claims({ email: '' }) }).reason).toBe('email_unverified');
  });

  it('honours the QA allowlist', () => {
    const qa = readIdentityConfig(env);
    expect(decideIdentitySignIn({ ...login, config: qa, claims: claims({ email: 'real@example.test' }) }).reason).toBe('not_enabled');
  });

  it('logs in only through an existing link', () => {
    expect(decideIdentitySignIn({ ...login, claims: claims(), linkedUserId: 'u1' })).toEqual({ action: 'login', userId: 'u1' });
  });

  it('refuses an existing local account that is not linked, even with a verified e-mail', () => {
    expect(decideIdentitySignIn({ ...login, claims: claims(), localUserByEmail: { id: 'u9' } })).toEqual({ action: 'deny', reason: 'not_linked' });
  });

  it('creates a user only when JIT is explicitly on', () => {
    expect(decideIdentitySignIn({ ...login, claims: claims() })).toEqual({ action: 'deny', reason: 'no_local_account' });
    const jit = readIdentityConfig({ ...env, ANCLORA_IDENTITY_MODE: 'on', ANCLORA_IDENTITY_JIT_USERS: 'true' });
    expect(decideIdentitySignIn({ ...login, config: jit, claims: claims() })).toEqual({ action: 'create' });
  });

  it('links only for the signed-in owner and never steals a subject from another user', () => {
    const link = { ...login, intent: 'link' };
    expect(decideIdentitySignIn({ ...link, claims: claims() }).reason).toBe('session_required');
    expect(decideIdentitySignIn({ ...link, claims: claims(), sessionUserId: 'u1' })).toEqual({ action: 'link', userId: 'u1' });
    // the e-mail of the Identity account may differ from the local one: control is proven by the session + OIDC
    expect(decideIdentitySignIn({ ...link, claims: claims({ email: 'different@example.test' }), sessionUserId: 'u1' }).action).toBe('link');
    expect(decideIdentitySignIn({ ...link, claims: claims(), sessionUserId: 'u1', linkedUserId: 'u2' }).reason).toBe('already_linked');
  });
});

describe('identity transaction cookie', () => {
  const req = { headers: { 'x-forwarded-proto': 'https' } };

  it('round-trips state, nonce, verifier and intent, and expires', () => {
    const tx = createIdentityTransaction('link');
    const cookie = identityTransactionCookie(req, tx, 1_000).split(';')[0];
    expect(parseIdentityTransaction({ headers: { cookie } }, 2_000)).toMatchObject({ state: tx.state, nonce: tx.nonce, intent: 'link' });
    expect(parseIdentityTransaction({ headers: { cookie } }, 1_000 + 11 * 60 * 1000)).toBeNull();
  });

  it('rejects tampered or missing payloads and is HttpOnly, Secure and path-scoped', () => {
    expect(parseIdentityTransaction({ headers: { cookie: 'anclora_shiftimport_identity_tx=%%%' } })).toBeNull();
    expect(parseIdentityTransaction({ headers: {} })).toBeNull();
    const header = identityTransactionCookie(req, createIdentityTransaction('login'));
    expect(header).toMatch(/HttpOnly/);
    expect(header).toMatch(/Secure/);
    expect(header).toMatch(/Path=\/api\/auth\/identity/);
  });
});

describe('migration 0053 is purely additive', () => {
  it('creates only identity_links and its unique indexes', async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const sql = await fs.readFile(path.resolve(dir, '../../../db/migrations/0053_identity_links.sql'), 'utf8');
    const code = sql.replace(/--.*$/gm, '');
    expect(code).toMatch(/CREATE TABLE IF NOT EXISTS identity_links/);
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS identity_links_issuer_subject_idx/);
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS identity_links_user_issuer_idx/);
    expect(code).not.toMatch(/\b(ALTER|DROP|UPDATE|TRUNCATE)\b|\bDELETE\s+FROM\b/i);
  });
});
