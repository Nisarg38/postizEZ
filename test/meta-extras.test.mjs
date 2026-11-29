// Unit tests for src/platforms/meta-extras.ts: what our Meta extras add to Postiz's requests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTags, fetchHook, isFacebookReel, whilePublishing } from '../src/platforms/meta-extras.ts';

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
