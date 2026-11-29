// Unit tests for the storage contract and client tokens.  npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeR2 } from './fake-r2.mjs';
import { findPost, idFromKey, lockPost, movePost, postKey } from '../src/storage.ts';
import { authenticate, issueClient, revokeClient, tokenFrom } from '../src/auth.ts';

const post = (over = {}) => ({
  v: 1, id: 'a1b2c3d4e5f6', account: 'facebook:1', text: 'hi', at: '2026-12-01T09:00:00.000Z',
  status: 'queue', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', ...over,
});
const req = (ip = '203.0.113.5', headers = {}) => new Request('https://x/', { headers: { 'cf-connecting-ip': ip, ...headers } });
const env = (bucket, extra = {}) => ({ BUCKET: bucket, ...extra });
const admin = { name: 'root', role: 'admin' };

test('queue keys sort by publish time; done/failed keys sort newest first', () => {
  const q1 = postKey(post({ at: '2026-12-01T09:00:00Z' }));
  const q2 = postKey(post({ at: '2026-12-02T09:00:00Z' }));
  assert.ok(q1 < q2);
  const older = postKey(post({ status: 'done', updatedAt: '2026-01-01T00:00:00Z' }));
  const newer = postKey(post({ status: 'done', updatedAt: '2026-06-01T00:00:00Z' }));
  assert.ok(newer < older, 'newest done post lists first');
  assert.equal(idFromKey(newer), 'a1b2c3d4e5f6');
});

test('findPost uses the index, and rebuilds it when missing', async () => {
  const b = fakeR2();
  const key = await movePost(b, null, post());
  assert.equal(await (await b.get('index/a1b2c3d4e5f6')).text(), key);
  assert.equal((await findPost(b, 'a1b2c3d4e5f6')).key, key);
  await b.delete('index/a1b2c3d4e5f6');
  assert.equal((await findPost(b, 'a1b2c3d4e5f6')).key, key);
  assert.ok(await b.get('index/a1b2c3d4e5f6'), 'index repaired');
  assert.equal(await findPost(b, '../clients/x'), null);
});

test('movePost to a new status removes the old key and repoints the index', async () => {
  const b = fakeR2();
  const from = await movePost(b, null, post());
  const to = await movePost(b, from, { ...post(), status: 'done' });
  assert.equal(await b.get(from), null);
  assert.equal(await (await b.get('index/a1b2c3d4e5f6')).text(), to);
});

test('an edit cannot take a post the cron claimed after it was read (no double publish)', async () => {
  const b = fakeR2();
  const key = await movePost(b, null, post());
  const editorRead = await findPost(b, 'a1b2c3d4e5f6');
  // The cron claims it in between (a compare-and-swap write).
  const cron = await findPost(b, 'a1b2c3d4e5f6');
  assert.ok(await b.put(key, JSON.stringify({ ...cron.value, claimedAt: new Date().toISOString() }), { onlyIf: { etagMatches: cron.etag } }));
  assert.equal(await lockPost(b, editorRead), null, 'stale edit is refused');
});

test('the cron cannot claim a post an edit locked', async () => {
  const b = fakeR2();
  await movePost(b, null, post());
  const cronRead = await findPost(b, 'a1b2c3d4e5f6');
  assert.ok(await lockPost(b, await findPost(b, 'a1b2c3d4e5f6')));
  assert.equal(await b.put(cronRead.key, '{}', { onlyIf: { etagMatches: cronRead.etag } }), null);
});

test('client tokens: issue, authenticate, revoke', async () => {
  const b = fakeR2();
  const { token, client } = await issueClient(b, admin, { name: 'laptop', role: 'scheduler' });
  assert.match(token, /^pez_[a-f0-9]{12}_[\w-]{20,}$/);
  assert.equal(client.secretHash, undefined, 'hash never returned');
  assert.equal((await authenticate(token, req(), env(b))).role, 'scheduler');
  assert.equal(await authenticate(token.slice(0, -1) + 'x', req(), env(b)), null);
  await assert.rejects(issueClient(b, admin, { name: 'laptop', role: 'viewer' }), /exists/);
  await revokeClient(b, 'laptop');
  assert.equal(await authenticate(token, req(), env(b)), null);
});

test('client tokens: IP pinning, CIDRs and expiry', async () => {
  const b = fakeR2();
  const pinned = (await issueClient(b, admin, { name: 'srv', role: 'viewer', allowIps: ['198.51.100.0/24'] })).token;
  assert.ok(await authenticate(pinned, req('198.51.100.77'), env(b)));
  assert.equal(await authenticate(pinned, req('198.51.101.1'), env(b)), null);
  const t = (await issueClient(b, admin, { name: 'short', role: 'viewer', ttl: '1m' })).token;
  const id = t.split('_')[1];
  const rec = JSON.parse(await (await b.get(`clients/${id}.json`)).text());
  await b.put(`clients/${id}.json`, JSON.stringify({ ...rec, expiresAt: '2000-01-01T00:00:00Z' }));
  assert.equal(await authenticate(t, req(), env(b)), null);
});

test("a client can't issue a token wider than its own", async () => {
  const b = fakeR2();
  const limited = { name: 'ops', role: 'admin', accounts: ['facebook:1'], expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  await assert.rejects(issueClient(b, limited, { name: 'a', role: 'viewer', accounts: ['instagram:2'] }), /may not grant/);
  const { client } = await issueClient(b, limited, { name: 'b', role: 'viewer', ttl: '30d' });
  assert.deepEqual(client.accounts, ['facebook:1'], 'inherits the account limit');
  assert.equal(client.expiresAt, limited.expiresAt, 'no later expiry than the issuer');
});

test('the dashboard cookie counts only where allowed', () => {
  const r = req(undefined, { cookie: 'postizez=pez_abc' });
  assert.equal(tokenFrom(r), undefined);
  assert.equal(tokenFrom(r, { cookie: true }), 'pez_abc');
  assert.equal(tokenFrom(req(undefined, { authorization: 'Bearer pez_x' })), 'pez_x');
});

test('housekeeping deletes stale logins and unused old media, keeps media queued posts need', async () => {
  const { housekeeping } = await import('../src/housekeeping.ts');
  const b = fakeR2();
  const old = new Date(Date.now() - 40 * 86_400_000);
  const put = async (key, body = '{}', uploaded = old) => {
    await b.put(key, body);
    b.objects.get(key).uploaded = uploaded;
  };
  await put('oauth/abc123.json');
  await put('oauth/fresh.json', '{}', new Date());
  await put('tickets/t.json');
  await put('media/keep.png', 'x');
  await put('media/drop.png', 'x');
  await put('media/new.png', 'x', new Date());
  await movePost(b, null, post({ media: [{ url: 'https://w.example/media/keep.png' }] }));
  const out = await housekeeping(b, {});
  assert.deepEqual(out, { oauth: 1, tickets: 1, idem: 0, media: 1 });
  assert.ok(await b.get('media/keep.png'));
  assert.ok(await b.get('media/new.png'));
  assert.equal(await b.get('media/drop.png'), null);
  assert.ok(await b.get('oauth/fresh.json'));
  assert.equal((await housekeeping(b, { MEDIA_RETENTION_DAYS: '0' })).media, undefined, '0 keeps media forever');
});
