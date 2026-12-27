// Unit tests for src/platforms/meta-extras.ts: what our Meta extras add to Postiz's requests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTags, fetchHook, insights, isFacebookReel, publishFacebookReel, whilePublishing } from '../src/platforms/meta-extras.ts';

const G = 'https://graph.facebook.com/v25.0';
const hook = (platform, settings, req) => whilePublishing({ platform }, { settings }, () => fetchHook(req));
const post = (url, init = { method: 'POST' }) => new Request(url, init);
const params = (req) => new URL(req.url).searchParams;

test('Instagram: location and people tags go on a single image, with positions', async () => {
  const req = await hook('instagram', { location_id: '123456', user_tags: [{ username: 'bharatai.stories' }] }, post(`${G}/178/media?image_url=x&caption=hi&access_token=t`));
  assert.equal(params(req).get('location_id'), '123456');
  assert.deepEqual(JSON.parse(params(req).get('user_tags')), [{ username: 'bharatai.stories', x: 0.5, y: 0.5 }]);
  assert.equal(params(req).get('caption'), 'hi', "Postiz's own parameters are kept");
});

test('Instagram: a reel gets people tags without positions', async () => {
  const req = await hook('instagram', { user_tags: [{ username: 'a.b', x: 0.2, y: 0.3 }] }, post(`${G}/178/media?video_url=v&media_type=REELS`));
  assert.deepEqual(JSON.parse(params(req).get('user_tags')), [{ username: 'a.b' }]);
});

test('Instagram: carousel slides are untouched; the carousel gets the location only', async () => {
  const s = { location_id: '123456', user_tags: [{ username: 'a.b' }] };
  const slide = await hook('instagram', s, post(`${G}/178/media?image_url=x&is_carousel_item=true`));
  assert.equal(params(slide).get('location_id'), null);
  const parent = await hook('instagram', s, post(`${G}/178/media?media_type=CAROUSEL&children=1,2`));
  assert.equal(params(parent).get('location_id'), '123456');
  assert.equal(params(parent).get('user_tags'), null);
});

test('Instagram: stories, publishing calls and other hosts are untouched', async () => {
  const s = { location_id: '123456' };
  for (const url of [`${G}/178/media?image_url=x&media_type=STORIES`, `${G}/178/media_publish?creation_id=1`, 'https://example.com/178/media']) {
    const req = await hook('instagram', s, post(url));
    assert.equal(params(req).get('location_id'), null, url);
  }
});

test('Instagram: the AI label and a poll go on the post itself, never on slides or stories', async () => {
  const s = { is_ai_generated: true, poll: ['CAMP', 'NAVJIVAN'] };
  for (const q of ['video_url=v&media_type=REELS', 'image_url=x', 'media_type=CAROUSEL&children=1,2']) {
    const p = params(await hook('instagram', s, post(`${G}/178/media?${q}`)));
    assert.equal(p.get('is_ai_generated'), 'true', q);
    assert.deepEqual(JSON.parse(p.get('poll_attachment')), { option_a: 'CAMP', option_b: 'NAVJIVAN' }, q);
  }
  for (const q of ['image_url=x&is_carousel_item=true', 'image_url=x&media_type=STORIES']) {
    const p = params(await hook('instagram', s, post(`${G}/178/media?${q}`)));
    assert.equal(p.get('is_ai_generated') ?? p.get('poll_attachment'), null, q);
  }
  assert.equal(params(await hook('instagram', { is_ai_generated: false }, post(`${G}/178/media?image_url=x`))).get('is_ai_generated'), null);
});

test('AI label and poll settings are checked', () => {
  const reel = { text: 'Camp or final?', media: [{ url: 'https://x/v.mp4', type: 'video' }] };
  const image = { text: 'hi', media: [{ url: 'https://x/a.jpg' }] };
  assert.deepEqual(checkTags('instagram', { is_ai_generated: true, poll: ['A', 'B', 'C', 'D'] }, reel), []);
  assert.deepEqual(checkTags('facebook', { is_ai_generated: true }, reel), []);
  assert.equal(checkTags('facebook', { is_ai_generated: true }, image).length, 1, 'Facebook has no label for photos');
  assert.deepEqual(checkTags('facebook', { is_ai_generated: false }, image), []);
  assert.equal(checkTags('instagram', { is_ai_generated: 'yes' }, reel).length, 1);
  assert.equal(checkTags('instagram', { is_ai_generated: true, post_type: 'story' }, reel).length, 1);
  for (const poll of ['A,B', ['A'], ['A', 'B', 'C', 'D', 'E'], ['A', ''], ['A', 'x'.repeat(26)], [1, 2]]) assert.equal(checkTags('instagram', { poll }, reel).length, 1, JSON.stringify(poll));
  assert.equal(checkTags('instagram', { poll: ['A', 'B'] }, { ...reel, text: ' ' }).length, 1);
  assert.equal(checkTags('facebook', { poll: ['A', 'B'] }, reel).length, 1);
});

/** Answer Meta's calls from `reply(url, body)`; returns the calls made. */
const meta = (t, reply) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url: new URL(url), body: init.body });
    return reply(new URL(url), init.body);
  });
  return calls;
};

test('Facebook: the AI label goes on the finish step of a reel', async (t) => {
  const calls = meta(t, (url, body) => Response.json(url.hostname.startsWith('rupload') ? { success: true } : body?.get('upload_phase') === 'start' ? { video_id: '9', upload_url: 'https://rupload.facebook.com/9' } : { success: true }));
  await publishFacebookReel('146', 't', { text: 'hi', media: [{ url: 'https://x/v.mp4' }], settings: { is_ai_generated: true } });
  assert.equal(calls.at(-1).body.get('upload_phase'), 'finish');
  assert.equal(calls.at(-1).body.get('is_ai_generated'), 'true');
});

test('insights: an Instagram reel is read with the page token and says what has no data', async (t) => {
  const calls = meta(t, () => Response.json({ data: [{ name: 'views', values: [{ value: 633 }] }, { name: 'reach', total_value: { value: 500 } }] }));
  const r = await insights({ platform: 'instagram', token: 'page___user' }, '55', { media: [{ url: 'https://x/v.mp4' }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, '/v25.0/55/insights');
  assert.equal(calls[0].url.searchParams.get('access_token'), 'page');
  assert.match(calls[0].url.searchParams.get('metric'), /reels_skip_rate/);
  assert.deepEqual(r.metrics, { views: 633, reach: 500 });
  assert.equal(r.unavailable.likes, 'no data yet');
});

test('insights: one refused metric does not lose the others; all refused is an error', async (t) => {
  const refuse = () => Response.json({ error: { message: 'invalid metric' } }, { status: 400 });
  let bad = 'blue_reels_play_count';
  const calls = meta(t, (url) => {
    const m = url.searchParams.get('metric');
    return !bad || m.split(',').includes(bad) ? refuse() : Response.json({ data: [{ name: m, values: [{ value: 7 }] }] });
  });
  const fb = { platform: 'facebook', token: 't' };
  const r = await insights(fb, '99', {});
  assert.equal(calls[0].url.pathname, '/v25.0/99/video_insights');
  assert.equal(r.metrics.fb_reels_total_plays, 7);
  assert.match(r.unavailable.blue_reels_play_count, /invalid metric/);
  bad = '';
  await assert.rejects(insights(fb, '146_99', {}), /invalid metric/);
});

test('Facebook: a place is added to the JSON body of a feed post or video', async () => {
  const req = await hook('facebook', { place: '987654' }, post(`${G}/146/feed?access_token=t`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hi' }),
  }));
  assert.deepEqual(await req.json(), { message: 'hi', place: '987654' });
});

test('nothing changes outside a publish', async () => {
  const req = await fetchHook(post(`${G}/178/media?image_url=x`));
  assert.equal(params(req).get('location_id'), null);
});

test('tag settings are checked', () => {
  assert.deepEqual(checkTags('instagram', { location_id: '123456', user_tags: [{ username: 'a.b', x: 0.1, y: 1 }] }), []);
  assert.equal(checkTags('instagram', { location_id: 'Mumbai' }).length, 1);
  assert.equal(checkTags('instagram', { user_tags: [{ username: 'a b' }] }).length, 1);
  assert.equal(checkTags('instagram', { user_tags: [{ username: 'ab', x: 2 }] }).length, 1);
  assert.equal(checkTags('facebook', { place: 'x' }).length, 1);
  assert.deepEqual(checkTags('x', { place: 'anything' }), []);
});

test('a single Facebook video is a Reel unless it is a story or as_reel is false', () => {
  const video = [{ url: 'https://x/v.mp4', type: 'video' }];
  assert.equal(isFacebookReel('facebook', { media: video }), true);
  assert.equal(isFacebookReel('facebook', { media: video, settings: { post_type: 'story' } }), false);
  assert.equal(isFacebookReel('facebook', { media: video, settings: { as_reel: false } }), false);
  assert.equal(isFacebookReel('facebook', { media: [{ url: 'https://x/a.jpg' }] }), false);
  assert.equal(isFacebookReel('facebook', { media: [...video, ...video] }), false);
  assert.equal(isFacebookReel('instagram', { media: video }), false);
});
