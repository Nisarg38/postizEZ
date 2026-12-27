// End-to-end tests against the real Worker in `wrangler dev` (local R2, no
// Cloudflare account, no posts to real platforms).  npm test
//
// Against a deployed Worker instead (e.g. staging), with fake test accounts it
// creates and removes; nothing is published (every post is for 2099):
//   POSTIZEZ_TEST_URL=https://postizez-staging.<sub>.workers.dev POSTIZEZ_TEST_ADMIN=<admin token> \
//   POSTIZEZ_TEST_BUCKET=postizez-staging CLOUDFLARE_API_TOKEN=… node --test test/worker.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

const REPO = resolve(import.meta.dirname, '..');
const WRANGLER = join(REPO, 'node_modules', '.bin', 'wrangler');
const REMOTE = process.env.POSTIZEZ_TEST_URL;
const PORT = 8800 + Math.floor(Math.random() * 100);
const BASE = REMOTE || `http://127.0.0.1:${PORT}`;
const ADMIN = REMOTE ? process.env.POSTIZEZ_TEST_ADMIN : 'test-admin-token-0123456789abcdef';
const BUCKET = process.env.POSTIZEZ_TEST_BUCKET || 'postizez';
const SEEDED = ['facebook:1', 'instagram:2', 'x:3'];
const dir = mkdtempSync(join(tmpdir(), 'postizez-test-'));
const quiet = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' };
let dev;

const seed = (key, value) => {
  const file = join(dir, 'seed.json');
  writeFileSync(file, JSON.stringify(value));
  const where = REMOTE ? ['--remote'] : ['--local', '--persist-to', dir];
  const r = spawnSync(WRANGLER, ['r2', 'object', 'put', `${BUCKET}/${key}`, ...where, '--file', file], { cwd: REPO, env: quiet, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
const account = (platform, id) => ({ id: `${platform}:${id}`, platform, internalId: id, name: `${platform} test`, token: 'fake', connectedAt: new Date().toISOString() });

const call = async (path, { token = ADMIN, body, method = 'POST', headers = {} } = {}) => {
  const res = await fetch(BASE + path, {
    method,
    redirect: 'manual',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array) && !(body instanceof URLSearchParams) ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' || body instanceof Uint8Array || body instanceof URLSearchParams ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
};
const api = (op, body, token) => call(`/api/${op}`, { body: body || {}, token });
const mcp = (method, params, token) => call('/mcp', { body: { jsonrpc: '2.0', id: 1, method, params }, token });

before(async () => {
  seed('accounts/facebook:1.json', account('facebook', '1'));
  seed('accounts/instagram:2.json', account('instagram', '2'));
  seed('accounts/x:3.json', account('x', '3'));
  if (REMOTE) return;
  dev = spawn(WRANGLER, ['dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', dir, '--var', `ADMIN_TOKEN:${ADMIN}`, '--show-interactive-dev-session=false'], { cwd: REPO, env: quiet, stdio: 'ignore' });
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('wrangler dev did not start');
});
after(async () => {
  if (REMOTE) {
    for (const p of (await api('list', { status: 'all', limit: 200 })).json?.posts || []) {
      if (SEEDED.includes(p.account)) await api('cancel', { id: p.id });
    }
    for (const a of SEEDED) await api('disconnectAccount', { account: a });
    for (const c of (await api('listClients')).json?.clients || []) {
      if (['sched', 'chat'].includes(c.name)) await api('revokeClient', { name: c.name });
    }
  }
  dev?.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
});

test('health names the source code (AGPL)', async () => {
  const r = await call('/health', { method: 'GET', token: null });
  assert.equal(r.json.ok, true);
  assert.match(r.json.source, /github\.com/);
});

test('the API wants a bearer token; the dashboard cookie is not enough', async () => {
  assert.equal((await api('status', {}, null)).status, 401);
  const viaCookie = await call('/api/status', { token: null, body: {}, headers: { cookie: `postizez=${ADMIN}` } });
  assert.equal(viaCookie.status, 401);
  assert.equal((await api('status')).status, 200);
});

test('dashboard sign-in is a POST that sets a cookie; GET ?token= does not', async () => {
  const getSignIn = await call(`/?token=${ADMIN}`, { method: 'GET', token: null });
  assert.equal(getSignIn.headers.get('set-cookie'), null);
  const signIn = await call('/', { token: null, body: new URLSearchParams({ token: ADMIN }) });
  assert.equal(signIn.status, 303);
  const cookie = signIn.headers.get('set-cookie').split(';')[0];
  assert.match(signIn.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Lax/);
  const page = await call('/', { method: 'GET', token: null, headers: { cookie } });
  assert.match(page.text, /signed in as/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
});

test('uploads: only images and video, served so they cannot run as a page', async () => {
  for (const name of ['x.html', 'x.svg', 'x.js']) {
    const r = await api('uploadMedia', { filename: name, base64: btoa('<script>alert(1)</script>') });
    assert.equal(r.status, 415, name);
  }
  const png = await api('uploadMedia', { filename: 'dot.png', base64: 'iVBORw0KGgo=' });
  assert.equal(png.status, 200);
  const path = new URL(png.json.url).pathname;
  const served = await call(path, { method: 'GET', token: null });
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  assert.match(served.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await call('/media/..%2Fclients%2Fx.json', { method: 'GET', token: null })).status, 404);
});

test("posts are checked against the platform's rules when scheduled", async () => {
  const ig = await api('schedule', { account: 'instagram:2', text: 'no media', at: '2099-01-01T00:00:00Z' });
  assert.equal(ig.status, 400);
  assert.match(ig.json.error, /at least one media/);
  const x = await api('schedule', { account: 'x:3', text: 'a'.repeat(281), at: '2099-01-01T00:00:00Z' });
  assert.equal(x.status, 400);
  assert.match(x.json.error, /280/);
  const link = await api('schedule', { account: 'x:3', text: `${'a'.repeat(250)} https://example.com/${'p'.repeat(100)}`, at: '2099-01-01T00:00:00Z' });
  assert.equal(link.status, 200, 'X counts a link as 23 characters');
  const badTime = await api('schedule', { account: 'facebook:1', text: 'hi', at: 'tomorrow-ish' });
  assert.equal(badTime.status, 400);
});

test('idempotency keys return the first post instead of a duplicate', async () => {
  const body = { account: 'facebook:1', text: 'once', at: '2099-01-02T00:00:00Z', idempotencyKey: 'run-42' };
  const a = await api('schedule', body);
  const b = await api('schedule', body);
  assert.equal(a.status, 200);
  assert.equal(b.json.id, a.json.id);
});

test('update, list order, cancel', async () => {
  const later = (await api('schedule', { account: 'facebook:1', text: 'later', at: '2099-03-01T00:00:00Z' })).json;
  const sooner = (await api('schedule', { account: 'facebook:1', text: 'sooner', at: '2099-02-01T00:00:00Z' })).json;
  assert.equal((await api('update', { id: later.id, at: 'nope' })).status, 400);
  const moved = await api('update', { id: later.id, at: '2099-01-15T00:00:00Z', text: 'moved' });
  assert.equal(moved.json.text, 'moved');
  const queue = (await api('list', { status: 'queue', limit: 200 })).json.posts.map((p) => p.id);
  assert.ok(queue.indexOf(later.id) < queue.indexOf(sooner.id), 'queue lists soonest first');
  assert.equal((await api('get', { id: later.id })).json.at, '2099-01-15T00:00:00.000Z');
  assert.equal((await api('cancel', { id: sooner.id })).status, 200);
  assert.equal((await api('get', { id: sooner.id })).status, 404);
});

test('roles: tool lists are filtered, and limits are enforced', async () => {
  const sched = (await api('createClient', { name: 'sched', role: 'scheduler', accounts: ['facebook:1'] })).json.token;
  const tools = (await mcp('tools/list', {}, sched)).json.result.tools.map((t) => t.name);
  assert.ok(tools.includes('schedule_post'));
  assert.ok(!tools.includes('post_now') && !tools.includes('create_client_token'));
  assert.equal((await api('postNow', { account: 'facebook:1', text: 'x' }, sched)).status, 403);
  assert.equal((await api('schedule', { account: 'x:3', text: 'x', at: '2099-01-01T00:00:00Z' }, sched)).status, 403);
  const mine = (await api('accounts', {}, sched)).json.accounts.map((a) => a.id);
  assert.deepEqual(mine, ['facebook:1']);
});

test('connector URLs carry the token in the path and stop working when revoked', async () => {
  const { token } = (await api('createClient', { name: 'chat', role: 'viewer' })).json;
  const init = await call(`/mcp/${token}`, { token: null, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } } });
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  const unknown = await call(`/mcp/${token}`, { token: null, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } } });
  assert.match(unknown.json.result.protocolVersion, /^20\d\d-/);
  await api('revokeClient', { name: 'chat' });
  assert.equal((await call(`/mcp/${token}`, { token: null, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 401);
});

test('disconnect_account removes the account', async () => {
  assert.equal((await api('disconnectAccount', { account: 'x:3' })).status, 200);
  const ids = (await api('accounts')).json.accounts.map((a) => a.id);
  assert.ok(!ids.includes('x:3'));
  assert.equal((await api('disconnectAccount', { account: 'x:3' })).status, 404);
});

test('status reports account health', async () => {
  const s = (await api('status')).json;
  assert.ok(s.accounts.every((a) => a.health === 'ok'));
  assert.equal(s.ready, true);
});

test('expired or unknown connect links are refused', async () => {
  const r = await call('/connect/facebook?ticket=000000000000000000000000', { method: 'GET', token: null });
  assert.equal(r.status, 410);
});

test('Meta extras: tag settings are validated, and edit_published needs a live Facebook post', async () => {
  const bad = await api('schedule', { account: 'instagram:2', text: 'x', media: [{ url: 'https://example.com/a.jpg' }], settings: { location_id: 'Mumbai' }, at: '2099-01-01T00:00:00Z' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /location_id/);
  const ok = await api('schedule', { account: 'facebook:1', text: 'hi', settings: { place: '987654' }, at: '2099-01-01T00:00:00Z' });
  assert.equal(ok.status, 200);
  const edit = await api('editPublished', { id: ok.json.id, text: 'new' });
  assert.equal(edit.status, 409, 'a scheduled post is not live yet');
  const tools = (await mcp('tools/list')).json.result.tools.map((t) => t.name);
  for (const t of ['edit_published', 'search_audio', 'get_insights']) assert.ok(tools.includes(t), t);
});

test('a reel with a song, a poll and the AI label passes every check; mistakes are named', async () => {
  const reel = (settings, account = 'instagram:2') => api('schedule', { account, text: 'Camp or final?', media: [{ url: 'https://example.com/v.mp4', type: 'video' }], settings, at: '2099-01-01T00:00:00Z' });
  const ok = await reel({ audio: { id: '587784541076604', audio_volume: 60, video_volume: 100 }, poll: ['CAMP', 'NAVJIVAN'], is_ai_generated: true });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await api('insights', { id: ok.json.id })).status, 409, 'a scheduled post has no numbers yet');
  const noId = await reel({ audio: { audio_id: '587784541076604' } });
  assert.equal(noId.status, 400);
  assert.match(noId.json.error, /audio.*id/);
  assert.match((await reel({ poll: ['A'] })).json.error, /settings\.poll/);
  assert.equal((await reel({ is_ai_generated: true }, 'facebook:1')).status, 200);
  assert.equal((await api('searchAudio', { account: 'facebook:1' })).status, 400);
  assert.equal((await api('searchAudio', { account: 'instagram:9' })).status, 404);
});
