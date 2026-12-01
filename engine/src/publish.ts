// publish / continuePublish / refreshToken: one attempt each, no retries, no
// storage. Postiz's error classes decide what the caller may do next.
import { BadBody, Disconnect, PublishedWithError, RefreshToken, type PendingCheckResponse, type PostResponse } from '../../src/platforms';
import { checkPendingOnce, errText, rateLimited, startPublish, transient, type PublishAccount, type PublishPost } from '../../src/platforms/publish';
import { reasonOf, say, type Signal } from './reasons';
import { withDefaults } from '../../src/platforms';
import { appOf, withEnv } from './appkeys';
import { EngineError } from './errors';
import { Ambiguous, HeldBack, RateLimited, accountOf, diffSent, lastSignal, providerFor, tracked, type Sent } from './platforms';
import { seal, unseal } from './seal';
import { X_OAUTH2, xRefresh2 } from './xoauth';
import type { ChannelRef, ChannelTokens, EnginePost, Platform, PublishResult, Reason } from './types';


/** A pending publish can be continued for this long. */
const PENDING_TTL_MS = 7 * 24 * 3600_000;
/** How soon to check a pending post again. */
const CHECK_AFTER_MS = 30_000;
/** Status checks run inside one call while the provider makes progress without waiting (e.g. Bluesky's arm, confirm, create). */
const INLINE_STEPS = 6;
const RATE_LIMIT_AFTER_MS = 10 * 60_000;

/** `wrote`: an earlier step already sent a publishing write that went through (e.g. the first of several Facebook stories). */
type Pending = { pendingData: unknown; wrote?: boolean; warning?: string };

export function postOf(platform: string, post: EnginePost): PublishPost {
  if (!post || typeof post !== 'object' || typeof post.text !== 'string') throw new EngineError('invalid', 'post needs text (a string)');
  const st = (post.settings || {}) as Record<string, unknown>;
  if (platform === 'x' && st.post_type === 'article' && st.article_status !== 'published') {
    throw new EngineError('invalid', 'X articles need settings.article_status "published"; drafts are not published posts');
  }
  const media = (post.media || []).map((m) => {
    if (!m || typeof m.url !== 'string' || !/^https:\/\//i.test(m.url)) throw new EngineError('invalid', 'every media item needs an https url');
    return { url: m.url, type: m.type, alt: m.alt, thumbnail: m.thumbnail };
  });
  if (platform === 'threads') threadsMedia(media);
  return {
    id: crypto.randomUUID(),
    text: post.text,
    media,
    settings: withDefaults(platform, (post.settings as Record<string, unknown>) || {}),
  };
}

/**
 * Postiz's Threads provider sends a file as a video when its URL contains ".mp4", and as an image
 * otherwise, whatever its type says. A post whose URLs would be sent as the other kind is refused here,
 * before anything is sent. Threads takes at most 20 items in a carousel.
 */
function threadsMedia(media: { url: string; type?: string }[]) {
  if (media.length > 20) throw new EngineError('invalid', 'Threads takes at most 20 media items per post');
  for (const m of media) {
    const video = m.type ? m.type === 'video' : /\.(mp4|mov|webm)(\?|$)/i.test(m.url);
    const sentAsVideo = m.url.toLowerCase().includes('.mp4');
    if (video && !sentAsVideo) throw new EngineError('invalid', 'Threads videos must be MP4 files whose URL contains ".mp4"');
    if (!video && sentAsVideo) throw new EngineError('invalid', 'a Threads image URL must not contain ".mp4"');
  }
}

type Keys = Readonly<Record<string, string>> | undefined;

/**
 * A pending blob belongs to one channel on one server, and to the app it was
 * published with (its client id, when the call passed `app`): it cannot be
 * replayed against another. The binding is authenticated, not stored in the blob.
 */
const binding = (ch: ChannelRef, keys: Keys) => {
  const a = accountOf(ch);
  const d = a.customInstanceDetails ? JSON.parse(a.customInstanceDetails) : {};
  const parts: string[] = [a.platform, ch.externalId, d.instanceUrl || d.service || ''];
  const app = appOf(a.platform as Platform, keys);
  if (app) parts.push(`app:${app.clientId}`);
  return JSON.stringify(parts);
};

export async function publish(env: Env, channel: ChannelRef, post: EnginePost, keys?: Keys): Promise<PublishResult> {
  const a = accountOf(channel);
  const p = postOf(a.platform, post);
  providerFor(channel.platform, env as any, keys);
  return withEnv(keys, () => tracked(async (sent) => {
    let started;
    try {
      started = await startPublish(a, p);
    } catch (err) {
      return classify(a.platform, err, sent);
    }
    return settle(env, channel, a, started.res, sent, { note: started.note, keys });
  }));
}

export async function continuePublish(env: Env, channel: ChannelRef, pending: string, keys?: Keys): Promise<PublishResult> {
  const a = accountOf(channel);
  providerFor(channel.platform, env as any, keys);
  const blob = await unseal<Pending>(env.ENGINE_SECRET, 'pending', binding(channel, keys), pending);
  return withEnv(keys, () => tracked((sent) =>
    settle(env, channel, a, { id: '', postId: '', releaseURL: '', status: 'pending', pendingData: blob.pendingData }, sent, { continuing: true, wrote: !!blob.wrote, note: blob.warning, keys })
  ));
}

/**
 * Drive a pending response as far as it goes without waiting, one provider
 * step (status check, then finalize) at a time, and seal what is left for the
 * caller. Each step is judged on what that step sent:
 *   - a step that fails after a publishing write went through, or may have: unclear
 *   - a refusal the caller could wait out (rate limit, network before any write): retry on a
 *     fresh publish with nothing live; pending (continue later) once part is live or when continuing
 *   - a failure after an earlier step published part of the post: unclear, never "post again"
 */
async function settle(
  env: Env, channel: ChannelRef, a: PublishAccount, res: PostResponse, sent: Sent,
  o: { note?: string; continuing?: boolean; wrote?: boolean; keys?: Keys }
): Promise<PublishResult> {
  if (res.status !== 'pending') return finished(a.platform, res.postId, res.releaseURL, o.note);
  let data = res.pendingData;
  // A publishing write in the first step already went through (e.g. a Facebook Reel's finish): part is live.
  let wrote = !!o.wrote || sent.okPublishWrites > 0;
  const later = async (retryAfterMs = CHECK_AFTER_MS): Promise<PublishResult> => ({
    status: 'pending',
    pending: await seal(env.ENGINE_SECRET, 'pending', binding(channel, o.keys), { pendingData: data, ...(wrote ? { wrote } : {}), ...(o.note ? { warning: noteOf(a.platform, o.note) } : {}) /* sealed as fixed text: no platform words are kept */ } satisfies Pending, PENDING_TTL_MS),
    retryAfterMs,
  });
  for (let i = 0; i < INLINE_STEPS; i++) {
    const before = { ...sent };
    let r: PendingCheckResponse;
    try {
      r = await checkPendingOnce(a, data);
    } catch (err) {
      const c = classify(a.platform, err, diffSent(sent, before));
      // Nothing of this post is live yet on a fresh publish: the caller may publish again. Otherwise carry on later.
      if (c.status === 'retry') return wrote || o.continuing ? later(c.retryAfterMs) : c;
      if (wrote && c.status === 'failed') return { status: 'unclear', error: say.partlyLive(a.platform, diffSent(sent, before).signal), reason: c.reason };
      return c;
    }
    if (r.status === 'completed') return finished(a.platform, r.postId, r.releaseURL, o.note);
    if (sent.okPublishWrites > before.okPublishWrites) wrote = true;
    const progressed = JSON.stringify(r.pendingData) !== JSON.stringify(data);
    data = r.pendingData;
    if (!progressed) break; // the platform is still processing: come back later
  }
  return later();
}

/**
 * A follow-up step's note as fixed text. The engine's own notes (from src/platforms) start with a fixed
 * marker it wrote itself; whatever follows the marker may be the platform's words and is never returned.
 * A note already turned into fixed text (sealed in a pending blob) is kept as it is.
 */
const NOTES: [marker: string, text: (p: string) => string][] = [
  ['cover not set', (p) => `the post is live on ${p}, but its cover image was not set`],
  ['posted as a Page video', (p) => `the post is live on ${p} as a Page video: the Reels API refused it`],
];
const FIXED_NOTES = new Set<string>();
function noteOf(platform: string, note: string): string {
  if (FIXED_NOTES.has(note)) return note;
  const known = NOTES.find(([marker]) => note.startsWith(marker));
  const text = known ? known[1](platform) : `the post is live on ${platform}, but a follow-up step failed`;
  FIXED_NOTES.add(text);
  return text;
}
const isFixedNote = (platform: string, note: string) => NOTES.some(([, t]) => t(platform) === note) || note === `the post is live on ${platform}, but a follow-up step failed`;

/**
 * A provider's "done": published only with the post's id. Without one (the platform answered the publishing
 * write without an id, say), the post may be live but cannot be named: unclear, never an id of "undefined".
 */
function finished(platform: string, postId: unknown, url: string | undefined, warning?: string): PublishResult {
  const id = typeof postId === 'number' && Number.isFinite(postId) ? String(postId) : typeof postId === 'string' ? postId.trim() : '';
  if (!id || id === 'undefined' || id === 'null') return { status: 'unclear', error: say.unclear(platform), reason: 'unknown' };
  return published(platform, id, url, warning);
}

const published = (platform: string, postId: string, url: string | undefined, warning?: string, reason: Reason = 'unknown'): PublishResult => ({
  status: 'published',
  externalId: String(postId),
  ...(url ? { url } : {}),
  ...(warning ? { warning: isFixedNote(platform, warning) ? warning : noteOf(platform, warning), reason } : {}),
});

/**
 * Postiz's errors, mapped so the caller knows what is safe. In order:
 *   PublishedWithError                       published, with a warning
 *   "may already have published" (provider)  unclear
 *   a publishing write went through, or got a 5xx / no answer   unclear
 *   RefreshToken  failed/refresh_token (Postiz throws it before anything is posted)
 *   Disconnect    failed/disconnected
 *   rate limit    retry
 *   network error before any publishing write   retry/network
 *   BadBody       failed/bad_body
 *   anything else: failed if nothing publishing was sent, else unclear
 */
export function classify(platform: string, err: any, sent: Sent): PublishResult {
  // The outcome is judged as before (Postiz's error classes, and its own messages for "may already be
  // live"); what is returned is fixed text and a reason from structured signals only.
  const raw = errText(err);
  const signal: Signal | undefined = sent.signal;
  const reason = reasonOf(signal, err);
  if (err instanceof EngineError) return { status: 'failed', error: err.message, code: 'invalid' };
  if (err instanceof PublishedWithError) return published(platform, err.releaseId, err.releaseURL, `${platform} follow-up`, reason);
  if (/may (have )?already (been )?publish|may already be live|check your (account|page) before posting again/i.test(raw)) return { status: 'unclear', error: say.unclear(platform, signal), reason };
  // Postiz: Instagram sometimes answers media_publish with 2207051 and publishes anyway (its error subcode).
  if (platform === 'instagram' && (signal?.subcode === 2207051 || /Instagram blocked your request/.test(raw))) return { status: 'unclear', error: say.unclear(platform, signal), reason };
  if (err instanceof HeldBack) {
    // A write was refused and the provider wanted to send another (a retry or a fallback). Being refused, the
    // first did not post, but Postiz retries only answers it is unsure of: the post may be live.
    return { status: 'unclear', error: say.heldBack(platform, signal), reason };
  }
  if (err instanceof Ambiguous || sent.doubtfulWrites > 0 || sent.okPublishWrites > 0) return { status: 'unclear', error: say.unclear(platform, signal), reason };
  if (err instanceof RateLimited || sent.limited > 0) return { status: 'retry', reason: 'rate_limit', retryAfterMs: sent.retryAfterMs ?? RATE_LIMIT_AFTER_MS };
  if (err instanceof RefreshToken) return { status: 'failed', error: say.token(platform, signal), code: 'refresh_token', reason: 'auth' };
  if (err instanceof Disconnect) return { status: 'failed', error: say.disconnected(platform, signal), code: 'disconnected', reason: 'auth' };
  if (rateLimited(err, raw)) return { status: 'retry', reason: 'rate_limit', retryAfterMs: RATE_LIMIT_AFTER_MS };
  if (transient(err)) return sent.publishWrites === 0 ? { status: 'retry', reason: 'network' } : { status: 'unclear', error: say.unclear(platform, signal), reason: 'network' };
  if (err instanceof BadBody) return { status: 'failed', error: say.refused(platform, signal), code: 'bad_body', reason };
  if (sent.publishWrites === 0) return { status: 'failed', error: say.refused(platform, signal), reason };
  return { status: 'unclear', error: say.unclear(platform, signal), reason };
}

/**
 * The provider's own refresh. Providers without one (X, Mastodon, Bluesky, Facebook pages) need a reconnect instead.
 * Threads: the refresh token is the long-lived access token itself, refreshable once it is a day old, until it expires (60 days).
 */
export async function refreshToken(env: Env, channel: ChannelRef, keys?: Keys): Promise<ChannelTokens> {
  const a = accountOf(channel);
  const p = providerFor(channel.platform, env as any, keys);
  if (!channel.tokens.refreshToken) throw new EngineError('reconnect', `this ${a.platform} channel has no refresh token; reconnect it`);
  // Inside the app's scope throughout, so an error message has its secret cut out before it is shortened.
  const fresh = await withEnv(keys, async () => {
    try {
      // X (OAuth 2.0 channels): the engine's own refresh; Postiz has none for X.
      if (channel.platform === 'x' && channel.tokens.accessToken.startsWith(X_OAUTH2)) return await xRefresh2(env, channel.tokens.refreshToken!);
      return await p.refreshToken(channel.tokens.refreshToken!);
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof Disconnect) throw new EngineError('reconnect', `${a.platform} refused the refresh; reconnect the channel`, 'auth');
      // Fixed text: the failure may come after the new token was issued, and the error could quote it.
      throw new EngineError('platform', `${say.failed(a.platform, 'token refresh', lastSignal())}; try again later or reconnect the channel`, reasonOf(lastSignal(), err));
    }
  });
  if (!fresh || typeof fresh.accessToken !== 'string' || !fresh.accessToken) throw new EngineError('reconnect', `${a.platform} tokens cannot be refreshed; reconnect the channel`, 'auth');
  if (fresh.refreshToken !== undefined && fresh.refreshToken !== null && typeof fresh.refreshToken !== 'string') throw new EngineError('platform', `${a.platform} returned unexpected tokens; try again later or reconnect the channel`, 'unknown');
  // A refresh token handed back as the new access token (the old one, or the new one twice) is not a refresh.
  // Except on Threads: its long-lived token refreshes itself, so Postiz keeps it as both (and Meta may hand
  // the same string back with a later expiry).
  if (a.platform !== 'threads' && (fresh.accessToken === channel.tokens.refreshToken || fresh.accessToken === fresh.refreshToken)) throw new EngineError('platform', `${a.platform} returned unexpected tokens; try again later or reconnect the channel`, 'unknown');
  return {
    ...channel.tokens,
    accessToken: fresh.accessToken,
    refreshToken: fresh.refreshToken || channel.tokens.refreshToken,
    expiresAt: expiry(fresh.expiresIn),
  };
}

/** Postiz says "100 years" for tokens that don't expire. */
export const expiry = (expiresIn?: number) => (expiresIn && expiresIn > 0 && expiresIn < 10 * 365 * 86400 ? Date.now() + expiresIn * 1000 : undefined);
