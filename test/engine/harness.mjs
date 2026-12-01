// Loads the engine Worker in Node for tests: bundled with esbuild the way
// wrangler bundles it (same tsconfig paths and shims), with every network call
// answered by the test. Nothing reaches a real platform.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = resolve(import.meta.dirname, '..', '..');
const require = createRequire(import.meta.url);

/** Every request the engine made: { method, url, headers, body }. */
export const requests = [];
let routes = [];

/**
 * Answer requests whose "METHOD url" matches `pattern` (a RegExp tested
 * against e.g. "POST https://bsky.social/xrpc/…"). `reply` returns a
 * Response, a plain object (sent as JSON 200), or throws (network error).
 * Later routes win. Unmatched requests fail the test loudly.
 */
export function route(pattern, reply) {
  routes.unshift({ pattern, reply });
}
export function reset() {
  routes = [];
  requests.length = 0;
}

async function answer(req) {
  const body = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.clone().text().catch(() => '');
  const entry = { method: req.method, url: req.url, headers: Object.fromEntries(req.headers), body };
  requests.push(entry);
  const r = routes.find((x) => x.pattern.test(`${req.method} ${req.url}`));
  if (!r) return new Response(JSON.stringify({ error: `no test route for ${req.method} ${req.url}` }), { status: 599 });
  const raw = await r.reply(entry, req);
  const out = raw instanceof Response ? raw : Response.json(raw);
  // Like fetch: follow redirects unless the request said "manual".
  const location = out.status >= 300 && out.status < 400 ? out.headers.get('location') : null;
  if (location && req.redirect === 'follow') {
    const keep = out.status === 307 || out.status === 308;
    return answer(new Request(new URL(location, req.url), { method: keep ? req.method : 'GET', headers: req.headers, body: keep && body ? body : undefined }));
  }
  return out;
}

globalThis.fetch = (input, init) => answer(new Request(input, init));

// twitter-api-v2 (X) uses node:https, not fetch: route it through the same answers.
const https = require('node:https');
https.request = (options, cb) => {
  const req = new EventEmitter();
  const chunks = [];
  req.write = (c) => chunks.push(Buffer.from(c));
  req.setTimeout = () => req;
  req.destroy = () => {};
  req.end = async () => {
    const url = `https://${options.hostname || options.host}${options.path}`;
    try {
      const res = await answer(new Request(url, { method: options.method || 'GET', headers: options.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }));
      const msg = new PassThrough();
      msg.statusCode = res.status;
      msg.statusMessage = res.statusText;
      msg.headers = Object.fromEntries(res.headers);
      if (cb) cb(msg);
      req.emit('response', msg);
      msg.end(Buffer.from(await res.arrayBuffer()));
    } catch (err) {
      req.emit('error', err);
    }
  };
  return req;
};

process.env.X_API_KEY = 'test-x-key';
process.env.X_API_SECRET = 'test-x-secret';
process.env.FACEBOOK_APP_ID = 'test-fb-app';
process.env.FACEBOOK_APP_SECRET = 'test-fb-secret';
process.env.LINKEDIN_CLIENT_ID = 'test-li-id';
process.env.LINKEDIN_CLIENT_SECRET = 'test-li-secret';
process.env.THREADS_APP_ID = '7700112233';
process.env.THREADS_APP_SECRET = 'test-th-secret';
export const env = {
  ENGINE_SECRET: 'test-engine-secret-0123456789abcdef0123456789',
  X_API_KEY: process.env.X_API_KEY,
  X_API_SECRET: process.env.X_API_SECRET,
  FACEBOOK_APP_ID: process.env.FACEBOOK_APP_ID,
  FACEBOOK_APP_SECRET: process.env.FACEBOOK_APP_SECRET,
  LINKEDIN_CLIENT_ID: process.env.LINKEDIN_CLIENT_ID,
  LINKEDIN_CLIENT_SECRET: process.env.LINKEDIN_CLIENT_SECRET,
  THREADS_APP_ID: process.env.THREADS_APP_ID,
  THREADS_APP_SECRET: process.env.THREADS_APP_SECRET,
};

/** Bundles engine/src/index.ts (or another engine module) and imports it. Returns the module and a fresh Engine. */
export async function loadEngine(entry = 'index.ts') {
  const dir = mkdtempSync(join(tmpdir(), 'postizez-engine-'));
  const outfile = join(dir, 'engine.mjs');
  const shim = (f) => join(REPO, 'upstream', 'shims', f);
  await build({
    entryPoints: [join(REPO, 'engine', 'src', entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'error',
    tsconfig: join(REPO, 'tsconfig.json'),
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    // Postiz's retry sleeps (5 s each) are skipped; see timer-stub.mjs.
    plugins: [{ name: 'no-sleep', setup: (b) => b.onResolve({ filter: /^@gitroom\/helpers\/utils\/timer$/ }, () => ({ path: join(REPO, 'test', 'engine', 'timer-stub.mjs') })) }],
    alias: {
      'cloudflare:workers': join(REPO, 'test', 'engine', 'workers-stub.mjs'),
      '@prisma/client': shim('prisma-client.ts'),
      '@temporalio/activity': shim('temporal-activity.ts'),
      sharp: shim('sharp.ts'),
      undici: shim('undici.ts'),
      yup: shim('yup.ts'),
      'image-to-pdf': shim('image-to-pdf.ts'),
    },
  });
  const mod = await import(pathToFileURL(outfile).href);
  rmSync(dir, { recursive: true, force: true });
  return { mod, engine: (e = env) => new mod.Engine({}, e) };
}

/** A FormData or urlencoded request body, as an object. */
export function form(body) {
  if (!body) return {};
  if (body.includes('Content-Disposition')) {
    const out = {};
    for (const m of body.matchAll(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--/g)) out[m[1]] = m[2];
    return out;
  }
  return Object.fromEntries(new URLSearchParams(body));
}
