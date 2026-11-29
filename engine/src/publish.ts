// publish / continuePublish / refreshToken: one attempt each, no retries, no
// storage. Postiz's error classes decide what the caller may do next.
import { BadBody, Disconnect, PublishedWithError, RefreshToken, type PendingCheckResponse, type PostResponse } from '../../src/platforms';
import { checkPendingOnce, errText, rateLimited, startPublish, transient, type PublishAccount, type PublishPost } from '../../src/platforms/publish';
import { withDefaults } from '../../src/platforms';
import { EngineError, redact } from './errors';
import { accountOf, providerFor, tracked, type Sent } from './platforms';
import { seal, unseal } from './seal';
import type { ChannelRef, ChannelTokens, EnginePost, PublishResult } from './types';

/** A pending publish can be continued for this long. */
const PENDING_TTL_MS = 7 * 24 * 3600_000;
/** How soon to check a pending post again. */
const CHECK_AFTER_MS = 30_000;
/** Status checks run inside one call while the provider makes progress without waiting (e.g. Bluesky's arm, confirm, create). */
const INLINE_STEPS = 6;
const RATE_LIMIT_AFTER_MS = 10 * 60_000;

type Pending = { pendingData: unknown };

export function postOf(platform: string, post: EnginePost): PublishPost {
  if (!post || typeof post !== 'object' || typeof post.text !== 'string') throw new EngineError('invalid', 'post needs text (a string)');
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

const binding = (ch: ChannelRef) => `${ch.platform}|${ch.externalId}`;

export async function publish(env: Env, channel: ChannelRef, post: EnginePost): Promise<PublishResult> {
  const a = accountOf(channel);
  const p = postOf(a.platform, post);
  providerFor(channel.platform, env as any);
  return tracked(async (sent) => {
    try {
      const { res, note } = await startPublish(a, p);
      return await settle(env, channel, a, res, note);
    } catch (err) {
      return classify(a.platform, err, sent);
    }
  });
}

export async function continuePublish(env: Env, channel: ChannelRef, pending: string): Promise<PublishResult> {
  const a = accountOf(channel);
  providerFor(channel.platform, env as any);
  const { pendingData } = await unseal<Pending>(env.ENGINE_SECRET, 'pending', binding(channel), pending);
  return tracked(async (sent) => {
    try {
      return await settle(env, channel, a, { id: '', postId: '', releaseURL: '', status: 'pending', pendingData });
    } catch (err) {
      return classify(a.platform, err, sent);
    }
  });
}

/** Drive a pending response as far as it goes without waiting; seal what is left for the caller. */
async function settle(env: Env, channel: ChannelRef, a: PublishAccount, res: PostResponse, note?: string): Promise<PublishResult> {
  if (res.status !== 'pending') return published(res.postId, res.releaseURL, note);
  let data = res.pendingData;
  for (let i = 0; i < INLINE_STEPS; i++) {
    const r: PendingCheckResponse = await checkPendingOnce(a, data);
    if (r.status === 'completed') return published(r.postId, r.releaseURL, note);
    const progressed = JSON.stringify(r.pendingData) !== JSON.stringify(data);
    data = r.pendingData;
    if (!progressed) break; // the platform is still processing: come back later
  }
  return { status: 'pending', pending: await seal(env.ENGINE_SECRET, 'pending', binding(channel), { pendingData: data } satisfies Pending, PENDING_TTL_MS), retryAfterMs: CHECK_AFTER_MS };
}

const published = (postId: string, url: string | undefined, warning?: string): PublishResult => ({
  status: 'published',
  externalId: String(postId),
  ...(url ? { url } : {}),
  ...(warning ? { warning: redact(warning) } : {}),
});

/**
 * Postiz's errors, mapped so the caller knows what is safe:
 *   PublishedWithError   live, with a warning
 *   RefreshToken         token refused before anything was posted (Postiz's contract): failed/refresh_token
 *   Disconnect           failed/disconnected
 *   "may already have published" from the provider: unclear
 *   a write that got a 5xx or no answer: unclear (it may have landed)
 *   rate limit           retry (the platform refused before posting, as the self-host cron assumes)
 *   a network error before any write: retry/network
 *   BadBody otherwise: failed/bad_body (the platform answered no)
 *   anything else after a write: unclear; before any request: failed/invalid
 */
export function classify(platform: string, err: any, sent: Sent): PublishResult {
  const text = redact(errText(err));
  if (err instanceof EngineError) return { status: 'failed', error: err.message, code: 'invalid' };
  if (err instanceof PublishedWithError) return published(err.releaseId, err.releaseURL, text);
  if (err instanceof RefreshToken) return { status: 'failed', error: text || `${platform} rejected the token`, code: 'refresh_token' };
  if (err instanceof Disconnect) return { status: 'failed', error: text || `${platform} disconnected this channel`, code: 'disconnected' };
  if (/may (have )?already (been )?publish|may already be live|check your account before posting again/i.test(text)) return { status: 'unclear', error: text };
  // A write that got a 5xx or no answer may have landed, even if a later retry was rate limited.
  if (sent.doubtfulWrites > 0) return { status: 'unclear', error: text };
  if (rateLimited(err, text)) return { status: 'retry', reason: 'rate_limit', retryAfterMs: RATE_LIMIT_AFTER_MS };
  // X goes through node:https, which `sent` cannot see: use its own status code.
  if (platform === 'x' && !(err instanceof BadBody)) {
    const status = Number(err?.code ?? err?.status ?? err?.data?.status);
    if (status >= 400 && status < 500 && status !== 408) return { status: 'failed', error: text, code: 'bad_body' };
    return { status: 'unclear', error: text };
  }
  if (transient(err)) return sent.writes === 0 ? { status: 'retry', reason: 'network' } : { status: 'unclear', error: text };
  if (err instanceof BadBody) return { status: 'failed', error: text, code: 'bad_body' };
  if (sent.writes === 0 && sent.requests === 0) return { status: 'failed', error: text, code: 'invalid' };
  return { status: 'unclear', error: text };
}

/** The provider's own refresh. Providers without one (X, Mastodon, Bluesky, Facebook pages) need a reconnect instead. */
export async function refreshToken(env: Env, channel: ChannelRef): Promise<ChannelTokens> {
  const a = accountOf(channel);
  const p = providerFor(channel.platform, env as any);
  if (!channel.tokens.refreshToken) throw new EngineError('reconnect', `this ${a.platform} channel has no refresh token; reconnect it`);
  let fresh;
  try {
    fresh = await p.refreshToken(channel.tokens.refreshToken);
  } catch (err) {
    if (err instanceof RefreshToken || err instanceof Disconnect) throw new EngineError('reconnect', `${a.platform} refused the refresh; reconnect the channel`);
    throw new EngineError('platform', `${a.platform} refresh failed: ${errText(err)}`);
  }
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
