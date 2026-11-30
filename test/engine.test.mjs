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
  // The engine registers Bluesky, Mastodon and LinkedIn; the self-host PLATFORMS must not grow.
  const src = readFileSync(resolve(REPO, 'src/platforms/index.ts'), 'utf8');
  assert.match(src, /facebook:.*\n.*instagram:.*\n.*x:.*\n.*reddit:/);
  assert.doesNotMatch(src, /bluesky|mastodon|linkedin/i);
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
    assert.equal(form(r.body).oauth_callback, redirect('x'));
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

  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\?fields=access_token/, () => json({ access_token: 'ig-page-token', name: 'Page One' }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/ig1\?fields=username/, () => json({ id: 'ig1', name: 'IG One', username: 'igone', profile_picture_url: 'https://ig.example.com/1.jpg' }));
  const done = await e.connectStep({ platform: 'instagram', redirectUri: redirect('instagram'), context: choose.context, answer: { choice: 'ig1' } });
  assert.equal(done.step.kind, 'done');
  assert.match(done.step.tokens.accessToken, /^ig-page-token/); // Postiz keeps the user token alongside
  assert.equal(done.step.account.externalId, 'ig1');
  assert.equal(done.step.account.username, 'igone');
});

// ── publish / continuePublish ────────────────────────────────────────────────

const masto = { platform: 'mastodon', externalId: '1099@social.example.org', tokens: { accessToken: 'masto-access', extra: { instance: 'https://social.example.org' } } };
const bsky = { platform: 'bluesky', externalId: 'did:plc:me', tokens: { accessToken: 'bsky-access', extra: { service: 'https://bsky.social', identifier: 'me.bsky.social', appPassword: 'app-pw' } } };
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm';
const B32 = '234567abcdefghijklmnopqrstuvwxyz';
/** A Bluesky record key (TID) for a time: what a PDS gives a post written then. */
const tid = (ms, clock = 0) => {
  let n = (BigInt(Math.floor(ms)) * 1000n << 10n) | BigInt(clock);
  let out = '';
  for (let i = 0; i < 13; i++) { out = B32[Number(n & 31n)] + out; n >>= 5n; }
  return out;
};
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

test('checkStatus: by id, by text, and unknown', async () => {
  const e = engine();
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/555/, () => json({ id: '555', url: 'https://social.example.org/@tester/555' }));
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/556/, () => json({ error: 'Record not found' }, 404));
  mastoMe();
  assert.deepEqual(await e.checkStatus({ channel: masto, externalId: '555' }), { status: 'live', url: 'https://social.example.org/@tester/555' });
  // A Mastodon 404 is also its answer for a status the token cannot see: never proof.
  assert.deepEqual(await e.checkStatus({ channel: masto, externalId: '556' }), { status: 'unknown', error: 'mastodon lookup failed (HTTP 404)' });

  const now = new Date().toISOString(); // newest first, as Mastodon orders them
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => json([
    { id: '900', media_attachments: [], visibility: 'public', content: '<p>Something else</p>', created_at: now, url: 'u900' },
    { id: '901', media_attachments: [], visibility: 'public', content: '<p>Hello &amp; welcome</p>', created_at: now, url: 'u901' },
  ]));
  assert.deepEqual(await e.checkStatus({ channel: masto, text: 'Hello & welcome', post: { text: 'Hello & welcome' }, since: Date.now() - 60_000 }), { status: 'live', externalId: '901', url: 'u901' });
  // Links change on the way (shortened, abbreviated): a post with one is never confirmed by text.
  assert.equal((await e.checkStatus({ channel: masto, since: Date.now() - 60_000, post: { text: 'Hello & welcome https://x.example' } })).status, 'unknown');
  // No match is never proof: what a platform shows is not always the text that was sent.
  assert.equal((await e.checkStatus({ channel: masto, text: 'Never posted', post: { text: 'Never posted' }, since: Date.now() - 60_000 })).status, 'unknown');

  // Bluesky asks the account's own server (no AppView lag).
  plc();
  bskyLogin();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=3kzz/, () => json({ error: 'RecordNotFound', message: 'Could not locate record' }, 400));
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=3kok/, () => json({ uri: 'at://did:plc:me/app.bsky.feed.post/3kok', value: { text: 'hi' } }));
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
    return json({ id: 'm1', permalink: 'https://instagram.com/p/m1' });
  });
  assert.deepEqual(await engine().checkStatus({ channel: ig, externalId: 'm1' }), { status: 'live', url: 'https://instagram.com/p/m1' });
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/m1\?fields=like_count/, (r) => {
    assert.equal(query(r.url).access_token, 'ig-page-token');
    return json({ like_count: 1, comments_count: 0 });
  });
  assert.deepEqual(await engine().fetchMetrics({ channel: ig, externalIds: ['m1'] }), { m1: { likes: 1, comments: 0 } });
});

test('checkStatus by text: several matches or an incomplete scan are unknown, not live or missing', async () => {
  const now = new Date().toISOString();
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => json([
    { id: '1', media_attachments: [], visibility: 'public', content: '<p>Sale today https://a.example</p>', created_at: now },
    { id: '2', media_attachments: [], visibility: 'public', content: '<p>Sale today https://b.example</p>', created_at: now },
    ...Array.from({ length: 38 }, (_, i) => ({ id: `x${i}`, media_attachments: [], visibility: 'public', content: `<p>other ${i}</p>`, created_at: now })),
  ]));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Sale today https://a.example', post: { text: 'Sale today https://a.example' }, since: Date.now() - 60_000 })).status, 'unknown');
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Not among the 40 newest', post: { text: 'Not among the 40 newest' }, since: Date.now() - 60_000 })).status, 'unknown');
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
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/79/, () => json({ id: '78', url: 'u79' }));
  assert.deepEqual(await engine().checkStatus({ channel: masto, externalId: '78' }), { status: 'live', url: 'u79' });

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

test('checkStatus by text: one match on a partial page is unknown', async () => {
  const now = new Date().toISOString();
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => json([
    { id: '1', media_attachments: [], visibility: 'public', content: '<p>Only once</p>', created_at: now },
    ...Array.from({ length: 39 }, (_, i) => ({ id: `x${i}`, media_attachments: [], visibility: 'public', content: `<p>other ${i}</p>`, created_at: now })),
  ]));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Only once', post: { text: 'Only once' }, since: Date.now() - 60_000 })).status, 'unknown');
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

test('checkStatus by text: a short Mastodon page with a next link, and Bluesky reposts', async () => {
  const now = new Date().toISOString();
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => new Response(JSON.stringify([{ id: '1', media_attachments: [], visibility: 'public', content: '<p>other</p>', created_at: now }]), {
    headers: { 'content-type': 'application/json', link: '<https://social.example.org/api/v1/accounts/1099/statuses?max_id=1>; rel="next"' },
  }));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: Date.now() - 60_000 })).status, 'unknown');

  // Bluesky reads the account's own repository: reposts of others are not in it.
  plc();
  const key = tid(Date.now());
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [{ uri: `at://did:plc:me/app.bsky.feed.post/${key}`, value: { text: 'Hello', createdAt: now } }] }));
  assert.deepEqual(await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: Date.now() - 60_000 }), { status: 'live', externalId: `at://did:plc:me/app.bsky.feed.post/${key}`, url: `https://bsky.app/profile/did:plc:me/post/${key}` });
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
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/1234567\/posts/, () => json({ unexpected: true }));
  assert.equal((await engine().checkStatus({ channel: { platform: 'facebook', externalId: '1234567', tokens: { accessToken: 'p' } }, text: 'hi', since: Date.now() - 60_000 })).status, 'unknown');
});

test('Link rel=next is recognised quoted, unquoted and among other rels', async () => {
  const now = new Date().toISOString();
  for (const link of ['<https://s/x?max_id=1>; rel=next', '<https://s/p>; rel="prev", <https://s/n>; rel="next"', '<https://s/n>; rel="next prev"']) {
    reset();
    route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => new Response(JSON.stringify([{ id: '1', media_attachments: [], visibility: 'public', content: '<p>Hello</p>', created_at: now }]), { headers: { 'content-type': 'application/json', link } }));
    assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: Date.now() - 60_000 })).status, 'unknown', link);
  }
  reset();
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => new Response(JSON.stringify([{ id: '1', media_attachments: [], visibility: 'public', content: '<p>Hello</p>', created_at: now }]), { headers: { 'content-type': 'application/json', link: '<https://s/p>; rel="prev"' } }));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: Date.now() - 60_000 })).status, 'live');
});

// ── checkStatus: `missing` only with proof ───────────────────────────────────
//
// `missing` lets the caller post again, so it comes only from a single-post
// endpoint's documented not-found answer (X by id). Everything else, including
// any search by text, is `live` or `unknown`.

const fb = { platform: 'facebook', externalId: 'p1', tokens: { accessToken: 'page' } };
const li = { platform: 'linkedin', externalId: 'abc', tokens: { accessToken: 't' } };
const xch = { platform: 'x', externalId: '42', tokens: { accessToken: 'user-token:user-secret' } };
const rec = (rkey, text, createdAt = new Date().toISOString()) => ({ uri: `at://did:plc:me/app.bsky.feed.post/${rkey}`, cid: CID, value: { $type: 'app.bsky.feed.post', text, createdAt } });
const since = () => Date.now() - 60_000;

test('lookups: ambiguous HTTP and provider errors are unknown, never missing', async () => {
  const unknown = async (req, why) => assert.equal((await engine().checkStatus(req)).status, 'unknown', why);
  // A reverse proxy's HTML 404 in front of the single-status endpoint.
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/556/, () => new Response('<html>Not Found</html>', { status: 404, headers: { 'content-type': 'text/html' } }));
  await unknown({ channel: masto, externalId: '556' }, 'an HTML 404');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/557/, () => json({ error: 'Something else' }, 404));
  await unknown({ channel: masto, externalId: '557' }, 'a 404 without Mastodon\'s documented body');
  // A 404 on the account timeline is not proof that one post is absent.
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => json({ error: 'Record not found' }, 404));
  await unknown({ channel: masto, text: 'Hello', since: since() }, 'a 404 on the timeline');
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
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ error: 'RecordNotFound' }, 400));
  await unknown({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/a404' }, 'RecordNotFound with a 404');
  await unknown({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/ahtml' }, 'RecordNotFound not as JSON');
  await unknown({ channel: bsky, text: 'Hello', since: since() }, 'RecordNotFound on listRecords');
  // X: only its documented resource-not-found for this tweet id is missing.
  route(/GET https:\/\/api\.(twitter|x)\.com\/2\/tweets\/111/, () => json({ errors: [{ type: 'https://api.twitter.com/2/problems/resource-not-found', resource_type: 'tweet', resource_id: '111', parameter: 'id', title: 'Not Found Error' }] }));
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
  route(/GET https:\/\/pds\.example\.net\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [rec(tid(Date.now()), 'Hello')] }));
  assert.equal((await engine().checkStatus({ channel: moved, text: 'Hello', post: { text: 'Hello' }, since: since() })).status, 'live');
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
  route(/GET https:\/\/pds\.example\.net\/xrpc\/com\.atproto\.repo\.getRecord/, () => json({ uri: 'at://did:web:me.example.com/app.bsky.feed.post/3k', value: { text: 'x' } }));
  assert.equal((await engine().checkStatus({ channel: web, externalId: 'at://did:web:me.example.com/app.bsky.feed.post/3k' })).status, 'live');
});

test('lookups: malformed entries and partial answers are unknown', async () => {
  plc();
  const list = (body) => route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json(body));
  const bskyText = async () => (await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: since() })).status;
  list({ records: [{}] });
  assert.equal(await bskyText(), 'unknown', 'records: [{}] and no cursor');
  list({ records: [{ uri: 'at://did:plc:other/app.bsky.feed.post/3k', value: { text: 'x', createdAt: new Date().toISOString() } }] });
  assert.equal(await bskyText(), 'unknown', 'a record of another repository');
  list({ records: [rec('3k', 'x')], cursor: 5 });
  assert.equal(await bskyText(), 'unknown', 'a cursor that is not a string');
  list({ cursor: 'c' });
  assert.equal(await bskyText(), 'unknown', 'no records list');
  // By id: a record must come back, for the URI asked.
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=e1/, () => json({}));
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord\?.*rkey=e2/, () => json(rec('other', 'x')));
  assert.equal((await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/e1' })).status, 'unknown', '200 {}');
  assert.equal((await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/e2' })).status, 'unknown', 'another record');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/600/, () => json({}));
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '600' })).status, 'unknown', 'Mastodon 200 {}');
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_5\?/, () => json({ permalink_url: 'https://fb.example.com/p' }));
  assert.equal((await engine().checkStatus({ channel: fb, externalId: 'p1_5' })).status, 'unknown', 'Graph answer without the id');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => json([{ id: '1' }]));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: since() })).status, 'unknown', 'a status without content or time');

  // X: an absent `data` is an empty window only with valid zero-result metadata.
  const timeline = (body) => route(/GET https:\/\/api\.(twitter|x)\.com\/2\/users\/42\/tweets/, () => json(body));
  const xText = async () => (await engine().checkStatus({ channel: xch, text: 'Hello', since: since() })).status;
  timeline({});
  assert.equal(await xText(), 'unknown', 'no data, no meta');
  timeline({ meta: { result_count: 3 } });
  assert.equal(await xText(), 'unknown', 'no data, yet three results');
  timeline({ meta: { result_count: 0, next_token: 'n' } });
  assert.equal(await xText(), 'unknown', 'no data, but a next page');
  timeline({ errors: [{ title: 'partial' }], meta: { result_count: 0 } });
  assert.equal(await xText(), 'unknown', 'errors');
  timeline({ data: [{ id: '1' }], meta: { result_count: 1 } });
  assert.equal(await xText(), 'unknown', 'a tweet without text or time');
  timeline({ meta: { result_count: 0 } });
  assert.equal(await xText(), 'unknown', 'without the post, it may have been an article, which the timeline does not hold');
  assert.equal((await engine().checkStatus({ channel: xch, text: 'Hello', since: since(), post: { text: 'Hello' } })).status, 'unknown', 'no posts in the window: still not proof');
  assert.equal((await engine().checkStatus({ channel: xch, since: since(), post: { text: 'Hello', settings: { post_type: 'article', article_status: 'published' } } })).status, 'unknown', 'an article');
  timeline({ data: [{ id: '7', text: 'Hello', created_at: new Date().toISOString() }], meta: { result_count: 1 } });
  assert.equal((await engine().checkStatus({ channel: xch, text: 'Hello', since: since() })).status, 'unknown', 'without post it may have been an article');
  assert.deepEqual(await engine().checkStatus({ channel: xch, text: 'Hello', since: since(), post: { text: 'Hello' } }), { status: 'live', externalId: '7', url: 'https://x.com/i/status/7' });
});

test('Bluesky by text: coverage comes from the record keys, not createdAt, within a few pages', async () => {
  plc();
  const now = Date.now();
  const pages = [];
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, (r) => {
    const cursor = query(r.url).cursor;
    return json(pages[cursor ? Number(cursor) : 0]);
  });
  // A first-page post backdated to last year (its key is new), and the match on page two.
  pages[0] = { records: [rec(tid(now - 1000), 'Backdated', '2025-01-01T00:00:00.000Z')], cursor: '1' };
  pages[1] = { records: [rec(tid(now - 2000), 'Hello'), rec(tid(now - 3600_000), 'Old')] };
  assert.deepEqual(await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: now - 60_000 }), {
    status: 'live', externalId: `at://did:plc:me/app.bsky.feed.post/${tid(now - 2000)}`, url: `https://bsky.app/profile/did:plc:me/post/${tid(now - 2000)}`,
  });
  assert.equal(requests.filter((r) => /listRecords/.test(r.url)).length, 2);

  // A page that reaches a key older than the window covers it, even with a cursor left.
  reset();
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, (r) => json(pages[query(r.url).cursor ? Number(query(r.url).cursor) : 0]));
  bskyLogin();
  pages[0] = { records: [rec(tid(now - 1000), 'Other'), rec(tid(now - 3 * 3600_000), 'Hello', new Date(now - 3 * 3600_000).toISOString())], cursor: '1' };
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Never', post: { text: 'Never' }, since: now - 60_000 })).status, 'unknown', 'no match is never proof');
  assert.equal(requests.filter((r) => /listRecords/.test(r.url)).length, 1, 'one page was enough to cover the window');

  // Pages that never get past the window: unknown after a bounded number of pages.
  reset();
  plc();
  let n = 0;
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => { n++; return json({ records: [rec(tid(now - n * 1000), `p${n}`)], cursor: `c${n}` }); });
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Never', post: { text: 'Never' }, since: now - 60_000 })).status, 'unknown');
  assert.equal(n, 3, 'at most three pages');

  // Out of key order, or a cursor that does not move: unknown.
  reset();
  plc();
  pages[0] = { records: [rec(tid(now - 3600_000), 'a'), rec(tid(now - 1000), 'b')] };
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json(pages[0]));
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Never', post: { text: 'Never' }, since: now - 60_000 })).status, 'unknown');
  reset();
  plc();
  let m = 0;
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [rec(tid(now - ++m * 1000), 'x')], cursor: 'same' }));
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Never', post: { text: 'Never' }, since: now - 60_000 })).status, 'unknown');
  assert.equal(m, 2);
});

test('Mastodon Link header: parsed structurally, relations case-insensitive, unparseable is unknown', async () => {
  const now = new Date().toISOString();
  const page = (link) => {
    reset();
    route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses/, () => new Response(JSON.stringify([{ id: '1', media_attachments: [], visibility: 'public', content: '<p>Hello</p>', created_at: now }]), { headers: { 'content-type': 'application/json', link } }));
    return engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: Date.now() - 60_000 });
  };
  for (const link of ['<https://s/n>; rel="NEXT"', '<https://s/n>; REL=Next', '<https://s/p>; title="x"; rel="prev next"', '<https://s/a,b>; rel=next']) {
    assert.equal((await page(link)).status, 'unknown', link);
  }
  // "rel=next" inside a quoted parameter is not a relation.
  assert.equal((await page('<https://s/p>; title="a; rel=next, <https://s/x>"; rel="prev"')).status, 'live');
  for (const link of ['garbage', '<https://s/n>; rel="next', '<https://s/n> rel=next', '<https://s/n>;;']) {
    const r = await page(link);
    assert.equal(r.status, 'unknown', link);
  }
});

test('Bluesky lookups never follow a redirect', async () => {
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.getRecord/, () => new Response(null, { status: 302, headers: { location: 'https://evil.example.net/xrpc/com.atproto.repo.getRecord' } }));
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => new Response(null, { status: 301, headers: { location: '/xrpc/com.atproto.repo.listRecords?again=1' } }));
  route(/evil|again=1/, () => json({ error: 'RecordNotFound' }, 400));
  const r = await engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3k' });
  assert.deepEqual(r, { status: 'unknown', error: 'bluesky lookup failed (HTTP 302)' });
  assert.equal(requests.filter((q) => !/plc\.directory/.test(q.url)).length, 1, 'exactly one request to the PDS, none to the redirect target');
  reset();
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => new Response(null, { status: 301, headers: { location: '/xrpc/com.atproto.repo.listRecords?again=1' } }));
  route(/again=1/, () => json({ records: [] }));
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: since() })).status, 'unknown', 'not even within the same origin');
  assert.equal(requests.filter((q) => /again=1/.test(q.url)).length, 0);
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
  assert.match(done.warning, /cover not set/);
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
  const gone = { errors: [{ type: 'https://api.twitter.com/2/problems/resource-not-found', resource_type: 'tweet', resource_id: '111', parameter: 'id' }] };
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

test('lists that can prove absence: strict JSON, no redirect, no error envelope, strict times', async () => {
  const fbPost = { text: 'Hello' };
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/posts/, () => json({ error: { code: 190 }, data: [], paging: { next: null } }));
  assert.equal((await engine().checkStatus({ channel: fb, since: since(), post: fbPost })).status, 'unknown', 'an error envelope with an empty list');
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/posts/, () => json({ data: [], paging: { next: null } }));
  assert.equal((await engine().checkStatus({ channel: fb, since: since(), post: fbPost })).status, 'unknown', 'paging.next null');
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/posts/, () => json({ data: [{ id: 'p1_1', message: 'x', created_time: '1' }] }));
  assert.equal((await engine().checkStatus({ channel: fb, since: since(), post: fbPost })).status, 'unknown', 'a time that is not ISO 8601');
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/posts/, () => json({ data: [{ id: 'p1_1', message: 'Hello', created_time: new Date().toISOString().replace('Z', '+0000').replace(/\.\d+/, '') }] }));
  assert.equal((await engine().checkStatus({ channel: fb, since: since(), post: fbPost })).status, 'live', 'Graph\'s own time format');

  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => new Response(null, { status: 301, headers: { location: '/api/v1/accounts/1099/statuses?again=1' } }));
  route(/again=1/, () => new Response('[]', { headers: { 'content-type': 'text/plain', link: '<https://s/n>; rel' } }));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: since() })).status, 'unknown', 'a redirected list');
  assert.equal(requests.filter((q) => /again=1/.test(q.url)).length, 0);
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => new Response('[]', { headers: { 'content-type': 'text/plain' } }));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: since() })).status, 'unknown', 'not declared JSON');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => new Response('[]', { headers: { 'content-type': 'application/json', link: '<https://s/n>; rel' } }));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: since() })).status, 'unknown', 'rel without a value');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => new Response('[]', { headers: { 'content-type': 'application/json' } }));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: since() })).status, 'unknown', 'an empty, complete list: still not proof');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/statuses\/559/, () => new Response(JSON.stringify({ error: 'Record not found' }), { status: 404, headers: { 'content-type': 'application/json-patch+json.invalid' } }));
  mastoMe();
  assert.equal((await engine().checkStatus({ channel: masto, externalId: '559' })).status, 'unknown', 'a malformed media type');
});

test('by text, only a standalone text post is confirmed (Meta: never a story, a photo post or an Instagram post)', async () => {
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/posts/, () => json({ data: [{ id: 'p1_3', message: 'Hello', created_time: new Date().toISOString() }] }));
  const fbAsk = (post) => engine().checkStatus({ channel: fb, since: since(), text: 'Hello', ...(post ? { post } : {}) });
  const img = [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }];
  assert.equal((await fbAsk()).status, 'unknown', 'kind not given');
  assert.equal((await fbAsk({ text: 'Hello', settings: { post_type: 'story' } })).status, 'unknown', 'a story');
  assert.equal((await fbAsk({ text: 'Hello', media: img })).status, 'unknown', 'a photo post');
  assert.equal((await fbAsk({ text: 'Hello', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }] })).status, 'unknown', 'a Reel');
  assert.deepEqual(await fbAsk({ text: 'Hello' }), { status: 'live', externalId: 'p1_3' }, 'a text post');
  const ig = { platform: 'instagram', externalId: 'ig1', tokens: { accessToken: 'a___b' } };
  assert.equal((await engine().checkStatus({ channel: ig, since: since(), post: { text: 'Hello', media: img } })).status, 'unknown', 'Instagram is never confirmed by text');
  assert.equal(requests.filter((q) => /ig1\/media/.test(q.url)).length, 0);
});

test('Bluesky: the DID document must pass the SDK\'s checks; keys get clock slack', async () => {
  const doc = (extra) => route(/GET https:\/\/plc\.directory\//, () => json({ id: 'did:plc:me', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.net' }], ...extra }));
  route(/pds\.example\.net\/xrpc\/com\.atproto\.repo\.getRecord/, () => json({ error: 'RecordNotFound' }, 400));
  route(/POST https:\/\/bsky\.social\/xrpc\/com\.atproto\.server\.createSession/, () => json({ accessJwt: 'a', refreshJwt: 'r', did: 'did:plc:me', didDoc: didDoc('https://pds.example.net') }));
  const ask = () => engine().checkStatus({ channel: bsky, externalId: 'at://did:plc:me/app.bsky.feed.post/3k' });
  doc({ alsoKnownAs: 'not-a-list' });
  assert.equal((await ask()).status, 'unknown', 'a document the SDK would reject (so it would write to the login server)');
  doc({ service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.net' }, { id: 5 }] });
  assert.equal((await ask()).status, 'unknown', 'a malformed service entry');
  doc({});
  assert.equal((await ask()).status, 'unknown', 'a valid document, and RecordNotFound: still not proof');

  // The PDS clock may run behind: a key five minutes before `since` still counts as in the window.
  reset();
  plc();
  const now = Date.now();
  // The engine set createdAt (now); the PDS, half an hour behind, gave an older key.
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [rec(tid(now - 30 * 60_000), 'Hello', new Date(now).toISOString()), rec(tid(now - 3 * 3600_000), 'Old')], cursor: 'c' }));
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: now - 60_000 })).status, 'live', 'a PDS clock half an hour behind');
  // A same-text post from before `since` (by createdAt) is not this one, whatever its key.
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [rec(tid(now - 30 * 60_000), 'Hello', new Date(now - 30 * 60_000).toISOString()), rec(tid(now - 3 * 3600_000), 'Old')], cursor: 'c' }));
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: now - 60_000 })).status, 'unknown', 'an older post with the same text');
  // A PDS whose Date header is far from the engine's clock cannot prove coverage by key.
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => new Response(JSON.stringify({ records: [rec(tid(now - 3 * 3600_000), 'Old')] }), { headers: { 'content-type': 'application/json', date: new Date(now - 3600_000).toUTCString() } }));
  bskyLogin();
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: now - 60_000 })).status, 'unknown', 'clock an hour off');
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => new Response(JSON.stringify({ records: [rec(tid(now - 3 * 3600_000), 'Old')] }), { headers: { 'content-type': 'application/json' } }));
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: now - 60_000 })).status, 'unknown', 'no Date header');
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [rec(tid(now - 3 * 3600_000), 'Old')] }));
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: now - 60_000 })).status, 'unknown', 'covered, no match: still not proof');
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
  const pub = await engine().publish({ channel: xch, post: { text: 'hi' }, app: APP_A });
  assert.equal(pub.status, 'published');
  assert.equal(pub.externalId, APP_A.clientSecret);
  assert.ok(pub.url.endsWith(`/status/${APP_A.clientSecret}`), pub.url);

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

test('text lookups: malformed relations, impossible dates, video files, and the window asked for', async () => {
  const page = (body, link) => route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...(link ? { link } : {}) } }));
  const ask = (extra = {}) => engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: since(), ...extra });
  page([], '<https://s/n>; rel="next,prev"');
  assert.equal((await ask()).status, 'unknown', 'rel="next,prev" does not parse');
  page([{ id: '1', media_attachments: [], visibility: 'public', content: '<p>Other</p>', created_at: '2026-11-31T00:00:00Z' }]);
  assert.equal((await ask()).status, 'unknown', 'November 31st');
  page([]);
  for (const extra of [{}, { since: Date.now() - 9 * 86400_000 }, { since: undefined }, { since: Date.now() + 5 * 60_000 }]) {
    assert.equal((await ask(extra)).status, 'unknown', `never missing by text: ${JSON.stringify(extra)}`);
  }
  // A post from before `since` never confirms, also inside the clock slack or with a future since (capped at now).
  page([{ id: '1', media_attachments: [], visibility: 'public', content: '<p>Hello</p>', created_at: new Date(Date.now() - 20_000).toISOString() }]);
  assert.equal((await ask({ since: Date.now() + 5 * 60_000 })).status, 'unknown', 'a future since');
  assert.equal((await ask({ since: Date.now() - 5_000 })).status, 'unknown', 'a post from before a recent since');
  assert.equal((await ask({ since: Date.now() - 60_000 })).status, 'live');

  // A post with media (whatever Postiz made of it: photo, video) is never confirmed by text.
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/posts/, () => json({ data: [{ id: 'p1_4', message: 'Hello', created_time: new Date().toISOString(), attachments: { data: [{ media_type: 'photo' }] } }] }));
  const fbAsk = (media) => engine().checkStatus({ channel: fb, since: since(), post: { text: 'Hello', media, settings: { as_reel: false } } });
  assert.equal((await fbAsk([{ type: 'image', url: 'https://cdn.example.com/clip.mp4' }])).status, 'unknown', 'declared an image, but an .mp4');
  assert.equal((await fbAsk([{ type: 'image', url: 'https://cdn.example.com/download.jpg?file=clip.mp4&sig=abc' }])).status, 'unknown', '.mp4 in the query');
  assert.equal((await fbAsk([{ type: 'image', url: 'https://cdn.example.com/photo' }])).status, 'unknown', 'no image extension');
  assert.equal((await fbAsk([{ type: 'image', url: 'https://cdn.example.com/photo.png?x=1' }])).status, 'unknown', 'any post with media');
});

test('text lookups match what Postiz sent, and near matches are never "missing"', async () => {
  const page = (content) => route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => json([{ id: '9', media_attachments: [], visibility: 'public', content, created_at: new Date().toISOString(), url: 'u9' }]));
  // Text with markup (Postiz restyles it, e.g. <strong> as Unicode bold, and providers restyle it again) is never confirmed by text.
  page('<p>𝗛𝗲𝗹𝗹𝗼 there</p>');
  assert.equal((await engine().checkStatus({ channel: masto, text: '<p><strong>Hello</strong> there</p>', post: { text: '<p><strong>Hello</strong> there</p>' }, since: since() })).status, 'unknown');
  page('<p>Hello there</p>');
  assert.deepEqual(await engine().checkStatus({ channel: masto, post: { text: 'Hello there' }, since: since() }), { status: 'live', externalId: '9', url: 'u9' });
  for (const [content, why] of [['<p>hello THERE!</p>', 'case and punctuation'], ['<p>Hello there, and more besides</p>', 'a longer text containing it'], ['<p>𝐇𝐞𝐥𝐥𝐨 there</p>', 'other Unicode styling']]) {
    page(content);
    assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello there', post: { text: 'Hello there' }, since: since() })).status, 'unknown', why);
  }
});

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
  assert.match(done.warning, /cover not set/);
  assert.ok(!done.warning.includes(META_A.clientSecret), done.warning);

  // A malformed secret (a lone surrogate) is refused as invalid, not a crash.
  assert.equal((await engine().publish({ channel: xch, post: { text: 'hi' }, app: { clientId: 'appAid0001', clientSecret: 'abc\ud800defghijklmnopq' } })).code, 'invalid');
});

// ── Regressions from the fourth review ───────────────────────────────────────

test('a search by text never answers missing, whatever the platform shows', async () => {
  // X keeps link text Postiz flattened; Mastodon shows a mention as @alice.
  route(/GET https:\/\/api\.x\.com\/2\/users\/42\/tweets/, () => json({ data: [{ id: '8', text: 'Read today’s update now', created_at: new Date().toISOString() }], meta: { result_count: 1 } }));
  const x = await engine().checkStatus({ channel: xch, since: since(), post: { text: 'Read <a href="https://example.com/u">today’s update</a> now' } });
  assert.notEqual(x.status, 'missing');
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => json([{ id: '9', media_attachments: [], visibility: 'public', content: '<p>Hi <span class="h-card"><a href="https://mastodon.social/@alice" class="u-url mention">@<span>alice</span></a></span> there</p>', created_at: new Date().toISOString() }]));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Hi @alice@mastodon.social there', post: { text: 'Hi @alice@mastodon.social there' }, since: since() })).status, 'unknown');
  // A short text inside a longer post is a near match, not "the only one".
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => json([{ id: '10', media_attachments: [], visibility: 'public', content: '<p>Hi there</p>', created_at: new Date().toISOString() }]));
  const short = await engine().checkStatus({ channel: masto, text: 'Hi', post: { text: 'Hi' }, since: since() });
  assert.equal(short.status, 'unknown');
  assert.match(short.error, /nearly matches/);
});

test('the engine\'s own app secret is cut out of diagnostics, without a per-call app', async () => {
  route(/POST https:\/\/api\.(twitter|x)\.com\/2\/tweets/, () => json({ title: 'Forbidden', detail: `consumer secret ${env.X_API_SECRET} rejected` }, 403));
  const r = await engine().publish({ channel: xch, post: { text: 'hi' } });
  assert.equal(r.status, 'failed');
  assert.ok(!r.error.includes(env.X_API_SECRET), r.error);
  assert.match(r.error, /consumer secret … rejected/);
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
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_20\?/, () => json({ id: 'p1_20', permalink_url: 'u20', is_published: false }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1_21\?/, () => json({ id: 'p1_21', permalink_url: 'u21', is_published: true }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7001\?/, () => json({ id: '7001', published: false, status: { publishing_phase: { status: 'complete' } } }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7002\?/, () => json({ id: '7002', published: true, status: { processing_phase: { status: 'in_progress' }, publishing_phase: { status: 'not_started' } } }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7003\?/, () => json({ id: '7003', permalink_url: 'u7003', published: true, status: { publishing_phase: { status: 'complete' } } }));
  assert.equal((await ask('p1_20')).status, 'unknown', 'an unpublished Page post');
  assert.deepEqual(await ask('p1_21'), { status: 'live', url: 'u21' });
  assert.equal((await ask('7001')).status, 'unknown', 'a draft Reel');
  assert.equal((await ask('7002')).status, 'unknown', 'a Reel still processing');
  assert.deepEqual(await ask('7003'), { status: 'live', url: 'u7003' });
});

test('Facebook by text: a text post is not taken for a photo post with the same caption', async () => {
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/posts/, () => json({ data: [{ id: 'p1_30', message: 'Hello', created_time: new Date().toISOString() }] }));
  const photo = { text: 'Hello', media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }] };
  assert.equal((await engine().checkStatus({ channel: fb, since: since(), post: photo })).status, 'unknown');
  assert.deepEqual(await engine().checkStatus({ channel: fb, since: since(), post: { text: 'Hello' } }), { status: 'live', externalId: 'p1_30' });
});

test('a token carrying the engine\'s own app secret is refused, without a per-call app', async () => {
  route(/POST https:\/\/www\.linkedin\.com\/oauth\/v2\/accessToken/, () => json({ access_token: `t-${env.LINKEDIN_CLIENT_SECRET}`, expires_in: 3600 }));
  route(/GET https:\/\/api\.linkedin\.com\/v2\/(userinfo|me)/, () => json({ sub: 's', name: 'n', vanityName: 'v' }));
  await rejects(engine().refreshToken({ channel: { ...li, tokens: { accessToken: 'old', refreshToken: 'rt' } } }), 'platform');
});

test('by text, a candidate must be a standalone text post too', async () => {
  // Facebook: a same-caption video, photo or link post is not the text post.
  for (const att of [{ media_type: 'video' }, { media_type: 'photo' }, { media_type: 'link' }]) {
    route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/posts/, () => json({ data: [{ id: 'p1_40', message: 'Hello', created_time: new Date().toISOString(), attachments: { data: [att] } }] }));
    assert.equal((await engine().checkStatus({ channel: fb, since: since(), post: { text: 'Hello' } })).status, 'unknown', att.media_type);
  }
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/p1\/posts/, () => json({ data: [{ id: 'p1_42', message: 'Hello', created_time: new Date().toISOString() }] }));
  assert.equal((await engine().checkStatus({ channel: fb, since: since(), post: { text: 'Hello', settings: { url: 'https://example.com' } } })).status, 'unknown', 'a link post, even against a plain candidate');
  // X: photos, polls, quotes are not the text tweet; a post with media is never confirmed by text.
  for (const extra of [{ attachments: { media_keys: ['3_1'] } }, { attachments: { poll_ids: ['p1'] } }, { referenced_tweets: [{ type: 'quoted', id: '1' }] }]) {
    route(/GET https:\/\/api\.x\.com\/2\/users\/42\/tweets/, () => json({ data: [{ id: '50', text: 'Hello', created_at: new Date().toISOString(), ...extra }], meta: { result_count: 1 } }));
    assert.equal((await engine().checkStatus({ channel: xch, since: since(), post: { text: 'Hello' } })).status, 'unknown', JSON.stringify(extra));
  }
  route(/GET https:\/\/api\.x\.com\/2\/users\/42\/tweets/, () => json({ data: [{ id: '51', text: 'Hello', created_at: new Date().toISOString() }], meta: { result_count: 1 } }));
  assert.equal((await engine().checkStatus({ channel: xch, since: since(), post: { text: 'Hello', media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }] } })).status, 'unknown');
  assert.equal((await engine().checkStatus({ channel: xch, since: since(), post: { text: 'Hello' } })).status, 'live');
  // Mastodon: a same-caption reply, media status or poll is not the text status.
  for (const extra of [{ in_reply_to_id: '5' }, { media_attachments: [{ id: 'm' }] }, { poll: { id: 'p' } }]) {
    route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => json([{ id: '60', media_attachments: [], visibility: 'public', content: '<p>Hello</p>', created_at: new Date().toISOString(), ...extra }]));
    assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', post: { text: 'Hello' }, since: since() })).status, 'unknown', JSON.stringify(extra));
  }
  // Bluesky: a reply or a post with an embed is not the text post.
  plc();
  for (const extra of [{ reply: { root: {}, parent: {} } }, { embed: { $type: 'app.bsky.embed.images' } }]) {
    const record = rec(tid(Date.now()), 'Hello');
    Object.assign(record.value, extra);
    route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [record] }));
    assert.equal((await engine().checkStatus({ channel: bsky, text: 'Hello', post: { text: 'Hello' }, since: since() })).status, 'unknown', JSON.stringify(extra));
  }
  assert.equal((await engine().checkStatus({ channel: bsky, since: since(), post: { text: 'Hello', media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }] } })).status, 'unknown', 'a Bluesky post with media');
});

test('Facebook by id: a video with an error is not live, whatever its flags', async () => {
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7004\?/, () => json({ id: '7004', published: true, status: { video_status: 'error', publishing_phase: { status: 'complete' } } }));
  route(/GET https:\/\/graph\.facebook\.com\/v[\d.]+\/7005\?/, () => json({ id: '7005', published: true, status: { processing_phase: { status: 'error' }, publishing_phase: { status: 'complete' } } }));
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
  const err = (type = 'https://api.twitter.com/2/problems/resource-not-found') => ({ type, resource_type: 'tweet', resource_id: '111', parameter: 'id' });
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
  assert.match(done.warning, /cover not set/);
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

test('by text, Mastodon and Bluesky also need post; Mastodon link cards and quotes are not plain', async () => {
  route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => json([{ id: '70', media_attachments: [], visibility: 'public', content: '<p>Read this</p>', created_at: new Date().toISOString() }]));
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Read this', since: since() })).status, 'unknown', 'no post: it may have been a media publish');
  assert.equal((await engine().checkStatus({ channel: masto, since: since(), post: { text: 'Read this' } })).status, 'live');
  for (const extra of [{ card: { url: 'https://example.com', title: 'x' } }, { quote: { state: 'accepted', quoted_status: { id: '1' } } }]) {
    route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => json([{ id: '71', media_attachments: [], visibility: 'public', content: '<p>Read this <a href="https://example.com">https://example.com</a></p>', created_at: new Date().toISOString(), ...extra }]));
    assert.equal((await engine().checkStatus({ channel: masto, since: since(), post: { text: 'Read this' } })).status, 'unknown', Object.keys(extra)[0]);
  }
  plc();
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [rec(tid(Date.now()), 'Hello')] }));
  assert.equal((await engine().checkStatus({ channel: bsky, text: 'Hello', since: since() })).status, 'unknown', 'no post');
  assert.equal((await engine().checkStatus({ channel: bsky, since: since(), post: { text: 'Hello' } })).status, 'live');
  assert.equal(requests.filter((q) => q.method !== 'GET').length, 0, 'text lookups are read-only');
});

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

test('by text: links, rendering, the confirming window and X cards decide against live', async () => {
  const masPage = (statuses) => route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => json(statuses.map((x) => ({ media_attachments: [], visibility: 'public', ...x }))));
  // A recent post with an old link is not the post with a new one (nor one without).
  masPage([{ id: '80', content: '<p>Read the update <a href="https://old.example">old.example</a></p>', created_at: new Date().toISOString() }]);
  assert.equal((await engine().checkStatus({ channel: masto, since: since(), post: { text: 'Read the update https://new.example' } })).status, 'unknown');
  assert.equal((await engine().checkStatus({ channel: masto, since: since(), post: { text: 'Read the update' } })).status, 'unknown', 'a near match, not exact');
  // Postiz sends <strong> as Unicode bold: a plain post with the same words is not it.
  masPage([{ id: '81', content: '<p>Hello there</p>', created_at: new Date().toISOString() }]);
  assert.equal((await engine().checkStatus({ channel: masto, since: since(), post: { text: '<p><strong>Hello</strong> there</p>' } })).status, 'unknown');
  // An identical post from just before `since` (inside the clock slack) does not confirm a later attempt.
  const t0 = Date.now() - 10 * 60_000;
  masPage([{ id: '82', content: '<p>Same words</p>', created_at: new Date(t0 - 30_000).toISOString() }]);
  assert.equal((await engine().checkStatus({ channel: masto, since: t0, post: { text: 'Same words' } })).status, 'unknown');
  masPage([{ id: '83', content: '<p>Same words</p>', created_at: new Date(t0 + 30_000).toISOString() }]);
  assert.deepEqual(await engine().checkStatus({ channel: masto, since: t0, post: { text: 'Same words' } }), { status: 'live', externalId: '83' });
  // X: a card, an article or a long-post body is not a plain tweet.
  for (const extra of [{ card_uri: 'card://1' }, { article: { title: 't' } }, { note_tweet: { text: 'Hello and more' } }]) {
    route(/GET https:\/\/api\.x\.com\/2\/users\/42\/tweets/, () => json({ data: [{ id: '90', text: 'Hello', created_at: new Date().toISOString(), ...extra }], meta: { result_count: 1 } }));
    assert.equal((await engine().checkStatus({ channel: xch, since: since(), post: { text: 'Hello' } })).status, 'unknown', Object.keys(extra)[0]);
  }
  const fields = query(requests.filter((q) => /users\/42\/tweets/.test(q.url)).pop().url)['tweet.fields'];
  for (const f of ['card_uri', 'article', 'note_tweet', 'attachments', 'referenced_tweets']) assert.ok(fields.split(',').includes(f), f);
});

// ── Regressions from the ninth review ────────────────────────────────────────

test('by text: only the post\'s own plain text, public Mastodon statuses, Bluesky posts without facets; ineligible posts still count as near', async () => {
  const masPage = (statuses) => route(/GET https:\/\/social\.example\.org\/api\/v1\/accounts\/1099\/statuses\?limit/, () => json(statuses.map((x) => ({ media_attachments: [], visibility: 'public', ...x }))));
  const now = () => new Date().toISOString();
  masPage([{ id: '1', content: '<p>Hello</p>', created_at: now() }]);
  assert.equal((await engine().checkStatus({ channel: masto, text: 'Hello', since: since(), post: { text: 'Hello https://example.com' } })).status, 'unknown', 'text overriding a post with a link');
  assert.equal((await engine().checkStatus({ channel: masto, post: { text: 'Hello' } })).status, 'unknown', 'no since');
  for (const extra of [{ visibility: 'private' }, { spoiler_text: 'cw' }]) {
    masPage([{ id: '2', content: '<p>Hello</p>', created_at: now(), ...extra }]);
    assert.equal((await engine().checkStatus({ channel: masto, since: since(), post: { text: 'Hello' } })).status, 'unknown', JSON.stringify(extra));
  }
  // A photo captioned "Hello!" from just before since is a near match: the plain "Hello" is not "the only one".
  masPage([{ id: '3', content: '<p>Hello</p>', created_at: now() }, { id: '4', content: '<p>Hello!</p>', created_at: new Date(Date.now() - 70_000).toISOString(), media_attachments: [{ id: 'm' }] }]);
  assert.equal((await engine().checkStatus({ channel: masto, since: Date.now() - 30_000, post: { text: 'Hello' } })).status, 'unknown');
  plc();
  const record = rec(tid(Date.now()), 'Hello');
  record.value.facets = [{ index: { byteStart: 0, byteEnd: 5 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com' }] }];
  route(/GET https:\/\/bsky\.social\/xrpc\/com\.atproto\.repo\.listRecords/, () => json({ records: [record] }));
  assert.equal((await engine().checkStatus({ channel: bsky, since: since(), post: { text: 'Hello' } })).status, 'unknown', 'a link facet');
});

test('X by text: formatted text is never confirmed (X restyles it again when posting)', async () => {
  route(/GET https:\/\/api\.x\.com\/2\/users\/42\/tweets/, () => json({ data: [{ id: '95', text: 'Hello there', created_at: new Date().toISOString() }], meta: { result_count: 1 } }));
  assert.equal((await engine().checkStatus({ channel: xch, since: since(), post: { text: '<p><strong>Hello</strong> there</p>' } })).status, 'unknown');
  assert.equal((await engine().checkStatus({ channel: xch, since: since(), post: { text: 'Hello there' } })).status, 'live');
});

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
