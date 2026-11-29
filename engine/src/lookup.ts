// Read-only lookups that Postiz's providers don't have: is a post live (by its
// id, or by its text since a time), and its likes and comments. Nothing here
// can publish, and every lookup is a small, bounded number of requests.
//
// `missing` tells the caller the post is NOT live, and the caller may then post
// again. So `missing` comes only from a single-post endpoint's documented
// not-found answer, which only X has (its tweet ids are global; Mastodon, Meta,
// LinkedIn and Bluesky not-found answers also cover posts that may exist or may
// have been written elsewhere). A search by text can find a post (`live`), but
// never proves one absent: what a platform shows is not always the text that
// was sent (mentions, links, styling), so no match is `unknown`. Everything else
// (errors, redirects, malformed or partial answers, ambiguous not-found errors)
// is `unknown` too, with a fixed diagnostic (platform and HTTP status), never
// the platform's own text.
import { getPdsEndpoint, isValidDidDoc } from '@atproto/common-web';
import { TwitterApi } from 'twitter-api-v2';
import { isFacebookReel } from '../../src/platforms/meta-extras';
import { provider, withDefaults } from '../../src/platforms';
import { detailsOf } from '../../src/platforms/publish';
import { scoped } from './appkeys';
import { EngineError } from './errors';
import { accountOf, publicHost } from './platforms';
import type { ChannelRef, EnginePost, PostMetrics, StatusResult } from './types';

const GRAPH = 'https://graph.facebook.com/v25.0';
const X_API = 'https://api.x.com/2';
const BSKY_APPVIEW = 'https://public.api.bsky.app/xrpc';
const PLC_DIRECTORY = 'https://plc.directory';
const LINKEDIN_VERSION = '202601';
/** How far back a search by text looks, at most. */
const MAX_SEARCH_MS = 7 * 24 * 3600_000;
/** Clock slack between the caller, the engine and the platform. */
const SLACK_MS = 60_000;
/** Bluesky: slack for the PDS clock, which sets a post's record key. */
const BSKY_KEY_SLACK_MS = 60 * 60_000;
/** Bluesky: a PDS whose clock (its Date header) is further off than this cannot prove coverage. */
const BSKY_MAX_SKEW_MS = 10 * 60_000;
/** Bluesky text search reads at most this many pages of the repository. */
const BSKY_PAGES = 3;
const MAX_HOPS = 3;

/** The lookup cannot tell. Carries only the HTTP status, so nothing the platform said reaches the caller. */
class Unknown extends Error {
  constructor(public readonly status?: number) {
    super('unknown');
  }
}

type Answer = { status: number; body: any; json: boolean; hops: number; headers: Headers };

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
/** An ISO 8601 date-time with a zone (Graph writes +0000) that is a real calendar time, not anything Date.parse accepts. */
const isTime = (v: unknown) => {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):?(\d{2}))$/.exec(v) : null;
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number);
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const zone = m[8] === 'Z' || (Number(m[9]) <= 14 && Number(m[10]) < 60);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= days && h < 24 && mi < 60 && se < 60 && zone && Number.isFinite(Date.parse(v as string));
};
const JSON_TYPE = /^application\/(?:[a-z0-9!#$&^_.-]+\+)?json[ \t]*(?:;|$)/i;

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
    const json = JSON_TYPE.test(res.headers.get('content-type') || '');
    const raw = await res.text().catch(() => {
      throw new Unknown(res.status);
    });
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      body = undefined;
    }
    return { status: res.status, body, json, hops, headers: res.headers };
  }
}

/** A 200 with a JSON object that is not an error envelope, or unknown. */
const ok = (a: Answer): Record<string, any> => {
  if (a.status !== 200 || !isObj(a.body) || 'error' in a.body || 'errors' in a.body) throw new Unknown(a.status);
  return a.body;
};
/**
 * An answer that may help prove absence: a 200, declared JSON, straight from
 * the endpoint asked (no redirect). Returns the parsed body (any JSON value).
 */
const proof = (a: Answer): any => {
  if (a.status !== 200 || !a.json || a.hops !== 0) throw new Unknown(a.status);
  if (isObj(a.body) && ('error' in a.body || 'errors' in a.body)) throw new Unknown(a.status);
  return a.body;
};
/** A list that must be there; anything else is unknown, never an empty list. */
const list = (v: unknown, status = 200): any[] => {
  if (!Array.isArray(v)) throw new Unknown(status);
  return v;
};
/** A documented not-found answer is trusted only as declared JSON, straight from the endpoint asked. */
const notFound = (a: Answer, status: number) => a.status === status && a.json && a.hops === 0 && isObj(a.body);

/**
 * RFC 8288 Link header, parsed structurally: each link's relation types,
 * lowercased. A header that does not parse is unknown (never "no next page").
 */
export function linkRels(header: string): string[][] {
  const s = header;
  const out: string[][] = [];
  let i = 0;
  const ws = () => {
    while (i < s.length && /[ \t]/.test(s[i])) i++;
  };
  const bad = () => new Unknown(200);
  ws();
  if (i === s.length) return out;
  for (;;) {
    ws();
    if (s[i] !== '<') throw bad();
    const end = s.indexOf('>', i);
    if (end < 0) throw bad();
    i = end + 1;
    const rels: string[] = [];
    for (;;) {
      ws();
      if (s[i] !== ';') break;
      i++;
      ws();
      const name = /^[!#$%&'*+.^_`|~\w-]+/.exec(s.slice(i))?.[0];
      if (!name) throw bad();
      i += name.length;
      ws();
      let value = '';
      if (s[i] === '=') {
        i++;
        ws();
        if (s[i] === '"') {
          i++;
          for (; i < s.length && s[i] !== '"'; i++) {
            if (s[i] === '\\') i++;
            if (i < s.length) value += s[i];
          }
          if (s[i] !== '"') throw bad();
          i++;
        } else {
          const tok = /^[!#$%&'*+.^_`|~\w\/:-]+/.exec(s.slice(i))?.[0];
          if (!tok) throw bad();
          value = tok;
          i += tok.length;
        }
      }
      if (name.toLowerCase() === 'rel') {
        const these = value.toLowerCase().split(/[ \t]+/).filter(Boolean);
        // rel needs a value: registered relation names, or URIs (RFC 8288 §2.1). Anything else does not parse.
        if (!these.length || these.some((t) => !/^[a-z][a-z0-9.-]*$/.test(t) && !/^[a-z][a-z0-9+.-]*:[^\s,"]+$/.test(t))) throw bad();
        rels.push(...these);
      }
    }
    out.push(rels);
    ws();
    if (i === s.length) return out;
    if (s[i] !== ',') throw bad();
    i++;
  }
}

/** Does a Link header have rel=next? Throws Unknown when it does not parse. */
export const hasNextLink = (header: string) => linkRels(header).some((rels) => rels.includes('next'));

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

const B32 = '234567abcdefghijklmnopqrstuvwxyz';
/** The smallest record key (TID) a record written at `ms` can have. TIDs sort as text in time order. */
export function tidFloor(ms: number): string {
  let n = BigInt(Math.max(0, Math.floor(ms))) * 1000n << 10n;
  let out = '';
  for (let i = 0; i < 13; i++) {
    out = B32[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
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
async function xGet(env: Env, token: string, path: string, query: Record<string, string> = {}): Promise<Answer> {
  const url = new URL(`${X_API}/${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return get(url.href, { authorization: await xAuth(env, token, url) }, false);
}

/** Plain text, for comparing what was posted with what the platform shows (HTML for Mastodon, links shortened by X). */
const norm = (s: string) =>
  String(s || '')
    .replace(/<br\s*\/?>|<\/p>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const instanceOf = (ch: ChannelRef) => JSON.parse(accountOf(ch).customInstanceDetails!).instanceUrl as string;

/** Instagram channels hold Postiz's "<page token>___<user token>"; Graph calls take the page token. */
const graphToken = (ch: ChannelRef) => (ch.platform === 'instagram' ? ch.tokens.accessToken.split('___')[0] : ch.tokens.accessToken);

type Item = { text: string; id: string; url?: string; inWindow: boolean };

/**
 * Is this kind of post in the list the engine searches, so that a match there
 * is this post (and not, say, a feed post with a Story's caption)? Facebook
 * Page posts (/posts holds no stories, and Reels and videos are not known to be
 * in it), Instagram feed posts and Reels (/media holds no stories), X posts
 * that are not articles. Without `post` the kind is unknown: X, Facebook and
 * Instagram then answer `unknown` by text.
 */
const safePath = (u: string) => {
  try {
    return new URL(u).pathname;
  } catch {
    return '';
  }
};

/** The text as Postiz renders it for this platform before sending (HTML to plain or styled text). */
function rendered(platform: string, text: string, post?: EnginePost): string {
  try {
    const settings = withDefaults(platform, isObj(post?.settings) ? post!.settings : {}) || {};
    return detailsOf({ id: 'lookup', text, media: [], settings } as any, provider(platform))[0].message;
  } catch {
    return text;
  }
}

/** Looser form, for "near" matches: compatibility forms (Unicode bold and the like), case and anything but letters and digits removed. */
const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** A file's kind, by declared type and URL together; null when they disagree or neither says. */
function mediaKind(m: any): 'image' | 'video' | null {
  if (!m || typeof m.url !== 'string') return null;
  const video = /\.(mp4|mov|m4v|webm|avi|mkv)/i.test(m.url);
  const image = /\.(jpe?g|png|gif|webp)$/i.test(safePath(m.url)) && !video;
  if (m.type === 'image' && image) return 'image';
  if (m.type === 'video' && video) return 'video';
  return null;
}

/** The media a candidate must carry to be this post (checked per platform against what the list reports). */
const mediaOf = (post?: EnginePost) => (Array.isArray(post?.media) ? post!.media : []);

function listCovers(platform: string, post: EnginePost | undefined): boolean {
  if (platform === 'mastodon' || platform === 'bluesky') return true;
  if (!post || typeof post !== 'object') return false;
  const settings = withDefaults(platform, isObj(post.settings) ? post.settings : {}) || {};
  const media = Array.isArray(post.media) ? post.media : [];
  if (platform === 'x') return settings.post_type !== 'article';
  if (platform === 'instagram') return settings.post_type !== 'story' && media.length > 0 && media.every((m) => mediaKind(m) !== null) && (media.length > 1 || mediaKind(media[0]) !== null);
  if (platform === 'facebook') {
    // Postiz picks /videos when ".mp4" appears anywhere in the first file's URL, whatever its declared type:
    // every file must be an image by declared type and by its path, with no video extension anywhere in the URL.
    const image = (m: any) => !!m && m.type === 'image' && typeof m.url === 'string' && /\.(jpe?g|png|gif|webp)$/i.test(safePath(m.url)) && !/\.(mp4|mov|m4v|webm|avi|mkv)/i.test(m.url);
    return settings.post_type !== 'story' && !settings.url && !isFacebookReel('facebook', { media: media as any, settings }) && media.every(image);
  }
  return false;
}

export async function checkStatus(env: Env, ch: ChannelRef, externalId?: string, text?: string, since?: number, post?: EnginePost): Promise<StatusResult> {
  const a = accountOf(ch);
  const token = graphToken(ch);
  const live = (url?: unknown, id?: string): StatusResult => ({ status: 'live', ...(id ? { externalId: id } : {}), ...(isStr(url) ? { url } : {}) });
  try {
    if (externalId !== undefined && externalId !== null && externalId !== '') {
      const id = String(externalId);
      switch (a.platform) {
        case 'x': {
          if (!/^\d{1,25}$/.test(id)) return { status: 'unknown', error: 'externalId is not an X post id' };
          const r = await xGet(env, token, `tweets/${id}`);
          if (r.status === 200 && isObj(r.body) && isObj(r.body.data)) {
            if (r.body.data.id !== id) throw new Unknown(200);
            return live(`https://x.com/i/status/${id}`);
          }
          // Documented: 200, no data, and exactly one resource-not-found error for this tweet id.
          // Other errors (not authorized, suspended) do not prove the post is gone.
          if (r.status !== 200 || !r.json || r.hops !== 0 || !isObj(r.body)) throw new Unknown(r.status);
          const errs = list(r.body.errors);
          const gone = errs.length === 1 && isObj(errs[0]) && errs[0].type === 'https://api.twitter.com/2/problems/resource-not-found' && errs[0].resource_type === 'tweet' && errs[0].resource_id === id;
          if (gone && !('data' in r.body)) return { status: 'missing' };
          throw new Unknown(200);
        }
        case 'mastodon': {
          // Mastodon answers the same 404 for a deleted status and for one the token may not see (another
          // account's private status), and a status id does not say whose it is: by id, live or unknown.
          const r = await get(`${instanceOf(ch)}/api/v1/statuses/${encodeURIComponent(id)}`, { authorization: `Bearer ${token}` });
          const s = ok(r);
          if (s.id !== id) throw new Unknown(r.status);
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
          if (rec.uri !== id || !isObj(rec.value)) throw new Unknown(r.status);
          return live(`https://bsky.app/profile/${a.internalId}/post/${m[2]}`);
        }
        // Meta and LinkedIn: their not-found errors also cover posts the token cannot read
        // (Graph code 100 "does not exist, cannot be loaded due to missing permissions"), so by id
        // they answer live or unknown, never missing.
        case 'facebook': {
          // Live means published: a Page post must say is_published; a video or Reel (a bare id, assigned at
          // upload) must be published with its publishing phase complete, as the publish flow requires.
          const video = !id.includes('_');
          const r = ok(await get(`${GRAPH}/${encodeURIComponent(id)}?fields=${video ? 'permalink_url,id,published,status' : 'permalink_url,id,is_published'}&access_token=${encodeURIComponent(token)}`));
          if (r.id !== id || r.error) throw new Unknown(200);
          const phases = [r.status?.uploading_phase, r.status?.processing_phase, r.status?.publishing_phase];
          const failed = r.status?.video_status === 'error' || phases.some((ph: any) => ph?.status === 'error');
          const published = video ? r.published === true && r.status?.publishing_phase?.status === 'complete' && !failed : r.is_published === true;
          if (!published) return { status: 'unknown', error: 'facebook has this post, but it is not published (a draft, or still processing)' };
          return live(r.permalink_url);
        }
        case 'instagram': {
          const r = ok(await get(`${GRAPH}/${encodeURIComponent(id)}?fields=permalink,id&access_token=${encodeURIComponent(token)}`));
          if (r.id !== id || r.error) throw new Unknown(200);
          return live(r.permalink);
        }
        case 'linkedin': {
          const r = ok(await get(`https://api.linkedin.com/rest/posts/${encodeURIComponent(id)}`, {
            authorization: `Bearer ${token}`, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0',
          }));
          if (r.id !== id) throw new Unknown(200);
          return live(`https://www.linkedin.com/feed/update/${id}`);
        }
      }
    }
    if ((text === undefined || text === null) && post && typeof post === 'object' && typeof post.text === 'string') text = post.text;
    if (typeof text !== 'string' || !text.trim()) return { status: 'unknown', error: 'pass externalId, or text (and since) to look for the post' };
    const coverable = listCovers(a.platform, post);
    // What was sent is Postiz's rendering of the text (e.g. <strong> as Unicode bold); match on both.
    const wants = [...new Set([norm(text), norm(rendered(a.platform, text, post))].filter(Boolean))];
    const loose = [...new Set(wants.map(fold).filter(Boolean))];
    const now = Date.now();
    const sinceMs = Number(since);
    // The window: since (no later than now, no earlier than the engine searches), less clock slack.
    const from = Math.min(Math.max(Number.isFinite(sinceMs) ? sinceMs : 0, now - MAX_SEARCH_MS), now) - SLACK_MS;
    if (!wants.length || !loose.length) return { status: 'unknown', error: 'the text has nothing to match on besides links' };
    const at = (t: string) => Date.parse(t) >= from;
    /**
     * Live only for exactly one exact match and no other near match, in a list
     * that covers everything since `since` and is where this kind of post
     * appears. A near match (case, Unicode styling, punctuation, either text
     * containing the other) makes it unknown. No match is unknown too: a text
     * search never proves a post absent.
     */
    const decide = (items: Item[], covered: boolean): StatusResult => {
      if (!coverable) return { status: 'unknown', error: `pass post: this kind of ${a.platform} post may not be in the list the engine searches; or check by externalId` };
      const inWindow = items.filter((i) => i.inWindow);
      const exact = inWindow.filter((i) => wants.includes(norm(i.text)));
      const near = inWindow.filter((i) => {
        const f = fold(norm(i.text));
        return !!f && loose.some((w) => f === w || f.includes(w) || w.includes(f));
      });
      if (near.length > 1) return { status: 'unknown', error: `${near.length} posts match or nearly match this text; check by externalId` };
      if (!covered) return { status: 'unknown', error: 'the platform returned only part of the posts since then; check by externalId' };
      if (exact.length === 1 && near.length === 1) return live(exact[0].url, exact[0].id);
      if (near.length) return { status: 'unknown', error: 'a post nearly matches this text; check by externalId' };
      return { status: 'unknown', error: 'no post since then matches this text, but a search by text cannot prove a post is absent; check by externalId' };
    };
    /** Newest first, as the API orders them: covered when there is no next page, or the last post is older than the window. */
    const byTime = (raw: { text: string; at: string; id: string; url?: string }[], more: boolean): StatusResult => {
      for (let i = 1; i < raw.length; i++) if (Date.parse(raw[i].at) > Date.parse(raw[i - 1].at)) throw new Unknown(200);
      const items = raw.map((r) => ({ text: r.text, id: r.id, url: r.url, inWindow: at(r.at) }));
      return decide(items, !more || (items.length > 0 && !items[items.length - 1].inWindow));
    };
    const field = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : null);
    /** Graph paging: absent, or an object whose `next`, if any, is a URL string. */
    const paging = (p: unknown) => p === undefined || (isObj(p) && (p.next === undefined || isStr(p.next)));

    switch (a.platform) {
      case 'mastodon': {
        const r = await get(`${instanceOf(ch)}/api/v1/accounts/${encodeURIComponent(a.internalId)}/statuses?limit=40&exclude_reblogs=true`, { authorization: `Bearer ${token}` }, false);
        const statuses = list(proof(r));
        if (statuses.some((s) => !isObj(s) || !isStr(s.id) || !isTime(s.created_at) || typeof s.content !== 'string')) throw new Unknown(200);
        const more = statuses.length >= 40 || hasNextLink(r.headers.get('link') || '');
        return byTime(statuses.map((s) => ({ text: s.content, at: s.created_at, id: s.id, url: isStr(s.url) ? s.url : undefined })), more);
      }
      case 'bluesky': {
        // The account's own repository: only its own posts, and no AppView lag. It is ordered by
        // record key, newest first. Postiz creates posts without a key, so the PDS gives each a TID
        // of its clock at write time: no other match can follow once a page reaches a key older than
        // the window (with an hour of slack, and the PDS clock checked against the engine's).
        const did = a.internalId;
        const pds = await pdsOf(did);
        const floor = tidFloor(from - BSKY_KEY_SLACK_MS);
        const items: Item[] = [];
        let cursor: string | undefined;
        let prev: string | undefined;
        for (let page = 0; page < BSKY_PAGES; page++) {
          const answer = await get(`${pds}/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(did)}&collection=app.bsky.feed.post&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, {}, false);
          const r = proof(answer);
          // The PDS clock sets the keys: it must be close to the engine's (its Date header) for keys to bound the window.
          const pdsNow = Date.parse(answer.headers.get('date') || '');
          if (!Number.isFinite(pdsNow) || Math.abs(pdsNow - Date.now()) > BSKY_MAX_SKEW_MS) throw new Unknown(200);
          if (!isObj(r) || (r.cursor !== undefined && !isStr(r.cursor)) || (r.cursor && r.cursor === cursor)) throw new Unknown(200);
          for (const rec of list(r.records)) {
            const rkey = isObj(rec) && typeof rec.uri === 'string' && rec.uri.startsWith(`at://${did}/app.bsky.feed.post/`) ? rec.uri.slice(`at://${did}/app.bsky.feed.post/`.length) : '';
            if (!/^[\w~.:-]{1,512}$/.test(rkey) || !isObj(rec.value) || typeof rec.value.text !== 'string' || !isTime(rec.value.createdAt)) throw new Unknown(200);
            if (prev !== undefined && !(rkey < prev)) throw new Unknown(200); // not in the documented order
            prev = rkey;
            // In the window by createdAt, which the engine set when it published (keys only bound the scan).
            items.push({ text: rec.value.text, id: rec.uri, url: `https://bsky.app/profile/${did}/post/${rkey}`, inWindow: at(rec.value.createdAt) });
          }
          // The whole repository, or past the window by key: no other match can follow.
          if (!r.cursor || (prev !== undefined && prev < floor)) return decide(items, true);
          cursor = r.cursor;
        }
        return decide(items, false);
      }
      case 'facebook': {
        const r = proof(await get(`${GRAPH}/${encodeURIComponent(a.internalId)}/posts?fields=id,message,created_time,permalink_url,attachments{media_type}&since=${Math.floor(from / 1000)}&limit=50&access_token=${encodeURIComponent(token)}`, {}, false));
        if (!isObj(r) || !paging(r.paging)) throw new Unknown(200);
        const data = list(r.data);
        if (data.some((p) => !isObj(p) || !isStr(p.id) || !isTime(p.created_time) || field(p.message) === null || (p.attachments !== undefined && !(isObj(p.attachments) && Array.isArray(p.attachments.data))))) throw new Unknown(200);
        // A candidate must look like the post asked about: photos for a photo post, no photos for a text post.
        // A candidate must carry what the post did: nothing for a text post, one photo, or one album for several.
        const n = mediaOf(post).length;
        const want = n === 0 ? null : n === 1 ? 'photo' : 'album';
        const fits = (p: any) => {
          const att = p.attachments === undefined ? [] : p.attachments.data;
          return want === null ? att.length === 0 : att.length === 1 && isObj(att[0]) && att[0].media_type === want;
        };
        return byTime(data.map((p) => ({ text: fits(p) ? field(p.message)! : '', at: p.created_time, id: p.id, url: isStr(p.permalink_url) ? p.permalink_url : undefined })), !!r.paging?.next);
      }
      case 'instagram': {
        const r = proof(await get(`${GRAPH}/${encodeURIComponent(a.internalId)}/media?fields=id,caption,timestamp,permalink,media_type&limit=50&access_token=${encodeURIComponent(token)}`, {}, false));
        if (!isObj(r) || !paging(r.paging)) throw new Unknown(200);
        const data = list(r.data);
        if (data.some((p) => !isObj(p) || !isStr(p.id) || !isTime(p.timestamp) || field(p.caption) === null)) throw new Unknown(200);
        // A candidate must be the same kind of media: a carousel for several files, else an image or a video.
        const files = mediaOf(post);
        const want = files.length > 1 ? 'CAROUSEL_ALBUM' : mediaKind(files[0]) === 'video' ? 'VIDEO' : 'IMAGE';
        return byTime(data.map((p) => ({ text: p.media_type === want ? field(p.caption)! : '', at: p.timestamp, id: p.id, url: isStr(p.permalink) ? p.permalink : undefined })), !!r.paging?.next);
      }
      case 'x': {
        // X's raw answer (not twitter-api-v2's paginator, which turns a missing `data` into an empty list).
        const r = proof(await xGet(env, token, `users/${encodeURIComponent(a.internalId)}/tweets`, {
          start_time: new Date(from).toISOString(), max_results: '50', exclude: 'replies,retweets', 'tweet.fields': 'created_at,attachments',
        }));
        if (!isObj(r) || !isObj(r.meta) || r.errors !== undefined || !Number.isInteger(r.meta.result_count)) throw new Unknown(200);
        if (r.meta.next_token !== undefined && !isStr(r.meta.next_token)) throw new Unknown(200);
        // No `data` is an empty window only when X says so: result_count 0 and no next page.
        if (r.data === undefined && (r.meta.result_count !== 0 || r.meta.next_token)) throw new Unknown(200);
        const tweets = r.data === undefined ? [] : list(r.data);
        if (tweets.length !== r.meta.result_count || tweets.some((t) => !isObj(t) || !isStr(t.id) || typeof t.text !== 'string' || !isTime(t.created_at))) throw new Unknown(200);
        // start_time keeps X to the window, so it is covered only without a next page.
        // A candidate must carry as many media files as the post, and no poll.
        const files = mediaOf(post).length;
        const fits = (t: any) => {
          const at = t.attachments;
          if (at !== undefined && !isObj(at)) return false;
          const keys = at?.media_keys === undefined ? [] : at.media_keys;
          return Array.isArray(keys) && keys.length === files && at?.poll_ids === undefined;
        };
        return decide(tweets.map((t) => ({ text: fits(t) ? t.text : '', id: t.id, url: `https://x.com/i/status/${t.id}`, inWindow: true })), !r.meta.next_token);
      }
      default:
        return { status: 'unknown', error: `${a.platform} posts can only be checked by externalId` };
    }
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
        for (const t of r?.data || []) out[t.id] = { likes: n(t.public_metrics?.like_count), comments: n(t.public_metrics?.reply_count) };
      }
      return out;
    }
    case 'bluesky': {
      for (let i = 0; i < ids.length; i += 25) {
        const q = ids.slice(i, i + 25).map((u) => `uris=${encodeURIComponent(u)}`).join('&');
        const r = await get(`${BSKY_APPVIEW}/app.bsky.feed.getPosts?${q}`).then(ok).catch(() => null);
        for (const p of Array.isArray(r?.posts) ? r.posts : []) if (isObj(p) && isStr(p.uri)) out[p.uri] = { likes: n(p.likeCount), comments: n(p.replyCount) };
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
    default:
      // LinkedIn's social counts need the restricted r_member_social scope.
      throw new EngineError('not_supported', `metrics are not supported for ${a.platform}`);
  }
}
