// Unit tests for src/platforms/meta-extras.ts: what our Meta extras add to Postiz's requests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTags, fetchHook, isFacebookReel, searchAudio, whilePublishing } from '../src/platforms/meta-extras.ts';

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

test('Instagram: a song goes on a reel, and only on a reel', async () => {
  const audio = { audio_id: '587784541076604', audio_volume: 60, video_volume: 100 };
  const reel = await hook('instagram', { audio }, post(`${G}/178/media?video_url=v&media_type=REELS`));
  assert.deepEqual(JSON.parse(params(reel).get('audio_configuration')), audio);
  for (const q of ['image_url=x', 'video_url=v&media_type=STORIES', 'media_type=CAROUSEL&children=1,2', 'video_url=v&is_carousel_item=true']) {
    assert.equal(params(await hook('instagram', { audio }, post(`${G}/178/media?${q}`))).get('audio_configuration'), null, q);
  }
});

test('song settings are checked', () => {
  const reel = [{ url: 'https://x/v.mp4', type: 'video' }];
  const check = (audio, media = reel, more = {}) => checkTags('instagram', { audio, ...more }, media).length;
  assert.equal(check({ audio_id: '587784541076604', audio_volume: 1, video_volume: 100 }), 0);
  assert.equal(check({ audio_id: '587784541076604' }), 0);
  for (const bad of [null, {}, 'song', { audio_id: 587784541076604 }, { audio_id: '587784541076604', audio_volume: 0 }, { audio_id: '587784541076604', video_volume: 0.5 }, { audio_id: '587784541076604', volume: 5 }]) {
    assert.equal(check(bad), 1, JSON.stringify(bad));
  }
  assert.equal(check({ audio_id: '587784541076604' }, [{ url: 'https://x/a.jpg' }]), 1);
  assert.equal(check({ audio_id: '587784541076604' }, reel, { post_type: 'story' }), 1);
  assert.equal(checkTags('facebook', { audio: { audio_id: '587784541076604' } }, reel).length, 1);
});

test('searching songs asks Meta as the Instagram account and returns ids as strings', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(new URL(url));
    return Response.json({ audio: [{ audio_id: '587784541076604', title: 'Birthday Wish', display_artist: 'Shuba', duration_in_ms: 153760, download_url: 'https://x/a' }] });
  });
  assert.deepEqual(await searchAudio({ internalId: '178', token: 't' }, 'birthday'), [{ audio_id: '587784541076604', title: 'Birthday Wish', artist: 'Shuba', seconds: 154, preview: 'https://x/a' }]);
  assert.equal(calls[0].pathname, '/v25.0/ig_audio');
  assert.deepEqual([calls[0].searchParams.get('audio_type'), calls[0].searchParams.get('user_id'), calls[0].searchParams.get('search_query')], ['music', '178', 'birthday']);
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
