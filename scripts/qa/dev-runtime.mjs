#!/usr/bin/env node
/**
 * Local ShiftImport runtime on the CANONICAL production database (same target as Preview).
 *   npm run dev            # = node scripts/qa/dev-runtime.mjs → vercel dev --local --listen 5173
 * The repo's `.env*.local` files point at the Docker Postgres and `vercel dev` lets them win, so the
 * runtime starts from a throw-away overlay directory (a copy of the sources + a 0600 `.env.local` holding the
 * Neon connection from the Vercel Development environment). The overlay is deleted on exit; nothing is printed.
 *
 * API engine: by default the lightweight concurrent adapter `scripts/qa/api-dev-server.mjs` serves the same
 * `api/**` handlers (Vercel Dev serialises requests, ~3.5 s each). The previous engine stays available:
 *   npm run qa:dev-runtime -- --vercel-dev      # or SHIFTIMPORT_DEV_API=vercel
 */
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, describeDatabase, pullVercelDevelopmentEnv } from './qa-lib.mjs';

const DB_KEYS = ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING', 'POSTGRES_URL_NO_SSL', 'POSTGRES_PRISMA_URL', 'PGHOST', 'PGHOST_UNPOOLED', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'POSTGRES_HOST', 'POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DATABASE'];

const USE_VERCEL_DEV = process.argv.includes('--vercel-dev') || process.env.SHIFTIMPORT_DEV_API === 'vercel';
const dev = pullVercelDevelopmentEnv();
const target = describeDatabase(dev.DATABASE_URL_UNPOOLED || dev.DATABASE_URL); // validates the canonical target

const overlay = mkdtempSync(path.join(os.tmpdir(), 'qa-runtime-'));
// Real copy of the sources (vite refuses files reached through symlinks outside its root);
// only node_modules is linked. No .env*, .git, tests or docs are copied.
const RSYNC_ARGS = ['-a', '--delete', '--exclude=node_modules', '--exclude=.env*', '--exclude=.git', '--exclude=.vercel', '--exclude=dist', '--exclude=qa', '--exclude=cuadrantes', '--exclude=docs', '--exclude=tmp', '--exclude=sdd', '--exclude=test-data', '--exclude=.DS_Store'];
const sync = () => execFileSync('rsync', [...RSYNC_ARGS, `${ROOT}/`, `${overlay}/`], { stdio: 'ignore' });
sync();
symlinkSync(path.join(ROOT, 'node_modules'), path.join(overlay, 'node_modules'));
// Hot reload: keep the overlay in step with edits made in the repo.
let timer = null;
let apiChanged = false;
const watcher = watch(ROOT, { recursive: true }, (_event, file) => {
  if (!file || /^(node_modules|\.git|\.vercel|dist|qa|cuadrantes|docs|tmp)(\/|$)|(^|\/)\.env/.test(file)) return;
  // The adapter imports handlers once: restart it when server code changes.
  if (/^(api|db)\//.test(file)) apiChanged = true;
  clearTimeout(timer);
  timer = setTimeout(() => {
    try { sync(); } catch { /* transient while files are being written */ }
    if (apiChanged && !USE_VERCEL_DEV) { apiChanged = false; restartApi(); }
  }, 250);
});
const envBody = `${DB_KEYS.filter((k) => dev[k]).map((k) => `${k}="${dev[k]}"`).join('\n')}\nAUTH_APP_URL=http://localhost:5173\n`;
for (const name of ['.env', '.env.local', '.env.development.local']) {
  const file = path.join(overlay, name);
  writeFileSync(file, envBody, { mode: 0o600 });
  chmodSync(file, 0o600);
}

console.log(`[dev-runtime] database=${target.host}/${target.database} fingerprint=${target.fingerprint}`);
console.log(`[dev-runtime] frontend=http://localhost:5173 api=http://localhost:3025 engine=${USE_VERCEL_DEV ? 'vercel-dev' : 'node-adapter'}`);
// Same variables `vercel dev` loads from the overlay .env files (no secrets printed).
const apiEnv = { ...process.env, ...Object.fromEntries(DB_KEYS.filter((k) => dev[k]).map((k) => [k, dev[k]])), AUTH_APP_URL: 'http://localhost:5173' };
const startApi = () => (USE_VERCEL_DEV
  ? spawn('vercel', ['dev', '--local', '--listen', '3025', '--yes'], { cwd: overlay, stdio: 'inherit' })
  : spawn(process.execPath, [path.join(ROOT, 'scripts/qa/api-dev-server.mjs'), '--port', '3025', '--root', overlay], { cwd: overlay, env: apiEnv, stdio: 'inherit' }));
let api = startApi();
let restartingApi = false;
function restartApi() {
  restartingApi = true;
  api.once('exit', () => { restartingApi = false; api = startApi(); watchChild(api); });
  api.kill('SIGTERM');
}
const vite = spawn(process.execPath, [path.join(overlay, 'node_modules/vite/bin/vite.js'), '--host', '::', '--port', '5173', '--strictPort'], {
  cwd: overlay,
  env: { ...process.env, VITE_DEV_API_TARGET: 'http://127.0.0.1:3025' },
  stdio: 'inherit',
});

let stopping = false;
let exited = 0;
const cleanup = () => {
  if (exited === 2) {
    watcher.close();
    rmSync(overlay, { recursive: true, force: true });
  }
};
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  api.kill('SIGTERM');
  vite.kill('SIGTERM');
};
function watchChild(child) {
  child.on('error', () => stop(1));
  child.on('exit', (code) => {
    if (child === api && restartingApi && !stopping) return; // hot restart of the adapter
    exited += 1;
    if (!stopping) stop(code ?? 1);
    cleanup();
  });
}
watchChild(api);
watchChild(vite);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0));
