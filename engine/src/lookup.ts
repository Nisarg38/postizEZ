// Read-only lookups that Postiz's providers don't have: is a post live (by its
// id, or by its text since a time), and its likes and comments. One public API
// call per platform; nothing here can publish.
import { TwitterApi } from 'twitter-api-v2';
import { errText } from '../../src/platforms/publish';
import { EngineError, redact } from './errors';
import { accountOf } from './platforms';
import type { ChannelRef, PostMetrics, StatusResult } from './types';

const GRAPH = 'https://graph.facebook.com/v25.0';
const BSKY_APPVIEW = 'https://public.api.bsky.app/xrpc';
const LINKEDIN_VERSION = '202601';
/** How far back a search by text looks, at most. */
const MAX_SEARCH_MS = 7 * 24 * 3600_000;

class Missing extends Error {}

/** The list a lookup expects; anything else is an error, never an empty list. */
const list = <T = any>(v: unknown): T[] => {
  if (!Array.isArray(v)) throw new Error('the platform answered without the expected list');
  return v;
};

/** RFC 8288: does a Link header have a rel=next (quoted or not, among several rels)? */
export const hasNextLink = (link: string) =>
  link.split(/,(?=\s*<)/).some((part) => /;\s*rel\s*=\s*("[^"]*"|[^;,\s]+)/i.exec(part)?.[1].replace(/"/g, '').split(/\s+/).includes('next'));

/** The account's own server (PDS or entryway): it answers for new posts at once, the public AppView may lag. */
const bskyService = (ch: ChannelRef) => JSON.parse(accountOf(ch).customInstanceDetails!).service as string;

async function getJSON(url: string, headers: Record<string, string> = {}, meta?: { link?: string }) {
  const res = await fetch(url, { headers });
  if (meta) meta.link = res.headers.get('link') || '';
  if (res.status === 404 || res.status === 410) throw new Missing();
  // Not JSON (an HTML error page, a proxy): an error, never "missing".
  const body: any = await res.json().catch(() => {
    throw new Error(`HTTP ${res.status}: the platform did not answer with JSON`);
  });
  if (!res.ok || body?.error) {
    // Graph API: code 100 (no such object), 803 (alias unknown) mean the post is gone. Bluesky PDS: RecordNotFound.
    if (body?.error?.code === 100 || body?.error?.code === 803 || body?.error === 'RecordNotFound') throw new Missing();
    throw new Error(`HTTP ${res.status}: ${body?.error?.message || body?.message || body?.error || ''}`);
  }
  return body;
}

const xClient = (env: Env, token: string) => {
  const [accessToken, accessSecret] = token.split(':');
  if (!env.X_API_KEY || !env.X_API_SECRET) throw new EngineError('not_configured', 'x has no app keys in this engine');
  return new TwitterApi({ appKey: env.X_API_KEY, appSecret: env.X_API_SECRET, accessToken, accessSecret });
};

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

export async function checkStatus(env: Env, ch: ChannelRef, externalId?: string, text?: string, since?: number): Promise<StatusResult> {
  const a = accountOf(ch);
  const token = graphToken(ch);
  try {
    if (externalId) {
      const id = String(externalId);
      switch (a.platform) {
        case 'x': {
          const r = await xClient(env, token).v2.singleTweet(id).catch((err: any) => {
            if (err?.code === 404) throw new Missing();
            throw err;
          });
          if (!r?.data) return { status: 'missing' };
          return { status: 'live', url: `https://x.com/i/status/${id}` };
        }
        case 'mastodon': {
          const s = await getJSON(`${instanceOf(ch)}/api/v1/statuses/${encodeURIComponent(id)}`, { authorization: `Bearer ${token}` });
          return { status: 'live', url: s.url };
        }
        case 'bluesky': {
          const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([\w~.:-]+)$/.exec(id);
          if (!m || m[1] !== a.internalId) return { status: 'unknown', error: 'externalId is not a post of this account' };
          await getJSON(`${bskyService(ch)}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(m[1])}&collection=app.bsky.feed.post&rkey=${encodeURIComponent(m[2])}`);
          return { status: 'live', url: `https://bsky.app/profile/${a.internalId}/post/${m[2]}` };
        }
        case 'facebook': {
          const r = await getJSON(`${GRAPH}/${encodeURIComponent(id)}?fields=permalink_url&access_token=${encodeURIComponent(token)}`);
          return { status: 'live', url: r.permalink_url };
        }
        case 'instagram': {
          const r = await getJSON(`${GRAPH}/${encodeURIComponent(id)}?fields=permalink&access_token=${encodeURIComponent(token)}`);
          return { status: 'live', url: r.permalink };
        }
        case 'linkedin': {
          await getJSON(`https://api.linkedin.com/rest/posts/${encodeURIComponent(id)}`, {
            authorization: `Bearer ${token}`, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0',
          });
          return { status: 'live', url: `https://www.linkedin.com/feed/update/${id}` };
        }
      }
    }
    if (!text?.trim()) return { status: 'unknown', error: 'pass externalId, or text (and since) to look for the post' };
    const want = norm(text);
    const from = Math.max(Number(since) || 0, Date.now() - MAX_SEARCH_MS);
    if (!want) return { status: 'unknown', error: 'the text has nothing to match on besides links' };
    /**
     * Live only for exactly one match; several matches (e.g. posts that differ
     * only in a link) are unknown. Missing only when the page reached back past
     * `since`; otherwise the post may be further back: unknown.
     */
    const found = (items: { text: string; at: string | number; id: string; url?: string }[], full: boolean): StatusResult => {
      const recent = items.filter((i) => Date.parse(String(i.at)) >= from - 60_000);
      const hits = recent.filter((i) => norm(i.text) === want);
      if (hits.length > 1) return { status: 'unknown', error: `${hits.length} posts match this text; check by externalId` };
      // Only a scan that covers everything since `since` can say "the only one" or "none".
      const covered = !full || items.some((i) => Date.parse(String(i.at)) < from - 60_000);
      if (!covered) return { status: 'unknown', error: 'the platform returned only part of the posts since then; check by externalId' };
      return hits.length === 1 ? { status: 'live', externalId: hits[0].id, ...(hits[0].url ? { url: hits[0].url } : {}) } : { status: 'missing' };
    };
    switch (a.platform) {
      case 'mastodon': {
        const meta: { link?: string } = {};
        const statuses = list(await getJSON(`${instanceOf(ch)}/api/v1/accounts/${encodeURIComponent(a.internalId)}/statuses?limit=40&exclude_reblogs=true`, { authorization: `Bearer ${token}` }, meta));
        return found(statuses.map((s: any) => ({ text: s.content, at: s.created_at, id: s.id, url: s.url })), statuses.length >= 40 || hasNextLink(meta.link || ''));
      }
      case 'bluesky': {
        // The account's own repository, newest first: only its own posts, and no AppView lag.
        const r = await getJSON(`${bskyService(ch)}/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(a.internalId)}&collection=app.bsky.feed.post&limit=50`);
        return found(list(r.records).map((rec: any) => ({ text: rec.value?.text, at: rec.value?.createdAt, id: rec.uri, url: `https://bsky.app/profile/${a.internalId}/post/${String(rec.uri).split('/').pop()}` })), !!r.cursor);
      }
      case 'facebook': {
        const r = await getJSON(`${GRAPH}/${encodeURIComponent(a.internalId)}/posts?fields=message,created_time,permalink_url&since=${Math.floor(from / 1000) - 60}&limit=50&access_token=${encodeURIComponent(token)}`);
        return found(list(r.data).map((p: any) => ({ text: p.message, at: p.created_time, id: p.id, url: p.permalink_url })), !!r.paging?.next);
      }
      case 'instagram': {
        const r = await getJSON(`${GRAPH}/${encodeURIComponent(a.internalId)}/media?fields=caption,timestamp,permalink&limit=50&access_token=${encodeURIComponent(token)}`);
        return found(list(r.data).map((p: any) => ({ text: p.caption, at: p.timestamp, id: p.id, url: p.permalink })), !!r.paging?.next);
      }
      case 'x': {
        const r = await xClient(env, token).v2.userTimeline(a.internalId, { start_time: new Date(from - 60_000).toISOString(), max_results: 50, exclude: ['replies', 'retweets'], 'tweet.fields': ['created_at'] });
        return found(list(r.tweets).map((t: any) => ({ text: t.text, at: t.created_at, id: t.id, url: `https://x.com/i/status/${t.id}` })), !!r.meta?.next_token);
      }
      default:
        return { status: 'unknown', error: `${a.platform} posts can only be checked by externalId` };
    }
  } catch (err: any) {
    if (err instanceof Missing) return { status: 'missing' };
    if (err instanceof EngineError) throw err;
    return { status: 'unknown', error: redact(`${a.platform} lookup failed: ${errText(err)}`) };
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
        const r = await getJSON(`${BSKY_APPVIEW}/app.bsky.feed.getPosts?${q}`).catch(() => null);
        for (const p of r?.posts || []) out[p.uri] = { likes: n(p.likeCount), comments: n(p.replyCount) };
      }
      return out;
    }
    case 'mastodon': {
      const base = instanceOf(ch);
      await each(async (id) => {
        const s = await getJSON(`${base}/api/v1/statuses/${encodeURIComponent(id)}`, { authorization: `Bearer ${token}` });
        return { likes: n(s.favourites_count), comments: n(s.replies_count) };
      });
      return out;
    }
    case 'facebook':
      await each(async (id) => {
        const r = await getJSON(`${GRAPH}/${encodeURIComponent(id)}?fields=reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)&access_token=${encodeURIComponent(token)}`);
        return { likes: n(r.reactions?.summary?.total_count), comments: n(r.comments?.summary?.total_count) };
      });
      return out;
    case 'instagram':
      await each(async (id) => {
        const r = await getJSON(`${GRAPH}/${encodeURIComponent(id)}?fields=like_count,comments_count&access_token=${encodeURIComponent(token)}`);
        return { likes: n(r.like_count), comments: n(r.comments_count) };
      });
      return out;
    default:
      // LinkedIn's social counts need the restricted r_member_social scope.
      throw new EngineError('not_supported', `metrics are not supported for ${a.platform}`);
  }
}
