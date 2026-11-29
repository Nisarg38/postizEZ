// The cron: stateless. Each run reads R2, publishes what is due, writes the
// outcome back to R2, and exits. Mirrors Postiz's own post activity:
// postPending → (pending → checkPostStatus → finalizePost) → done.
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import type { Integration } from '@prisma/client';
import { provider, Disconnect, RefreshToken, PublishedWithError, type PendingCheckResponse, type PostDetails, type SocialProvider } from './platforms';
import { type Account, type Post, getJSON, idFromKey, listKeys, movePost, now, putJSON } from './storage';
import { BeforePublishing, facebookReelStatus, isFacebookReel, publishFacebookReel, reelUrl, whilePublishing } from './platforms/meta-extras';

/** A claim older than this means a run died mid-publish: we can't know if it went out. */
const STALE_CLAIM_MS = 15 * 60_000;
/**
 * Most posts to start per run, to stay inside one invocation's CPU limit.
 * Measured on the free plan (10 ms CPU): one publish ~7-9 ms, a run of four 28 ms
 * (it completed). Override with the MAX_POSTS_PER_RUN var.
 */
const DEFAULT_PER_RUN = 3;
/** Rate-limited publishes are requeued this many times, this far apart. */
const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_DELAY_MS = 10 * 60_000;
/** A pending post is failed after this many status checks in a row that errored. */
const MAX_CHECK_ERRORS = 10;

export async function runDue(bucket: R2Bucket, env: Partial<Env> = {}) {
  const perRun = Math.max(1, Number(env.MAX_POSTS_PER_RUN) || DEFAULT_PER_RUN);
  const log: string[] = [];
  const nowIso = now();

  // queue/ keys start with the ISO time, so they list in time order.
  const due: string[] = [];
  for (const key of await listKeys(bucket, 'queue/')) {
    if (key.slice('queue/'.length).split('__')[0] > nowIso) break;
    due.push(key);
    if (due.length >= perRun) break;
  }
  for (const key of due) log.push(await publishOne(bucket, key));
  for (const key of await listKeys(bucket, 'pending/', 50)) log.push(await checkPending(bucket, key));
  return log;
}

async function claim(bucket: R2Bucket, key: string) {
  const got = await getJSON<Post>(bucket, key);
  if (!got) return null;
  const post = got.value;
  if (post.claimedAt) {
    if (Date.now() - Date.parse(post.claimedAt) < STALE_CLAIM_MS) return null; // another run has it
    post.status = 'failed';
    post.error = 'A run stopped while publishing this post. Check the platform before retrying, it may already be live.';
    await movePost(bucket, key, post);
    return null;
  }
  post.claimedAt = now();
  post.attempts = (post.attempts || 0) + 1;
  // Compare-and-swap on the etag: if two runs overlap, only one wins.
  if (!(await putJSON(bucket, key, post, got.etag))) return null;
  return post;
}

function integrationOf(a: Account): Integration {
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
    customInstanceDetails: null,
  };
}

function detailsOf(post: Post, p: SocialProvider): PostDetails[] {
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

/** Use the provider's own refreshToken(); persist rotated tokens back to R2. */
export async function refreshAccount(bucket: R2Bucket, account: Account) {
  if (!account.refreshToken) return null;
  const fresh = await provider(account.platform).refreshToken(account.refreshToken);
  if (!fresh?.accessToken) return null; // provider has no refresh (e.g. X OAuth 1.0a, FB page tokens)
  account.token = fresh.accessToken;
  account.refreshToken = fresh.refreshToken || account.refreshToken;
  account.expiresAt = fresh.expiresIn ? new Date(Date.now() + fresh.expiresIn * 1000).toISOString() : undefined;
  await putJSON(bucket, `accounts/${account.id}.json`, account);
  return account;
}

async function withAccount<T>(bucket: R2Bucket, accountId: string, fn: (a: Account, p: SocialProvider) => Promise<T>) {
  let account = (await getJSON<Account>(bucket, `accounts/${accountId}.json`))?.value;
  if (!account) throw new Error(`account "${accountId}" is not connected`);
  if (account.needsPage) throw new Error(`account "${accountId}" still needs a page chosen; open the setup page`);
  const p = provider(account.platform);
  if (account.expiresAt && Date.parse(account.expiresAt) < Date.now() + 5 * 60_000) {
    account = (await refreshAccount(bucket, account)) || account;
  }
  try {
    return await fn(account, p);
  } catch (err) {
    if (err instanceof Disconnect) {
      await markReconnect(bucket, account, err.message || 'the platform disconnected this account');
      throw err;
    }
    // Postiz throws RefreshToken when the platform rejected the token before
    // anything was published, so one refresh-and-retry cannot duplicate a post.
    if (!(err instanceof RefreshToken)) throw err;
    const fresh = await refreshAccount(bucket, account).catch(() => null);
    if (!fresh) {
      await markReconnect(bucket, account, `${account.platform} rejected the token`);
      throw new Error(`${account.platform} rejected the token; reconnect "${account.name}" (connect_account)`);
    }
    return fn(fresh, p);
  }
}

/** Flag the account so get_status tells the owner to reconnect it. */
async function markReconnect(bucket: R2Bucket, account: Account, reason: string) {
  account.needsReconnect = reason.slice(0, 300);
  await putJSON(bucket, `accounts/${account.id}.json`, account);
}

/**
 * Only rate limits are retried automatically: the platform refused before
 * anything was published. Other errors (timeouts, 5xx) may come after the post
 * went live, so retrying them could post twice; those fail for a human or agent
 * to check and retry_post.
 */
const rateLimited = (err: any, text: string) =>
  !(err instanceof RefreshToken) && !(err instanceof Disconnect) &&
  /\b429\b|rate.?limit|too many requests|request limit reached/i.test(text);

/** Errors from our own fetch (network down, DNS), not answers from the platform. */
const transient = (err: any) => err?.name !== 'ApplicationFailure' && err instanceof TypeError;

const errText = (err: any) => {
  let detail = err?.details?.[0]?.json;
  if (typeof detail === 'string' && /^\s*</.test(detail)) {
    const title = detail.match(/<title>([^<]*)/i)?.[1]?.trim();
    detail = `platform returned an HTML page${title ? ` ("${title}")` : ''}; the request was blocked or the endpoint is wrong`;
  }
  return [err?.message || String(err), detail && detail !== '{}' ? detail : ''].filter(Boolean).join(' — ').slice(0, 2000);
};

export async function publishOne(bucket: R2Bucket, key: string): Promise<string> {
  const post = await claim(bucket, key);
  if (!post) return `skip ${idFromKey(key)}`;
  let note: string | undefined; // said on a success: a fallback or a missing cover
  try {
    const [res] = await withAccount(bucket, post.account, async (a, p) => {
      if (isFacebookReel(a.platform, post)) {
        try {
          const { videoId, notes } = await publishFacebookReel(a.internalId, a.token, post);
          if (notes.length) note = notes.join('; ');
          return [{ id: post.id, postId: videoId, releaseURL: reelUrl(videoId), status: 'pending', pendingData: { facebookReel: videoId } }];
        } catch (err) {
          if (!(err instanceof BeforePublishing)) throw err;
          // Meta refused the Reels upload before anything went live: post it the Postiz way instead.
          note = `posted as a Page video; the Reels API refused it: ${err.message}`.slice(0, 500);
        }
      }
      return whilePublishing(a, post, () => (p.postPending ?? p.post).call(p, a.internalId, a.token, detailsOf(post, p), integrationOf(a)));
    });
    delete post.claimedAt;
    delete post.error;
    if (note) post.error = note;
    if (res.status === 'pending') {
      post.status = 'pending';
      post.pendingData = res.pendingData;
    } else {
      post.status = 'done';
      post.result = { postId: res.postId, url: res.releaseURL };
    }
  } catch (err: any) {
    delete post.claimedAt;
    const text = errText(err);
    if (err instanceof PublishedWithError) {
      post.status = 'done';
      post.result = { postId: err.releaseId, url: err.releaseURL };
      post.error = text;
    } else if (rateLimited(err, text) && (post.attempts || 0) <= RATE_LIMIT_RETRIES) {
      post.status = 'queue';
      post.at = new Date(Date.now() + RATE_LIMIT_DELAY_MS * (post.attempts || 1)).toISOString();
      post.error = `rate limited, retrying at ${post.at}: ${text}`;
    } else {
      post.status = 'failed';
      post.error = text;
    }
  }
  await movePost(bucket, key, post);
  return `publish ${post.id} → ${post.status}${post.error ? `: ${post.error}` : ''}`;
}

async function checkPending(bucket: R2Bucket, key: string): Promise<string> {
  const post = await claim(bucket, key);
  if (!post) return `skip ${idFromKey(key)}`;
  try {
    const result = await withAccount(bucket, post.account, async (a, p) => {
      const reel = (post.pendingData as any)?.facebookReel;
      if (reel) {
        const state = await facebookReelStatus(reel, a.token);
        const r: PendingCheckResponse = state === 'done'
          ? { status: 'completed', postId: reel, releaseURL: reelUrl(reel) }
          : { status: 'pending', pendingData: post.pendingData };
        return r;
      }
      let r = await p.checkPostStatus(a.token, post.pendingData, integrationOf(a));
      if (r.status === 'ready') r = await p.finalizePost(a.token, r.pendingData, integrationOf(a));
      return r;
    });
    delete post.claimedAt;
    delete post.checkErrors;
    if (result.status === 'completed') {
      post.status = 'done';
      post.result = { postId: result.postId, url: result.releaseURL };
      delete post.pendingData;
    } else post.pendingData = result.pendingData; // still processing; next run checks again
  } catch (err: any) {
    delete post.claimedAt;
    // Checking is read-only, so a network blip or rate limit just waits for the next run.
    post.checkErrors = (post.checkErrors || 0) + 1;
    const text = errText(err);
    if ((transient(err) || rateLimited(err, text)) && post.checkErrors < MAX_CHECK_ERRORS) post.error = `status check failed, will retry: ${text}`;
    else {
      post.status = 'failed';
      post.error = text;
    }
  }
  await movePost(bucket, key, post);
  return `check ${post.id} → ${post.status}${post.error ? `: ${post.error}` : ''}`;
}
