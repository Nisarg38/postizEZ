// The engine Worker (engine/): contract tests per method, the connect flows end
// to end, sealed-state tampering and expiry, error mapping, logging, and its
// config. Every network call is answered by the test (test/engine/harness.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { before, beforeEach, test } from 'node:test';
import { env, form, loadEngine, requests, reset, route } from './engine/harness.mjs';

const REPO = resolve(import.meta.dirname, '..');
let mod, engine;
before(async () => {
  ({ mod, engine } = await loadEngine());
});
beforeEach(() => reset());

const rejects = async (p, code) => {
  await assert.rejects(p, (err) => {
    assert.equal(err.name, 'EngineError');
    assert.equal(err.code, code, err.message);
    assert.ok(err.message.startsWith(`[${code}]`));
    return true;
  });
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', date: new Date().toUTCString() } });
const text = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/plain' } });
const APP = 'https://app.example.com';
const redirect = (p) => `${APP}/integrations/social/${p}`;
const query = (url) => Object.fromEntries(new URL(url).searchParams);

// ── Config: stateless and not public ─────────────────────────────────────────

test('engine config: no storage bindings, no public address', () => {
  const raw = readFileSync(resolve(REPO, 'engine/wrangler.jsonc'), 'utf8');
  const cfg = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1'));
  assert.equal(cfg.workers_dev, false);
  assert.equal(cfg.preview_urls, false);
  for (const k of ['route', 'routes', 'triggers', 'r2_buckets', 'kv_namespaces', 'd1_databases', 'durable_objects', 'queues', 'vectorize', 'hyperdrive', 'workflows', 'analytics_engine_datasets', 'services', 'env']) {
    assert.equal(cfg[k], undefined, `engine/wrangler.jsonc must not set "${k}"`);
  }
  assert.equal(cfg.main, 'src/index.ts');
});

test('fetch answers 404 to everything', async () => {
  for (const req of [new Request('https://engine/'), new Request('https://engine/publish', { method: 'POST', body: '{}' })]) {
    const res = await mod.default.fetch(req, env, {});
    assert.equal(res.status, 404);
  }
  assert.equal(requests.length, 0);
});

test('the self-host edition still lists only its own platforms', async () => {
  // The engine registers Bluesky, Mastodon, LinkedIn and Threads; the self-host PLATFORMS must not grow.
  const src = readFileSync(resolve(REPO, 'src/platforms/index.ts'), 'utf8');
  assert.match(src, /facebook:.*\n.*instagram:.*\n.*x:.*\n.*reddit:/);
  assert.doesNotMatch(src, /bluesky|mastodon|linkedin|threads\.provider|THREADS_/i);
});

// ── validate ─────────────────────────────────────────────────────────────────

test('validate: the platform rules, as Postiz has them', async () => {
  const e = engine();
  assert.deepEqual(await e.validate({ platform: 'mastodon', post: { text: 'hello' } }), { ok: true });
  const long = await e.validate({ platform: 'bluesky', post: { text: 'x'.repeat(301) } });
  assert.equal(long.ok, false);
  assert.match(long.errors[0], /300/);
  const media = await e.validate({ platform: 'bluesky', post: { text: 'hi', media: [1, 2, 3, 4, 5].map((i) => ({ url: `https://cdn.example.com/${i}.png`, type: 'image' })) } });
  assert.equal(media.ok, false);
  assert.ok((await e.validate({ platform: 'x', post: { text: 'a https://example.com/' + 'x'.repeat(400) + ' b' } })).ok, 'X counts a link as 23 characters');
  await rejects(e.validate({ platform: 'myspace', post: { text: 'hi' } }), 'invalid');
  await rejects(e.validate({ platform: 'x', post: { text: 'hi', media: [{ url: 'http://insecure.example.com/a.png', type: 'image' }] } }), 'invalid');
  assert.equal(requests.length, 0, 'validate is offline');
});

// ── Sealed state ─────────────────────────────────────────────────────────────

test('connect context: tampered, foreign, expired or missing-secret blobs are refused', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'bluesky', redirectUri: redirect('bluesky') });
  assert.equal(start.step.kind, 'form');
  assert.match(start.context, /^e1\./);
  assert.doesNotMatch(Buffer.from(start.context.slice(3), 'base64url').toString('latin1'), /bluesky|phase/, 'the context is encrypted');

  const step = (over) => e.connectStep({ platform: 'bluesky', redirectUri: redirect('bluesky'), context: start.context, answer: {}, ...over });
  assert.equal((await step({})).step.kind, 'form', 'the real context works');

  const flip = start.context.slice(0, 10) + (start.context[10] === 'A' ? 'B' : 'A') + start.context.slice(11);
  await rejects(step({ context: flip }), 'expired');
  await rejects(step({ context: start.context.slice(0, -4) }), 'expired');
  await rejects(step({ context: 'e1.' + Buffer.from(JSON.stringify({ phase: 'bluesky' })).toString('base64url') }), 'expired');
  await rejects(step({ context: '' }), 'expired');
  await rejects(step({ redirectUri: 'https://other.example.com/integrations/social/bluesky' }), 'expired');
  await rejects(e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: start.context, answer: {} }), 'expired');
  await rejects(engine({ ...env, ENGINE_SECRET: 'another-secret-0123456789abcdef0123456789' }).connectStep({ platform: 'bluesky', redirectUri: redirect('bluesky'), context: start.context, answer: {} }), 'expired');
  await rejects(engine({ ...env, ENGINE_SECRET: 'short' }).connectStart({ platform: 'bluesky', redirectUri: redirect('bluesky') }), 'not_configured');

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 31 * 60_000;
    await rejects(step({}), 'expired');
  } finally {
    Date.now = realNow;
  }
});

test('redirectUri must be the platform callback on https', async () => {
  const e = engine();
  for (const bad of ['http://app.example.com/integrations/social/x', `${APP}/callback`, `${APP}/integrations/social/linkedin`, `${APP}/integrations/social/x?next=/`, 'not a url']) {
    await rejects(e.connectStart({ platform: 'x', redirectUri: bad }), 'invalid');
  }
  assert.equal(requests.length, 0);
});

// ── Connect flows ────────────────────────────────────────────────────────────

test('connect X: OAuth redirect, then done (OAuth 1.0a)', async () => {
  route(/POST https:\/\/api\.(twitter|x)\.com\/oauth\/request_token/, (r) => {
    // The engine signs X's sign-in itself: every OAuth parameter is in the Authorization header.
    assert.ok(r.headers.authorization.includes(`oauth_callback="${encodeURIComponent(redirect('x'))}"`));
    assert.match(r.headers.authorization, /oauth_consumer_key="test-x-key"/);
    return text('oauth_token=req-token&oauth_token_secret=req-secret&oauth_callback_confirmed=true');
  });
  const e = engine();
  const start = await e.connectStart({ platform: 'x', redirectUri: redirect('x') });
  assert.equal(start.step.kind, 'redirect');
  assert.equal(query(start.step.url).oauth_token, 'req-token');
  assert.doesNotMatch(start.step.url, /req-secret/);

  await rejects(e.connectStep({ platform: 'x', redirectUri: redirect('x'), context: start.context, answer: { oauth_token: 'other', oauth_verifier: 'v' } }), 'expired');

  route(/POST https:\/\/api\.(twitter|x)\.com\/oauth\/access_token/, () => text('oauth_token=user-token&oauth_token_secret=user-secret&user_id=42&screen_name=tester'));
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/users\/me/, () => json({ data: { id: '42', name: 'Tester', username: 'tester', profile_image_url: 'https://pbs.example.com/a.jpg', verified: false } }));
  const done = await e.connectStep({ platform: 'x', redirectUri: redirect('x'), context: start.context, answer: { oauth_token: 'req-token', oauth_verifier: 'verifier' } });
  assert.equal(done.step.kind, 'done');
  assert.equal(done.context, '');
  assert.deepEqual(done.step.tokens, { accessToken: 'user-token:user-secret' });
  assert.deepEqual(done.step.account, { externalId: '42', name: 'Tester', username: 'tester', picture: 'https://pbs.example.com/a.jpg' });
});

test('connect X: a 5xx on the token exchange is asked again, then through the other host name', async () => {
  const e = engine();
  route(/POST https:\/\/api\.twitter\.com\/oauth\/request_token/, () => text('oauth_token=req-token&oauth_token_secret=req-secret&oauth_callback_confirmed=true'));
  const start = await e.connectStart({ platform: 'x', redirectUri: redirect('x') });
  const asked = [];
  route(/POST https:\/\/api\.(twitter|x)\.com\/oauth\/access_token/, (r) => {
    asked.push(new URL(r.url).hostname);
    return asked.length < 3 ? text('{"errors":[{"message":"Internal error","code":131}]}', 500) : text('oauth_token=user-token&oauth_token_secret=user-secret&user_id=42&screen_name=tester');
  });
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/users\/me/, () => json({ data: { id: '42', name: 'Tester', username: 'tester', profile_image_url: 'https://pbs.example.com/a.jpg', verified: false } }));
  const done = await e.connectStep({ platform: 'x', redirectUri: redirect('x'), context: start.context, answer: { oauth_token: 'req-token', oauth_verifier: 'verifier' } });
  assert.deepEqual(asked, ['api.twitter.com', 'api.twitter.com', 'api.x.com']);
  assert.equal(done.step.kind, 'done');
  assert.deepEqual(done.step.tokens, { accessToken: 'user-token:user-secret' });
});

test('a failed sign-in logs the plain words of the refusal, and nothing token-like from it', async () => {
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => (String(chunk).startsWith('engine ') ? (lines.push(String(chunk).trim()), true) : write(chunk, ...rest));
  try {
    const e = engine();
    route(/POST https:\/\/api\.twitter\.com\/oauth\/request_token/, () => text('oauth_token=req-token&oauth_token_secret=req-secret&oauth_callback_confirmed=true'));
    const start = await e.connectStart({ platform: 'x', redirectUri: redirect('x') });
    route(/POST https:\/\/api\.(twitter|x)\.com\/oauth\/access_token/, () => text('Error processing your OAuth request: Invalid oauth_verifier parameter sEcReTtOkEn123 abcdef0123456789abcdef', 401));
    await rejects(e.connectStep({ platform: 'x', redirectUri: redirect('x'), context: start.context, answer: { oauth_token: 'req-token', oauth_verifier: 'verifier' } }), 'platform');
  } finally {
    process.stdout.write = write;
  }
  const line = lines.at(-1);
  assert.match(line, /:http401:.*:n1:api\.twitter\.com_oauth_access_token:w\.Error_processing_your_request_Invalid_parameter:/);
  assert.doesNotMatch(line, /sEcReT|abcdef0123|verifier_/);
});

test('X with an OAuth 2.0 client: connect by PKCE, publish with the bearer token, refresh', async () => {
  const e = engine({ ...env, X_CLIENT_ID: 'x-client', X_CLIENT_SECRET: 'x-client-secret-0123456789' });
  const start = await e.connectStart({ platform: 'x', redirectUri: redirect('x') });
  assert.equal(start.step.kind, 'redirect');
  const q = query(start.step.url);
  assert.match(start.step.url, /^https:\/\/x\.com\/i\/oauth2\/authorize\?/);
  assert.equal(q.client_id, 'x-client');
  assert.equal(q.redirect_uri, redirect('x'));
  assert.equal(q.code_challenge_method, 'S256');
  assert.match(q.scope, /tweet\.write.*offline\.access.*media\.write/);

  await rejects(e.connectStep({ platform: 'x', redirectUri: redirect('x'), context: start.context, answer: { state: 'other', code: 'c' } }), 'expired');

  let exchange;
  route(/POST https:\/\/api\.x\.com\/2\/oauth2\/token/, async (r) => {
    exchange = { auth: r.headers.authorization, form: Object.fromEntries(new URLSearchParams(r.body)) };
    return json({ token_type: 'bearer', expires_in: 7200, access_token: 'bearer-access-token-1', refresh_token: 'refresh-token-000001', scope: 'tweet.write' });
  });
  let meAuth;
  route(/GET https:\/\/api\.x\.com\/2\/users\/me/, (r) => {
    meAuth = r.headers.authorization;
    return json({ data: { id: '42', name: 'Tester', username: 'tester', profile_image_url: 'https://pbs.example.com/a.jpg' } });
  });
  const done = await e.connectStep({ platform: 'x', redirectUri: redirect('x'), context: start.context, answer: { state: q.state, code: 'the-code' } });
  assert.equal(done.step.kind, 'done');
  assert.equal(exchange.auth, 'Basic ' + btoa('x-client:x-client-secret-0123456789'));
  assert.equal(exchange.form.grant_type, 'authorization_code');
  assert.equal(exchange.form.code, 'the-code');
  assert.equal(exchange.form.redirect_uri, redirect('x'));
  assert.ok(exchange.form.code_verifier.length >= 43);
  assert.equal(meAuth, 'Bearer bearer-access-token-1');
  assert.equal(done.step.tokens.accessToken, 'oauth2:bearer-access-token-1');
  assert.equal(done.step.tokens.refreshToken, 'refresh-token-000001');
  assert.ok(done.step.tokens.expiresAt > Date.now() + 7000_000);
  assert.deepEqual(done.step.account, { externalId: '42', name: 'Tester', username: 'tester', picture: 'https://pbs.example.com/a.jpg' });

  // Postiz's publishing code, unchanged, sends the bearer token.
  let tweetAuth;
  route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, (r) => {
    tweetAuth = r.headers.authorization;
    return json({ data: { id: '1900', text: 'hi' } });
  });
  const channel = { platform: 'x', externalId: '42', tokens: done.step.tokens };
  const pub = await e.publish({ channel, post: { text: 'hi' } });
  assert.equal(pub.status, 'published');
  assert.equal(tweetAuth, 'Bearer bearer-access-token-1');

  route(/POST https:\/\/api\.x\.com\/2\/oauth2\/token/, async (r) => {
    exchange = { form: Object.fromEntries(new URLSearchParams(r.body)) };
    return json({ token_type: 'bearer', expires_in: 7200, access_token: 'bearer-access-token-2', refresh_token: 'refresh-token-000002' });
  });
  const fresh = await e.refreshToken({ channel });
  assert.equal(exchange.form.grant_type, 'refresh_token');
  assert.equal(exchange.form.refresh_token, 'refresh-token-000001');
  assert.equal(fresh.accessToken, 'oauth2:bearer-access-token-2');
  assert.equal(fresh.refreshToken, 'refresh-token-000002');
});

test('connect LinkedIn: OAuth redirect, then done with a refresh token', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'linkedin', redirectUri: redirect('linkedin') });
  assert.equal(start.step.kind, 'redirect');
  const q = query(start.step.url);
  assert.equal(q.redirect_uri, redirect('linkedin'));
  assert.equal(q.client_id, 'test-li-id');
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, (r) => {
    const f = form(r.body);
    assert.equal(f.code, 'li-code');
    assert.equal(f.redirect_uri, redirect('linkedin'));
    return json({ access_token: 'li-access', refresh_token: 'li-refresh', expires_in: 5184000, scope: q.scope });
  });
  route(/GET https:\/\/api\.linkedin\.com\/v2\/userinfo/, () => json({ sub: 'abc123', name: 'Li Tester', picture: 'https://media.example.com/li.jpg' }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/me/, () => json({ vanityName: 'litester' }));
  const done = await e.connectStep({ platform: 'linkedin', redirectUri: redirect('linkedin'), context: start.context, answer: { code: 'li-code', state: q.state } });
  assert.equal(done.step.kind, 'done');
  assert.equal(done.step.tokens.accessToken, 'li-access');
  assert.equal(done.step.tokens.refreshToken, 'li-refresh');
  assert.ok(done.step.tokens.expiresAt > Date.now() + 59 * 86400_000);
  assert.equal(done.step.account.externalId, 'abc123');

  // A refused login is reported, not swallowed.
  await rejects(e.connectStep({ platform: 'linkedin', redirectUri: redirect('linkedin'), context: start.context, answer: { error: 'user_cancelled_login', state: q.state } }), 'platform');
});

test('connect LinkedIn: asks only for the basic scopes, and connects without a refresh token or a username', async () => {
  // TODO(linkedin-advertising-api): when the four Advertising API scopes are uncommented in
  // engine/src/platforms.ts, change this test to expect them.
  const e = engine();
  const start = await e.connectStart({ platform: 'linkedin', redirectUri: redirect('linkedin') });
  const q = query(start.step.url);
  assert.deepEqual(q.scope.split(' '), ['openid', 'profile', 'w_member_social']);
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: 'li-access', expires_in: 5184000, scope: 'openid,profile,w_member_social' }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/userinfo/, () => json({ sub: 'abc123', name: 'Li Tester' }));
  // Without r_basicprofile LinkedIn refuses /v2/me.
  route(/GET https:\/\/api\.linkedin\.com\/v2\/me/, () => json({ status: 403, serviceErrorCode: 100, message: 'Not enough permissions to access: me.GET.NO_VERSION' }, 403));
  const done = await e.connectStep({ platform: 'linkedin', redirectUri: redirect('linkedin'), context: start.context, answer: { code: 'li-code', state: q.state } });
  assert.equal(done.step.kind, 'done');
  assert.equal(done.step.tokens.accessToken, 'li-access');
  assert.equal(done.step.account.externalId, 'abc123');
});

test('connect Bluesky: app-password form, re-asked on a bad answer, then done', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'bluesky', redirectUri: redirect('bluesky') });
  assert.deepEqual(start.step.fields.map((f) => f.name), ['handle', 'appPassword', 'service']);
  assert.equal(requests.length, 0);

  const empty = await e.connectStep({ platform: 'bluesky', redirectUri: redirect('bluesky'), context: start.context, answer: { handle: 'me.bsky.social' } });
  assert.equal(empty.step.kind, 'form');
  assert.match(empty.step.error, /app password/);
  const internal = await e.connectStep({ platform: 'bluesky', redirectUri: redirect('bluesky'), context: start.context, answer: { handle: 'me', appPassword: 'p', service: 'http://10.0.0.1' } });
  assert.match(internal.step.error, /public host/);

  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, (r) => {
    const b = JSON.parse(r.body);
    if (b.password !== 'good-app-password') return json({ error: 'AuthenticationRequired', message: 'Invalid identifier or password' }, 401);
    assert.equal(b.identifier, 'me.bsky.social', 'a leading @ is stripped');
    return json({ accessJwt: 'bsky-access', refreshJwt: 'bsky-refresh', handle: 'me.bsky.social', did: 'did:plc:me', active: true });
  });
  route(/GET https:\/\/bsky\.social\/xrpc\/app\.bsky\.actor\.getProfile/, () => json({ did: 'did:plc:me', handle: 'me.bsky.social', displayName: 'Me', avatar: 'https://cdn.bsky.app/me.jpg' }));

  const wrong = await e.connectStep({ platform: 'bluesky', redirectUri: redirect('bluesky'), context: empty.context, answer: { handle: '@me.bsky.social', appPassword: 'wrong' } });
  assert.equal(wrong.step.kind, 'form');
  assert.match(wrong.step.error, /did not accept/);

  const done = await e.connectStep({ platform: 'bluesky', redirectUri: redirect('bluesky'), context: wrong.context, answer: { handle: '@me.bsky.social', appPassword: 'good-app-password' } });
  assert.equal(done.step.kind, 'done');
  assert.deepEqual(done.step.account, { externalId: 'did:plc:me', name: 'Me', username: 'me.bsky.social', picture: 'https://cdn.bsky.app/me.jpg' });
  assert.deepEqual(done.step.tokens, {
    accessToken: 'bsky-access', refreshToken: 'bsky-refresh',
    extra: { service: 'https://bsky.social', identifier: 'me.bsky.social', appPassword: 'good-app-password' },
  });
});

test('connect Mastodon: server form, app registration, redirect, then done', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'mastodon', redirectUri: redirect('mastodon') });
  assert.equal(start.step.kind, 'form');
  for (const bad of ['localhost', '127.0.0.1', 'mastodon', 'a b.social', 'intranet.local']) {
    const r = await e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: start.context, answer: { instance: bad } });
    assert.equal(r.step.kind, 'form', bad);
    assert.ok(r.step.error);
  }
  assert.equal(requests.length, 0, 'bad servers are never contacted');

  route(/POST https:\/\/social\.example\.org\/api\/v1\/apps/, (r) => {
    assert.equal(form(r.body).redirect_uris, redirect('mastodon'));
    return json({ client_id: 'masto-client', client_secret: 'masto-secret' });
  });
  const redir = await e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: start.context, answer: { instance: 'https://Social.Example.org/' } });
  assert.equal(redir.step.kind, 'redirect');
  const q = query(redir.step.url);
  assert.equal(new URL(redir.step.url).host, 'social.example.org');
  assert.equal(q.client_id, 'masto-client');
  assert.equal(q.redirect_uri, redirect('mastodon'));
  assert.doesNotMatch(redir.context + redir.step.url, /masto-secret/);

  route(/POST https:\/\/social\.example\.org\/oauth\/token/, (r) => {
    const f = form(r.body);
    assert.equal(f.client_secret, 'masto-secret');
    assert.equal(f.code, 'masto-code');
    return json({ access_token: 'masto-access' });
  });
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/verify_credentials/, () => json({ id: '1099', username: 'tester', display_name: 'Tester', avatar: 'https://social.example.org/a.png' }));
  const done = await e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: redir.context, answer: { code: 'masto-code', state: q.state } });
  assert.equal(done.step.kind, 'done');
  assert.deepEqual(done.step.tokens, { accessToken: 'masto-access', extra: { instance: 'https://social.example.org' } });
  assert.deepEqual(done.step.account, { externalId: '1099@social.example.org', name: 'Tester', username: 'tester', picture: 'https://social.example.org/a.png', instance: 'social.example.org' });
});

const metaLogin = (scope) => {
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token\?client_id/, (r) => {
    assert.equal(query(r.url).redirect_uri, redirect('facebook'));
    return json({ access_token: 'short-user' });
  });
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token\?grant_type=fb_exchange_token/, () => json({ access_token: 'long-user' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/permissions/, () => json({ data: scope.split(',').map((permission) => ({ permission, status: 'granted' })) }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\?fields=id,name,picture/, () => json({ id: 'u1', name: 'Person' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/businesses/, () => json({ data: [] }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({
    data: [
      { id: 'p1', name: 'Page One', access_token: 'page-one-token', picture: { data: { url: 'https://fb.example.com/p1.jpg' } } },
      { id: 'p2', name: 'Page Two', access_token: 'page-two-token' },
    ],
  }));
};

test('connect Facebook: sign-in, then pick a page, then done with the page token', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook') });
  const q = query(start.step.url);
  metaLogin(q.scope);
  const choose = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: start.context, answer: { code: 'fb-code', state: q.state } });
  assert.equal(choose.step.kind, 'choose');
  assert.deepEqual(choose.step.options, [
    { id: 'p1', label: 'Page One', picture: 'https://fb.example.com/p1.jpg' },
    { id: 'p2', label: 'Page Two' },
  ]);
  assert.doesNotMatch(JSON.stringify(choose), /page-one-token|long-user/, 'no token leaves the engine before done');

  const again = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'p9' } });
  assert.equal(again.step.kind, 'choose');
  assert.ok(again.step.error);

  const done = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'p2' } });
  assert.equal(done.step.kind, 'done');
  assert.deepEqual(done.step.tokens, { accessToken: 'page-two-token' });
  assert.equal(done.step.account.externalId, 'p2');
  assert.equal(done.step.account.name, 'Page Two');
});

test('connect Facebook: several Pages from one login, each with its own Page token', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook') });
  const q = query(start.step.url);
  metaLogin(q.scope);
  const choose = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: start.context, answer: { code: 'fb-code', state: q.state } });
  assert.equal(choose.step.kind, 'choose');
  assert.equal(choose.step.multiple, true, 'Pages can be picked together');
  assert.equal(choose.step.title, 'Choose the Facebook Pages to post as');
  // The same context answers once per Page; each answer is that Page alone.
  const [one, two] = await Promise.all(['p1', 'p2'].map((choice) => e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice } })));
  assert.deepEqual([one.step.kind, two.step.kind], ['done', 'done']);
  assert.deepEqual(one.step.tokens, { accessToken: 'page-one-token' });
  assert.deepEqual(two.step.tokens, { accessToken: 'page-two-token' });
  assert.deepEqual([one.step.account.externalId, two.step.account.externalId], ['p1', 'p2']);
  // Answering one Page again still works (a retry), and a bad pick keeps `multiple`.
  const repeat = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'p1' } });
  assert.deepEqual(repeat.step.tokens, { accessToken: 'page-one-token' });
  const bad = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'p1,p2' } });
  assert.equal(bad.step.kind, 'choose');
  assert.equal(bad.step.multiple, true);
  assert.ok(bad.step.error);
});

test('connect Instagram: sign-in, then pick the linked account', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'instagram', redirectUri: redirect('instagram') });
  const q = query(start.step.url);
  metaLogin(q.scope);
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token\?client_id/, () => json({ access_token: 'short-user' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: 'Page One', instagram_business_account: { id: 'ig1' } }, { id: 'p2', name: 'No IG' }] }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig1\?fields=name,profile_picture_url/, () => json({ name: 'IG One', profile_picture_url: 'https://ig.example.com/1.jpg' }));
  const choose = await e.connectStep({ platform: 'instagram', redirectUri: redirect('instagram'), context: start.context, answer: { code: 'ig-code', state: q.state } });
  assert.equal(choose.step.kind, 'choose');
  assert.deepEqual(choose.step.options.map((o) => o.id), ['ig1']);
  assert.equal(choose.step.multiple, true);

  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\?fields=access_token/, () => json({ access_token: 'ig-page-token', name: 'Page One' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig1\?fields=username/, () => json({ id: 'ig1', name: 'IG One', username: 'igone', profile_picture_url: 'https://ig.example.com/1.jpg' }));
  const done = await e.connectStep({ platform: 'instagram', redirectUri: redirect('instagram'), context: choose.context, answer: { choice: 'ig1' } });
  assert.equal(done.step.kind, 'done');
  assert.match(done.step.tokens.accessToken, /^ig-page-token/); // Postiz keeps the user token alongside
  assert.equal(done.step.account.externalId, 'ig1');
  assert.equal(done.step.account.username, 'igone');
});

test('connect Instagram: several accounts (each on its own Page) from one login, each with its own token', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'instagram', redirectUri: redirect('instagram') });
  const q = query(start.step.url);
  metaLogin(q.scope);
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token\?client_id/, () => json({ access_token: 'short-user' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [
    { id: 'p1', name: 'Page One', instagram_business_account: { id: 'ig1' } },
    { id: 'p2', name: 'Page Two', instagram_business_account: { id: 'ig2' } },
    { id: 'p3', name: 'No IG' },
  ] }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig1\?fields=name,profile_picture_url/, () => json({ name: 'IG One' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig2\?fields=name,profile_picture_url/, () => json({ name: 'IG Two' }));
  const choose = await e.connectStep({ platform: 'instagram', redirectUri: redirect('instagram'), context: start.context, answer: { code: 'ig-code', state: q.state } });
  assert.equal(choose.step.kind, 'choose');
  assert.equal(choose.step.multiple, true);
  assert.equal(choose.step.title, 'Choose the Instagram accounts to post as');
  assert.deepEqual(choose.step.options.map((o) => o.id), ['ig1', 'ig2']);

  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\?fields=access_token/, () => json({ access_token: 'ig-page-one', name: 'Page One' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p2\?fields=access_token/, () => json({ access_token: 'ig-page-two', name: 'Page Two' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig1\?fields=username/, () => json({ id: 'ig1', name: 'IG One', username: 'igone' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig2\?fields=username/, () => json({ id: 'ig2', name: 'IG Two', username: 'igtwo' }));
  const one = await e.connectStep({ platform: 'instagram', redirectUri: redirect('instagram'), context: choose.context, answer: { choice: 'ig1' } });
  const two = await e.connectStep({ platform: 'instagram', redirectUri: redirect('instagram'), context: choose.context, answer: { choice: 'ig2' } });
  assert.deepEqual([one.step.kind, two.step.kind], ['done', 'done']);
  // Each account's token is its own Page's token (Postiz's "<page token>___<user token>").
  assert.match(one.step.tokens.accessToken, /^ig-page-one___/);
  assert.match(two.step.tokens.accessToken, /^ig-page-two___/);
  assert.deepEqual([one.step.account.externalId, two.step.account.externalId], ['ig1', 'ig2']);
  assert.deepEqual([one.step.account.username, two.step.account.username], ['igone', 'igtwo']);
});

// ── publish / continuePublish ────────────────────────────────────────────────

const masto = { platform: 'mastodon', externalId: '1099@social.example.org', tokens: { accessToken: 'masto-access', extra: { instance: 'https://social.example.org' } } };
const bsky = { platform: 'bluesky', externalId: 'did:plc:me', tokens: { accessToken: 'bsky-access', extra: { service: 'https://bsky.social', identifier: 'me.bsky.social', appPassword: 'app-pw' } } };
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm';
/** Mastodon's verify_credentials: the token is the channel's own account. */
const mastoMe = (id = '1099') => route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/verify_credentials/, () => json({ id, username: 'tester' }));
/** The account's DID document in the PLC directory: its repository lives on `pds`. */
const plc = (pds = 'https://bsky.social', did = 'did:plc:me') =>
  route(new RegExp(`GET https://plc\\.directory/${did.replace(/[.:]/g, (c) => `\\${c}`)}$`), () =>
    json({ id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] }));
/** A DID document naming `pds` as the account's PDS, as createSession returns it. */
const didDoc = (pds, did = 'did:plc:me') => ({ id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] });
const bskyLogin = () => {
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, () => json({ accessJwt: 'a', refreshJwt: 'r', handle: 'me.bsky.social', did: 'did:plc:me', active: true }));
};

test('publish Mastodon: one status, with Postiz\'s idempotency key', async () => {
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, (r) => {
    assert.equal(r.headers.authorization, 'Bearer masto-access');
    assert.ok(r.headers['idempotency-key']);
    assert.equal(form(r.body).status, 'Hello fediverse');
    return json({ id: '555' });
  });
  const res = await engine().publish({ channel: masto, post: { text: 'Hello fediverse' } });
  assert.deepEqual(res, { status: 'published', externalId: '555', url: 'https://social.example.org/statuses/555' });
  assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
});

test('publish Bluesky: text post goes out in one call (arm, confirm, create)', async () => {
  bskyLogin();
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord/, (r) => {
    const b = JSON.parse(r.body);
    assert.equal(b.record.text, 'Hello sky');
    return json({ uri: 'at://did:plc:me/app.bsky.feed.post/3kabc', cid: CID });
  });
  const res = await engine().publish({ channel: bsky, post: { text: 'Hello sky' } });
  assert.deepEqual(res, { status: 'published', externalId: 'at://did:plc:me/app.bsky.feed.post/3kabc', url: 'https://bsky.app/profile/did:plc:me/post/3kabc' });
  assert.equal(requests.filter((r) => /createRecord/.test(r.url)).length, 1);
});

test('publish Mastodon with media still processing: pending, then continuePublish finishes it', async () => {
  route(/GET https:\/\/cdn\.example\.com\/v\.mp4/, () => new Response(new Uint8Array(16), { headers: { 'content-type': 'video/mp4', 'content-length': '16' } }));
  route(/POST https:\/\/social\.example\.org\/api\/v1\/media/, () => json({ id: 'm1' }, 202));
  let ready = false;
  route(/GET https:\/\/social\.example\.org\/api\/v1\/media\/m1/, () => (ready ? json({ id: 'm1' }) : json({ id: 'm1' }, 206)));
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, (r) => {
    assert.deepEqual(form(r.body)['media_ids[]'], 'm1');
    return json({ id: '777' });
  });
  const e = engine();
  const first = await e.publish({ channel: masto, post: { text: 'video', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }] } });
  assert.equal(first.status, 'pending');
  assert.ok(first.retryAfterMs > 0);
  assert.equal(requests.filter((r) => /statuses/.test(r.url)).length, 0);

  const still = await e.continuePublish({ channel: masto, pending: first.pending });
  assert.equal(still.status, 'pending');

  // The pending blob is sealed to this channel.
  await rejects(e.continuePublish({ channel: { ...masto, externalId: '1@social.example.org' }, pending: first.pending }), 'expired');
  await rejects(e.continuePublish({ channel: masto, pending: first.pending.slice(0, -3) + 'AAA' }), 'expired');
  const connectCtx = (await e.connectStart({ platform: 'mastodon', redirectUri: redirect('mastodon') })).context;
  await rejects(e.continuePublish({ channel: masto, pending: connectCtx }), 'expired'); // another purpose's blob

  ready = true;
  const done = await e.continuePublish({ channel: masto, pending: still.pending });
  assert.deepEqual(done, { status: 'published', externalId: '777', url: 'https://social.example.org/statuses/777' });
});

test('error mapping: refresh, rate limit, bad body, unclear, network', async () => {
  const e = engine();
  const post = { text: 'hi' };

  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => json({ error: 'The access token is invalid' }, 401));
  assert.deepEqual((await e.publish({ channel: masto, post })).code, 'refresh_token');

  reset();
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => json({ error: 'Validation failed: Text too long' }, 422));
  const bad = await e.publish({ channel: masto, post });
  assert.equal(bad.status, 'failed');
  assert.equal(bad.code, 'bad_body');

  reset();
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => { throw new TypeError('fetch failed'); });
  assert.equal((await e.publish({ channel: masto, post })).status, 'unclear', 'a write with no answer may have landed');

  reset();
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => json({ error: 'oops' }, 502));
  assert.equal((await e.publish({ channel: masto, post })).status, 'unclear', 'a 5xx on a write may have landed');

  reset();
  route(/GET https:\/\/cdn\.example\.com\/a\.png/, () => { throw new TypeError('fetch failed'); });
  const net = await e.publish({ channel: masto, post: { text: 'img', media: [{ url: 'https://cdn.example.com/a.png', type: 'image' }] } });
  assert.deepEqual(net, { status: 'retry', reason: 'network' }, 'nothing was written yet');

  reset();
  bskyLogin();
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord/, () => json({ error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' }, 429));
  const rl = await e.publish({ channel: bsky, post });
  assert.equal(rl.status, 'retry');
  assert.equal(rl.reason, 'rate_limit');

  reset();
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, () => json({ error: 'AuthenticationRequired', message: 'Invalid identifier or password' }, 401));
  assert.equal((await e.publish({ channel: bsky, post })).code, 'refresh_token', 'a revoked app password needs the channel refreshed or reconnected');

  reset();
  bskyLogin();
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord/, () => json({ error: 'InvalidRequest', message: 'Record/text must not be longer than 300 graphemes' }, 400));
  const bb = await e.publish({ channel: bsky, post });
  assert.equal(bb.status, 'failed');
  assert.equal(bb.code, 'bad_body');

  reset();
  assert.deepEqual(await e.publish({ channel: { ...masto, tokens: { accessToken: 'x' } }, post }), { status: 'failed', error: '[invalid] a Mastodon channel needs tokens.extra.instance (its server, e.g. https://mastodon.social)', code: 'invalid' });
  assert.equal((await engine({ ...env, ENGINE_SECRET: undefined }).publish({ channel: masto, post })).code, 'invalid', 'no secret: refused before anything is sent');
  const noKeys = await engine({ ENGINE_SECRET: env.ENGINE_SECRET }).publish({ channel: { platform: 'linkedin', externalId: 'a', tokens: { accessToken: 't' } }, post });
  assert.equal(noKeys.code, 'invalid');
  assert.equal(requests.length, 0);
});

test('error mapping: X answers are judged by their status code', async () => {
  const x = { platform: 'x', externalId: '42', tokens: { accessToken: 'user-token:user-secret' } };
  route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, () => json({ title: 'Forbidden', detail: 'You are not allowed to create a Tweet with duplicate content.', status: 403 }, 403));
  const dup = await engine().publish({ channel: x, post: { text: 'same again' } });
  assert.equal(dup.status, 'failed', JSON.stringify(dup));

  reset();
  route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, () => json({ title: 'Service Unavailable' }, 503));
  assert.equal((await engine().publish({ channel: x, post: { text: 'hi' } })).status, 'unclear');

  reset();
  route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, () => json({ data: { id: '1900', text: 'hi' } }));
  const ok = await engine().publish({ channel: x, post: { text: 'hi' } });
  assert.equal(ok.status, 'published');
  assert.equal(ok.externalId, '1900');
});

// ── checkStatus ──────────────────────────────────────────────────────────────

test('checkStatus: by id, and unknown', async () => {
  const e = engine();
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/555/, () => json({ id: '555', url: 'https://social.example.org/@tester/555', content: '<p>hi</p>', created_at: '2026-11-30T10:00:00.000Z', account: { id: '1099' } }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/556/, () => json({ error: 'Record not found' }, 404));
  mastoMe();
  assert.deepEqual(await e.checkStatus({ channel: masto, externalId: '555' }), { status: 'live', url: 'https://social.example.org/@tester/555' });
  // A Mastodon 404 is also its answer for a status the token cannot see: never proof.
  assert.deepEqual(await e.checkStatus({ channel: masto, externalId: '556' }), { status: 'unknown', error: 'mastodon lookup failed (HTTP 404)' });

  // Bluesky asks the account's own server (no AppView lag).
  plc();
  bskyLogin();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=3kzz/, () => json({ error: 'RecordNotFound', message: 'Could not locate record' }, 400));
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=3kok/, () => json(rec('3kok', 'hi')));
  // RecordNotFound says the record is not on this PDS now, not where an unclear write went: never proof.
  assert.deepEqual(await e.checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3kzz' }), { status: 'unknown', error: 'bluesky lookup failed (HTTP 400)' });
  assert.deepEqual(await e.checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3kok' }), { status: 'live', url: 'https://bsky.app/profile/did:plc:me/post/3kok' });
  assert.equal((await e.checkStatus({ channel: bsky, externalId: 'at://did:plc:other/app.bsky.feed.post/3kok' })).status, 'unknown');

  // Graph's code 100 also means "exists, but this token cannot read it": never proof that it is gone.
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_9/, () => json({ error: { message: 'Unsupported get request', code: 100 } }, 400));
  assert.deepEqual(await e.checkStatus({ channel: { platform: 'facebook', externalId: 'p1', tokens: { accessToken: 'page' } }, externalId: 'p1_9' }), { status: 'unknown', error: 'facebook lookup failed (HTTP 400)' });

  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_8/, () => json({ error: { message: 'Please try again later' } }, 500));
  const unk = await e.checkStatus({ channel: { platform: 'facebook', externalId: 'p1', tokens: { accessToken: 'page' } }, externalId: 'p1_8' });
  assert.equal(unk.status, 'unknown');

  const li = await e.checkStatus({ channel: { platform: 'linkedin', externalId: 'abc', tokens: { accessToken: 't' } }, text: 'hello' });
  assert.equal(li.status, 'unknown');
  assert.equal(requests.filter((r) => r.method !== 'GET').length, 0, 'checkStatus never writes');
});

// ── refreshToken ─────────────────────────────────────────────────────────────

test('refreshToken: the provider refresh, or a clear reconnect', async () => {
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, (r) => {
    assert.equal(form(r.body).refresh_token, 'li-refresh');
    return json({ access_token: 'li-access-2', refresh_token: 'li-refresh-2', expires_in: 3600 });
  });
  route(/GET https:\/\/api\.linkedin\.com\/v2\/me/, () => json({ vanityName: 'v' }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/userinfo/, () => json({ sub: 'abc', name: 'n' }));
  const t = await engine().refreshToken({ channel: { platform: 'linkedin', externalId: 'abc', tokens: { accessToken: 'old', refreshToken: 'li-refresh' } } });
  assert.equal(t.accessToken, 'li-access-2');
  assert.equal(t.refreshToken, 'li-refresh-2');
  assert.ok(t.expiresAt > Date.now() && t.expiresAt <= Date.now() + 3600_000);

  await rejects(engine().refreshToken({ channel: { platform: 'x', externalId: '42', tokens: { accessToken: 'a:b' } } }), 'reconnect');
  await rejects(engine().refreshToken({ channel: masto }), 'reconnect');
});

// ── fetchMetrics ─────────────────────────────────────────────────────────────

test('fetchMetrics: likes and comments where supported', async () => {
  route(/GET https:\/\/public\.api\.bsky\.app\/xrpc\/app\.bsky\.feed\.getPosts/, () => json({ posts: [{ uri: 'at://did:plc:me/app.bsky.feed.post/1', likeCount: 5, replyCount: 2 }] }));
  assert.deepEqual(await engine().fetchMetrics({ channel: bsky, externalIds: ['at://did:plc:me/app.bsky.feed.post/1', 'at://did:plc:me/app.bsky.feed.post/gone'] }), {
    'at://did:plc:me/app.bsky.feed.post/1': { likes: 5, comments: 2 },
  });
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/555/, () => json({ id: '555', favourites_count: 7, replies_count: 1 }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/404/, () => json({}, 404));
  assert.deepEqual(await engine().fetchMetrics({ channel: masto, externalIds: ['555', '404'] }), { 555: { likes: 7, comments: 1 } });
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig-media-1\?fields=like_count/, () => json({ like_count: 9, comments_count: 3 }));
  assert.deepEqual(await engine().fetchMetrics({ channel: { platform: 'instagram', externalId: 'ig1', tokens: { accessToken: 't' } }, externalIds: ['ig-media-1'] }), { 'ig-media-1': { likes: 9, comments: 3 } });
  await rejects(engine().fetchMetrics({ channel: { platform: 'linkedin', externalId: 'abc', tokens: { accessToken: 't' } }, externalIds: ['urn:li:share:1'] }), 'not_supported');
});

// ── Logs ─────────────────────────────────────────────────────────────────────

test('logs carry the method, platform and outcome only', async () => {
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    if (String(chunk).startsWith('engine ')) {
      lines.push(String(chunk));
      return true;
    }
    return write(chunk, ...rest);
  };
  try {
    bskyLogin();
    route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord/, () => json({ error: 'InternalServerError', message: 'secret did:plc:me app-pw' }, 500));
    await engine().publish({ channel: bsky, post: { text: 'Very private text' } });
    await engine().connectStart({ platform: 'bluesky', redirectUri: redirect('bluesky') });
  } finally {
    process.stdout.write = write;
  }
  assert.deepEqual(lines.map((l) => l.trim()), ['engine publish bluesky unclear', 'engine connectStart bluesky form']);
});

// ── Regressions from review ──────────────────────────────────────────────────

test('a create that got a 5xx is never sent again in the same call (Postiz would retry it)', async () => {
  let creates = 0;
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => (++creates === 1 ? json({ error: 'upstream' }, 500) : json({ error: 'The access token is invalid' }, 401)));
  const r = await engine().publish({ channel: masto, post: { text: 'once' } });
  assert.equal(creates, 1);
  assert.equal(r.status, 'unclear', 'not failed/refresh_token: the first create may have landed');
});

test('a Facebook story that fails after its first item went out is unclear, never "post again"', async () => {
  const fb = { platform: 'facebook', externalId: 'p1', tokens: { accessToken: 'page' } };
  let photo = 0;
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/photos/, () => json({ id: `ph${++photo}` }));
  let stories = 0;
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/photo_stories/, () => (++stories === 1 ? json({ post_id: 'story1', success: true }) : json({ error: { message: 'Invalid parameter', code: 100 } }, 400)));
  const r = await engine().publish({ channel: fb, post: { text: '', media: [{ url: 'https://cdn.example.com/1.jpg', type: 'image' }, { url: 'https://cdn.example.com/2.jpg', type: 'image' }], settings: { post_type: 'story' } } });
  assert.equal(stories, 2);
  assert.equal(r.status, 'unclear', JSON.stringify(r));
  assert.match(r.error, /already live/);
});

test('connects for different callers interleave without mixing up their redirects', async () => {
  const e = engine();
  const bases = ['https://one.example.com', 'https://two.example.com/app'];
  const starts = await Promise.all(bases.map((b) => e.connectStart({ platform: 'linkedin', redirectUri: `${b}/integrations/social/linkedin` })));
  starts.forEach((s, i) => assert.equal(query(s.step.url).redirect_uri, `${bases[i]}/integrations/social/linkedin`));

  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, async (r) => {
    await new Promise((ok) => setTimeout(ok, form(r.body).code === 'c0' ? 30 : 0));
    return json({ access_token: `tok-${form(r.body).code}`, scope: query(starts[0].step.url).scope });
  });
  route(/GET https:\/\/api\.linkedin\.com\/v2\/userinfo/, () => json({ sub: 's', name: 'n' }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/me/, () => json({ vanityName: 'v' }));
  const done = await Promise.all(starts.map((s, i) =>
    e.connectStep({ platform: 'linkedin', redirectUri: `${bases[i]}/integrations/social/linkedin`, context: s.context, answer: { code: `c${i}`, state: query(s.step.url).state } })));
  done.forEach((d, i) => assert.equal(d.step.tokens.accessToken, `tok-c${i}`));
  const sentRedirects = requests.filter((r) => /accessToken$/.test(r.url)).map((r) => [form(r.body).code, form(r.body).redirect_uri]).sort();
  assert.deepEqual(sentRedirects, [['c0', `${bases[0]}/integrations/social/linkedin`], ['c1', `${bases[1]}/integrations/social/linkedin`]]);
});

test('Instagram lookups use the page part of the token connect returned', async () => {
  const ig = { platform: 'instagram', externalId: 'ig1', tokens: { accessToken: 'ig-page-token___long-user' } };
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/m1\?fields=permalink/, (r) => {
    assert.equal(query(r.url).access_token, 'ig-page-token');
    return json({ id: 'm1', permalink: 'https://instagram.com/p/m1', media_type: 'IMAGE', timestamp: '2026-11-30T10:00:00+0000' });
  });
  assert.deepEqual(await engine().checkStatus({ channel: ig, externalId: 'm1' }), { status: 'live', url: 'https://instagram.com/p/m1' });
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/m1\?fields=like_count/, (r) => {
    assert.equal(query(r.url).access_token, 'ig-page-token');
    return json({ like_count: 1, comments_count: 0 });
  });
  assert.deepEqual(await engine().fetchMetrics({ channel: ig, externalIds: ['m1'] }), { m1: { likes: 1, comments: 0 } });
});

test('credentials are not sent across origins on a redirect', async () => {
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/77/, () => new Response(null, { status: 302, headers: { location: 'https://evil.example.net/steal' } }));
  route(/evil\.example\.net/, () => json({ id: '77' }));
  const r = await engine().checkStatus({ channel: masto, externalId: '77' });
  assert.equal(r.status, 'unknown');
  assert.equal(requests.filter((q) => /evil/.test(q.url)).length, 0);
});

test('X article drafts are refused (not reported as published)', async () => {
  const x = { platform: 'x', externalId: '42', tokens: { accessToken: 'a:b' } };
  const r = await engine().publish({ channel: x, post: { text: '<p>Draft</p>', settings: { post_type: 'article', article_status: 'draft', title: 't' } } });
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'invalid');
  assert.equal(requests.length, 0);
});

test('a Meta login with many pages still fits in the sealed context', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook') });
  const q = query(start.step.url);
  metaLogin(q.scope);
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({
    data: Array.from({ length: 150 }, (_, i) => ({ id: `p${i}`, name: 'N'.repeat(300), access_token: 't', picture: { data: { url: `https://fb.example.com/${'x'.repeat(900)}` } } })),
  }));
  const choose = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: start.context, answer: { code: 'c', state: q.state } });
  assert.equal(choose.step.kind, 'choose');
  assert.ok(choose.step.options.length > 0);
  assert.ok(choose.context.length < 64_000);
  const again = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'nope' } });
  assert.equal(again.step.kind, 'choose', 'the context it issued is accepted back');
});

test('redirects: same-origin credentialed reads follow, media reads follow anywhere, writes never', async () => {
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/78/, () => new Response(null, { status: 301, headers: { location: '/api/v1/statuses/79' } }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/79/, () => json({ id: '78', url: 'u79', favourites_count: 3, replies_count: 1 }));
  // A status lookup never follows a redirect, even within the origin: unknown.
  assert.deepEqual(await engine().checkStatus({ channel: masto, externalId: '78' }), { status: 'unknown', error: 'mastodon lookup failed (HTTP 301)' });
  // Metrics (never a basis for live or missing) follow it within the origin.
  assert.deepEqual(await engine().fetchMetrics({ channel: masto, externalIds: ['78'] }), { 78: { likes: 3, comments: 1 } });

  reset();
  route(/GET https:\/\/cdn\.example\.com\/a\.png/, () => new Response(null, { status: 302, headers: { location: 'https://files.example.net/a.png' } }));
  route(/GET https:\/\/files\.example\.net\/a\.png/, () => new Response(new Uint8Array(4), { headers: { 'content-type': 'image/png', 'content-length': '4' } }));
  route(/POST https:\/\/social\.example\.org\/api\/v1\/media/, () => json({ id: 'm9' }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/media\/m9/, () => json({ id: 'm9' }));
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => new Response(null, { status: 307, headers: { location: 'https://evil.example.net/statuses' } }));
  route(/evil\.example\.net/, () => json({ id: 'x' }));
  const r = await engine().publish({ channel: masto, post: { text: 'img', media: [{ url: 'https://cdn.example.com/a.png', type: 'image' }] } });
  assert.ok(requests.some((q) => /files\.example\.net/.test(q.url)), 'the media file was fetched from its CDN');
  assert.equal(requests.filter((q) => /evil/.test(q.url)).length, 0);
  assert.equal(r.status, 'unclear', 'a redirected create may have landed');
});

test('a server name containing "upload" gets no exemption', async () => {
  const up = { ...masto, externalId: '1@upload.example.social', tokens: { accessToken: 't', extra: { instance: 'https://upload.example.social' } } };
  let creates = 0;
  route(/POST https:\/\/upload\.example\.social\/api\/v1\/statuses/, () => (++creates === 1 ? json({}, 500) : json({ id: 'dup' })));
  const r = await engine().publish({ channel: up, post: { text: 'hi' } });
  assert.equal(creates, 1);
  assert.equal(r.status, 'unclear');
});

test('a rate-limited create is sent once and reported as retry', async () => {
  let creates = 0;
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => {
    creates++;
    return new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429, headers: { 'retry-after': '120' } });
  });
  const r = await engine().publish({ channel: masto, post: { text: 'hi' } });
  assert.equal(creates, 1);
  assert.deepEqual(r, { status: 'retry', reason: 'rate_limit', retryAfterMs: 120_000 });
});

test('a Facebook Reel that finished is never offered for "publish again"', async () => {
  const fb = { platform: 'facebook', externalId: '1234567', tokens: { accessToken: 'page' } };
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1234567\/video_reels/, (r) => (form(r.body).upload_phase === 'start' ? json({ video_id: '7654321', upload_url: 'https://rupload.facebook.com/video-upload/v25.0/7654321' }) : json({ success: true })));
  route(/POST https:\/\/rupload\.facebook\.com\//, () => json({ success: true }));
  let reads = 0;
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7654321\?/, () => (++reads === 1
    ? json({ error: { message: '(#4) Application request limit reached', code: 4 } }, 400)
    : json({ status: { video_status: 'ready', processing_phase: { status: 'complete' }, publishing_phase: { status: 'complete' } }, published: true })));
  const e = engine();
  const r = await e.publish({ channel: fb, post: { text: 'reel', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }] } });
  assert.equal(r.status, 'pending', JSON.stringify(r));
  const done = await e.continuePublish({ channel: fb, pending: r.pending });
  assert.equal(done.status, 'published');
  assert.equal(done.externalId, '7654321');
  assert.equal(requests.filter((q) => /video_reels/.test(q.url) && form(q.body).upload_phase === 'finish').length, 1);
});

test('X articles must be published, not drafts', async () => {
  const x = { platform: 'x', externalId: '42', tokens: { accessToken: 'a:b' } };
  const r = await engine().publish({ channel: x, post: { text: '<p>A</p>', settings: { post_type: 'article', title: 't' } } });
  assert.equal(r.code, 'invalid');
  assert.equal(requests.length, 0);
});

test('Mastodon connects for different callers interleave without mixing up their redirects', async () => {
  const e = engine();
  const bases = ['https://one.example.com', 'https://two.example.com'];
  const starts = await Promise.all(bases.map((b) => e.connectStart({ platform: 'mastodon', redirectUri: `${b}/integrations/social/mastodon` })));
  route(/POST https:\/\/social\.example\.org\/api\/v1\/apps/, async (r) => {
    const first = form(r.body).redirect_uris.includes('one');
    await new Promise((ok) => setTimeout(ok, first ? 30 : 0));
    return json({ client_id: first ? 'c1' : 'c2', client_secret: 's' });
  });
  const redirs = await Promise.all(starts.map((s, i) =>
    e.connectStep({ platform: 'mastodon', redirectUri: `${bases[i]}/integrations/social/mastodon`, context: s.context, answer: { instance: 'social.example.org' } })));
  redirs.forEach((r, i) => assert.equal(query(r.step.url).redirect_uri, `${bases[i]}/integrations/social/mastodon`));
});

test('Instagram 2207051 on media_publish ("blocked", yet sometimes live) is unclear', async () => {
  const ig = { platform: 'instagram', externalId: '1789', tokens: { accessToken: 'ig-page___user' } };
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1789\/media\?/, () => json({ id: '555' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/555\?/, () => json({ id: '555', status_code: 'FINISHED', status: 'Finished' }));
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1789\/media_publish/, () => json({ error: { message: 'Action is blocked', code: 9, error_subcode: 2207051 } }, 400));
  const r = await engine().publish({ channel: ig, post: { text: 'pic', media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }] } });
  assert.ok(requests.some((q) => /media_publish/.test(q.url)), JSON.stringify(requests.map((q) => q.url)));
  assert.equal(r.status, 'unclear', JSON.stringify(r));
});

test('a refused create that Postiz would retry is sent once, and is unclear', async () => {
  const ig = { platform: 'instagram', externalId: '1789', tokens: { accessToken: 'ig-page___user' } };
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1789\/media\?/, () => json({ id: '555' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/555\?/, () => json({ id: '555', status_code: 'FINISHED' }));
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1789\/media_publish/, () => json({ error: { message: 'An unknown error occurred', code: 1 } }, 400));
  const r = await engine().publish({ channel: ig, post: { text: 'pic', media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }] } });
  assert.equal(requests.filter((q) => /media_publish/.test(q.url)).length, 1);
  assert.equal(r.status, 'unclear', JSON.stringify(r));
});

test('a Facebook post with a place keeps the no-redirect rule for its create', async () => {
  const fb = { platform: 'facebook', externalId: '1234567', tokens: { accessToken: 'page' } };
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1234567\/feed/, () => new Response(null, { status: 307, headers: { location: 'https://graph.facebook.com/v25.0/1234567/feed?again=1' } }));
  const r = await engine().publish({ channel: fb, post: { text: 'here', settings: { place: '110843418940484' } } });
  const feeds = requests.filter((q) => /\/feed/.test(q.url));
  assert.equal(feeds.length, 1);
  assert.match(feeds[0].body, /110843418940484/, 'the place was added');
  assert.equal(r.status, 'unclear');
});

test('Meta token exchanges do not follow a redirect to another host', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook') });
  const q = query(start.step.url);
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token/, () => new Response(null, { status: 302, headers: { location: 'https://evil.example.net/grab' } }));
  route(/evil\.example\.net/, () => json({ access_token: 'stolen' }));
  await assert.rejects(e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: start.context, answer: { code: 'c', state: q.state } }));
  assert.equal(requests.filter((r) => /evil/.test(r.url)).length, 0);
});

test('Retry-After as an HTTP date', async () => {
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => new Response('{}', { status: 429, headers: { 'retry-after': new Date(Date.now() + 300_000).toUTCString() } }));
  const r = await engine().publish({ channel: masto, post: { text: 'hi' } });
  assert.equal(r.status, 'retry');
  assert.ok(r.retryAfterMs > 290_000 && r.retryAfterMs <= 300_000, String(r.retryAfterMs));
});

test('lookups: an answer that is not the expected JSON is unknown, never missing', async () => {
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/555/, () => new Response('<html>proxy</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '555' })).status, 'unknown');
});

// ── checkStatus: `missing` only with proof ───────────────────────────────────
//
// `missing` lets the caller post again, so it comes only from a single-post
// endpoint's documented not-found answer (X by id). `live` comes only from the
// post's own id. Everything else, and any lookup without an id, is `unknown`.

const fb = { platform: 'facebook', externalId: 'p1', tokens: { accessToken: 'page' } };
const li = { platform: 'linkedin', externalId: 'abc', tokens: { accessToken: 't' } };
const xch = { platform: 'x', externalId: '42', tokens: { accessToken: 'user-token:user-secret' } };
const rec = (rkey, text, createdAt = new Date().toISOString()) => ({ uri: `at://did:plc:me/app.bsky.feed.post/${rkey}`, cid: CID, value: { $type: 'app.bsky.feed.post', text, createdAt } });

test('lookups: ambiguous HTTP and provider errors are unknown, never missing', async () => {
  const unknown = async (req, why) => assert.equal((await engine().checkStatus(req)).status, 'unknown', why);
  // A reverse proxy's HTML 404 in front of the single-status endpoint.
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/556/, () => new Response('<html>Not Found</html>', { status: 404, headers: { 'content-type': 'text/html' } }));
  await unknown({ channel: masto, externalId: '556' }, 'an HTML 404');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/557/, () => json({ error: 'Something else' }, 404));
  await unknown({ channel: masto, externalId: '557' }, 'a 404 without Mastodon\'s documented body');
  // Meta code 100 also means "exists, but no permission"; 803 is about aliases.
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_1\?/, () => json({ error: { message: 'Unsupported get request. Object does not exist, cannot be loaded due to missing permissions', code: 100, error_subcode: 33 } }, 400));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_2\?/, () => json({ error: { message: 'Some of the aliases you requested do not exist', code: 803 } }, 404));
  await unknown({ channel: fb, externalId: 'p1_1' }, 'Graph code 100');
  await unknown({ channel: fb, externalId: 'p1_2' }, 'Graph code 803');
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig9\?/, () => json({ error: { message: 'does not exist', code: 100 } }, 400));
  await unknown({ channel: { platform: 'instagram', externalId: 'ig1', tokens: { accessToken: 'a___b' } }, externalId: 'ig9' }, 'Instagram code 100');
  route(/GET https:\/\/api\.linkedin\.com\/rest\/posts\//, () => json({ status: 404, message: 'Not found' }, 404));
  await unknown({ channel: li, externalId: 'urn:li:share:9' }, 'LinkedIn 404');
  // Bluesky's RecordNotFound counts only from getRecord, with its documented 400.
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=a404/, () => json({ error: 'RecordNotFound' }, 404));
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=ahtml/, () => new Response('{"error":"RecordNotFound"}', { status: 400, headers: { 'content-type': 'text/html' } }));
  await unknown({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/a404' }, 'RecordNotFound with a 404');
  await unknown({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/ahtml' }, 'RecordNotFound not as JSON');
  // X: only its documented resource-not-found for this tweet id is missing.
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/tweets\/111/, () => json({ errors: [{ type: 'https://api.twitter.com/2/problems/resource-not-found', resource_type: 'tweet', resource_id: '111', parameter: 'id', value: '111', title: 'Not Found Error' }] }));
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/tweets\/112/, () => json({ errors: [{ type: 'https://api.twitter.com/2/problems/not-authorized-for-resource', resource_type: 'tweet', resource_id: '112' }] }));
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/tweets\/113/, () => json({ title: 'Not Found' }, 404));
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/tweets\/114/, () => json({ data: { id: '114', text: 'hi' } }));
  assert.deepEqual(await engine().checkStatus({ channel: xch, externalId: '111' }), { status: 'missing' });
  await unknown({ channel: xch, externalId: '112' }, 'X not authorized');
  await unknown({ channel: xch, externalId: '113' }, 'X HTTP 404');
  assert.deepEqual(await engine().checkStatus({ channel: xch, externalId: '114' }), { status: 'live', url: 'https://x.com/i/status/114' });
  // The documented answers still are missing.
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/558/, () => json({ error: 'Record not found' }, 404));
  mastoMe();
  await unknown({ channel: masto, externalId: '558' }, 'Mastodon\'s 404, even for the account\'s own token: the id may be another account\'s private status');
  bskyLogin();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=agone/, () => json({ error: 'RecordNotFound', message: 'Could not locate record' }, 400));
  await unknown({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/agone' }, 'even the documented RecordNotFound (the account may have moved)');
  assert.equal(requests.filter((r) => r.method !== 'GET').length, 0);
});

test('Bluesky lookups ask the PDS in the DID document, not the login server', async () => {
  const moved = { ...bsky, tokens: { ...bsky.tokens, extra: { ...bsky.tokens.extra, service: 'https://login.example.com' } } };
  plc('https://pds.example.net');
  route(/GET https:\/\/pds\.example\.net\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=3kok/, () => json(rec('3kok', 'hi')));
  route(/GET https:\/\/pds\.example\.net\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=3kzz/, () => json({ error: 'RecordNotFound' }, 400));
  route(/login\.example\.com\/xrpc\/com\.atproto\.repo/, () => json({ error: 'RecordNotFound' }, 400));
  assert.deepEqual(await engine().checkStatus({ channel: moved, externalId: 'at://did:plc:me/app.bsky.feed.post/3kok' }), { status: 'live', url: 'https://bsky.app/profile/did:plc:me/post/3kok' });
  assert.equal((await engine().checkStatus({ channel: moved, externalId: 'at://did:plc:me/app.bsky.feed.post/3kzz' })).status, 'unknown');
  assert.equal(requests.filter((r) => /login\.example\.com\/xrpc\/com\.atproto\.repo/.test(r.url)).length, 0, 'the login server\'s repository is never read');


  // No authoritative host: unknown.
  const plcDoc = (doc, status = 200) => route(/GET https:\/\/plc\.directory\//, () => json(doc, status));
  const ask = () => engine().checkStatus({ channel: moved, externalId: 'at://did:plc:me/app.bsky.feed.post/3kzz' });
  for (const [doc, status, why] of [
    [{ error: 'busy' }, 500, 'the directory failed'],
    [{ id: 'did:plc:other', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.net' }] }, 200, 'another DID'],
    [{ id: 'did:plc:me', service: [] }, 200, 'no PDS'],
    [{ id: 'did:plc:me', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'http://pds.example.net' }] }, 200, 'not https'],
    [{ id: 'did:plc:me', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://10.0.0.1' }] }, 200, 'not a public host'],
    [{ id: 'did:plc:me', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://a.example.net' }, { id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://b.example.net' }] }, 200, 'two PDSes'],
  ]) {
    reset();
    plcDoc(doc, status);
    route(/pds\.example\.net|a\.example\.net|b\.example\.net/, () => json({ error: 'RecordNotFound' }, 400));
    assert.equal((await ask()).status, 'unknown', why);
  }
  reset();
  route(/GET https:\/\/plc\.directory\//, () => new Response(null, { status: 302, headers: { location: 'https://evil.example.net/did' } }));
  route(/evil/, () => json({ id: 'did:plc:me', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://evil.example.net' }] }));
  assert.equal((await ask()).status, 'unknown', 'a redirected directory answer');
  assert.equal(requests.filter((r) => /evil/.test(r.url)).length, 0);
  // did:web resolves through its own domain.
  reset();
  const web = { ...bsky, externalId: 'did:web:me.example.com' };
  route(/GET https:\/\/me\.example\.com\/\.well-known\/did\.json/, () => json({ id: 'did:web:me.example.com', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.net' }] }));
  route(/GET https:\/\/pds\.example\.net\/xrpc\/com\.atproto\.repo\.getRecord/, () => json({ uri: 'at://did:web:me.example.com/app.bsky.feed.post/3k', value: { $type: 'app.bsky.feed.post', text: 'x', createdAt: new Date().toISOString() } }));
  assert.equal((await engine().checkStatus({ channel: web, externalId: 'at://did:web:me.example.com/app.bsky.feed.post/3k' })).status, 'live');
});

test('lookups: malformed answers by id are unknown', async () => {
  plc();
  // By id: a record must come back, for the URI asked.
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=e1/, () => json({}));
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=e2/, () => json(rec('other', 'x')));
  assert.equal((await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/e1' })).status, 'unknown', '200 {}');
  assert.equal((await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/e2' })).status, 'unknown', 'another record');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/600/, () => json({}));
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '600' })).status, 'unknown', 'Mastodon 200 {}');
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_5\?/, () => json({ permalink_url: 'https://fb.example.com/p' }));
  assert.equal((await engine().checkStatus({ channel: fb, externalId: 'p1_5' })).status, 'unknown', 'Graph answer without the id');
});

test('Bluesky lookups never follow a redirect', async () => {
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord/, () => new Response(null, { status: 302, headers: { location: 'https://evil.example.net/xrpc/com.atproto.repo.getRecord' } }));
  route(/evil/, () => json({ error: 'RecordNotFound' }, 400));

  const r = await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3k' });
  assert.deepEqual(r, { status: 'unknown', error: 'bluesky lookup failed (HTTP 302)' });
  assert.equal(requests.filter((q) => !/plc\.directory/.test(q.url)).length, 1, 'exactly one request to the PDS, none to the redirect target');
});

test('lookup errors are a fixed diagnostic: platform and HTTP status, nothing the platform said', async () => {
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/700/, () => text('upstream error for Bearer masto-access token=masto-access masto-access', 500));
  const r = await engine().checkStatus({ channel: masto, externalId: '700' });
  assert.deepEqual(r, { status: 'unknown', error: 'mastodon lookup failed (HTTP 500)' });
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_7\?/, () => json({ error: { message: 'Invalid OAuth access token: page', code: 190 } }, 401));
  assert.deepEqual(await engine().checkStatus({ channel: fb, externalId: 'p1_7' }), { status: 'unknown', error: 'facebook lookup failed (HTTP 401)' });
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/701/, () => { throw new Error('connect ECONNREFUSED masto-access'); });
  assert.deepEqual(await engine().checkStatus({ channel: masto, externalId: '701' }), { status: 'unknown', error: 'mastodon lookup failed' });
});

test('a Reel whose cover upload fails is pending, then published with the warning', async () => {
  const page = { platform: 'facebook', externalId: '1234567', tokens: { accessToken: 'page' } };
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1234567\/video_reels/, (r) => (form(r.body).upload_phase === 'start' ? json({ video_id: '7654321', upload_url: 'https://rupload.facebook.com/video-upload/v25.0/7654321' }) : json({ success: true })));
  route(/POST https:\/\/rupload\.facebook\.com\//, () => json({ success: true }));
  route(/GET https:\/\/cdn\.example\.com\/cover\.jpg/, () => new Response(new Uint8Array(8), { headers: { 'content-type': 'image/jpeg' } }));
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/7654321\/thumbnails/, () => json({ error: { message: 'Invalid image', code: 100 } }, 400));
  let reads = 0;
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7654321\?/, () => (++reads === 1
    ? json({ status: { video_status: 'processing', processing_phase: { status: 'in_progress' }, publishing_phase: { status: 'not_started' } }, published: false })
    : json({ status: { video_status: 'ready', processing_phase: { status: 'complete' }, publishing_phase: { status: 'complete' } }, published: true })));
  const e = engine();
  const r = await e.publish({ channel: page, post: { text: 'reel', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video', thumbnail: 'https://cdn.example.com/cover.jpg' }] } });
  assert.equal(r.status, 'pending', JSON.stringify(r));
  assert.equal(requests.filter((q) => /thumbnails/.test(q.url)).length, 1);
  const done = await e.continuePublish({ channel: page, pending: r.pending });
  assert.equal(done.status, 'published', JSON.stringify(done));
  assert.equal(done.externalId, '7654321');
  assert.equal(done.warning, 'the post is live on facebook, but its cover image was not set');
});

// ── Per-call app credentials ─────────────────────────────────────────────────

const APP_A = { clientId: 'appAid0001', clientSecret: 'appAsecretValue00001' };
const APP_B = { clientId: 'appBid0002', clientSecret: 'appBsecretValue00002' };
const META_A = { clientId: '1000000001', clientSecret: 'metaAsecretValue0001' };
const META_B = { clientId: '1000000002', clientSecret: 'metaBsecretValue0002' };
const SECRET = /app[AB]secretValue|meta[AB]secretValue/;
const consumerKey = (r) => /oauth_consumer_key="([^"]+)"/.exec(r.headers.authorization || '')?.[1];
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

test('per-call app: interleaved X publishes each sign with their own app, without touching the environment', async () => {
  let n = 0;
  route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, async (r) => {
    const key = consumerKey(r);
    await pause(key === APP_A.clientId ? 40 : key === APP_B.clientId ? 10 : 0);
    return json({ data: { id: `t-${key}-${++n}`, text: 'x' } });
  });
  const e = engine();
  const calls = [APP_A, APP_B, undefined, APP_A, APP_B];
  const results = await Promise.all(calls.map((app, i) => e.publish({ channel: xch, post: { text: `post ${i}` }, ...(app ? { app } : {}) })));
  results.forEach((r) => assert.equal(r.status, 'published', JSON.stringify(r)));
  const keys = requests.filter((q) => /2\/tweets/.test(q.url)).map((q) => [JSON.parse(q.body).text, consumerKey(q)]).sort();
  assert.deepEqual(keys, [['post 0', APP_A.clientId], ['post 1', APP_B.clientId], ['post 2', 'test-x-key'], ['post 3', APP_A.clientId], ['post 4', APP_B.clientId]]);
  // The signature uses the secret, but no request carries it, and the environment never held it.
  for (const q of requests) assert.doesNotMatch(JSON.stringify(q), SECRET);
  assert.equal(process.env.X_API_KEY, 'test-x-key');
  assert.equal(process.env.X_API_SECRET, 'test-x-secret');
  assert.doesNotMatch(JSON.stringify(process.env), /app[AB]|meta[AB]/);

  // checkStatus and fetchMetrics on X sign with the call's app too.
  reset();
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/tweets\/114/, () => json({ data: { id: '114', text: 'hi' } }));
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/tweets\?/, () => json({ data: [{ id: '114', public_metrics: { like_count: 2, reply_count: 1 } }] }));
  await Promise.all([
    e.checkStatus({ channel: xch, externalId: '114', app: APP_A }),
    e.fetchMetrics({ channel: xch, externalIds: ['114'], app: APP_B }),
    e.checkStatus({ channel: xch, externalId: '114' }),
  ]);
  assert.deepEqual(requests.map((q) => [new URL(q.url).pathname, consumerKey(q)]).sort(), [['/2/tweets', APP_B.clientId], ['/2/tweets/114', APP_A.clientId], ['/2/tweets/114', 'test-x-key']]);
});

test('per-call app: works without engine keys, and interleaved LinkedIn connects keep their own app', async () => {
  const bare = engine({ ENGINE_SECRET: env.ENGINE_SECRET });
  await rejects(bare.connectStart({ platform: 'linkedin', redirectUri: redirect('linkedin') }), 'not_configured');
  const apps = [APP_A, APP_B];
  const starts = await Promise.all(apps.map((app) => bare.connectStart({ platform: 'linkedin', redirectUri: redirect('linkedin'), app })));
  starts.forEach((s, i) => assert.equal(query(s.step.url).client_id, apps[i].clientId));
  for (const s of starts) {
    assert.doesNotMatch(JSON.stringify(s), SECRET);
    assert.doesNotMatch(Buffer.from(s.context.slice(3), 'base64url').toString('latin1'), /app[AB]|meta[AB]/, 'the sealed context is encrypted');
  }

  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, async (r) => {
    const f = form(r.body);
    await pause(f.client_id === APP_A.clientId ? 40 : 0);
    return json({ access_token: `tok-${f.client_id}`, refresh_token: 'rt', expires_in: 3600, scope: query(starts[0].step.url).scope });
  });
  route(/GET https:\/\/api\.linkedin\.com\/v2\/userinfo/, () => json({ sub: 's', name: 'n' }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/me/, () => json({ vanityName: 'v' }));
  // The app travels in the sealed context: connectStep needs no app, or the same one.
  const done = await Promise.all(starts.map((s, i) =>
    bare.connectStep({ platform: 'linkedin', redirectUri: redirect('linkedin'), context: s.context, answer: { code: `c${i}`, state: query(s.step.url).state }, ...(i ? { app: apps[i] } : {}) })));
  done.forEach((d, i) => assert.equal(d.step.tokens.accessToken, `tok-${apps[i].clientId}`));
  const sent = requests.filter((r) => /accessToken$/.test(r.url)).map((r) => [form(r.body).code, form(r.body).client_id, form(r.body).client_secret]).sort();
  assert.deepEqual(sent, [['c0', APP_A.clientId, APP_A.clientSecret], ['c1', APP_B.clientId, APP_B.clientSecret]]);

  // Another app (or none, for a connect that has one) is refused.
  const q = query(starts[0].step.url);
  await rejects(bare.connectStep({ platform: 'linkedin', redirectUri: redirect('linkedin'), context: starts[0].context, answer: { code: 'c', state: q.state }, app: APP_B }), 'invalid');
  const plain = await engine().connectStart({ platform: 'linkedin', redirectUri: redirect('linkedin') });
  await rejects(engine().connectStep({ platform: 'linkedin', redirectUri: redirect('linkedin'), context: plain.context, answer: { code: 'c', state: query(plain.step.url).state }, app: APP_A }), 'invalid');

  // refreshToken uses the call's app.
  reset();
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, (r) => json({ access_token: `fresh-${form(r.body).client_id}`, expires_in: 3600 }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/userinfo/, () => json({ sub: 's', name: 'n' }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/me/, () => json({ vanityName: 'v' }));
  const t = await bare.refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } }, app: APP_B });
  assert.equal(t.accessToken, `fresh-${APP_B.clientId}`);
  assert.equal(form(requests.find((r) => /accessToken$/.test(r.url)).body).client_secret, APP_B.clientSecret);
});

test('per-call app: a Meta connect keeps its app through the page pick', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook'), app: META_A });
  const q = query(start.step.url);
  assert.equal(q.client_id, META_A.clientId);
  metaLogin(q.scope);
  const choose = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: start.context, answer: { code: 'fb-code', state: q.state } });
  const exchange = requests.filter((r) => /oauth\/access_token/.test(r.url)).map((r) => query(r.url));
  assert.ok(exchange.length >= 1);
  for (const x of exchange) {
    assert.equal(x.client_id, META_A.clientId);
    assert.equal(x.client_secret, META_A.clientSecret);
  }
  assert.doesNotMatch(JSON.stringify(choose), SECRET);
  await rejects(e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'p2' }, app: META_B }), 'invalid');
  const done = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'p2' } });
  assert.equal(done.step.kind, 'done');
});

test('per-call app: a pending publish continues only with the app it started with', async () => {
  const page = { platform: 'facebook', externalId: '1234567', tokens: { accessToken: 'page' } };
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1234567\/video_reels/, (r) => (form(r.body).upload_phase === 'start' ? json({ video_id: '7654321', upload_url: 'https://rupload.facebook.com/video-upload/v25.0/7654321' }) : json({ success: true })));
  route(/POST https:\/\/rupload\.facebook\.com\//, () => json({ success: true }));
  let reads = 0;
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7654321\?/, () => (++reads === 1
    ? json({ status: { video_status: 'processing', publishing_phase: { status: 'not_started' } }, published: false })
    : json({ status: { video_status: 'ready', processing_phase: { status: 'complete' }, publishing_phase: { status: 'complete' } }, published: true })));
  const e = engine();
  const r = await e.publish({ channel: page, post: { text: 'reel', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }] }, app: META_A });
  assert.equal(r.status, 'pending', JSON.stringify(r));
  await rejects(e.continuePublish({ channel: page, pending: r.pending }), 'expired');
  await rejects(e.continuePublish({ channel: page, pending: r.pending, app: META_B }), 'expired');
  assert.equal((await e.continuePublish({ channel: page, pending: r.pending, app: META_A })).status, 'published');
});

test('per-call app: refused where it does not apply or is malformed, without echoing it', async () => {
  const e = engine();
  const bad = { clientId: 'id', clientSecret: 'has spaces secret-value' };
  const r = await e.publish({ channel: xch, post: { text: 'hi' }, app: bad });
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'invalid');
  assert.doesNotMatch(JSON.stringify(r), SECRET);
  for (const app of [{ clientId: 'id' }, 'id:secret', { clientId: '', clientSecret: 's' }, { clientId: 'a\r\nb', clientSecret: 's' }]) {
    assert.equal((await e.publish({ channel: xch, post: { text: 'hi' }, app })).code, 'invalid', JSON.stringify(app));
  }
  assert.equal((await e.publish({ channel: masto, post: { text: 'hi' }, app: APP_A })).code, 'invalid', 'Mastodon has no app keys');
  await rejects(e.connectStart({ platform: 'bluesky', redirectUri: redirect('bluesky'), app: APP_A }), 'invalid');
  await rejects(e.checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/1', app: APP_A }), 'invalid');
  await rejects(e.refreshToken({ channel: xch, app: { clientId: 'x' } }), 'invalid');
  assert.equal(requests.length, 0, 'nothing was sent');
});

test('per-call app: a secret echoed by the platform is not returned or logged', async () => {
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    if (String(chunk).startsWith('engine ')) {
      lines.push(String(chunk));
      return true;
    }
    return write(chunk, ...rest);
  };
  try {
    const e = engine();
    const start = await e.connectStart({ platform: 'linkedin', redirectUri: redirect('linkedin'), app: APP_A });
    route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, (r) => json({ error: 'invalid_client', error_description: `bad client secret ${form(r.body).client_secret} (plain)` }, 401));
    // The request carries no app: the secret is only in the sealed context, and is still cut out.
    await assert.rejects(e.connectStep({ platform: 'linkedin', redirectUri: redirect('linkedin'), context: start.context, answer: { code: 'c', state: query(start.step.url).state } }), (err) => {
      assert.doesNotMatch(String(err.message), SECRET);
      return true;
    });
    route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, () => json({ title: 'Forbidden', detail: `app ${APP_B.clientSecret} is suspended` }, 403));
    const r = await e.publish({ channel: xch, post: { text: 'hi' }, app: APP_B });
    assert.equal(r.status, 'failed');
    assert.doesNotMatch(JSON.stringify(r), SECRET);
    route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ error: `no such secret ${APP_A.clientSecret}` }, 500));
    await assert.rejects(e.refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } }, app: APP_A }), (err) => {
      assert.doesNotMatch(String(err.message), SECRET);
      return true;
    });
  } finally {
    process.stdout.write = write;
  }
  assert.ok(lines.length >= 3);
  for (const l of lines) assert.doesNotMatch(l, /app[AB]|meta[AB]/);
});

// ── Regressions from the second review ───────────────────────────────────────

import { createHmac } from 'node:crypto';
/** Checks an OAuth 1.0a HMAC-SHA1 signature against the app secret it should have been signed with. */
const signedWith = (r, consumerSecret, tokenSecret) => {
  const pct = (v) => encodeURIComponent(v).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const oauth = Object.fromEntries([...r.headers.authorization.slice(6).matchAll(/([\w]+)="([^"]*)"/g)].map((m) => [m[1], decodeURIComponent(m[2])]));
  const u = new URL(r.url);
  const params = [...Object.entries(oauth).filter(([k]) => k !== 'oauth_signature'), ...u.searchParams.entries()].map(([k, v]) => [pct(k), pct(v)]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const base = [r.method, pct(u.origin + u.pathname), pct(params.map(([k, v]) => `${k}=${v}`).join('&'))].join('&');
  return createHmac('sha1', `${pct(consumerSecret)}&${pct(tokenSecret)}`).update(base).digest('base64') === oauth.oauth_signature;
};

test('X lookups: absence needs a direct 200 JSON answer; requests are signed with the call\'s app', async () => {
  const gone = { errors: [{ type: 'https://api.twitter.com/2/problems/resource-not-found', resource_type: 'tweet', resource_id: '111', parameter: 'id', value: '111' }] };
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, () => new Response(JSON.stringify(gone), { status: 302, headers: { 'content-type': 'application/json', location: 'https://api.x.com/2/tweets/112' } }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'unknown', 'a redirect');
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, () => new Response(JSON.stringify(gone), { status: 200, headers: { 'content-type': 'text/plain; note=application/json' } }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'unknown', 'not declared JSON');
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, () => json(gone, 404));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'unknown', 'a 404');
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, (r) => {
    assert.ok(signedWith(r, APP_A.clientSecret, 'user-secret'), 'signed with the per-call secret');
    return json(gone);
  });
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111', app: APP_A })).status, 'missing');
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, (r) => {
    assert.ok(signedWith(r, 'test-x-secret', 'user-secret'), 'signed with the engine secret');
    return json(gone);
  });
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'missing');
});

test('Bluesky: the DID document must pass the SDK\'s checks', async () => {
  const doc = (extra) => route(/GET https:\/\/plc\.directory\//, () => json({ id: 'did:plc:me', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.net' }], ...extra }));
  route(/pds\.example\.net\/xrpc\/com\.atproto\.repo\.getRecord/, () => json({ error: 'RecordNotFound' }, 400));
  const ask = () => engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3k' });
  doc({ alsoKnownAs: 'not-a-list' });
  assert.equal((await ask()).status, 'unknown', 'a document the SDK would reject (so it would write to the login server)');
  doc({ service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.net' }, { id: 5 }] });
  assert.equal((await ask()).status, 'unknown', 'a malformed service entry');
  doc({});
  assert.equal((await ask()).status, 'unknown', 'a valid document, and RecordNotFound: still not proof');
});

test('per-call app: null is not "none", and secrets that could change a URL are refused', async () => {
  for (const app of [null, { clientId: '1000000001', clientSecret: 'abc&redirect_uri=x' }, { clientId: '10&x=1', clientSecret: 'metaAsecretValue0001' }, { clientId: '1000000001', clientSecret: 'short' }]) {
    await rejects(engine().connectStart({ platform: 'facebook', redirectUri: redirect('facebook'), app }), 'invalid');
  }
  assert.equal((await engine().publish({ channel: xch, post: { text: 'hi' }, app: null })).code, 'invalid');
  assert.equal(requests.length, 0);
});

test('per-call app: diagnostics lose the secret (also encoded, also past 2000 characters); ids and status do not', async () => {
  // An id that happens to equal the secret is returned as it is.
  route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, () => json({ data: { id: APP_A.clientSecret, text: 'x' } }));
  // A post id carrying the secret: it may be live, but the id is not returned, so the post is checked by hand.
  const pub = await engine().publish({ channel: xch, post: { text: 'hi' }, app: APP_A });
  assert.deepEqual(pub, { status: 'unclear', error: 'the platform answered with an unexpected post id; check the post by hand', reason: 'unknown' });

  const LI = { clientId: 'liClient01', clientSecret: 'liSecret==value12' };
  const e = engine();
  const start = await e.connectStart({ platform: 'linkedin', redirectUri: redirect('linkedin'), app: LI });
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ error: 'invalid_client', error_description: `${'x'.repeat(1985)} ${encodeURIComponent(LI.clientSecret)} ${LI.clientSecret}` }, 401));
  await assert.rejects(e.connectStep({ platform: 'linkedin', redirectUri: redirect('linkedin'), context: start.context, answer: { code: 'c', state: query(start.step.url).state } }), (err) => {
    for (const part of [LI.clientSecret, encodeURIComponent(LI.clientSecret), LI.clientSecret.slice(0, 8)]) assert.ok(!err.message.includes(part), part);
    return true;
  });
  // A token that carries the secret is refused, not returned.
  reset();
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: `t-${LI.clientSecret}`, expires_in: 3600 }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/(userinfo|me)/, () => json({ sub: 's', name: 'n', vanityName: 'v' }));
  await rejects(e.refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } }, app: LI }), 'platform');
});

test('per-call app: a pending blob follows the client id, so a rotated secret can continue it', async () => {
  const page = { platform: 'facebook', externalId: '1234567', tokens: { accessToken: 'page' } };
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1234567\/video_reels/, (r) => (form(r.body).upload_phase === 'start' ? json({ video_id: '7654321', upload_url: 'https://rupload.facebook.com/video-upload/v25.0/7654321' }) : json({ success: true })));
  route(/POST https:\/\/rupload\.facebook\.com\//, () => json({ success: true }));
  let reads = 0;
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7654321\?/, () => (++reads === 1
    ? json({ status: { video_status: 'processing', publishing_phase: { status: 'not_started' } }, published: false })
    : json({ status: { video_status: 'ready', processing_phase: { status: 'complete' }, publishing_phase: { status: 'complete' } }, published: true })));
  const r = await engine().publish({ channel: page, post: { text: 'reel', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }] }, app: META_A });
  assert.equal(r.status, 'pending');
  const rotated = { clientId: META_A.clientId, clientSecret: 'metaArotatedSecret01' };
  assert.equal((await engine().continuePublish({ channel: page, pending: r.pending, app: rotated })).status, 'published');
});

// ── Regressions from the third review ────────────────────────────────────────

test('per-call app: secrets cut at a truncation boundary, inside tokens, in carried warnings, and malformed input', async () => {
  // X's error carries the platform's body, cut at 2000 characters: wherever the cut falls, no start of the secret is left.
  for (const pad of [1940, 1945, 1950, 1955, 1960]) {
    reset();
    route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, () => json({ title: 'Forbidden', detail: `${'y'.repeat(pad)}${APP_A.clientSecret}${'z'.repeat(40)}` }, 403));
    const r = await engine().publish({ channel: xch, post: { text: 'hi' }, app: APP_A });
    assert.equal(r.status, 'failed');
    for (let k = 3; k <= APP_A.clientSecret.length; k++) assert.ok(!r.error.includes(APP_A.clientSecret.slice(0, k) + 'z') && !r.error.endsWith(APP_A.clientSecret.slice(0, k)), `pad ${pad}, ${k} characters`);
  }

  // A LinkedIn secret with JSON-escaped characters, inside a returned token: refused.
  reset();
  const LI = { clientId: 'liClient01', clientSecret: 'li"Secret\\value1' };
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: `t-${LI.clientSecret}`, expires_in: 3600 }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/(userinfo|me)/, () => json({ sub: 's', name: 'n', vanityName: 'v' }));
  await rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } }, app: LI }), 'platform');

  // A Reel cover warning that echoes the secret is redacted when sealed: continuing with a rotated secret does not bring it back.
  reset();
  const page = { platform: 'facebook', externalId: '1234567', tokens: { accessToken: 'page' } };
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1234567\/video_reels/, (r) => (form(r.body).upload_phase === 'start' ? json({ video_id: '7654321', upload_url: 'https://rupload.facebook.com/video-upload/v25.0/7654321' }) : json({ success: true })));
  route(/POST https:\/\/rupload\.facebook\.com\//, () => json({ success: true }));
  route(/GET https:\/\/cdn\.example\.com\/cover\.jpg/, () => new Response(new Uint8Array(8), { headers: { 'content-type': 'image/jpeg' } }));
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/7654321\/thumbnails/, () => json({ error: { message: `app ${META_A.clientSecret} may not set covers`, code: 100 } }, 400));
  let reads = 0;
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7654321\?/, () => (++reads === 1
    ? json({ status: { video_status: 'processing', publishing_phase: { status: 'not_started' } }, published: false })
    : json({ status: { video_status: 'ready', processing_phase: { status: 'complete' }, publishing_phase: { status: 'complete' } }, published: true })));
  const r = await engine().publish({ channel: page, post: { text: 'reel', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video', thumbnail: 'https://cdn.example.com/cover.jpg' }] }, app: META_A });
  assert.equal(r.status, 'pending');
  const done = await engine().continuePublish({ channel: page, pending: r.pending, app: { clientId: META_A.clientId, clientSecret: 'metaArotatedSecret01' } });
  assert.equal(done.status, 'published');
  assert.equal(done.warning, 'the post is live on facebook, but its cover image was not set');
  assert.ok(!done.warning.includes(META_A.clientSecret), done.warning);

  // A malformed secret (a lone surrogate) is refused as invalid, not a crash.
  assert.equal((await engine().publish({ channel: xch, post: { text: 'hi' }, app: { clientId: 'appAid0001', clientSecret: 'abc\ud800defghijklmnopq' } })).code, 'invalid');
});

// ── Regressions from the fourth review ───────────────────────────────────────

test('the engine\'s own app secret is cut out of diagnostics, without a per-call app', async () => {
  route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, () => json({ title: 'Forbidden', detail: `consumer secret ${env.X_API_SECRET} rejected` }, 403));
  const r = await engine().publish({ channel: xch, post: { text: 'hi' } });
  assert.equal(r.status, 'failed');
  assert.ok(!r.error.includes(env.X_API_SECRET), r.error);
  assert.deepEqual(r, { status: 'failed', error: 'x refused the post (HTTP 403)', code: 'bad_body', reason: 'permission' });
});

test('Bluesky by id never answers missing, and does not sign in', async () => {
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord/, () => json({ error: 'RecordNotFound' }, 400));
  assert.equal((await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3kq' })).status, 'unknown');
  assert.equal(requests.filter((r) => r.method !== 'GET').length, 0, 'read-only');
});

// ── Fixes after the last review round ────────────────────────────────────────

test('Facebook by id: live only when published', async () => {
  const ask = (id) => engine().checkStatus({ channel: fb, externalId: id });
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_20\?/, () => json({ id: 'p1_20', permalink_url: 'u20', created_time: '2026-11-30T10:00:00+0000', is_published: false }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_21\?/, () => json({ id: 'p1_21', permalink_url: 'u21', created_time: '2026-11-30T10:00:00+0000', is_published: true }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7001\?/, () => json({ id: '7001', published: false, status: { publishing_phase: { status: 'complete' } } }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7002\?/, () => json({ id: '7002', published: true, status: { processing_phase: { status: 'in_progress' }, publishing_phase: { status: 'not_started' } } }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7003\?/, () => json({ id: '7003', permalink_url: 'u7003', created_time: '2026-11-30T10:00:00+0000', published: true, status: { publishing_phase: { status: 'complete' } } }));
  assert.equal((await ask('p1_20')).status, 'unknown', 'an unpublished Page post');
  assert.deepEqual(await ask('p1_21'), { status: 'live', url: 'u21' });
  assert.equal((await ask('7001')).status, 'unknown', 'a draft Reel');
  assert.equal((await ask('7002')).status, 'unknown', 'a Reel still processing');
  assert.deepEqual(await ask('7003'), { status: 'live', url: 'u7003' });
});

test('a token carrying the engine\'s own app secret is refused, without a per-call app', async () => {
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: `t-${env.LINKEDIN_CLIENT_SECRET}`, expires_in: 3600 }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/(userinfo|me)/, () => json({ sub: 's', name: 'n', vanityName: 'v' }));
  await rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } } }), 'platform');
});

test('Facebook by id: a video with an error is not live, whatever its flags', async () => {
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7004\?/, () => json({ id: '7004', created_time: '2026-11-30T10:00:00+0000', published: true, status: { video_status: 'error', publishing_phase: { status: 'complete' } } }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7005\?/, () => json({ id: '7005', created_time: '2026-11-30T10:00:00+0000', published: true, status: { processing_phase: { status: 'error' }, publishing_phase: { status: 'complete' } } }));
  assert.equal((await engine().checkStatus({ channel: fb, externalId: '7004' })).status, 'unknown');
  assert.equal((await engine().checkStatus({ channel: fb, externalId: '7005' })).status, 'unknown');
});

test('tokens carrying a secret encoded are refused too, also the engine secret while another app is given', async () => {
  const LI = { clientId: 'liClient01', clientSecret: 'li=Secret&value12' };
  route(/GET https:\/\/api\.linkedin\.com\/v2\/(userinfo|me)/, () => json({ sub: 's', name: 'n', vanityName: 'v' }));
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: `t-${encodeURIComponent(LI.clientSecret)}`, expires_in: 3600 }));
  await rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } }, app: LI }), 'platform');
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: `t-${new URLSearchParams({ s: LI.clientSecret }).toString().slice(2)}`, expires_in: 3600 }));
  await rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } }, app: LI }), 'platform');
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: `t-${env.LINKEDIN_CLIENT_SECRET}`, expires_in: 3600 }));
  await rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } }, app: LI }), 'platform');
});

// ── Regressions from the sixth review ────────────────────────────────────────

test('X by id: missing only for the bare not-found envelope (either problem URI)', async () => {
  const err = (type = 'https://api.twitter.com/2/problems/resource-not-found') => ({ type, resource_type: 'tweet', resource_id: '111', parameter: 'id', value: '111' });
  const answer = (body) => route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, () => json(body));
  answer({ errors: [err()], error: 'Unauthorized' });
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'unknown', 'a contradicting top-level error');
  answer({ errors: [err()], title: 'Service Unavailable', detail: 'try later' });
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'unknown', 'a problem title and detail');
  answer({ errors: [err('https://api.x.com/2/problems/resource-not-found')] });
  assert.deepEqual(await engine().checkStatus({ channel: xch, externalId: '111' }), { status: 'missing' }, 'the api.x.com problem URI');
});

test('a channel credential echoed by a provider is cut out of warnings, also when carried in pending', async () => {
  const pageToken = 'EAAGpagetoken0123456789';
  const page = { platform: 'facebook', externalId: '1234567', tokens: { accessToken: pageToken } };
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/1234567\/video_reels/, (r) => (form(r.body).upload_phase === 'start' ? json({ video_id: '7654321', upload_url: 'https://rupload.facebook.com/video-upload/v25.0/7654321' }) : json({ success: true })));
  route(/POST https:\/\/rupload\.facebook\.com\//, () => json({ success: true }));
  route(/GET https:\/\/cdn\.example\.com\/cover\.jpg/, () => new Response(new Uint8Array(8), { headers: { 'content-type': 'image/jpeg' } }));
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/7654321\/thumbnails/, () => json({ error: { message: `the token ${pageToken} cannot set covers`, code: 100 } }, 400));
  let reads = 0;
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7654321\?/, () => (++reads === 1
    ? json({ status: { video_status: 'processing', publishing_phase: { status: 'not_started' } }, published: false })
    : json({ status: { video_status: 'ready', processing_phase: { status: 'complete' }, publishing_phase: { status: 'complete' } }, published: true })));
  const r = await engine().publish({ channel: page, post: { text: 'reel', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video', thumbnail: 'https://cdn.example.com/cover.jpg' }] } });
  assert.equal(r.status, 'pending');
  // Continued with a new token: only redaction before sealing can have cut the old one.
  const done = await engine().continuePublish({ channel: { ...page, tokens: { accessToken: 'EAAGrotatedtoken99999' } }, pending: r.pending });
  assert.equal(done.status, 'published');
  assert.equal(done.warning, 'the post is live on facebook, but its cover image was not set');
  assert.ok(!done.warning.includes(pageToken), done.warning);
});

test('tokens carrying a secret are refused in each encoding', async () => {
  const LI = { clientId: 'liClient01', clientSecret: "li!Secret*val(1)'" };
  route(/GET https:\/\/api\.linkedin\.com\/v2\/(userinfo|me)/, () => json({ sub: 's', name: 'n', vanityName: 'v' }));
  for (const form of [encodeURIComponent(LI.clientSecret), new URLSearchParams({ s: LI.clientSecret }).toString().slice(2)]) {
    route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: `t-${form}`, expires_in: 3600 }));
    await rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } }, app: LI }), 'platform');
  }
  assert.notEqual(encodeURIComponent(LI.clientSecret), new URLSearchParams({ s: LI.clientSecret }).toString().slice(2), 'the two encodings differ here');
});

// ── Regressions from the seventh review ──────────────────────────────────────

test('connect Mastodon: a token-exchange error that echoes the client secret does not return it', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'mastodon', redirectUri: redirect('mastodon') });
  const SECRET_M = 'mastoClientSecretValue0123456789abcdef';
  route(/POST https:\/\/social\.example\.org\/api\/v1\/apps/, () => json({ client_id: 'masto-client', client_secret: SECRET_M }));
  const redir = await e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: start.context, answer: { instance: 'social.example.org' } });
  for (const reply of [() => json({ error: 'invalid_client', error_description: `client secret ${SECRET_M} is wrong` }, 401), () => new Response(`invalid client secret ${SECRET_M}`, { status: 401, headers: { 'content-type': 'text/plain' } })]) {
    route(/POST https:\/\/social\.example\.org\/oauth\/token/, reply);
    await assert.rejects(e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: redir.context, answer: { code: 'c', state: query(redir.step.url).state } }), (err) => {
      assert.ok(!String(err.message).includes(SECRET_M), err.message);
      return true;
    });
  }
  // A server handing the client secret back as the access token: refused, not returned.
  route(/POST https:\/\/social\.example\.org\/oauth\/token/, () => json({ access_token: SECRET_M, token_type: 'Bearer', scope: 'read write', created_at: 1 }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/verify_credentials/, () => json({ id: '1099', username: 'tester', display_name: 'Tester', avatar: 'https://social.example.org/a.png' }));
  await rejects(e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: redir.context, answer: { code: 'c', state: query(redir.step.url).state } }), 'platform');
});

// ── Regressions from the eighth review ───────────────────────────────────────

// ── Regressions from the ninth review ────────────────────────────────────────

test('connect: a login that fails after the token exchange does not echo the new token', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'mastodon', redirectUri: redirect('mastodon') });
  route(/POST https:\/\/social\.example\.org\/api\/v1\/apps/, () => json({ client_id: 'masto-client', client_secret: 'mastoClientSecretValue0123456789abcdef' }));
  const redir = await e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: start.context, answer: { instance: 'social.example.org' } });
  const fresh = 'freshAccessToken0123456789abcdef';
  route(/POST https:\/\/social\.example\.org\/oauth\/token/, () => json({ access_token: fresh, token_type: 'Bearer', scope: 'read write', created_at: 1 }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/verify_credentials/, () => new Response(`token ${fresh} is not allowed here`, { status: 403, headers: { 'content-type': 'text/plain' } }));
  await assert.rejects(e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: redir.context, answer: { code: 'c', state: query(redir.step.url).state } }), (err) => {
    assert.equal(err.code, 'platform');
    assert.ok(!String(err.message).includes(fresh), err.message);
    return true;
  });
});

// ── No confirmation by text ─────────────────────────────────────────────────

test('a lookup without an id is unknown on every platform, even when an identical post exists, and reads nothing', async () => {
  const now = new Date().toISOString();
  // Each platform's list holds a post with exactly this text, posted just now.
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => json([{ id: '1', media_attachments: [], visibility: 'public', content: '<p>Hello</p>', created_at: now }]));
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [rec('3kq', 'Hello', now)] }));
  route(/GET https:\/\/api\.x\.com\/2\/users\/42\/tweets/, () => json({ data: [{ id: '2', text: 'Hello', created_at: now }], meta: { result_count: 1 } }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/(p1|ig1)\/(posts|media)/, () => json({ data: [{ id: '3', message: 'Hello', caption: 'Hello', created_time: now, timestamp: now }] }));
  route(/GET https:\/\/api\.linkedin\.com\//, () => json({ elements: [{ id: '4', commentary: 'Hello' }] }));
  const ig = { platform: 'instagram', externalId: 'ig1', tokens: { accessToken: 'a___b' } };
  for (const channel of [masto, bsky, xch, fb, ig, li]) {
    for (const req of [{ text: 'Hello', since: Date.now() - 60_000 }, { text: 'Hello' }, { text: 'Hello', since: Date.now() - 60_000, post: { text: 'Hello' } }, {}]) {
      const r = await engine().checkStatus({ channel, ...req });
      assert.deepEqual(r, { status: 'unknown', error: 'a post can be checked only by its externalId; without one, check it by hand' }, `${channel.platform} ${JSON.stringify(req)}`);
    }
  }
  assert.equal(requests.length, 0, 'nothing is read: there is nothing a list could prove');
});

// ── Regressions from the final review rounds ─────────────────────────────────

test('by id, live needs a direct JSON answer that is the post, with nothing contradicting it', async () => {
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/801/, () => new Response(JSON.stringify({ id: '801', url: 'u' }), { headers: { 'content-type': 'text/plain' } }));
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '801' })).status, 'unknown', 'not declared JSON');
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_50\?/, () => new Response(null, { status: 302, headers: { location: '/v25.0/p1_51?fields=permalink_url,id,is_published' } }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_51\?/, () => json({ id: 'p1_50', is_published: true }));
  assert.equal((await engine().checkStatus({ channel: fb, externalId: 'p1_50' })).status, 'unknown', 'a same-origin redirect');
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/120/, () => json({ data: { id: '120', text: 'x' }, errors: [{ type: 'https://api.twitter.com/2/problems/resource-not-found', resource_id: '120' }] }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '120' })).status, 'unknown', 'X data alongside an error');
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord/, () => json({ uri: 'at://did:plc:me/app.bsky.feed.post/3kv', value: {} }));
  assert.equal((await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3kv' })).status, 'unknown', 'a record that is not a feed post');
});

test('returned addresses and profile fields carrying a credential are left out or refused', async () => {
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/802/, () => json({ id: '802', url: 'https://social.example.org/@t/802?token=masto-access-token-1', content: '<p>hi</p>', created_at: '2026-11-30T10:00:00.000Z', account: { id: '1099' } }));
  const ch = { ...masto, tokens: { ...masto.tokens, accessToken: 'masto-access-token-1' } };
  assert.deepEqual(await engine().checkStatus({ channel: ch, externalId: '802' }), { status: 'live' });

  // A Mastodon connect whose profile picture carries the app's client secret: the picture is left out.
  const e = engine();
  const start = await e.connectStart({ platform: 'mastodon', redirectUri: redirect('mastodon') });
  const SECRET_M = 'mastoClientSecretValue0123456789abcdef';
  route(/POST https:\/\/social\.example\.org\/api\/v1\/apps/, () => json({ client_id: 'masto-client', client_secret: SECRET_M }));
  const redir = await e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: start.context, answer: { instance: 'social.example.org' } });
  route(/POST https:\/\/social\.example\.org\/oauth\/token/, () => json({ access_token: 'fresh-token-0123456789', token_type: 'Bearer', scope: 'read write', created_at: 1 }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/verify_credentials/, () => json({ id: '1099', username: 'tester', display_name: 'Tester', avatar: `https://social.example.org/a.png?k=${SECRET_M}` }));
  const done = await e.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: redir.context, answer: { code: 'c', state: query(redir.step.url).state } });
  assert.equal(done.step.kind, 'done');
  assert.equal(done.step.account.picture, undefined);
  assert.doesNotMatch(JSON.stringify(done), new RegExp(SECRET_M));
});

test('a refresh that fails after the exchange does not quote the new token', async () => {
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: 'li-fresh-token-0123456789', expires_in: 3600 }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/(userinfo|me)/, () => new Response('li-fresh-token-0123456789 is not JSON', { headers: { 'content-type': 'text/plain' } }));
  await assert.rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } } }), (err) => {
    assert.equal(err.code, 'platform');
    assert.ok(!err.message.includes('li-fresh'), err.message);
    return true;
  });
});

test('by id: X answers must not contradict themselves; LinkedIn must be published', async () => {
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/130/, () => new Response(JSON.stringify({ data: { id: '130', text: 'x' }, title: 'Forbidden', status: 403 }), { headers: { 'content-type': 'application/problem+json' } }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '130' })).status, 'unknown', 'data with a problem beside it');
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, () => json({ errors: [{ type: 'https://api.twitter.com/2/problems/resource-not-found', resource_type: 'tweet', resource_id: '111', parameter: 'id', value: '222' }] }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'unknown', 'not found for another value');
  route(/GET https:\/\/api\.linkedin\.com\/rest\/posts\/urn%3Ali%3Ashare%3A1/, () => json({ id: 'urn:li:share:1', lifecycleState: 'DRAFT' }));
  route(/GET https:\/\/api\.linkedin\.com\/rest\/posts\/urn%3Ali%3Ashare%3A2/, () => json({ id: 'urn:li:share:2', author: 'urn:li:person:abc', lifecycleState: 'PUBLISHED' }));
  assert.equal((await engine().checkStatus({ channel: li, externalId: 'urn:li:share:1' })).status, 'unknown', 'a draft');
  assert.deepEqual(await engine().checkStatus({ channel: li, externalId: 'urn:li:share:2' }), { status: 'live', url: 'https://www.linkedin.com/feed/update/urn:li:share:2' });
});

test('connect: tokens obtained during the connect never show up outside tokens', async () => {
  // Meta: a page picture that carries the long-lived user token is left out of the choice.
  const e = engine();
  const start = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook') });
  const q = query(start.step.url);
  metaLogin(q.scope);
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token\?grant_type=fb_exchange_token/, () => json({ access_token: 'long-user-token-0123456789' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: 'Page One', access_token: 'pt', picture: { data: { url: 'https://fb.example.com/p.jpg?t=long-user-token-0123456789' } } }] }));
  const choose = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: start.context, answer: { code: 'c', state: q.state } });
  assert.equal(choose.step.kind, 'choose');
  assert.doesNotMatch(JSON.stringify(choose.step), /long-user-token/);

  // Mastodon: an avatar carrying the new access token is left out; a login address carrying the new client secret is refused.
  reset();
  const m = engine();
  const ms = await m.connectStart({ platform: 'mastodon', redirectUri: redirect('mastodon') });
  route(/POST https:\/\/social\.example\.org\/api\/v1\/apps/, () => json({ client_id: 'masto-client', client_secret: 'mastoClientSecretValue0123456789abcdef' }));
  const redir = await m.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: ms.context, answer: { instance: 'social.example.org' } });
  route(/POST https:\/\/social\.example\.org\/oauth\/token/, () => json({ access_token: 'fresh-token-0123456789', token_type: 'Bearer', scope: 'read write', created_at: 1 }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/verify_credentials/, () => json({ id: '1099', username: 'tester', display_name: 'Tester', avatar: 'https://social.example.org/a.png?t=fresh-token-0123456789' }));
  const done = await m.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: redir.context, answer: { code: 'c', state: query(redir.step.url).state } });
  assert.equal(done.step.tokens.accessToken, 'fresh-token-0123456789');
  assert.equal(done.step.account.picture, undefined);
  reset();
  const ms2 = await m.connectStart({ platform: 'mastodon', redirectUri: redirect('mastodon') });
  route(/POST https:\/\/social\.example\.org\/api\/v1\/apps/, () => json({ client_id: 'mastoClientSecretValue0123456789abcdef', client_secret: 'mastoClientSecretValue0123456789abcdef' }));
  const bad = await m.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: ms2.context, answer: { instance: 'social.example.org' } });
  assert.equal(bad.step.kind, 'form');
  assert.doesNotMatch(JSON.stringify(bad), /mastoClientSecretValue/);
});

test('by id, live needs the post itself, not just a matching id, and never a problem document', async () => {
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/140/, () => json({ data: { id: '140' } }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '140' })).status, 'unknown', 'X: an id without text');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/810/, () => new Response(JSON.stringify({ id: '810', status: 404, content: 'x', created_at: '2026-11-30T10:00:00Z', account: { id: '1099' } }), { headers: { 'content-type': 'application/problem+json' } }));
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '810' })).status, 'unknown', 'a problem document');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/811/, () => json({ id: '811' }));
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '811' })).status, 'unknown', 'Mastodon: an id alone');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/812/, () => json({ id: '812', content: 'x', created_at: '2026-11-30T10:00:00Z', account: { id: '7' } }));
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '812' })).status, 'unknown', 'Mastodon: another account\'s status');
  const ig = { platform: 'instagram', externalId: 'ig1', tokens: { accessToken: 'a___b' } };
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/m9\?/, () => json({ id: 'm9' }));
  assert.equal((await engine().checkStatus({ channel: ig, externalId: 'm9' })).status, 'unknown', 'Instagram: an id alone');
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_60\?/, () => json({ id: 'p1_60', is_published: true }));
  assert.equal((await engine().checkStatus({ channel: fb, externalId: 'p1_60' })).status, 'unknown', 'Facebook: no creation time');
  route(/GET https:\/\/api\.linkedin\.com\/rest\/posts\/urn%3Ali%3Ashare%3A3/, () => json({ id: 'urn:li:share:3', lifecycleState: 'PUBLISHED' }));
  assert.equal((await engine().checkStatus({ channel: li, externalId: 'urn:li:share:3' })).status, 'unknown', 'LinkedIn: no author');
});

test('Meta connect: no public field or error carries the user or Page token; profile fields are strings', async () => {
  const USER = 'long-user-token-0123456789';
  const PAGE = 'page-token-abcdefghijkl';
  const start = async () => {
    const e = engine();
    const st = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook') });
    const q = query(st.step.url);
    metaLogin(q.scope);
    route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token\?grant_type=fb_exchange_token/, () => json({ access_token: USER }));
    return { e, st, q };
  };
  let { e, st, q } = await start();
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: `Page ${USER}`, access_token: PAGE, picture: { data: { url: `https://fb.example.com/p.jpg?t=${PAGE}` } } }] }));
  const choose = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: st.context, answer: { code: 'c', state: q.state } });
  assert.equal(choose.step.kind, 'choose');
  assert.deepEqual(choose.step.options, [{ id: 'p1', label: 'p1' }]);
  // The final step: a picture carrying the user token (known only from the sealed context) is left out.
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: 'Page One', access_token: PAGE, picture: { data: { url: `https://fb.example.com/p.jpg?u=${USER}` } } }] }));
  const done = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'p1' } });
  assert.equal(done.step.kind, 'done');
  assert.deepEqual(done.step.account, { externalId: 'p1', name: 'Page One' });
  // A name carrying a token fails the connect rather than return it.
  const c3 = await start();
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: `Page ${USER}`, access_token: PAGE }] }));
  const ch3 = await c3.e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: c3.st.context, answer: { code: 'c', state: c3.q.state } });
  await assert.rejects(c3.e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: ch3.context, answer: { choice: 'p1' } }), (err) => err.code === 'platform' && !err.message.includes(USER));
  // Errors after the user token was sent are fixed text.
  ({ e, st, q } = await start());
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ error: { message: `bad token ${USER}` } }, 400));
  await assert.rejects(e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: st.context, answer: { code: 'c', state: q.state } }), (err) => !err.message.includes(USER));
  ({ e, st, q } = await start());
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: 'Page One', access_token: PAGE }] }));
  const ch2 = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: st.context, answer: { code: 'c', state: q.state } });
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => { throw new TypeError(`network down for ${USER}`); });
  await assert.rejects(e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: ch2.context, answer: { choice: 'p1' } }), (err) => !err.message.includes(USER));

  // Mastodon: an avatar that is an object (not a string) is not returned.
  reset();
  const m = engine();
  const ms = await m.connectStart({ platform: 'mastodon', redirectUri: redirect('mastodon') });
  route(/POST https:\/\/social\.example\.org\/api\/v1\/apps/, () => json({ client_id: 'masto-client', client_secret: 'mastoClientSecretValue0123456789abcdef' }));
  const redir = await m.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: ms.context, answer: { instance: 'social.example.org' } });
  route(/POST https:\/\/social\.example\.org\/oauth\/token/, () => json({ access_token: 'fresh-token-0123456789', token_type: 'Bearer', scope: 'read write', created_at: 1 }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/verify_credentials/, () => json({ id: '1099', username: 'tester', display_name: 'Tester', avatar: { url: 'https://social.example.org/a.png?t=fresh-token-0123456789' } }));
  const mdone = await m.connectStep({ platform: 'mastodon', redirectUri: redirect('mastodon'), context: redir.context, answer: { code: 'c', state: query(redir.step.url).state } });
  assert.equal(mdone.step.kind, 'done');
  assert.equal(mdone.step.account.picture, undefined);
  assert.doesNotMatch(JSON.stringify(mdone.step.account), /fresh-token/);
});

test('repeated content types are never JSON proof; a lookup without an id never throws on channel details', async () => {
  const body = JSON.stringify({ id: '820', status: 404, content: 'x', created_at: '2026-11-30T10:00:00Z', account: { id: '1099' } });
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/820/, () => new Response(body, { headers: [['content-type', 'application/json; charset=utf-8'], ['content-type', 'application/problem+json']] }));
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '820' })).status, 'unknown');
  // A stored channel missing its server: without a post id the answer is still unknown, and nothing is read.
  const broken = { platform: 'mastodon', externalId: '1099@social.example.org', tokens: { accessToken: 'masto-access' } };
  assert.equal((await engine().checkStatus({ channel: broken, text: 'Hello' })).status, 'unknown');
  assert.equal(requests.filter((q) => /820/.test(q.url) === false).length, 0);
});

test('connect Instagram: a selected account that comes back without its id is an error, not done', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'instagram', redirectUri: redirect('instagram') });
  const q = query(start.step.url);
  metaLogin(q.scope);
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token\?client_id/, () => json({ access_token: 'short-user' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: 'Page One', instagram_business_account: { id: 'ig1' } }] }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig1\?fields=name,profile_picture_url/, () => json({ name: 'IG One' }));
  const choose = await e.connectStep({ platform: 'instagram', redirectUri: redirect('instagram'), context: start.context, answer: { code: 'c', state: q.state } });
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\?fields=access_token/, () => json({ access_token: 'ig-page-token', name: 'Page One' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig1\?fields=username/, () => json({ error: { message: 'permission denied', code: 10 } }, 400));
  await rejects(e.connectStep({ platform: 'instagram', redirectUri: redirect('instagram'), context: choose.context, answer: { choice: 'ig1' } }), 'platform');
});

test('a problem body is never proof, whatever its media type; no id is unknown for any request; +ld+json is JSON', async () => {
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/830/, () => json({ id: '830', status: 404, title: 'Not Found', detail: 'gone', content: 'x', created_at: '2026-11-30T10:00:00Z', account: { id: '1099' } }));
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '830' })).status, 'unknown');
  for (const req of [{ channel: {} }, { channel: null }, {}, { channel: { platform: 'myspace' }, text: 'x' }]) {
    assert.equal((await engine().checkStatus(req)).status, 'unknown', JSON.stringify(req));
  }
  assert.equal(requests.filter((q) => !/830/.test(q.url)).length, 0);
  // did:web documents may be served as application/did+ld+json.
  const web = { ...bsky, externalId: 'did:web:me.example.com' };
  route(/GET https:\/\/me\.example\.com\/\.well-known\/did\.json/, () => new Response(JSON.stringify({ id: 'did:web:me.example.com', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.net' }] }), { headers: { 'content-type': 'application/did+ld+json' } }));
  route(/GET https:\/\/pds\.example\.net\/xrpc\/com\.atproto\.repo\.getRecord/, () => json({ uri: 'at://did:web:me.example.com/app.bsky.feed.post/3k', value: { $type: 'app.bsky.feed.post', text: 'x', createdAt: new Date().toISOString() } }));
  assert.equal((await engine().checkStatus({ channel: web, externalId: 'at://did:web:me.example.com/app.bsky.feed.post/3k' })).status, 'live');
});

test('the post object and the not-found entry are checked for problem fields too', async () => {
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/150/, () => json({ data: { id: '150', text: 'x', status: 404, title: 'Not Found' } }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '150' })).status, 'unknown', 'X data shaped like a problem');
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, () => json({ errors: [{ type: 'https://api.twitter.com/2/problems/resource-not-found', resource_type: 'tweet', resource_id: '111', parameter: 'id', value: '111', status: 403 }] }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'unknown', 'a not-found entry that says 403');
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord/, () => json({ uri: 'at://did:plc:me/app.bsky.feed.post/3kp', value: { $type: 'app.bsky.feed.post', text: 'x', createdAt: new Date().toISOString(), status: 404, title: 'Not Found' } }));
  assert.equal((await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3kp' })).status, 'unknown', 'a Bluesky record shaped like a problem');
});

test('credentials issued mid-call (a fresh Bluesky session) are cut out of what the call returns', async () => {
  const JWT = 'fresh-session-jwt-0123456789abcdef';
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, () => json({ accessJwt: JWT, refreshJwt: 'refresh-jwt-0123456789abcdef', handle: 'me.bsky.social', did: 'did:plc:me', active: true }));
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord/, () => json({ error: `InvalidRequest for ${JWT}`, message: `bad session ${JWT}` }, 400));
  const r = await engine().publish({ channel: bsky, post: { text: 'Hello sky' } });
  assert.notEqual(r.status, 'published');
  assert.doesNotMatch(JSON.stringify(r), /fresh-session-jwt/);
});

test('a returned URL carrying a credential in any percent-encoding is left out; nested errors are never proof', async () => {
  const tok = 'masto_access_token_0123';
  const ch = { ...masto, tokens: { ...masto.tokens, accessToken: tok } };
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/840/, () => json({ id: '840', url: `https://social.example.org/@t/840?k=${tok.replace(/_/g, '%5f')}`, content: 'x', created_at: '2026-11-30T10:00:00Z', account: { id: '1099' } }));
  assert.deepEqual(await engine().checkStatus({ channel: ch, externalId: '840' }), { status: 'live' });
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/160/, () => json({ data: { id: '160', text: 'x', errors: [{ title: 'gone' }] } }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '160' })).status, 'unknown');
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord/, () => json({ uri: 'at://did:plc:me/app.bsky.feed.post/3kn', value: { $type: 'app.bsky.feed.post', text: 'x', createdAt: new Date().toISOString(), error: 'RecordNotFound' } }));
  assert.equal((await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3kn' })).status, 'unknown');
});

// Any encoding: every byte percent-encoded, upper or lower case, so no canonical encoder produces it.
const pctAll = (s, lower = false) => [...s].map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')[lower ? 'toLowerCase' : 'toUpperCase']()).join('');
const readable = (text, secret) => {
  let cur = String(text);
  for (let i = 0; i < 3; i++) cur = cur.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return cur.includes(secret);
};

test('credentials in any percent-encoding never reach diagnostics, URLs or connect fields', async () => {
  // A Bluesky publish error quoting the fresh session token fully percent-encoded.
  const JWT = 'fresh-session-jwt-0123456789abcdef';
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, () => json({ accessJwt: JWT, refreshJwt: 'refresh-jwt-0123456789abcdef', handle: 'me.bsky.social', did: 'did:plc:me', active: true }));
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord/, () => json({ error: `see https://pds.example/x?s=${pctAll(JWT, true)}`, message: `see ${pctAll(JWT)}` }, 400));
  const r = await engine().publish({ channel: bsky, post: { text: 'Hello sky' } });
  assert.ok(!readable(JSON.stringify(r), JWT), JSON.stringify(r));
  assert.equal(r.status, 'failed', JSON.stringify(r));
  assert.equal(r.code, 'bad_body', 'withholding the text keeps the classification');

  // A permalink with the token encoded in one parameter and a stray % in another.
  const tok = 'masto_access_token_0123';
  const ch = { ...masto, tokens: { ...masto.tokens, accessToken: tok } };
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/850/, () => json({ id: '850', url: `https://social.example.org/@t/850?a=100%&k=${pctAll(tok)}`, content: 'x', created_at: '2026-11-30T10:00:00Z', account: { id: '1099' } }));
  assert.deepEqual(await engine().checkStatus({ channel: ch, externalId: '850' }), { status: 'live' });

  // Facebook: the final Page picture echoing the sealed user token in a non-canonical encoding.
  const USER = 'long-user-token-0123456789';
  const e = engine();
  const st = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook') });
  const q = query(st.step.url);
  metaLogin(q.scope);
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token\?grant_type=fb_exchange_token/, () => json({ access_token: USER }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: 'Page One', access_token: 'page-token-abcdefghijkl' }] }));
  const choose = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: st.context, answer: { code: 'c', state: q.state } });
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: 'Page One', access_token: 'page-token-abcdefghijkl', picture: { data: { url: `https://fb.example.com/p.jpg?u=${pctAll(USER)}` } } }] }));
  const done = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'p1' } });
  assert.deepEqual(done.step.account, { externalId: 'p1', name: 'Page One' });
});

test('X missing: a not-found entry with anything beyond the documented fields is not proof', async () => {
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, () => json({ errors: [{ type: 'https://api.twitter.com/2/problems/resource-not-found', resource_type: 'tweet', resource_id: '111', parameter: 'id', value: '111', title: 'Not Found Error', errors: [{ message: 'not authorized' }] }] }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'unknown');
});

test('UTF-8 and mixed escapes, oversized token answers, and classification on the original error', async () => {
  // UTF-8 percent runs for a token with a non-ASCII character, in a Mastodon permalink.
  const tok = 'masto_tökén_0123456789';
  const ch = { ...masto, tokens: { ...masto.tokens, accessToken: tok } };
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/860/, () => json({ id: '860', url: `https://social.example.org/@t/860?k=${encodeURIComponent(tok).replace(/_/g, '%5F')}`, content: 'x', created_at: '2026-11-30T10:00:00Z', account: { id: '1099' } }));
  assert.deepEqual(await engine().checkStatus({ channel: ch, externalId: '860' }), { status: 'live' });

  // Percent signs written as \u0025 inside a Bluesky publish error that quotes the fresh token.
  const JWT = 'fresh-session-jwt-0123456789abcdef';
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, () => json({ accessJwt: JWT, refreshJwt: 'refresh-jwt-0123456789abcdef', handle: 'me.bsky.social', did: 'did:plc:me', active: true }));
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord/, () => json({ error: [...JWT].map((c) => '\\u0025' + c.charCodeAt(0).toString(16)).join('') }, 400));
  const r1 = await engine().publish({ channel: bsky, post: { text: 'Hello sky' } });
  assert.doesNotMatch(r1.error || '', /fresh-session/);
  assert.ok(!(r1.error || '').includes('\\u0025'), r1.error);

  // A session answer too large to read: the token it hands out may surface, so the call's diagnostics are withheld.
  reset();
  const BIG = 'big-session-jwt-0123456789abcdef';
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, () => json({ accessJwt: BIG, refreshJwt: 'r'.repeat(20), handle: 'me.bsky.social', did: 'did:plc:me', active: true, pad: 'x'.repeat(70_000) }));
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord/, () => json({ error: `rejected ${BIG}` }, 400));
  const r2 = await engine().publish({ channel: bsky, post: { text: 'Hello sky' } });
  assert.equal(r2.status, 'failed');
  assert.doesNotMatch(JSON.stringify(r2), /big-session-jwt/);

  // A rate-limited login is classified the same whether or not its text had to be withheld.
  const ch2 = { ...bsky, tokens: { ...bsky.tokens, extra: { ...bsky.tokens.extra, appPassword: 'app-pw-0123456789' } } };
  const limited = async (message) => {
    reset();
    route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, () => new Response(JSON.stringify({ error: 'RateLimitExceeded', message }), { status: 429, headers: { 'content-type': 'application/json' } }));
    const r = await engine().publish({ channel: ch2, post: { text: 'Hello sky' } });
    return [r.status, r.code, r.reason];
  };
  assert.deepEqual(await limited(`Too many requests for ${encodeURIComponent('app-pw-0123456789')}`), await limited('Too many requests'));

  // X: a not-found entry whose title or detail is not the documented one is not proof.
  route(/GET https:\/\/api\.x\.com\/2\/tweets\/111/, () => json({ errors: [{ type: 'https://api.twitter.com/2/problems/resource-not-found', resource_type: 'tweet', resource_id: '111', parameter: 'id', value: '111', title: 'Forbidden', detail: { status: 403 } }] }));
  assert.equal((await engine().checkStatus({ channel: xch, externalId: '111' })).status, 'unknown');
});

// ── The engine never returns a platform's own words ─────────────────────────

test('no error, warning or thrown message ever carries text from a platform answer, on any method or platform', { timeout: 120_000 }, async () => {
  const MARK = 'ZQ9PLATFORMWORDS';
  const answers = [
    (status) => json({ error: { message: MARK, type: MARK, code: 100, error_user_msg: MARK }, error_description: MARK, message: MARK, detail: MARK, title: MARK, errors: [{ message: MARK, detail: MARK }] }, status),
    (status) => new Response(`<html><title>${MARK}</title>${MARK}</html>`, { status, headers: { 'content-type': 'text/html' } }),
    (status) => text(`${MARK} ${MARK}`, status),
  ];
  const ig = { platform: 'instagram', externalId: 'ig1', tokens: { accessToken: 'a___b' } };
  const liR = { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } };
  const thR = { platform: 'threads', externalId: '1789', tokens: { accessToken: 'th-long', refreshToken: 'th-long' } };
  const channels = [masto, bsky, xch, fb, ig, liR, thR];
  const ids = { mastodon: '555', bluesky: 'at://did:plc:me/app.bsky.feed.post/3k', x: '111', facebook: 'p1_1', instagram: 'm1', linkedin: 'urn:li:share:1', threads: 't1' };
  const seen = [];
  const collect = async (promise) => {
    try {
      const r = await promise;
      seen.push(r?.error, r?.warning, r?.step?.error);
    } catch (err) {
      seen.push(err?.message);
    }
  };
  for (const status of [400, 401, 500]) {
    for (const answer of answers) {
      reset();
      route(/.*/, () => answer(status));
      const e = engine();
      for (const channel of channels) {
        await collect(e.publish({ channel, post: { text: 'hello' } }));
        await collect(e.publish({ channel, post: { text: 'hello', media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }] } }));
        await collect(e.checkStatus({ channel, externalId: ids[channel.platform] }));
        await collect(e.refreshToken({ channel: { ...channel, tokens: { ...channel.tokens, refreshToken: 'rt-0123456789' } } }));
        await collect(e.fetchMetrics({ channel, externalIds: [ids[channel.platform]] }));
      }
      for (const platform of ['x', 'linkedin', 'facebook', 'instagram', 'bluesky', 'mastodon', 'threads']) {
        const start = await e.connectStart({ platform, redirectUri: redirect(platform) }).catch((err) => (seen.push(err.message), null));
        if (!start) continue;
        const state = start.step.kind === 'redirect' ? new URL(start.step.url).searchParams.get('state') || new URL(start.step.url).searchParams.get('oauth_token') : '';
        const answer = platform === 'bluesky' ? { handle: 'me.bsky.social', appPassword: 'pw-0123456789' } : platform === 'mastodon' ? { instance: 'social.example.org' } : { code: 'c', state, oauth_token: state, oauth_verifier: 'v' };
        await collect(e.connectStep({ platform, redirectUri: redirect(platform), context: start.context, answer }));
        await collect(e.connectStep({ platform, redirectUri: redirect(platform), context: start.context, answer: { error: MARK, error_description: MARK, state } }));
      }
    }
  }
  const leaked = seen.filter((s) => typeof s === 'string' && s.includes(MARK));
  assert.deepEqual(leaked, []);
  assert.ok(seen.filter((s) => typeof s === 'string').length > 100, 'the calls produced diagnostics to check');
});

test('reason codes come from structured signals only', async () => {
  const fail = async (channel, reply) => {
    reset();
    if (channel.platform === 'bluesky') bskyLogin();
    route(/POST https:\/\/(social\.example\.org\/api\/v1\/statuses|graph\.facebook\.com\/v[\d.]+\/p1\/feed|api\.(twitter|x)\.com\/2\/tweets|bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord)/, reply);
    return engine().publish({ channel, post: { text: 'hello' } });
  };
  // HTTP status.
  assert.equal((await fail(masto, () => json({ error: 'x' }, 403))).reason, 'permission');
  assert.equal((await fail(xch, () => json({ title: 'Unauthorized' }, 401))).reason, 'auth');
  assert.equal((await fail(masto, () => json({ error: 'x' }, 413))).reason, 'media_too_large');
  // Graph's numeric codes, whatever the text says.
  assert.equal((await fail(fb, () => json({ error: { message: 'blocked', code: 368 } }, 400))).reason, 'policy');
  assert.equal((await fail(fb, () => json({ error: { message: 'duplicate', code: 506 } }, 400))).reason, 'duplicate');
  assert.equal((await fail(fb, () => json({ error: { message: 'too long, duplicate, spam', code: 100 } }, 400))).reason, 'unknown', 'no structured signal: unknown, never guessed from the text');
  // AT Protocol error names.
  assert.equal((await fail(bsky, () => json({ error: 'BlobTooLarge', message: 'x' }, 400))).reason, 'media_too_large');
  // The text is fixed: the platform, the outcome and the status.
  const r = await fail(masto, () => json({ error: 'Text too long, or whatever' }, 422));
  assert.deepEqual(r, { status: 'failed', error: 'mastodon refused the post (HTTP 422)', code: 'bad_body', reason: 'unknown' });
});

test('a call handed a credential it cannot inspect answers unclear, never published with platform ids', async () => {
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, () => json({ accessJwt: 'big-session-jwt-0123456789abcdef', refreshJwt: 'r'.repeat(20), handle: 'me.bsky.social', did: 'did:plc:me', active: true, pad: 'x'.repeat(70_000) }));
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord/, () => json({ uri: 'at://did:plc:me/app.bsky.feed.post/3kbig', cid: CID }));
  const r = await engine().publish({ channel: bsky, post: { text: 'Hello sky' } });
  assert.deepEqual(r, { status: 'unclear', error: 'the platform handed out a credential the engine could not inspect; check the post by hand', reason: 'unknown' });
});

test('credential capture: any media type; refresh token types; no echoed platform; metrics keys; structured rate limits; signals per provider', async () => {
  // Meta's short-lived token served as text/javascript is still captured: a page picture carrying it is left out.
  const SHORT = 'short-lived-user-token-0123456789';
  const e = engine();
  const st = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook') });
  const q = query(st.step.url);
  metaLogin(q.scope);
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token\?client_id/, () => new Response(JSON.stringify({ access_token: SHORT }), { headers: { 'content-type': 'text/javascript; charset=UTF-8' } }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [{ id: 'p1', name: 'Page One', access_token: 'page-token-abcdefghijkl', picture: { data: { url: `https://fb.example.com/p.jpg?t=${SHORT}` } } }] }));
  const choose = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: st.context, answer: { code: 'c', state: q.state } });
  assert.deepEqual(choose.step.options, [{ id: 'p1', label: 'Page One' }]);

  // Refresh: a non-string access token, or the old refresh token handed back as the access token, is refused.
  reset();
  route(/GET https:\/\/api\.linkedin\.com\/v2\/(userinfo|me)/, () => json({ sub: 's', name: 'n', vanityName: 'v' }));
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: { v: 'x' }, expires_in: 3600 }));
  await assert.rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt-0123456789abc' } } }));
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: 'rt-0123456789abc', expires_in: 3600 }));
  await rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt-0123456789abc' } } }), 'platform');

  // An unknown platform is not repeated back.
  await assert.rejects(engine().connectStart({ platform: 'secret-value-0123456789', redirectUri: redirect('x') }), (err) => !err.message.includes('secret-value'));

  // Metrics: only the ids asked for.
  reset();
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/tweets\?/, () => json({ data: [{ id: '114', public_metrics: { like_count: 1, reply_count: 0 } }, { id: 'user-token-echoed', public_metrics: { like_count: 1, reply_count: 0 } }] }));
  assert.deepEqual(await engine().fetchMetrics({ channel: xch, externalIds: ['114'] }), { 114: { likes: 1, comments: 0 } });

  // Graph's rate-limit codes come with HTTP 400: the publish is a retry.
  reset();
  route(/POST https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/feed/, () => json({ error: { message: 'Limite atteinte', code: 4 } }, 400));
  const limited = await engine().publish({ channel: fb, post: { text: 'hello' } });
  assert.equal(limited.status, 'retry', JSON.stringify(limited));

  // An AT Protocol error name counts only on an XRPC path: a Mastodon error string does not choose the reason.
  reset();
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => json({ error: 'BlobTooLarge' }, 422));
  assert.equal((await engine().publish({ channel: masto, post: { text: 'hello' } })).reason, 'unknown');
});

test('sibling Page tokens, a rotated refresh token twice, oversized channel tokens, and media paths', async () => {
  // Facebook: the final step's picture carrying another Page's token (from the same listing) is left out.
  const B = 'page-b-token-abcdefghijkl';
  const e = engine();
  const st = await e.connectStart({ platform: 'facebook', redirectUri: redirect('facebook') });
  const q = query(st.step.url);
  metaLogin(q.scope);
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json({ data: [
    { id: 'pA', name: 'Page A', access_token: 'page-a-token-abcdefghijkl', picture: { data: { url: `https://fb.example.com/a.jpg?t=${B}` } } },
    { id: 'pB', name: 'Page B', access_token: B },
  ] }));
  const choose = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: st.context, answer: { code: 'c', state: q.state } });
  const done = await e.connectStep({ platform: 'facebook', redirectUri: redirect('facebook'), context: choose.context, answer: { choice: 'pA' } });
  assert.equal(done.step.kind, 'done');
  assert.doesNotMatch(JSON.stringify(done.step.account), /page-b-token/);

  // LinkedIn: the same new value as both access and refresh token is refused.
  reset();
  route(/GET https:\/\/api\.linkedin\.com\/v2\/(userinfo|me)/, () => json({ sub: 's', name: 'n', vanityName: 'v' }));
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: 'rotated-0123456789abc', refresh_token: 'rotated-0123456789abc', expires_in: 3600 }));
  await rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt-0123456789abc' } } }), 'platform');

  // A channel token too long to keep in the list: the call returns no platform URL.
  reset();
  const long = 'L'.repeat(8200);
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/870/, () => json({ id: '870', url: `https://social.example.org/@t/870?k=${long}`, content: 'x', created_at: '2026-11-30T10:00:00Z', account: { id: '1099' } }));
  assert.deepEqual(await engine().checkStatus({ channel: { ...masto, tokens: { ...masto.tokens, accessToken: long } }, externalId: '870' }), { status: 'live' });

  // A large media file whose path contains "session" is not read as a token answer: the post is published.
  reset();
  route(/GET https:\/\/cdn\.example\.com\/session\/photo\.jpg/, () => new Response(JSON.stringify({ pad: 'x'.repeat(70_000) }), { headers: { 'content-type': 'application/json' } }));
  route(/POST https:\/\/social\.example\.org\/api\/v1\/media/, () => json({ id: 'm9' }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/media\/m9/, () => json({ id: 'm9' }));
  route(/POST https:\/\/social\.example\.org\/api\/v1\/statuses/, () => json({ id: '871' }));
  const pub = await engine().publish({ channel: masto, post: { text: 'img', media: [{ url: 'https://cdn.example.com/session/photo.jpg', type: 'image' }] } });
  assert.equal(pub.status, 'published', JSON.stringify(pub));
});

// ── Threads ──────────────────────────────────────────────────────────────────

const TH = 'https://graph\\.threads\\.net';
const th = { platform: 'threads', externalId: '1789', tokens: { accessToken: 'th-long', refreshToken: 'th-long' } };
const thMe = () => route(new RegExp(`GET ${TH}/v1\\.0/me\\?fields=id,username`), () => json({ id: '1789', username: 'thtester', threads_profile_picture_url: 'https://cdn.example.com/th.jpg' }));

test('connect Threads: OAuth redirect with its own app, then done with the long-lived token', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'threads', redirectUri: redirect('threads') });
  assert.equal(start.step.kind, 'redirect');
  const u = new URL(start.step.url);
  assert.equal(u.origin + u.pathname, 'https://www.threads.net/oauth/authorize');
  const q = query(start.step.url);
  assert.equal(q.client_id, '7700112233', 'the Threads app, not the Facebook app');
  assert.equal(q.redirect_uri, redirect('threads'));
  for (const s of ['threads_basic', 'threads_content_publish']) assert.ok(q.scope.split(',').includes(s), s);
  route(new RegExp(`GET ${TH}/oauth/access_token`), (r) => {
    const f = query(r.url);
    assert.equal(f.client_secret, 'test-th-secret');
    assert.equal(f.redirect_uri, redirect('threads'));
    assert.equal(f.code, 'th-code');
    return json({ access_token: 'th-short-0123456789', user_id: 1789 });
  });
  route(new RegExp(`GET ${TH}/access_token\\?grant_type=th_exchange_token`), (r) => {
    assert.equal(query(r.url).access_token, 'th-short-0123456789');
    return json({ access_token: 'th-long-0123456789', token_type: 'bearer', expires_in: 5183944 });
  });
  thMe();
  const done = await e.connectStep({ platform: 'threads', redirectUri: redirect('threads'), context: start.context, answer: { code: 'th-code', state: q.state } });
  assert.equal(done.step.kind, 'done');
  assert.equal(done.step.tokens.accessToken, 'th-long-0123456789');
  assert.equal(done.step.tokens.refreshToken, 'th-long-0123456789', 'Threads refreshes the long-lived token itself');
  assert.ok(done.step.tokens.expiresAt > Date.now() + 57 * 86400_000 && done.step.tokens.expiresAt < Date.now() + 60 * 86400_000);
  assert.deepEqual(done.step.account, { externalId: '1789', name: 'thtester', username: 'thtester', picture: 'https://cdn.example.com/th.jpg' });
  await rejects(e.connectStep({ platform: 'threads', redirectUri: redirect('threads'), context: start.context, answer: { error: 'access_denied', state: q.state } }), 'platform');
  await rejects(engine({ ENGINE_SECRET: env.ENGINE_SECRET }).connectStart({ platform: 'threads', redirectUri: redirect('threads') }), 'not_configured');
});

test('publish Threads text: container, status, publish, permalink in one call', async () => {
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads$`), (r) => {
    const f = form(r.body);
    assert.equal(f.media_type, 'TEXT');
    assert.equal(f.text, 'hello threads');
    return json({ id: 'c1' });
  });
  route(new RegExp(`GET ${TH}/v1\\.0/c1\\?fields=status`), () => json({ status: 'FINISHED', id: 'c1' }));
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads_publish\\?creation_id=c1&`), () => json({ id: 't1' }));
  route(new RegExp(`GET ${TH}/v1\\.0/t1\\?fields=id,permalink`), () => json({ id: 't1', permalink: 'https://www.threads.net/@thtester/post/ABC' }));
  const r = await engine().publish({ channel: th, post: { text: 'hello threads' } });
  assert.deepEqual(r, { status: 'published', externalId: 't1', url: 'https://www.threads.net/@thtester/post/ABC' });
  assert.equal(requests.filter((x) => /threads_publish/.test(x.url)).length, 1);
});

test('publish Threads carousel: children, then the carousel, each waited for, then one publish', async () => {
  const children = [];
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads\\?`), (r) => {
    const q = query(r.url);
    if (q.media_type === 'CAROUSEL') {
      assert.equal(q.children, 'k1,k2');
      return json({ id: 'car1' });
    }
    assert.equal(q.is_carousel_item, 'true');
    children.push(q);
    return json({ id: `k${children.length}` });
  });
  let video = 'IN_PROGRESS';
  route(new RegExp(`GET ${TH}/v1\\.0/k1\\?fields=status`), () => json({ status: 'FINISHED' }));
  route(new RegExp(`GET ${TH}/v1\\.0/k2\\?fields=status`), () => json({ status: video }));
  route(new RegExp(`GET ${TH}/v1\\.0/car1\\?fields=status`), () => json({ status: 'FINISHED' }));
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads_publish\\?creation_id=car1&`), () => json({ id: 't2' }));
  route(new RegExp(`GET ${TH}/v1\\.0/t2\\?fields=id,permalink`), () => json({ id: 't2', permalink: 'https://www.threads.net/@thtester/post/DEF' }));
  const e = engine();
  const post = { text: 'two', media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }, { url: 'https://cdn.example.com/b.mp4', type: 'video' }] };
  const first = await e.publish({ channel: th, post });
  assert.equal(first.status, 'pending', 'the video child is still processing');
  assert.deepEqual(children.map((c) => [c.media_type, c.image_url || c.video_url]), [['IMAGE', 'https://cdn.example.com/a.jpg'], ['VIDEO', 'https://cdn.example.com/b.mp4']]);
  assert.equal(requests.filter((x) => /threads_publish/.test(x.url)).length, 0);
  video = 'FINISHED';
  const done = await e.continuePublish({ channel: th, pending: first.pending });
  assert.deepEqual(done, { status: 'published', externalId: 't2', url: 'https://www.threads.net/@thtester/post/DEF' });
  assert.equal(requests.filter((x) => /threads_publish/.test(x.url)).length, 1);
});

test('Threads media the provider would send as the wrong kind is refused before anything is sent', async () => {
  const e = engine();
  const pub = (media) => e.publish({ channel: th, post: { text: 'm', media } });
  assert.equal((await pub([{ url: 'https://cdn.example.com/v.mov', type: 'video' }])).code, 'invalid');
  assert.equal((await pub([{ url: 'https://cdn.example.com/v', type: 'video' }])).code, 'invalid');
  assert.equal((await pub([{ url: 'https://cdn.example.com/a.mp4.jpg', type: 'image' }])).code, 'invalid');
  assert.equal((await pub(Array.from({ length: 21 }, (_, i) => ({ url: `https://cdn.example.com/${i}.jpg`, type: 'image' })))).code, 'invalid');
  await rejects(e.validate({ platform: 'threads', post: { text: 'm', media: [{ url: 'https://cdn.example.com/v.webm', type: 'video' }] } }), 'invalid');
  const long = await e.validate({ platform: 'threads', post: { text: 'x'.repeat(501) } });
  assert.equal(long.ok, false);
  assert.match(long.errors[0], /500/);
  assert.deepEqual(await e.validate({ platform: 'threads', post: { text: 'ok', media: [{ url: 'https://cdn.example.com/v.MP4?sig=1', type: 'video' }] } }), { ok: true });
  assert.equal(requests.length, 0);
});

test('Threads errors: a refused container failed, a 5xx publish unclear, a rate-limited publish retry', async () => {
  const e = engine();
  const post = { text: 'hi' };
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads$`), () => json({ error: { message: 'bad', code: 100 } }, 400));
  const refused = await e.publish({ channel: th, post });
  assert.equal(refused.status, 'failed', 'a container is invisible: nothing went live');

  const ready = () => {
    route(new RegExp(`POST ${TH}/v1\\.0/1789/threads$`), () => json({ id: 'c9' }));
    route(new RegExp(`GET ${TH}/v1\\.0/c9\\?fields=status`), () => json({ status: 'FINISHED' }));
  };
  reset();
  ready();
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads_publish`), () => json({ error: { message: 'oops', code: 2 } }, 500));
  assert.equal((await e.publish({ channel: th, post })).status, 'unclear');
  assert.equal(requests.filter((x) => /threads_publish/.test(x.url)).length, 1, 'never sent twice');

  reset();
  ready();
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads_publish`), () => json({ error: { message: 'Application request limit reached', code: 4 } }, 400));
  const rl = await e.publish({ channel: th, post });
  assert.equal(rl.status, 'retry');
  assert.equal(rl.reason, 'rate_limit');

  reset();
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads$`), () => json({ error: { message: 'Error validating access token: Session has expired', code: 190 } }, 400));
  assert.equal((await e.publish({ channel: th, post })).code, 'refresh_token');

  reset();
  ready();
  route(new RegExp(`GET ${TH}/v1\\.0/c9\\?fields=status`), () => json({ status: 'ERROR', error_message: 'FAILED_DOWNLOADING_VIDEO' }));
  const media = await e.publish({ channel: th, post });
  assert.equal(media.status, 'failed');
  assert.equal(media.code, 'bad_body');
  assert.equal(requests.filter((x) => /threads_publish/.test(x.url)).length, 0);
});

test('refreshToken Threads: the long-lived token refreshes itself, and its new value is never echoed', async () => {
  route(new RegExp(`GET ${TH}/refresh_access_token\\?grant_type=th_refresh_token&access_token=th-long$`), () => json({ access_token: 'th-long-2-0123456789', expires_in: 5183944 }));
  route(new RegExp(`GET ${TH}/v1\\.0/me\\?fields=id,username`), () => json({ id: '1789', username: 'thtester' }));
  const t = await engine().refreshToken({ channel: th });
  assert.equal(t.accessToken, 'th-long-2-0123456789');
  assert.equal(t.refreshToken, 'th-long-2-0123456789');
  assert.ok(t.expiresAt > Date.now() + 57 * 86400_000);
  // Meta may hand back the same string with a later expiry: still a refresh on Threads.
  reset();
  route(new RegExp(`GET ${TH}/refresh_access_token`), () => json({ access_token: 'th-long', expires_in: 5183944 }));
  thMe();
  assert.equal((await engine().refreshToken({ channel: th })).accessToken, 'th-long');
  // A refusal asks for a reconnect or says the refresh failed, with fixed text.
  reset();
  route(new RegExp(`GET ${TH}/refresh_access_token`), () => json({ error: { message: 'Error validating access token th-long', code: 190 } }, 400));
  await assert.rejects(engine().refreshToken({ channel: th }), (err) => err.name === 'EngineError' && !err.message.includes('th-long'));
});

test('Threads lookups: live needs a published thread; metrics come from its insights', async () => {
  route(new RegExp(`GET ${TH}/v1\\.0/t1\\?fields=id,permalink,media_type,timestamp&access_token=th-long$`), () => json({ id: 't1', permalink: 'https://www.threads.net/@thtester/post/ABC', media_type: 'TEXT_POST', timestamp: '2026-11-30T10:00:00+0000' }));
  route(new RegExp(`GET ${TH}/v1\\.0/c1\\?fields=id,permalink`), () => json({ id: 'c1' }));
  route(new RegExp(`GET ${TH}/v1\\.0/gone\\?`), () => json({ error: { message: 'Object does not exist', code: 100 } }, 400));
  const e = engine();
  assert.deepEqual(await e.checkStatus({ channel: th, externalId: 't1' }), { status: 'live', url: 'https://www.threads.net/@thtester/post/ABC' });
  assert.equal((await e.checkStatus({ channel: th, externalId: 'c1' })).status, 'unknown', 'an unpublished container is not live');
  assert.equal((await e.checkStatus({ channel: th, externalId: 'gone' })).status, 'unknown', 'never missing');
  route(new RegExp(`GET ${TH}/v1\\.0/t1/insights\\?metric=likes,replies&`), () => json({ data: [{ name: 'likes', period: 'lifetime', values: [{ value: 12 }] }, { name: 'replies', period: 'lifetime', total_value: { value: 4 } }] }));
  route(new RegExp(`GET ${TH}/v1\\.0/t9/insights`), () => json({ error: { message: 'no', code: 10 } }, 400));
  assert.deepEqual(await e.fetchMetrics({ channel: th, externalIds: ['t1', 't9'] }), { t1: { likes: 12, comments: 4 } });
});

test('per-call app: a Threads connect and publish use the call\'s Threads app, and its secret is never returned', async () => {
  const app = { clientId: '99887766', clientSecret: 'ThreadsAppSecret0123456789abcdef' };
  const e = engine({ ENGINE_SECRET: env.ENGINE_SECRET });
  const start = await e.connectStart({ platform: 'threads', redirectUri: redirect('threads'), app });
  const q = query(start.step.url);
  assert.equal(q.client_id, '99887766');
  route(new RegExp(`GET ${TH}/oauth/access_token`), (r) => {
    assert.equal(query(r.url).client_secret, app.clientSecret);
    return json({ error: { message: `bad code for ${app.clientSecret}`, code: 100 } }, 400);
  });
  await assert.rejects(e.connectStep({ platform: 'threads', redirectUri: redirect('threads'), context: start.context, answer: { code: 'c', state: q.state } }), (err) => {
    assert.equal(err.code, 'platform');
    assert.ok(!err.message.includes(app.clientSecret));
    return true;
  });
  assert.equal((await e.publish({ channel: th, post: { text: 'hi' }, app: { clientId: 'abc', clientSecret: app.clientSecret } })).code, 'invalid', 'a Threads app id is numeric');
});

test('Threads review fixes: response_type on the login, https callbacks only, numeric ids, no id is not published', async () => {
  const e = engine();
  const start = await e.connectStart({ platform: 'threads', redirectUri: redirect('threads') });
  assert.equal(query(start.step.url).response_type, 'code');
  // Postiz would send a non-https callback through a third-party redirector.
  await rejects(e.connectStart({ platform: 'threads', redirectUri: 'http://localhost:8787/integrations/social/threads' }), 'invalid');
  assert.equal((await e.publish({ channel: { ...th, externalId: '1789/threads?auto_publish_text=true&x=' }, post: { text: 'hi' } })).code, 'invalid');
  assert.equal((await e.publish({ channel: { ...th, externalId: 'me' }, post: { text: 'hi' } })).code, 'invalid');
  assert.equal(requests.length, 0);
  // threads_publish answered 200 without an id: the post may be live, but it cannot be named.
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads$`), () => json({ id: 'c5' }));
  route(new RegExp(`GET ${TH}/v1\\.0/c5\\?fields=status`), () => json({ status: 'FINISHED' }));
  route(new RegExp(`POST ${TH}/v1\\.0/1789/threads_publish`), () => json({}));
  route(new RegExp(`GET ${TH}/v1\\.0/undefined\\?`), () => json({ error: { message: 'no', code: 100 } }, 400));
  const r = await e.publish({ channel: th, post: { text: 'hi' } });
  assert.equal(r.status, 'unclear');
  assert.equal(requests.filter((x) => /threads_publish/.test(x.url)).length, 1);
});
