// One publish attempt through a Postiz provider, shared by the self-host cron
// (src/scheduler.ts) and the engine Worker (engine/). Nothing here reads or
// writes storage: the caller passes the account and post in and decides what
// to do with the outcome.
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import type { Integration } from '@prisma/client';
import { provider, Disconnect, RefreshToken, type PendingCheckResponse, type PostDetails, type PostResponse, type SocialProvider } from './index';
import type { Account, Post } from '../storage';
import { BeforePublishing, facebookReelStatus, isFacebookReel, publishFacebookReel, reelUrl, whilePublishing } from './meta-extras';

/** The account fields a publish needs. `customInstanceDetails` is Postiz's per-channel extra (Bluesky login, Mastodon server). */
export type PublishAccount = Pick<Account, 'id' | 'platform' | 'internalId' | 'name' | 'token'> &
  Partial<Pick<Account, 'picture' | 'refreshToken' | 'username'>> & { customInstanceDetails?: string };
export type PublishPost = Pick<Post, 'id' | 'text' | 'media' | 'thread' | 'settings'>;

export function integrationOf(a: PublishAccount): Integration {
  return {
    id: a.id,
    internalId: a.internalId,
    name: a.name,
    picture: a.picture || null,
    providerIdentifier: a.platform,
    token: a.token,
    refreshToken: a.refreshToken || null,
    profile: a.username || null,
    additionalSettings: '[]',
    customInstanceDetails: a.customInstanceDetails ?? null,
  };
}

export function detailsOf(post: PublishPost, p: SocialProvider): PostDetails[] {
  const one = (id: string, text: string, media: Post['media']) => ({
    id,
    message: stripHtmlValidation(p.editor, text, true, false, !/<\/?[a-z][\s\S]*>/i.test(text), p.mentionFormat),
    settings: post.settings || {},
    media: (media || []).map((m) => ({
      type: m.type || (/\.(mp4|mov|webm)(\?|$)/i.test(m.url) ? 'video' : 'image'),
      path: m.url,
      alt: m.alt,
      ...(m.thumbnail ? { thumbnail: m.thumbnail } : {}),
    })) as PostDetails['media'],
  });
  return [
    one(post.id, post.text, post.media),
    ...(post.thread || []).map((t, i) => one(`${post.id}-${i + 1}`, t.text, t.media)),
  ];
}

/**
 * Start publishing: Facebook Reels through our Reels path, everything else
 * through the provider's postPending (or post). Returns the provider's first
 * response, which may be `pending`, and a note to show on success.
 */
export async function startPublish(a: PublishAccount, post: PublishPost): Promise<{ res: PostResponse; note?: string }> {
  const p = provider(a.platform);
  let note: string | undefined;
  if (isFacebookReel(a.platform, post)) {
    try {
      const { videoId, notes } = await publishFacebookReel(a.internalId, a.token, post);
      if (notes.length) note = notes.join('; ');
      return { res: { id: post.id, postId: videoId, releaseURL: reelUrl(videoId), status: 'pending', pendingData: { facebookReel: videoId } }, note };
    } catch (err) {
      // A plain Page video can't carry the AI label, so a labelled reel fails instead of losing it.
      if (!(err instanceof BeforePublishing) || post.settings?.is_ai_generated === true) throw err;
      // Meta refused the Reels upload before anything went live: post it the Postiz way instead.
      note = `posted as a Page video; the Reels API refused it: ${err.message}`.slice(0, 500);
    }
  }
  const [res] = await whilePublishing(a, post, () => (p.postPending ?? p.post).call(p, a.internalId, a.token, detailsOf(post, p), integrationOf(a)));
  return { res, note };
}

/** One status check of a pending post; runs finalizePost when the provider says it is ready. */
export async function checkPendingOnce(a: PublishAccount, pendingData: any): Promise<PendingCheckResponse> {
  const p = provider(a.platform);
  const reel = pendingData?.facebookReel;
  if (reel) {
    const state = await facebookReelStatus(reel, a.token);
    return state === 'done' ? { status: 'completed', postId: reel, releaseURL: reelUrl(reel) } : { status: 'pending', pendingData };
  }
  let r = await p.checkPostStatus(a.token, pendingData, integrationOf(a));
  if (r.status === 'ready') r = await p.finalizePost(a.token, r.pendingData, integrationOf(a));
  return r;
}

/**
 * Only rate limits are retried automatically: the platform refused before
 * anything was published. Other errors (timeouts, 5xx) may come after the post
 * went live, so retrying them could post twice.
 */
export const rateLimited = (err: any, text: string) =>
  !(err instanceof RefreshToken) && !(err instanceof Disconnect) &&
  /\b429\b|rate.?limit|too many requests|request limit reached/i.test(text);

/** Errors from our own fetch (network down, DNS), not answers from the platform. */
export const transient = (err: any) => err?.name !== 'ApplicationFailure' && err instanceof TypeError;

export const errText = (err: any) => {
  let detail = err?.details?.[0]?.json;
  if (typeof detail === 'string' && /^\s*</.test(detail)) {
    const title = detail.match(/<title>([^<]*)/i)?.[1]?.trim();
    detail = `platform returned an HTML page${title ? ` ("${title}")` : ''}; the request was blocked or the endpoint is wrong`;
  }
  return [err?.message || String(err), detail && detail !== '{}' ? detail : ''].filter(Boolean).join(' — ').slice(0, 2000);
};
