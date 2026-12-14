#!/usr/bin/env node
/**
 * Real production validation of the ShiftImport <-> Anclora Identity integration (QA channel).
 * Uses only: the two dedicated Identity QA accounts (real mailbox), the production QA user
 * `qa.shiftimport@anclora.test` and the "ShiftImport — QA Mirror" organization. It never touches the
 * protected source organization. Secrets, cookies and one-time links are never printed.
 *
 *   node qa/identity-e2e/identity-validation.mjs [--phases=enroll,deny,link,login,logout,isolation,unlink]
 *
 * Needs ~/.config/anclora/qa-shiftimport-identity.env (E2E_IDENTITY_QA_{EMAIL,PASSWORD}_{A,B}),
 * the shared QA mailbox reader, and MANUAL_QA_PASSWORD from .env.development.local.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { connect, loadEnv, PROTECTED_SOURCE_ORG_ID, QA_IDENTITY } from '../../scripts/qa/qa-lib.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(path.resolve('qa/e2e-acceptance/node_modules/playwright-core'));

const BASE = process.env.SHIFTIMPORT_BASE_URL ?? 'https://shiftimport.anclora.com';
const ISSUER = process.env.IDENTITY_ISSUER_URL ?? 'https://anclora-identity.anclora.com';
const READER = process.env.QA_MAILBOX_READER ?? path.resolve('../anclora-infrastructure/scripts/qa/qa_mailbox.py');
const CHROME = process.env.QA_CHROMIUM ?? `${homedir()}/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome`;

function loadQaFile(file) {
  const out = {};
  if (!existsSync(file)) throw new Error(`Missing ${file}`);
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}
const qa = loadQaFile(`${homedir()}/.config/anclora/qa-shiftimport-identity.env`);
const accounts = {
  a: { email: qa.E2E_IDENTITY_QA_EMAIL_A, password: qa.E2E_IDENTITY_QA_PASSWORD_A, name: 'QA ShiftImport A' },
  b: { email: qa.E2E_IDENTITY_QA_EMAIL_B, password: qa.E2E_IDENTITY_QA_PASSWORD_B, name: 'QA ShiftImport B' },
};
const qaUserPassword = loadEnv().MANUAL_QA_PASSWORD;
if (!qaUserPassword) throw new Error('MANUAL_QA_PASSWORD is not available');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

function mailLink(to, linkContains, since) {
  const run = spawnSync('python3', ['-I', READER, 'wait', '--to', to, '--subject', '', '--link-contains', linkContains,
    '--since-epoch', String(since), '--timeout', '150', '--print-link'], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`Mailbox: ${run.stderr.trim().split('\n').pop()}`);
  return run.stdout.trim();
}

const pathOf = (page) => new URL(page.url()).pathname;
const originHeaders = { origin: BASE };

async function newContext(browser) {
  const context = await browser.newContext({ baseURL: BASE });
  // Real-human behaviour: the autofill guard only relaxes for automation, keep it identical to the other suites.
  await context.addInitScript('Object.defineProperty(navigator,"webdriver",{get:()=>false})');
  // QA_TRACE_HTTP=1 prints every HTTP error response (host + path + status, never the query) to diagnose flaky runs.
  if (process.env.QA_TRACE_HTTP) context.on('response', (r) => { if (r.status() >= 400) { const u = new URL(r.url()); console.log(`HTTP ${r.status()} ${r.request().method()} ${u.host}${u.pathname}`); } });
  return context;
}

async function identityLogin(page, { email, password }) {
  await page.locator('#email').click();
  await page.keyboard.type(email);
  await page.locator('#password').click();
  await page.keyboard.type(password);
  await page.keyboard.press('Enter');
}

async function localLogin(context, email, password) {
  const response = await context.request.post('/api/auth/login', { data: { email, password } });
  return response.ok();
}

async function me(context) {
  const response = await context.request.get('/api/session/me');
  return response.ok() ? response.json() : null;
}

async function startIdentity(page) {
  await page.goto('/login?identity=qa');
  await page.getByRole('button', { name: /Rechazar opcionales|Reject optional/ }).click({ timeout: 3000 }).catch(() => {});
  await page.getByRole('link', { name: /Continuar con Anclora Identity|Continue with Anclora Identity/ }).click({ timeout: 10000 });
}

async function baselineSession(browser) {
  const context = await newContext(browser);
  try {
    await localLogin(context, QA_IDENTITY, qaUserPassword);
    return await me(context);
  } finally { await context.close(); }
}

const phases = {
  async enroll(browser) {
    for (const key of ['a', 'b']) {
      const context = await newContext(browser);
      const page = await context.newPage();
      try {
        const since = Date.now() / 1000;
        await page.goto(`${ISSUER}/register/anclora-shiftimport`);
        await page.locator('#email').fill(accounts[key].email);
        await page.getByRole('button', { name: /Verificar mi correo|Verify my email/ }).click();
        await page.goto(mailLink(accounts[key].email, '/verify', since));
        await page.locator('#display-name').fill(accounts[key].name);
        await page.locator('#password').fill(accounts[key].password);
        await page.locator('#confirm-password').fill(accounts[key].password);
        await page.getByRole('button', { name: /Crear cuenta|Create account/ }).click();
        const done = await page.getByText(/Ya puedes iniciar sesión|You can now sign in/).waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false);
        check(`Identity enrollment of QA account ${key.toUpperCase()} with a real verification e-mail`, done);
      } finally { await context.close(); }
    }
  },

  async deny(browser) {
    // Identity account without any local ShiftImport account: no automatic access, no organization.
    const context = await newContext(browser);
    const page = await context.newPage();
    try {
      await startIdentity(page);
      await identityLogin(page, accounts.a);
      await page.waitForURL(/shiftimport\.anclora\.com\/login/, { timeout: 30000 });
      const notice = await page.getByText(/aún no está vinculada a ninguna cuenta de ShiftImport|is not linked to any ShiftImport account yet/).waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false);
      check('Identity account A with no local account is refused with a clear notice and no session is created',
        notice && (await me(context)) === null);
    } finally { await context.close(); }
  },

  async link(browser) {
    const context = await newContext(browser);
    const page = await context.newPage();
    try {
      check('local QA user signs in with the original method', await localLogin(context, QA_IDENTITY, qaUserPassword));
      const before = await me(context);
      const orgIds = (before?.memberships ?? []).map((m) => m.organizationId);
      const inProtected = orgIds.includes(PROTECTED_SOURCE_ORG_ID);
      console.log(`INFO  pre-existing: QA user ${inProtected ? 'ALSO has' : 'has no'} a membership in the protected organization (not modified; this suite never acts in it)`);
      check('QA user has at least the QA Mirror membership', orgIds.length > 0);
      const start = await context.request.post('/api/auth/identity/link-start', { headers: originHeaders });
      check('link-start answers for the allow-listed owner', start.ok());
      const { url } = await start.json();
      await page.goto(url);
      await identityLogin(page, accounts.a); // forced re-authentication (prompt=login) proves control of the Identity account
      await page.waitForURL(/shiftimport\.anclora\.com\/app/, { timeout: 30000 });
      const after = await me(context);
      const state = await (await context.request.get('/api/auth/identity/link-state')).json();
      check('explicit link created; local id, memberships and role unchanged',
        state.linked === true && after?.user.id === before.user.id
          && JSON.stringify(after.memberships) === JSON.stringify(before.memberships) && after.role === before.role);
      const crossSite = await context.request.post('/api/auth/identity/link-start', { headers: { origin: 'https://evil.example' } });
      check('link-start refuses a cross-site origin', crossSite.status() === 403);
    } finally { await context.close(); }
  },

  async login(browser) {
    const context = await newContext(browser);
    const page = await context.newPage();
    try {
      await startIdentity(page);
      await identityLogin(page, accounts.a);
      await page.waitForURL(/shiftimport\.anclora\.com\/app/, { timeout: 30000 });
      const session = await me(context);
      const baseline = await baselineSession(browser);
      check('Identity login opens the linked local account (same id, memberships and role as the password login)',
        session?.user.id === baseline.user.id && session.role === baseline.role
          && JSON.stringify(session.memberships) === JSON.stringify(baseline.memberships));
      // Replay: the one-time transaction cookie is gone, so the same callback URL cannot be reused.
      const replay = await context.request.get(`/api/auth/identity/callback?code=stale&state=stale`, { maxRedirects: 0 });
      check('callback replay without a live transaction is rejected', replay.status() === 302 && /identity=invalid_state/.test(replay.headers().location ?? ''));
    } finally { await context.close(); }
  },

  async logout(browser) {
    const context = await newContext(browser);
    const page = await context.newPage();
    try {
      await startIdentity(page);
      await identityLogin(page, accounts.a);
      await page.waitForURL(/shiftimport\.anclora\.com\/app/, { timeout: 30000 });
      const out = await context.request.post('/api/auth/logout', { headers: originHeaders });
      const body = await out.json();
      check('logout of an Identity session returns the central end-session URL', typeof body.idpLogoutUrl === 'string' && body.idpLogoutUrl.startsWith(ISSUER));
      check('local session is gone after logout', (await me(context)) === null);
      await page.goto(body.idpLogoutUrl);
      await page.getByRole('button', { name: /Cerrar sesión|Sign out|Sí|Yes|Continuar/i }).first().click({ timeout: 8000 }).catch(() => {});
      await startIdentity(page);
      const needsCredentials = await page.locator('#password').waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false);
      check('central session ended: Identity asks for credentials again', needsCredentials);
    } finally { await context.close(); }

    // An independent local (password) session is not touched by Identity logout.
    const independent = await newContext(browser);
    try {
      await localLogin(independent, QA_IDENTITY, qaUserPassword);
      const out = await (await independent.request.post('/api/auth/logout', { headers: originHeaders })).json();
      check('password sessions only end the local session (no central logout URL)', out.ok === true && out.idpLogoutUrl === undefined);
    } finally { await independent.close(); }
  },

  async isolation(browser) {
    // B has a verified Identity account and (below) a local account with the SAME e-mail but no link.
    const context = await newContext(browser);
    const page = await context.newPage();
    try {
      const created = await context.request.post('/api/auth/register', { data: { email: accounts.b.email, password: `${accounts.b.password}`, displayName: accounts.b.name } });
      check('local account for QA B exists (new or already registered)', created.status() === 201 || created.status() === 409);
      await context.request.post('/api/auth/logout', { headers: originHeaders });
      await startIdentity(page);
      await identityLogin(page, accounts.b);
      await page.waitForURL(/shiftimport\.anclora\.com\/login/, { timeout: 30000 });
      check('verified Identity e-mail never claims the existing local account (not_linked), no session', (await me(context)) === null);
      // With the original method B has no membership: no organization data at all.
      await localLogin(context, accounts.b.email, accounts.b.password);
      const session = await me(context);
      check('local session of B has zero memberships (no automatic organization access)', session && session.memberships.length === 0 && session.organizationId === null);
      const data = await context.request.get('/api/employees');
      check('B is denied organization data', [400, 401, 403, 404].includes(data.status()), `status ${data.status()}`);
      const forged = await context.request.get('/api/employees', { headers: { 'x-organization-id': PROTECTED_SOURCE_ORG_ID } });
      check('B cannot select the protected organization by header', [400, 401, 403, 404].includes(forged.status()), `status ${forged.status()}`);
    } finally { await context.close(); }
  },

  async recover(browser) {
    // Identity password recovery (real mailbox) for QA B: single-use link, old credential dead, restore.
    const next = `${accounts.b.password}-r`;
    const context = await newContext(browser);
    const page = await context.newPage();
    const save = () => page.getByRole('button', { name: /Guardar contraseña|Save password/ }).click();
    const fill = async (pw) => { await page.locator('#password').fill(pw); await page.locator('#confirm-password').fill(pw); };
    const request = async () => {
      const since = Date.now() / 1000;
      await page.goto(`${ISSUER}/password/recover?client_id=anclora-shiftimport`);
      await page.locator('#email').fill(accounts.b.email);
      await page.getByRole('button', { name: /Enviar enlace|Send recovery link/ }).click();
      return mailLink(accounts.b.email, '/password/reset', since);
    };
    // A fresh Identity sign-in attempt; resolves to 'accepted' (reached ShiftImport) or 'rejected' (stayed on Identity).
    const attempt = async (pw) => {
      const probe = await newContext(browser);
      const p = await probe.newPage();
      try {
        await startIdentity(p);
        await identityLogin(p, { email: accounts.b.email, password: pw });
        const reached = await p.waitForURL(/shiftimport\.anclora\.com/, { timeout: 15000 }).then(() => true, () => false);
        return reached ? 'accepted' : 'rejected';
      } finally { await probe.close(); }
    };
    try {
      const link = await request();
      await page.goto(link);
      await fill(next);
      await save();
      const saved = await page.getByText(/contraseña (ha sido )?actualizada|Password (has been )?updated|Ya puedes iniciar sesión|You can now sign in/i).first().waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false);
      check('Identity password recovery completes from a real e-mail link', saved);
      await page.goto(link);
      await fill(`${next}-x`);
      await save();
      const replayRejected = await page.getByText(/Solicita un enlace nuevo|Request a new link/).first().waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false);
      check('replayed recovery link is rejected', replayRejected);
      check('old password no longer works at Identity', (await attempt(accounts.b.password)) === 'rejected');
      check('new password works at Identity', (await attempt(next)) === 'accepted');
    } finally {
      // Restore the documented credential so the persistent QA account keeps its password.
      try {
        const link = await request();
        await page.goto(link);
        await fill(accounts.b.password);
        await save();
        check('original QA B credential restored', (await attempt(accounts.b.password)) === 'accepted');
      } catch (error) { check('original QA B credential restored', false, String(error.message).split('\n')[0]); }
      await context.close();
    }
  },

  async invite(browser) {
    // Invitation onboarding for QA B inside the QA Mirror only; the protected organization is never addressed.
    // A fresh invitee (default QA A, no local account yet) exercises new-user onboarding. A person that already
    // held access cannot be re-invited through the API (unique org+user), so a consumed invitee needs a new e-mail.
    const inv = accounts[process.env.INVITEE ?? 'a'];
    const admin = await newContext(browser);
    const bCtx = await newContext(browser);
    let mirrorId = null;
    let bUserId = null;
    const call = (ctx, method, url, body, org) => ctx.request.fetch(url, {
      method, headers: { ...originHeaders, ...(org ? { 'x-organization-id': org } : {}) }, ...(body ? { data: body } : {}),
    });
    const revokePendingForB = async () => {
      const listed = await (await call(admin, 'GET', '/api/invitations', null, mirrorId)).json();
      for (const pending of listed.invitations ?? []) {
        if (pending.status === 'PENDING' && String(pending.email ?? '').toLowerCase() === inv.email.toLowerCase()) {
          await call(admin, 'POST', `/api/invitations/${pending.id}`, { action: 'revoke' }, mirrorId);
        }
      }
    };
    const invite = async () => {
      const since = Date.now() / 1000;
      const created = await call(admin, 'POST', '/api/invitations', { email: inv.email, role: 'EMPLOYEE', locale: 'es' }, mirrorId);
      if (created.status() !== 201) throw new Error(`invite status ${created.status()}`);
      const link = mailLink(inv.email, '/accept-invitation', since);
      return { id: (await created.json()).invitation?.id ?? (await created.json()).id, token: new URLSearchParams(new URL(link).hash.slice(1)).get('token') };
    };
    try {
      await localLogin(admin, QA_IDENTITY, qaUserPassword);
      const memberships = (await me(admin)).memberships;
      mirrorId = memberships.find((m) => /QA Mirror$/.test(m.organizationName))?.organizationId ?? null;
      check('QA Mirror resolved and distinct from the protected organization', Boolean(mirrorId) && mirrorId !== PROTECTED_SOURCE_ORG_ID);
      if (!mirrorId || mirrorId === PROTECTED_SOURCE_ORG_ID) throw new Error('refusing to continue without an isolated QA organization');

      await revokePendingForB();
      // 1) Invite + accept (existing local account) with a real e-mail.
      const first = await invite();
      check('invitation e-mail delivered to the mailbox with a one-time token', Boolean(first.token));
      let accept = await bCtx.request.post('/api/invitations/accept', { data: { token: first.token }, headers: originHeaders });
      if (accept.status() === 400) {
        // New account: the invitation asks the invitee to choose a password.
        accept = await bCtx.request.post('/api/invitations/accept', { data: { token: first.token, password: inv.password }, headers: originHeaders });
      }
      check('invitation accepted from the e-mail token', accept.ok(), `status ${accept.status()}${accept.ok() ? '' : ` ${JSON.stringify(await accept.json().catch(() => ({})))}`}`);
      const replay = await bCtx.request.post('/api/invitations/accept', { data: { token: first.token, password: inv.password }, headers: originHeaders });
      check('accepted invitation cannot be replayed', replay.status() === 409);
      const afterAccept = await me(bCtx);
      bUserId = afterAccept?.user.id;
      check('the invitee belongs only to the QA Mirror with the invited role',
        afterAccept?.memberships.length === 1 && afterAccept.memberships[0].organizationId === mirrorId && afterAccept.memberships[0].role === 'EMPLOYEE');

      // 2) Explicit link of B's Identity, then Identity login lands in the invited organization only.
      const page = await bCtx.newPage();
      const start = await call(bCtx, 'POST', '/api/auth/identity/link-start');
      await page.goto((await start.json()).url);
      await identityLogin(page, inv);
      await page.waitForURL(/shiftimport\.anclora\.com\/app/, { timeout: 30000 });
      const viaIdentity = await newContext(browser);
      const p2 = await viaIdentity.newPage();
      await startIdentity(p2);
      await identityLogin(p2, inv);
      await p2.waitForURL(/shiftimport\.anclora\.com\/app/, { timeout: 30000 });
      const idSession = await me(viaIdentity);
      check('Identity login for the invited user opens only the invited organization (same local id)',
        idSession?.user.id === bUserId && idSession.memberships.length === 1 && idSession.memberships[0].organizationId === mirrorId);
      const scoped = await (await call(viaIdentity, 'GET', '/api/session/me', null, mirrorId)).json();
      check('invited user session is scoped to the QA Mirror with the invited EMPLOYEE role',
        scoped.organizationId === mirrorId && scoped.role === 'EMPLOYEE');
      const foreign = await call(viaIdentity, 'GET', '/api/employees', null, PROTECTED_SOURCE_ORG_ID);
      check('invited user cannot address the protected organization', [400, 401, 403, 404].includes(foreign.status()), `status ${foreign.status()}`);
      const escalate = await call(viaIdentity, 'POST', '/api/invitations', { email: 'nobody@anclora.test', role: 'ADMIN', locale: 'es' }, mirrorId);
      check('EMPLOYEE cannot invite or escalate roles', escalate.status() === 403, `status ${escalate.status()}`);

      // 3) Revocation is effective on the live Identity session immediately.
      const removed = await call(admin, 'DELETE', '/api/memberships', { userId: bUserId }, mirrorId);
      check('admin revokes the membership', removed.ok(), `status ${removed.status()}`);
      const live = await call(viaIdentity, 'GET', '/api/employees', null, mirrorId);
      check('revoked user loses access immediately on the open session', [400, 401, 403, 404].includes(live.status()), `status ${live.status()}`);
      const reLogin = await newContext(browser);
      const p3 = await reLogin.newPage();
      await startIdentity(p3);
      await identityLogin(p3, inv);
      await p3.waitForURL(/shiftimport\.anclora\.com/, { timeout: 30000 });
      const after = await me(reLogin);
      check('a new Identity login after revocation grants no organization', !after || after.memberships.length === 0);
      await viaIdentity.close(); await reLogin.close();

      // 4) A revoked invitation cannot be accepted.
      const second = await invite();
      const revoke = await call(admin, 'POST', `/api/invitations/${second.id}`, { action: 'revoke' }, mirrorId);
      check('pending invitation can be revoked', revoke.ok(), `status ${revoke.status()}`);
      const dead = await bCtx.request.post('/api/invitations/accept', { data: { token: second.token }, headers: originHeaders });
      check('revoked invitation cannot be accepted', dead.status() === 409);
    } finally {
      // Cleanup: ensure B holds no membership and no Identity link remains; keep only the zero-access local account.
      try {
        if (bUserId && mirrorId && mirrorId !== PROTECTED_SOURCE_ORG_ID) await call(admin, 'DELETE', '/api/memberships', { userId: bUserId }, mirrorId);
        if (mirrorId && mirrorId !== PROTECTED_SOURCE_ORG_ID) await revokePendingForB();
        const clean = await newContext(browser);
        await localLogin(clean, inv.email, inv.password);
        await call(clean, 'POST', '/api/auth/identity/unlink');
        const left = (await me(clean))?.memberships?.length ?? 0;
        check('cleanup: the invitee has no memberships and no Identity link', left === 0);
        await clean.close();
      } catch (error) { check('cleanup completed', false, String(error.message).split('\n')[0]); }
      await admin.close(); await bCtx.close();
    }
  },

  async revoked(browser) {
    // A pending invitation that is revoked can no longer be accepted (QA Mirror only, no account is created).
    const inv = accounts[process.env.INVITEE ?? 'a'];
    const admin = await newContext(browser);
    const anon = await newContext(browser);
    const call = (method, url, body, org) => admin.request.fetch(url, {
      method, headers: { ...originHeaders, 'x-organization-id': org }, ...(body ? { data: body } : {}),
    });
    try {
      await localLogin(admin, QA_IDENTITY, qaUserPassword);
      const mirrorId = (await me(admin)).memberships.find((m) => /QA Mirror$/.test(m.organizationName))?.organizationId;
      if (!mirrorId || mirrorId === PROTECTED_SOURCE_ORG_ID) throw new Error('isolated QA organization not found');
      const since = Date.now() / 1000;
      const created = await call('POST', '/api/invitations', { email: inv.email, role: 'EMPLOYEE', locale: 'es' }, mirrorId);
      check('invitation created for the revocation test', created.status() === 201, `status ${created.status()}`);
      const body = await created.json();
      const id = body.invitation?.id ?? body.id;
      const token = new URLSearchParams(new URL(mailLink(inv.email, '/accept-invitation', since)).hash.slice(1)).get('token');
      const revoke = await call('POST', `/api/invitations/${id}`, { action: 'revoke' }, mirrorId);
      check('pending invitation can be revoked', revoke.ok(), `status ${revoke.status()}`);
      const dead = await anon.request.post('/api/invitations/accept', { data: { token, password: inv.password }, headers: originHeaders });
      const code = (await dead.json().catch(() => ({}))).code;
      check('revoked invitation cannot be accepted', dead.status() === 409 && code === 'INVITATION_REVOKED', `status ${dead.status()} ${code ?? ''}`);
    } finally { await admin.close(); await anon.close(); }
  },

  async orgswitch(browser) {
    // Organization switching and data / permission isolation across the two permanent QA organizations.
    // The protected organization header is never sent: the QA principal's pre-existing membership there (R4) is
    // reported separately and is not exercised.
    const admin = await newContext(browser);
    const outsider = await newContext(browser);
    const MARKER = 'Synthetic Employee Z';
    const get = (ctx, url, org) => ctx.request.get(url, { headers: org ? { 'x-organization-id': org } : {} });
    try {
      await localLogin(admin, QA_IDENTITY, qaUserPassword);
      const memberships = (await me(admin)).memberships;
      const mirror = memberships.find((m) => / — QA Mirror$/.test(m.organizationName))?.organizationId;
      const synthetic = memberships.find((m) => / — QA Synthetic$/.test(m.organizationName))?.organizationId;
      check('both permanent QA organizations are reachable by the QA admin', Boolean(mirror && synthetic && mirror !== synthetic));
      if (!mirror || !synthetic) throw new Error('QA organizations missing');
      for (const id of [mirror, synthetic]) if (id === PROTECTED_SOURCE_ORG_ID) throw new Error('refusing: protected organization');

      const none = await (await get(admin, '/api/session/me')).json();
      check('with several organizations and no selection there is no active organization (no silent fallback)', none.organizationId === null);
      const noData = await get(admin, '/api/employees');
      check('data endpoints refuse to serve without an explicit organization', noData.status() === 400, `status ${noData.status()}`);

      for (const [label, id] of [['QA Mirror', mirror], ['QA Synthetic', synthetic]]) {
        const ctx = await (await get(admin, '/api/session/me', id)).json();
        check(`switching to ${label} activates exactly that organization with its own role`, ctx.organizationId === id && ctx.role === 'ADMIN');
      }

      // Seed one marker employee in the synthetic organization only (idempotent).
      const synthList = (await (await get(admin, '/api/employees', synthetic)).json()).employees ?? [];
      if (!synthList.some((e) => e.name === MARKER)) {
        const created = await admin.request.post('/api/employees', { data: { name: MARKER }, headers: { ...originHeaders, 'x-organization-id': synthetic } });
        check('marker employee created in QA Synthetic through the real API', created.status() === 201, `status ${created.status()}`);
      }
      const synthAfter = (await (await get(admin, '/api/employees', synthetic)).json()).employees ?? [];
      const mirrorList = (await (await get(admin, '/api/employees', mirror)).json()).employees ?? [];
      check('QA Synthetic exposes its own employee', synthAfter.some((e) => e.name === MARKER));
      check('QA Mirror does not expose the synthetic employee', !mirrorList.some((e) => e.name === MARKER));
      const mirrorIds = new Set(mirrorList.map((e) => e.id));
      check('no employee id is shared between the two organizations', synthAfter.every((e) => !mirrorIds.has(e.id)));
      const membersMirror = (await (await get(admin, '/api/memberships', mirror)).json()).members ?? [];
      const membersSynth = (await (await get(admin, '/api/memberships', synthetic)).json()).members ?? [];
      check('member lists are per organization and the synthetic one holds only synthetic accounts',
        membersSynth.length > 0 && membersSynth.every((m) => String(m.email ?? '').endsWith('@anclora.test')) && membersMirror.length !== membersSynth.length);

      // A user with no membership in either organization can reach neither.
      await localLogin(outsider, accounts.b.email, accounts.b.password);
      for (const [label, id] of [['QA Mirror', mirror], ['QA Synthetic', synthetic]]) {
        const denied = await get(outsider, '/api/employees', id);
        check(`a non-member cannot read ${label} by sending its id`, [400, 401, 403, 404].includes(denied.status()), `status ${denied.status()}`);
      }
      const forged = await get(admin, '/api/employees', '00000000-0000-4000-8000-000000000000');
      check('an organization id the user does not belong to is refused', [400, 401, 403, 404].includes(forged.status()), `status ${forged.status()}`);
    } finally { await admin.close(); await outsider.close(); }
  },

  async lastmethod(browser) {
    // Last sign-in method protection with a REAL passwordless account: the dedicated QA A local account (no
    // memberships) temporarily loses its password hash, which is restored byte-for-byte afterwards.
    const target = accounts.a;
    const db = await connect();
    let savedHash = null;
    let userId = null;
    const local = await newContext(browser);
    try {
      const row = (await db.query('SELECT id, password_hash FROM users WHERE lower(email) = $1', [target.email.toLowerCase()])).rows[0];
      if (!row?.password_hash) throw new Error('QA A local account with a password is required (run the invite phase first)');
      const memberCount = (await db.query('SELECT count(*)::int n FROM memberships WHERE user_id = $1', [row.id])).rows[0].n;
      if (memberCount !== 0) throw new Error('refusing: the test account must have no memberships');
      userId = row.id; savedHash = row.password_hash;
      // Precondition: Identity A may only be linked to ONE local account (already_linked otherwise). The `link`
      // phase links it to the QA principal, so run `unlink` before this phase (or this phase on its own).
      const foreignLinks = (await db.query('SELECT count(*)::int n FROM identity_links WHERE user_id <> $1 AND lower(email) = $2', [userId, target.email.toLowerCase()])).rows[0].n;
      if (foreignLinks !== 0) throw new Error('precondition: this Identity account is still linked to another local account (run the unlink phase first); lastmethod must not run chained after link');

      check('QA A signs in locally with the password', await localLogin(local, target.email, target.password));
      const page = await local.newPage();
      const start = await local.request.post('/api/auth/identity/link-start', { headers: originHeaders });
      await page.goto((await start.json()).url);
      await identityLogin(page, accounts.a);
      await page.waitForURL(/shiftimport\.anclora\.com\/app/, { timeout: 30000 });
      const withPassword = await (await local.request.get('/api/auth/identity/link-state')).json();
      check('while a password exists the Identity link can be removed (canUnlink)', withPassword.linked === true && withPassword.canUnlink === true, `linked=${withPassword.linked} canUnlink=${withPassword.canUnlink} url=${new URL(page.url()).pathname}${new URL(page.url()).search.replace(/[?&](code|state)=[^&]+/g,'')}`);

      await db.query('UPDATE users SET password_hash = NULL WHERE id = $1 AND lower(email) = $2', [userId, target.email.toLowerCase()]);
      const noPassword = await newContext(browser);
      check('the password no longer signs in (the account is passwordless now)', !(await localLogin(noPassword, target.email, target.password)));
      await noPassword.close();

      const viaIdentity = await newContext(browser);
      const p2 = await viaIdentity.newPage();
      await startIdentity(p2);
      await identityLogin(p2, accounts.a);
      await p2.waitForURL(/shiftimport\.anclora\.com\/app/, { timeout: 30000 });
      check('the passwordless account still signs in through its Identity link', (await me(viaIdentity))?.user.id === userId);
      const state = await (await viaIdentity.request.get('/api/auth/identity/link-state')).json();
      check('the only sign-in method is reported as not removable', state.linked === true && state.canUnlink === false);
      const blocked = await viaIdentity.request.post('/api/auth/identity/unlink', { headers: originHeaders });
      const body = await blocked.json().catch(() => ({}));
      check('unlinking the last method is refused', blocked.status() === 409 && body.code === 'LAST_SIGN_IN_METHOD', `status ${blocked.status()} ${body.code ?? ''}`);
      const after = await (await viaIdentity.request.get('/api/auth/identity/link-state')).json();
      check('the link is still in place after the refused attempt', after.linked === true);
      await viaIdentity.close();
    } finally {
      if (savedHash && userId) {
        await db.query('UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash IS NULL', [savedHash, userId]);
        const restored = await newContext(browser);
        check('original password restored and working', await localLogin(restored, target.email, target.password));
        await restored.request.post('/api/auth/identity/unlink', { headers: originHeaders });
        const final = await (await restored.request.get('/api/auth/identity/link-state')).json();
        check('cleanup: QA A has no Identity link and keeps its password', final.linked === false);
        await restored.close();
      }
      await local.close();
      await db.end();
    }
  },

  async unlink(browser) {
    const context = await newContext(browser);
    try {
      await localLogin(context, QA_IDENTITY, qaUserPassword);
      const unlink = await context.request.post('/api/auth/identity/unlink', { headers: originHeaders });
      const state = await (await context.request.get('/api/auth/identity/link-state')).json();
      check('unlink works while a password remains, and the local account keeps working', unlink.ok() && state.linked === false && (await me(context)) !== null);
    } finally { await context.close(); }
  },
};

const wanted = (process.argv.find((a) => a.startsWith('--phases=')) ?? '').replace('--phases=', '').split(',').filter(Boolean);
const order = wanted.length ? wanted : Object.keys(phases);
const browser = await chromium.launch({ executablePath: CHROME });
try {
  for (const name of order) {
    console.log(`\n== ${name} ==`);
    try { await phases[name](browser); } catch (error) { check(`phase ${name} completed`, false, String(error.message).split('\n')[0]); }
  }
} finally { await browser.close(); }
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
