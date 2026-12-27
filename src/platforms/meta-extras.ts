// What Meta's API can do that Postiz's providers don't (yet).
//
// Rule for this file: it talks only to Meta's public Graph API, never to Postiz's
// internals, so a Postiz update cannot break it. Each section says what to delete
// when Postiz adds the feature upstream; until then, removing a section only
// removes that feature.
//
//   1. Tags          Instagram location_id + user_tags + poll, Facebook place, the AI label on both
//   2. Reels         Facebook videos through the Reels API, with the custom cover
//   3. Editing       a published Facebook post or reel
//   4. Insights      how a published post is doing
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Account, Media, Post } from '../storage';

const GRAPH = 'https://graph.facebook.com/v25.0';
const isVideo = (m?: Media) => !!m && (m.type === 'video' || /\.(mp4|mov|webm)(\?|$)/i.test(m.url));

async function graph(path: string, token: string, params: Record<string, string | undefined> = {}, method = 'POST') {
  const body = new URLSearchParams({ access_token: token });
  for (const [k, v] of Object.entries(params)) if (v !== undefined) body.set(k, v);
  const res = await fetch(`${GRAPH}/${path}${method === 'GET' ? `?${body}` : ''}`, method === 'GET' ? {} : { method, body });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`Facebook: ${json.error?.message || `HTTP ${res.status}`}`);
  return json;
}

// ── 1. Tags ──────────────────────────────────────────────────────────────────
// Remove when Postiz's Instagram/Facebook providers send location_id, user_tags
// and place themselves. Postiz builds the requests; while one of our posts is
// being published, fetchHook adds the tags from its settings to them.

type Publishing = { platform: string; settings: Record<string, any> };
const publishing = new AsyncLocalStorage<Publishing>();

/** Run a Postiz publish with this post's settings visible to fetchHook. */
export const whilePublishing = <T>(account: Pick<Account, 'platform'>, post: Pick<Post, 'settings'>, fn: () => Promise<T>) =>
  publishing.run({ platform: account.platform, settings: post.settings || {} }, fn);

/** Called by the global fetch wrapper for every outgoing request. */
export async function fetchHook(req: Request): Promise<Request> {
  const ctx = publishing.getStore();
  if (!ctx || req.method !== 'POST') return req;
  const url = new URL(req.url);
  if (url.hostname !== 'graph.facebook.com') return req;
  const s = ctx.settings;

  // Instagram: tags go on the post's own container, never on each carousel slide.
  if (ctx.platform === 'instagram' && /^\/v[\d.]+\/\d+\/media$/.test(url.pathname) && url.searchParams.get('is_carousel_item') !== 'true') {
    const type = url.searchParams.get('media_type');
    if (type === 'STORIES') return req;
    if (s.location_id) url.searchParams.set('location_id', String(s.location_id));
    if (s.user_tags?.length && type !== 'CAROUSEL') {
      const reel = type === 'REELS';
      url.searchParams.set('user_tags', JSON.stringify(s.user_tags.map((t: any) => (reel ? { username: t.username } : { username: t.username, x: t.x ?? 0.5, y: t.y ?? 0.5 }))));
    }
    if (s.is_ai_generated === true) url.searchParams.set('is_ai_generated', 'true');
    if (s.poll) url.searchParams.set('poll_attachment', pollJson(s.poll));
    return new Request(url, req);
  }

  // Facebook: a place on a feed post or a video (Postiz sends both as JSON).
  if (ctx.platform === 'facebook' && s.place && /^\/v[\d.]+\/\d+\/(feed|videos)$/.test(url.pathname)) {
    const text = await req.clone().text();
    try {
      const body = JSON.parse(text);
      return new Request(req.url, { method: req.method, headers: req.headers, redirect: req.redirect, signal: req.signal, body: JSON.stringify({ ...body, place: String(s.place) }) });
    } catch {
      return req; // not JSON: leave Postiz's request as it is
    }
  }
  return req;
}

const pollJson = (options: string[]) => JSON.stringify(Object.fromEntries(options.map((o, i) => [`option_${'abcd'[i]}`, o])));

/** Problems with the tag settings, for validatePost. */
export function checkTags(platform: string, settings: Record<string, any> = {}, post: Pick<Post, 'media'> & { text?: string } = {}): string[] {
  const out: string[] = [];
  const id = (v: unknown) => /^\d{3,25}$/.test(String(v));
  if (platform === 'instagram') {
    if (settings.location_id !== undefined && !id(settings.location_id)) out.push('settings.location_id must be the numeric id of a Facebook Page with a location');
    if (settings.user_tags !== undefined) {
      const ok = Array.isArray(settings.user_tags) && settings.user_tags.length <= 20 && settings.user_tags.every((t: any) =>
        t && typeof t.username === 'string' && /^[\w.]{1,30}$/.test(t.username) &&
        [t.x, t.y].every((c) => c === undefined || (typeof c === 'number' && c >= 0 && c <= 1)));
      if (!ok) out.push('settings.user_tags must be up to 20 of {username, x?, y?} with x and y between 0 and 1');
    }
  }
  if (platform === 'instagram' && settings.poll !== undefined) {
    const p = settings.poll;
    const ok = Array.isArray(p) && p.length >= 2 && p.length <= 4 && p.every((o: any) => typeof o === 'string' && o.trim() && [...o].length <= 25) && pollJson(p).length <= 200;
    if (!ok) out.push('settings.poll must be 2 to 4 answers of up to 25 characters, e.g. ["CAMP","NAVJIVAN"]');
    if (settings.post_type === 'story') out.push('settings.poll is not available on stories');
    if (!post.text?.trim()) out.push('settings.poll needs text: the caption is the question');
  }
  if (platform === 'facebook' && settings.poll !== undefined) out.push("settings.poll is Instagram only: Facebook's API can't add a poll");
  if (settings.is_ai_generated !== undefined && (platform === 'instagram' || platform === 'facebook')) {
    if (typeof settings.is_ai_generated !== 'boolean') out.push('settings.is_ai_generated must be true or false');
    // Never drop the label silently where Meta has no field for it.
    else if (settings.is_ai_generated && settings.post_type === 'story') out.push('settings.is_ai_generated is not available on stories');
    else if (settings.is_ai_generated && platform === 'facebook' && !isFacebookReel(platform, { media: post.media, settings })) out.push('settings.is_ai_generated on Facebook works only on a reel (a single video)');
  }
  if (platform === 'facebook' && settings.place !== undefined && !id(settings.place)) out.push('settings.place must be the numeric id of a Facebook Page with a location');
  return out;
}

// ── 2. Facebook Reels ────────────────────────────────────────────────────────
// Remove when Postiz's Facebook provider publishes videos through /video_reels.
// Postiz posts every Facebook video through /videos, which Meta does not
// document as a Reel. Ours: start → upload by URL → custom cover → finish.

/** A single Facebook video (not a story) goes out as a Reel unless settings.as_reel is false. */
export const isFacebookReel = (platform: string, post: Pick<Post, 'media' | 'settings'>) =>
  platform === 'facebook' && post.media?.length === 1 && isVideo(post.media[0]) &&
  post.settings?.post_type !== 'story' && post.settings?.as_reel !== false;

export class BeforePublishing extends Error {}

/**
 * Publish a Reel to a Page. Throws BeforePublishing if Meta refused it before the
 * finish step, when nothing can be live yet, so the caller may fall back to Postiz.
 */
export async function publishFacebookReel(
  pageId: string, token: string, post: Pick<Post, 'text' | 'media' | 'settings'>, state: 'PUBLISHED' | 'DRAFT' = 'PUBLISHED'
) {
  const video = post.media![0];
  let videoId: string;
  const notes: string[] = [];
  try {
    const start = await graph(`${pageId}/video_reels`, token, { upload_phase: 'start' });
    videoId = start.video_id;
    const up = await fetch(start.upload_url || `https://rupload.facebook.com/video-upload/v25.0/${videoId}`, {
      method: 'POST',
      headers: { authorization: `OAuth ${token}`, file_url: video.url },
    });
    const upJson: any = await up.json().catch(() => ({}));
    if (!up.ok || upJson.success !== true) throw new Error(`Facebook upload: ${upJson.debug_info?.message || upJson.error?.message || `HTTP ${up.status}`}`);
  } catch (err: any) {
    throw new BeforePublishing(err?.message || String(err));
  }
  if (video.thumbnail) {
    // The cover is optional: a failure is noted, never fatal.
    try {
      await setCover(videoId, token, video.thumbnail);
    } catch (err: any) {
      notes.push(`cover not set: ${err?.message || err}`);
    }
  }
  await graph(`${pageId}/video_reels`, token, {
    upload_phase: 'finish', video_id: videoId, video_state: state,
    description: post.text, title: post.settings?.title ? String(post.settings.title) : undefined, place: post.settings?.place ? String(post.settings.place) : undefined,
    is_ai_generated: post.settings?.is_ai_generated === true ? 'true' : undefined,
  });
  return { videoId, notes };
}

async function setCover(videoId: string, token: string, imageUrl: string) {
  const img = await fetch(imageUrl);
  if (!img.ok) throw new Error(`cover image HTTP ${img.status}`);
  const form = new FormData();
  form.set('access_token', token);
  form.set('is_preferred', 'true');
  form.set('source', new Blob([await img.arrayBuffer()], { type: img.headers.get('content-type') || 'image/jpeg' }), 'cover.jpg');
  const res = await fetch(`${GRAPH}/${videoId}/thumbnails`, { method: 'POST', body: form });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(json.error?.message || `HTTP ${res.status}`);
}

/** Where a Reel is: processing, live, or failed. Read-only. */
export async function facebookReelStatus(videoId: string, token: string): Promise<'pending' | 'done'> {
  const { status, published } = await graph(videoId, token, { fields: 'status,published' }, 'GET');
  const phases = [status?.uploading_phase, status?.processing_phase, status?.publishing_phase];
  const failed = phases.find((p: any) => p?.status === 'error');
  if (status?.video_status === 'error' || failed) throw new Error(`Facebook could not publish the reel: ${failed?.errors?.[0]?.message || status?.video_status}`);
  // "complete" alone is not live: a draft also reports it (seen 2026-11-29), so require published.
  return status?.publishing_phase?.status === 'complete' && published === true ? 'done' : 'pending';
}

export const reelUrl = (videoId: string) => `https://www.facebook.com/reel/${videoId}`;

// ── 3. Editing a published post ──────────────────────────────────────────────
// Remove when Postiz can edit published posts. Facebook only: Instagram's API
// cannot edit a published post (Meta: "Updating: this operation is not supported").

export async function editPublished(account: Pick<Account, 'platform' | 'token'>, postId: string, text: string) {
  if (account.platform === 'instagram') throw new Error("Instagram's API doesn't allow editing a published post. Edit it in the Instagram app.");
  if (account.platform !== 'facebook') throw new Error(`editing is not supported for ${account.platform}`);
  // Feed posts have "<page>_<post>" ids and a message; videos and reels have a bare id and a description.
  if (postId.includes('_')) await graph(postId, account.token, { message: text });
  else await graph(postId, account.token, { description: text });
}

// ── 4. Insights ──────────────────────────────────────────────────────────────
// Remove when Postiz's postAnalytics returns watch time and reports errors
// (today it hides them). Meta's numbers can lag by up to 48 hours.

const IG_METRICS = ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions'];
const IG_REEL_METRICS = [...IG_METRICS, 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'reels_skip_rate'];
const FB_REEL_METRICS = ['fb_reels_total_plays', 'blue_reels_play_count', 'post_video_avg_time_watched', 'post_video_view_time', 'post_video_likes_by_reaction_type', 'post_video_social_actions'];
const FB_POST_METRICS = ['post_media_view', 'post_total_media_view_unique', 'post_reactions_by_type_total', 'post_clicks'];

/** A published post's numbers, by Meta's own metric names, and the metrics Meta refused. Read-only. */
export async function insights(account: Pick<Account, 'platform' | 'token'>, postId: string, post: Pick<Post, 'media' | 'settings'>) {
  const ig = account.platform === 'instagram';
  if (!ig && account.platform !== 'facebook') throw new Error(`insights are not supported for ${account.platform}`);
  const token = ig ? account.token.split('___')[0] : account.token; // Postiz stores Instagram as "<page token>___<user token>"
  const names = ig
    ? post.media?.length === 1 && isVideo(post.media[0]) && post.settings?.post_type !== 'story' ? IG_REEL_METRICS : IG_METRICS
    : postId.includes('_') ? FB_POST_METRICS : FB_REEL_METRICS;
  const edge = ig || postId.includes('_') ? 'insights' : 'video_insights';
  const read = async (metric: string[]) => (await graph(`${postId}/${edge}`, token, { metric: metric.join(',') }, 'GET')).data || [];
  const unavailable: Record<string, string> = {};
  let data: any[];
  try {
    data = await read(names);
  } catch {
    // One metric Meta no longer offers can fail the whole request: ask one by one.
    const each = await Promise.allSettled(names.map((n) => read([n])));
    data = each.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    each.forEach((r, i) => { if (r.status === 'rejected') unavailable[names[i]] = r.reason?.message || String(r.reason); });
    if (Object.keys(unavailable).length === names.length) throw new Error(unavailable[names[0]]);
  }
  const metrics = Object.fromEntries(data.map((d: any) => [d.name, d.values?.[0]?.value ?? d.total_value?.value ?? null]));
  // Meta answers an empty set, not 0, for a number it does not have yet.
  for (const n of names) if (!(n in metrics) && !(n in unavailable)) unavailable[n] = 'no data yet';
  return { metrics, unavailable };
}
