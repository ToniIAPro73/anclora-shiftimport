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
import { loadEnv, PROTECTED_SOURCE_ORG_ID, QA_IDENTITY } from '../../scripts/qa/qa-lib.mjs';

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
      const notice = await page.getByText(/Todavía no tienes una cuenta de ShiftImport|You do not have a ShiftImport account yet/).waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false);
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
