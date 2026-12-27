// What Meta's API can do that Postiz's providers don't (yet).
//
// Rule for this file: it talks only to Meta's public Graph API, never to Postiz's
// internals, so a Postiz update cannot break it. Each section says what to delete
// when Postiz adds the feature upstream; until then, removing a section only
// removes that feature.
//
//   1. Tags          Instagram location_id + user_tags + audio (a song on a reel), Facebook place
//   2. Reels         Facebook videos through the Reels API, with the custom cover
//   3. Editing       a published Facebook post or reel
//   4. Songs         search the audio Meta lets apps put on Instagram reels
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
    if (s.audio && type === 'REELS') url.searchParams.set('audio_configuration', JSON.stringify(s.audio));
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

/** Problems with the tag settings, for validatePost. */
export function checkTags(platform: string, settings: Record<string, any> = {}, media: Media[] = []): string[] {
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
    if (settings.audio !== undefined) {
      const a = settings.audio;
      const volume = (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100);
      // The id must be a string: these ids can be too long for a JSON number.
      const ok = a && typeof a === 'object' && typeof a.audio_id === 'string' && id(a.audio_id) && volume(a.audio_volume) && volume(a.video_volume) &&
        Object.keys(a).every((k) => ['audio_id', 'audio_volume', 'video_volume'].includes(k));
      if (!ok) out.push('settings.audio must be {audio_id:"<id from search_audio>", audio_volume?, video_volume?} with volumes from 1 to 100');
      if (media.length !== 1 || !isVideo(media[0]) || settings.post_type === 'story') out.push('settings.audio works only on a reel (a single video)');
    }
  }
  if (platform === 'facebook' && settings.audio !== undefined) out.push("settings.audio is Instagram only: Facebook's API can't add a song");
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

// ── 4. Songs for Instagram reels ─────────────────────────────────────────────
// Remove when Postiz can search and attach Instagram audio. Meta returns only
// audio cleared for third-party apps, which can differ from the Instagram app.

export async function searchAudio(account: Pick<Account, 'internalId' | 'token'>, query?: string, type: 'music' | 'original_sound' = 'music') {
  const { audio } = await graph('ig_audio', account.token, { audio_type: type, user_id: account.internalId, search_query: query || undefined }, 'GET');
  return (audio || []).map((a: any) => ({
    audio_id: String(a.audio_id), title: a.title, artist: a.display_artist ?? a.ig_username,
    seconds: a.duration_in_ms ? Math.round(a.duration_in_ms / 1000) : undefined, preview: a.download_url ?? a.on_platform_audio_preview_link ?? undefined,
  }));
}
