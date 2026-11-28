#!/usr/bin/env node
/**
 * Lightweight, concurrent local server for the existing Vercel Function handlers in `api/**`.
 * Local development only (production keeps running on Vercel Functions); started by
 * `scripts/qa/dev-runtime.mjs` instead of `vercel dev`, which serialises requests (~3.5 s each).
 *
 * It only reproduces the Vercel Node.js runtime surface the handlers use — no business logic:
 *   - file-system routing (`index.js`, `[param]` segments; static segments win over dynamic ones);
 *   - `req.query` (search params, repeated keys as arrays, plus dynamic route params);
 *   - `req.body` parsed by Content-Type like Vercel (JSON, urlencoded, text, raw Buffer), 4.5 MB limit;
 *   - `res.status()`, `res.send()`, `res.json()` on top of the native `setHeader/writeHead/end`.
 * Handlers are imported once and reused (the parent restarts this process when `api/` or `db/` change).
 *   node scripts/qa/api-dev-server.mjs --port 3025 [--root <dir>]
 */
import { readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const ROOT = path.resolve(arg('--root', process.cwd()));
const PORT = Number(arg('--port', '3025'));
const API_DIR = path.join(ROOT, 'api');
const BODY_LIMIT_BYTES = 4.5 * 1024 * 1024; // Vercel Functions request body limit

/** Builds the route table from `api/**` (skips `_lib`, tests and other private files). */
export function buildRoutes(apiDir = API_DIR) {
  const routes = [];
  const walk = (dir, segments) => {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith('_') || entry.startsWith('.')) continue;
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full, [...segments, entry]);
        continue;
      }
      if (!entry.endsWith('.js') || entry.endsWith('.test.js')) continue;
      const name = entry.slice(0, -3);
      const parts = name === 'index' ? segments : [...segments, name];
      routes.push({
        file: full,
        parts,
        dynamicCount: parts.filter((part) => /^\[.+\]$/.test(part)).length,
      });
    }
  };
  walk(apiDir, []);
  // Most specific first: fewer dynamic segments, then longer paths.
  return routes.sort((a, b) => a.dynamicCount - b.dynamicCount || b.parts.length - a.parts.length);
}

/** Resolves `/api/...` to a route and its dynamic params, or null. */
export function matchRoute(routes, pathname) {
  const requested = pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '').split('/').filter(Boolean).map(decodeURIComponent);
  for (const route of routes) {
    if (route.parts.length !== requested.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < route.parts.length; i += 1) {
      const part = route.parts[i];
      const dynamic = /^\[(.+)\]$/.exec(part);
      if (dynamic) params[dynamic[1]] = requested[i];
      else if (part !== requested[i]) { ok = false; break; }
    }
    if (ok) return { route, params };
  }
  return null;
}

function parseQuery(searchParams) {
  const query = {};
  for (const [key, value] of searchParams) {
    if (key in query) query[key] = [].concat(query[key], value);
    else query[key] = value;
  }
  return query;
}

class BodyError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES) throw new BodyError(413, 'Request Entity Too Large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Vercel-compatible body parsing by Content-Type. Invalid JSON throws on access (inside the handler). */
export function parseBody(buffer, contentType = '') {
  if (!buffer || buffer.length === 0) return undefined;
  const type = String(contentType).split(';')[0].trim().toLowerCase();
  if (type === 'application/json' || type.endsWith('+json')) {
    return JSON.parse(buffer.toString('utf8'));
  }
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(buffer.toString('utf8')));
  if (type.startsWith('text/')) return buffer.toString('utf8');
  return buffer;
}

function decorateResponse(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
    return res;
  };
  res.send = (payload) => {
    if (payload === undefined || payload === null) { res.end(); return res; }
    if (Buffer.isBuffer(payload)) {
      if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/octet-stream');
      res.end(payload);
      return res;
    }
    if (typeof payload === 'object') return res.json(payload);
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(String(payload));
    return res;
  };
  return res;
}

const routes = buildRoutes();
const modules = new Map();
const loadHandler = (file) => {
  if (!modules.has(file)) modules.set(file, import(pathToFileURL(file).href).then((mod) => mod.default));
  return modules.get(file);
};

const server = createServer(async (req, res) => {
  decorateResponse(res);
  const url = new URL(req.url, 'http://localhost');
  const match = url.pathname.startsWith('/api') ? matchRoute(routes, url.pathname) : null;
  if (!match) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('The page could not be found\n\nNOT_FOUND\n');
    return;
  }
  try {
    const buffer = await readBody(req);
    req.query = { ...parseQuery(url.searchParams), ...match.params };
    // Lazy like Vercel: a malformed body only fails when the handler reads it.
    let parsed;
    let parsedOnce = false;
    Object.defineProperty(req, 'body', {
      configurable: true,
      enumerable: true,
      get() {
        if (!parsedOnce) { parsed = parseBody(buffer, req.headers['content-type']); parsedOnce = true; }
        return parsed;
      },
      set(value) { parsed = value; parsedOnce = true; },
    });
    const handler = await loadHandler(match.route.file);
    await handler(req, res);
  } catch (error) {
    if (error instanceof BodyError) {
      if (!res.headersSent) res.status(error.status).send({ error: error.message });
      return;
    }
    console.error('[api-dev-server] unhandled error', error);
    if (!res.headersSent) res.status(500).send({ error: 'Unexpected API error' });
    else res.end();
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[api-dev-server] ${routes.length} routes on http://127.0.0.1:${PORT}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}
