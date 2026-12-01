// Read-only lookups that Postiz's providers don't have: is a post live (by its
// id), and its likes and comments. Nothing here can publish, and every lookup is
// one small, bounded set of requests.
//
// A post is looked up only by its own id on the network. `live` means the
// platform returned that post (published). `missing` tells the caller the post
// is NOT live, and the caller may then post again, so it comes only from a
// single-post endpoint's documented not-found answer, which only X has (its
// tweet ids are global; Mastodon, Meta (Threads too), LinkedIn and Bluesky not-found answers
// also cover posts that may exist or may have been written elsewhere).
// Everything else (errors, redirects, malformed or partial answers, ambiguous
// not-found errors, and any lookup without an id) is `unknown`, with a fixed
// diagnostic (platform and HTTP status), never the platform's own text.
import { getPdsEndpoint, isValidDidDoc } from '@atproto/common-web';
import { TwitterApi } from 'twitter-api-v2';
import { scoped } from './appkeys';
import { EngineError } from './errors';
import { accountOf, publicHost } from './platforms';
import type { ChannelRef, PostMetrics, StatusResult } from './types';

const GRAPH = 'https://graph.facebook.com/v25.0';
const THREADS = 'https://graph.threads.net/v1.0';
const X_API = 'https://api.x.com/2';
const BSKY_APPVIEW = 'https://public.api.bsky.app/xrpc';
const PLC_DIRECTORY = 'https://plc.directory';
const LINKEDIN_VERSION = '202601';
const MAX_HOPS = 3;

/** The lookup cannot tell. Carries only the HTTP status, so nothing the platform said reaches the caller. */
class Unknown extends Error {
  constructor(public readonly status?: number) {
    super('unknown');
  }
}

export const NO_ID = 'a post can be checked only by its externalId; without one, check it by hand';

type Answer = { status: number; body: any; json: boolean; hops: number };

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const JSON_TYPE = /^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json[ \t]*(?:;|$)/i;

/**
 * One GET. Redirects are never followed by fetch: same-origin ones are
 * followed here (at most MAX_HOPS, when `follow`), any other is unknown. The
 * body is parsed as JSON when it is JSON; `json` says whether the platform
 * declared it so (a reverse proxy's HTML page is not).
 */
async function get(url: string, headers: Record<string, string> = {}, follow = true): Promise<Answer> {
  let current = new URL(url);
  for (let hops = 0; ; hops++) {
    const res = await fetch(current, { headers, redirect: 'manual' }).catch(() => {
      throw new Unknown();
    });
    if (res.status === 0 || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      const next = location ? new URL(location, current) : null;
      if (!follow || !next || next.origin !== current.origin || hops >= MAX_HOPS) throw new Unknown(res.status);
      current = next;
      continue;
    }
    const type = res.headers.get('content-type') || '';
    // A problem document (RFC 9457) is an error, whatever else it says.
    // One media type only: repeated headers (joined with commas) are ambiguous, never JSON proof.
    const json = !type.includes(',') && JSON_TYPE.test(type) && !/^application\/problem\+json/i.test(type);
    const raw = await res.text().catch(() => {
      throw new Unknown(res.status);
    });
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      body = undefined;
    }
    return { status: res.status, body, json, hops };
  }
}

/** A 200 with a JSON object that is not an error envelope, or unknown. */
/** A body shaped like a problem document (RFC 9457: a numeric status, a title or detail) or carrying an error, whatever its media type. */
const problemLike = (b: Record<string, any>) => typeof b.status === 'number' || typeof b.title === 'string' || typeof b.detail === 'string' || 'error' in b || 'errors' in b;

const ok = (a: Answer): Record<string, any> => {
  if (a.status !== 200 || !a.json || !isObj(a.body) || 'error' in a.body || 'errors' in a.body || problemLike(a.body)) throw new Unknown(a.status);
  return a.body;
};
/**
 * An answer that may help prove absence: a 200, declared JSON, straight from
 * the endpoint asked (no redirect). Returns the parsed body (any JSON value).
 */
const proof = (a: Answer): any => {
  if (a.status !== 200 || !a.json || a.hops !== 0) throw new Unknown(a.status);
  if (isObj(a.body) && ('error' in a.body || 'errors' in a.body || problemLike(a.body))) throw new Unknown(a.status);
  return a.body;
};
/** A list that must be there; anything else is unknown, never an empty list. */
const list = (v: unknown, status = 200): any[] => {
  if (!Array.isArray(v)) throw new Unknown(status);
  return v;
};

/**
 * The account's own PDS, from its DID document: the server the Bluesky SDK
 * writes to after login (it may differ from the one the account logs in
 * through). did:plc is resolved through the PLC directory, did:web through its
 * own domain, without redirects. The document must pass the SDK's own checks
 * (isValidDidDoc, getPdsEndpoint), so the engine reads from the PDS the SDK
 * would pick; anything that does not establish one public https host is unknown.
 */
async function pdsOf(did: string): Promise<string> {
  let url: string;
  if (/^did:plc:[a-z0-9]{1,64}$/.test(did)) url = `${PLC_DIRECTORY}/${did}`;
  else {
    const host = /^did:web:([a-z0-9.-]{1,253})$/.exec(did)?.[1];
    if (!host || publicHost(host) !== host) throw new Unknown();
    url = `https://${host}/.well-known/did.json`;
  }
  const doc = proof(await get(url, {}, false));
  if (!isObj(doc) || doc.id !== did || !isValidDidDoc(doc)) throw new Unknown(200);
  const pds = list(doc.service).filter((s) => isObj(s) && (s.id === '#atproto_pds' || s.id === `${did}#atproto_pds`));
  const endpoint = getPdsEndpoint(doc);
  if (pds.length !== 1 || typeof endpoint !== 'string' || endpoint !== pds[0].serviceEndpoint) throw new Unknown(200);
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    throw new Unknown(200);
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash || u.pathname !== '/' || publicHost(u.hostname) !== u.hostname) throw new Unknown(200);
  return u.origin;
}

/** For metrics (never a basis for `missing`): twitter-api-v2, signed with the call's app or the engine's. */
const xClient = (env: Env, token: string) => {
  const [accessToken, accessSecret] = token.split(':');
  const { key: appKey, secret: appSecret } = xApp(env);
  return new TwitterApi({ appKey, appSecret, accessToken, accessSecret });
};

/** X's app keys for this call: its own app (if it passed one), else the engine's. */
const xApp = (env: Env) => {
  const key = scoped('X_API_KEY') || env.X_API_KEY;
  const secret = scoped('X_API_SECRET') || env.X_API_SECRET;
  if (!key || !secret) throw new EngineError('not_configured', 'x has no app keys in this engine');
  return { key, secret };
};

const pct = (v: string) => encodeURIComponent(v).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** OAuth 1.0a (HMAC-SHA1) Authorization header for a GET, signed with the call's app and the channel's token. */
async function xAuth(env: Env, token: string, url: URL): Promise<string> {
  if (token.startsWith('oauth2:')) return `Bearer ${token.slice(7)}`; // an OAuth 2.0 channel (see xoauth.ts)
  const app = xApp(env);
  const [accessToken, accessSecret = ''] = token.split(':');
  const oauth: Record<string, string> = {
    oauth_consumer_key: app.key,
    oauth_nonce: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: accessToken,
    oauth_version: '1.0',
  };
  const params = [...Object.entries(oauth), ...url.searchParams.entries()].map(([k, v]) => [pct(k), pct(v)]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const base = ['GET', pct(url.origin + url.pathname), pct(params.map(([k, v]) => `${k}=${v}`).join('&'))].join('&');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`${pct(app.secret)}&${pct(accessSecret)}`), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(base)))));
  oauth.oauth_signature = sig;
  return 'OAuth ' + Object.keys(oauth).sort().map((k) => `${pct(k)}="${pct(oauth[k])}"`).join(', ');
}

/** One signed GET to X's API, through the same strict path as every other lookup (status, media type, no redirect). */
async function xGet(env: Env, token: string, path: string): Promise<Answer> {
  const url = new URL(`${X_API}/${path}`);
  return get(url.href, { authorization: await xAuth(env, token, url) }, false);
}

const instanceOf = (ch: ChannelRef) => JSON.parse(accountOf(ch).customInstanceDetails!).instanceUrl as string;

/** Instagram channels hold Postiz's "<page token>___<user token>"; Graph calls take the page token. */
const graphToken = (ch: ChannelRef) => (ch.platform === 'instagram' ? ch.tokens.accessToken.split('___')[0] : ch.tokens.accessToken);

export async function checkStatus(env: Env, ch: ChannelRef, externalId?: string): Promise<StatusResult> {
  // Without its id a post is never confirmed: a search by text cannot tell a post from another with the
  // same words (platforms restyle text, links and mentions), so the caller checks it by hand. Nothing is read.
  if (externalId === undefined || externalId === null || externalId === '') return { status: 'unknown', error: NO_ID };
  const a = accountOf(ch);
  const token = graphToken(ch);
  const live = (url?: unknown): StatusResult => ({ status: 'live', ...(isStr(url) ? { url } : {}) });
  try {
    if (externalId !== undefined && externalId !== null && externalId !== '') {
      const id = String(externalId);
      switch (a.platform) {
        case 'x': {
          if (!/^\d{1,25}$/.test(id)) return { status: 'unknown', error: 'externalId is not an X post id' };
          const r = await xGet(env, token, `tweets/${id}`);
          // Live: a direct JSON 200 with the tweet and nothing contradicting it (no errors alongside).
          // The body holds only the tweet (and its includes): no errors, problem title, detail or status beside it.
          if (r.status === 200 && r.json && r.hops === 0 && isObj(r.body) && isObj(r.body.data) && Object.keys(r.body).every((k) => k === 'data' || k === 'includes')) {
            // The tweet itself: its id and its text.
            if (r.body.data.id !== id || typeof r.body.data.text !== 'string' || problemLike(r.body.data)) throw new Unknown(200);
            return live(`https://x.com/i/status/${id}`);
          }
          // Documented: 200, no data, and exactly one resource-not-found error for this tweet id.
          // Other errors (not authorized, suspended) do not prove the post is gone.
          if (r.status !== 200 || !r.json || r.hops !== 0 || !isObj(r.body)) throw new Unknown(r.status);
          const errs = list(r.body.errors);
          const gone = errs.length === 1 && isObj(errs[0]) && ['https://api.twitter.com/2/problems/resource-not-found', 'https://api.x.com/2/problems/resource-not-found'].includes(errs[0].type) && errs[0].resource_type === 'tweet' && errs[0].resource_id === id && errs[0].parameter === 'id' && errs[0].value === id && Object.keys(errs[0]).every((k) => ['type', 'title', 'detail', 'value', 'parameter', 'resource_type', 'resource_id'].includes(k)) && (errs[0].title === undefined || errs[0].title === 'Not Found Error') && (errs[0].detail === undefined || typeof errs[0].detail === 'string');
          // Nothing else in the answer: no data, no top-level error, title or detail that could contradict it.
          if (gone && Object.keys(r.body).length === 1) return { status: 'missing' };
          throw new Unknown(200);
        }
        case 'mastodon': {
          // Mastodon answers the same 404 for a deleted status and for one the token may not see (another
          // account's private status), and a status id does not say whose it is: by id, live or unknown.
          const r = await get(`${instanceOf(ch)}/api/v1/statuses/${encodeURIComponent(id)}`, { authorization: `Bearer ${token}` }, false);
          const s = ok(r);
          // The status itself: its id, content and time, posted by this account.
          if (s.id !== id || typeof s.content !== 'string' || !isStr(s.created_at) || !isObj(s.account) || s.account.id !== a.internalId) throw new Unknown(r.status);
          return live(s.url);
        }
        case 'bluesky': {
          const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([\w~.:-]{1,512})$/.exec(id);
          if (!m || m[1] !== a.internalId) return { status: 'unknown', error: 'externalId is not a post of this account' };
          const pds = await pdsOf(a.internalId);
          const r = await get(`${pds}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(m[1])}&collection=app.bsky.feed.post&rkey=${encodeURIComponent(m[2])}`, {}, false);
          // getRecord's 400 RecordNotFound says the record is not on this PDS now. It does not say where an
          // unclear write went (an account can move between the publish and the check), so: live or unknown.
          const rec = ok(r);
          // A feed post: the record asked for, with the post's type, text and time.
          if (rec.uri !== id || !isObj(rec.value) || rec.value.$type !== 'app.bsky.feed.post' || problemLike(rec.value) || typeof rec.value.text !== 'string' || !isStr(rec.value.createdAt)) throw new Unknown(r.status);
          return live(`https://bsky.app/profile/${a.internalId}/post/${m[2]}`);
        }
        // Meta (Threads too) and LinkedIn: their not-found errors also cover posts the token cannot read
        // (Graph code 100 "does not exist, cannot be loaded due to missing permissions"), so by id
        // they answer live or unknown, never missing.
        case 'facebook': {
          // Live means published: a Page post must say is_published; a video or Reel (a bare id, assigned at
          // upload) must be published with its publishing phase complete, as the publish flow requires.
          const video = !id.includes('_');
          const r = ok(await get(`${GRAPH}/${encodeURIComponent(id)}?fields=${video ? 'permalink_url,id,created_time,published,status' : 'permalink_url,id,created_time,is_published'}&access_token=${encodeURIComponent(token)}`, {}, false));
          // The post itself: its id and its creation time (any Graph object has an id).
          if (r.id !== id || r.error || !isStr(r.created_time)) throw new Unknown(200);
          const phases = [r.status?.uploading_phase, r.status?.processing_phase, r.status?.publishing_phase];
          const failed = r.status?.video_status === 'error' || phases.some((ph: any) => ph?.status === 'error');
          const published = video ? r.published === true && r.status?.publishing_phase?.status === 'complete' && !failed : r.is_published === true;
          if (!published) return { status: 'unknown', error: 'facebook has this post, but it is not published (a draft, or still processing)' };
          return live(r.permalink_url);
        }
        case 'instagram': {
          const r = ok(await get(`${GRAPH}/${encodeURIComponent(id)}?fields=permalink,id,media_type,timestamp&access_token=${encodeURIComponent(token)}`, {}, false));
          // A media post itself: its id, media type and time (any Graph object has an id).
          if (r.id !== id || r.error || !isStr(r.media_type) || !isStr(r.timestamp)) throw new Unknown(200);
          return live(r.permalink);
        }
        case 'threads': {
          // A published thread has a timestamp and a permalink; an unpublished container has neither.
          const r = ok(await get(`${THREADS}/${encodeURIComponent(id)}?fields=id,permalink,media_type,timestamp&access_token=${encodeURIComponent(token)}`, {}, false));
          if (r.id !== id || !isStr(r.media_type) || !isStr(r.timestamp)) throw new Unknown(200);
          return live(r.permalink);
        }
        case 'linkedin': {
          const r = ok(await get(`https://api.linkedin.com/rest/posts/${encodeURIComponent(id)}`, {
            authorization: `Bearer ${token}`, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0',
          }, false));
          if (r.id !== id || !isStr(r.author)) throw new Unknown(200);
          // Live means published, not a draft or a post still being processed.
          if (r.lifecycleState !== 'PUBLISHED') return { status: 'unknown', error: 'linkedin has this post, but it is not published' };
          return live(`https://www.linkedin.com/feed/update/${id}`);
        }
      }
    }
    return { status: 'unknown', error: NO_ID };
  } catch (err: any) {
    if (err instanceof EngineError) throw err;
    const status = err instanceof Unknown ? err.status : undefined;
    return { status: 'unknown', error: `${a.platform} lookup failed${status !== undefined ? ` (HTTP ${status})` : ''}` };
  }
}

export async function fetchMetrics(env: Env, ch: ChannelRef, ids: string[]): Promise<Record<string, PostMetrics>> {
  const a = accountOf(ch);
  if (!Array.isArray(ids) || ids.some((i) => typeof i !== 'string' || !i)) throw new EngineError('invalid', 'externalIds must be a list of post ids');
  if (ids.length > 100) throw new EngineError('invalid', 'at most 100 externalIds per call');
  const token = graphToken(ch);
  const out: Record<string, PostMetrics> = {};
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const each = async (fn: (id: string) => Promise<PostMetrics | undefined>) => {
    await Promise.all(ids.map(async (id) => {
      try {
        const m = await fn(id);
        if (m) out[id] = m;
      } catch {
        // Unreadable (deleted, no access): left out.
      }
    }));
  };
  switch (a.platform) {
    case 'x': {
      const client = xClient(env, token);
      for (let i = 0; i < ids.length; i += 100) {
        const r = await client.v2.tweets(ids.slice(i, i + 100), { 'tweet.fields': ['public_metrics'] }).catch(() => null);
        // Only the ids asked for come back as keys (never one the platform made up).
        for (const t of Array.isArray(r?.data) ? r.data : []) if (isObj(t) && ids.includes(t.id)) out[t.id] = { likes: n(t.public_metrics?.like_count), comments: n(t.public_metrics?.reply_count) };
      }
      return out;
    }
    case 'bluesky': {
      for (let i = 0; i < ids.length; i += 25) {
        const q = ids.slice(i, i + 25).map((u) => `uris=${encodeURIComponent(u)}`).join('&');
        const r = await get(`${BSKY_APPVIEW}/app.bsky.feed.getPosts?${q}`).then(ok).catch(() => null);
        for (const p of Array.isArray(r?.posts) ? r.posts : []) if (isObj(p) && ids.includes(p.uri)) out[p.uri] = { likes: n(p.likeCount), comments: n(p.replyCount) };
      }
      return out;
    }
    case 'mastodon': {
      const base = instanceOf(ch);
      await each(async (id) => {
        const s = ok(await get(`${base}/api/v1/statuses/${encodeURIComponent(id)}`, { authorization: `Bearer ${token}` }));
        return { likes: n(s.favourites_count), comments: n(s.replies_count) };
      });
      return out;
    }
    case 'facebook':
      await each(async (id) => {
        const r = ok(await get(`${GRAPH}/${encodeURIComponent(id)}?fields=reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)&access_token=${encodeURIComponent(token)}`));
        return { likes: n(r.reactions?.summary?.total_count), comments: n(r.comments?.summary?.total_count) };
      });
      return out;
    case 'instagram':
      await each(async (id) => {
        const r = ok(await get(`${GRAPH}/${encodeURIComponent(id)}?fields=like_count,comments_count&access_token=${encodeURIComponent(token)}`));
        return { likes: n(r.like_count), comments: n(r.comments_count) };
      });
      return out;
    case 'threads':
      // Threads has no counts on the post itself: its insights (threads_manage_insights) carry them.
      await each(async (id) => {
        const r = ok(await get(`${THREADS}/${encodeURIComponent(id)}/insights?metric=likes,replies&access_token=${encodeURIComponent(token)}`));
        const metric = (name: string) => {
          const m = list(r.data).find((d) => isObj(d) && d.name === name);
          return n(m?.total_value?.value ?? (Array.isArray(m?.values) ? m.values[0]?.value : undefined));
        };
        return { likes: metric('likes'), comments: metric('replies') };
      });
      return out;
    default:
      // LinkedIn's social counts need the restricted r_member_social scope.
      throw new EngineError('not_supported', `metrics are not supported for ${a.platform}`);
  }
}
