// publish / continuePublish / refreshToken: one attempt each, no retries, no
// storage. Postiz's error classes decide what the caller may do next.
import { BadBody, Disconnect, PublishedWithError, RefreshToken, type PendingCheckResponse, type PostResponse } from '../../src/platforms';
import { checkPendingOnce, errText, rateLimited, startPublish, transient, type PublishAccount, type PublishPost } from '../../src/platforms/publish';
import { withDefaults } from '../../src/platforms';
import { appOf, withEnv } from './appkeys';
import { EngineError, redact } from './errors';
import { Ambiguous, HeldBack, RateLimited, accountOf, diffSent, providerFor, tracked, type Sent } from './platforms';
import { seal, unseal } from './seal';
import type { ChannelRef, ChannelTokens, EnginePost, Platform, PublishResult } from './types';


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
  return {
    id: crypto.randomUUID(),
    text: post.text,
    media,
    settings: withDefaults(platform, (post.settings as Record<string, unknown>) || {}),
  };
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
  if (res.status !== 'pending') return published(res.postId, res.releaseURL, o.note);
  let data = res.pendingData;
  // A publishing write in the first step already went through (e.g. a Facebook Reel's finish): part is live.
  let wrote = !!o.wrote || sent.okPublishWrites > 0;
  const later = async (retryAfterMs = CHECK_AFTER_MS): Promise<PublishResult> => ({
    status: 'pending',
    pending: await seal(env.ENGINE_SECRET, 'pending', binding(channel, o.keys), { pendingData: data, ...(wrote ? { wrote } : {}), ...(o.note ? { warning: redact(o.note).slice(0, 500) } : {}) /* redacted now, in this call's scope: a later call may use a rotated secret */ } satisfies Pending, PENDING_TTL_MS),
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
      if (wrote && c.status === 'failed') return { status: 'unclear', error: `part of this post is already live: ${c.error}` };
      return c;
    }
    if (r.status === 'completed') return published(r.postId, r.releaseURL, o.note);
    if (sent.okPublishWrites > before.okPublishWrites) wrote = true;
    const progressed = JSON.stringify(r.pendingData) !== JSON.stringify(data);
    data = r.pendingData;
    if (!progressed) break; // the platform is still processing: come back later
  }
  return later();
}

const published = (postId: string, url: string | undefined, warning?: string): PublishResult => ({
  status: 'published',
  externalId: String(postId),
  ...(url ? { url } : {}),
  ...(warning ? { warning: redact(warning) } : {}),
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
  // Judged on the platform's own words; only the redacted text is returned.
  const raw = errText(err);
  const text = redact(raw);
  if (err instanceof EngineError) return { status: 'failed', error: err.message, code: 'invalid' };
  if (err instanceof PublishedWithError) return published(err.releaseId, err.releaseURL, text);
  if (/may (have )?already (been )?publish|may already be live|check your (account|page) before posting again/i.test(raw)) return { status: 'unclear', error: text };
  // Postiz: Instagram sometimes answers media_publish with 2207051 and publishes anyway.
  if (platform === 'instagram' && /2207051|Instagram blocked your request/.test(raw)) return { status: 'unclear', error: text };
  if (err instanceof HeldBack) {
    // A write was refused and the provider wanted to send another (a retry or a fallback). Being refused, the
    // first did not post, but Postiz retries only answers it is unsure of: the post may be live.
    return { status: 'unclear', error: `${text}; check before posting again` };
  }
  if (err instanceof Ambiguous || sent.doubtfulWrites > 0 || sent.okPublishWrites > 0) return { status: 'unclear', error: text };
  if (err instanceof RateLimited || sent.limited > 0) return { status: 'retry', reason: 'rate_limit', retryAfterMs: sent.retryAfterMs ?? RATE_LIMIT_AFTER_MS };
  if (err instanceof RefreshToken) return { status: 'failed', error: text || `${platform} rejected the token`, code: 'refresh_token' };
  if (err instanceof Disconnect) return { status: 'failed', error: text || `${platform} disconnected this channel`, code: 'disconnected' };
  if (rateLimited(err, raw)) return { status: 'retry', reason: 'rate_limit', retryAfterMs: RATE_LIMIT_AFTER_MS };
  if (transient(err)) return sent.publishWrites === 0 ? { status: 'retry', reason: 'network' } : { status: 'unclear', error: text };
  if (err instanceof BadBody) return { status: 'failed', error: text, code: 'bad_body' };
  if (sent.publishWrites === 0) return { status: 'failed', error: text };
  return { status: 'unclear', error: text };
}

/** The provider's own refresh. Providers without one (X, Mastodon, Bluesky, Facebook pages) need a reconnect instead. */
export async function refreshToken(env: Env, channel: ChannelRef, keys?: Keys): Promise<ChannelTokens> {
  const a = accountOf(channel);
  const p = providerFor(channel.platform, env as any, keys);
  if (!channel.tokens.refreshToken) throw new EngineError('reconnect', `this ${a.platform} channel has no refresh token; reconnect it`);
  // Inside the app's scope throughout, so an error message has its secret cut out before it is shortened.
  const fresh = await withEnv(keys, async () => {
    try {
      return await p.refreshToken(channel.tokens.refreshToken!);
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof Disconnect) throw new EngineError('reconnect', `${a.platform} refused the refresh; reconnect the channel`);
      // Fixed text: the failure may come after the new token was issued, and the error could quote it.
      throw new EngineError('platform', `${a.platform} refresh failed; try again later or reconnect the channel`);
    }
  });
  if (!fresh?.accessToken) throw new EngineError('reconnect', `${a.platform} tokens cannot be refreshed; reconnect the channel`);
  return {
    ...channel.tokens,
    accessToken: fresh.accessToken,
    refreshToken: fresh.refreshToken || channel.tokens.refreshToken,
    expiresAt: expiry(fresh.expiresIn),
  };
}

/** Postiz says "100 years" for tokens that don't expire. */
export const expiry = (expiresIn?: number) => (expiresIn && expiresIn > 0 && expiresIn < 10 * 365 * 86400 ? Date.now() + expiresIn * 1000 : undefined);
