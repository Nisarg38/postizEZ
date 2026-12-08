// The engine's platforms: the self-host edition's Postiz providers plus
// Bluesky, Mastodon (any server), LinkedIn and Threads, all vendored unmodified
// (LinkedIn's scope list is narrowed below by a subclass, not by an edit).
import { AsyncLocalStorage } from 'node:async_hooks';
import { BlueskyProvider } from '@gitroom/nestjs-libraries/integrations/social/bluesky.provider';
import { MastodonCustomProvider } from '@gitroom/nestjs-libraries/integrations/social/mastodon.custom.provider';
import { LinkedinProvider } from '@gitroom/nestjs-libraries/integrations/social/linkedin.provider';
import { ThreadsProvider } from '@gitroom/nestjs-libraries/integrations/social/threads.provider';
import { configured, provider, registerAppKeys, registerProviders, type SocialProvider } from '../../src/platforms';
import type { PublishAccount } from '../../src/platforms/publish';
import { EngineError, remember, taint } from './errors';
import { wordsOf, type Signal } from './reasons';
import type { ChannelRef, Platform } from './types';

/**
 * LinkedIn, asking only for the scopes a new LinkedIn app is given: sign-in (OpenID Connect) and
 * "Share on LinkedIn". LinkedIn refuses the whole sign-in ("Bummer, something went wrong") if any
 * requested scope is missing from the app, and the other four come only with the Advertising API
 * product, which LinkedIn must approve. Without them: no LinkedIn username on the channel (/v2/me
 * needs r_basicprofile), and LinkedIn usually sends no refresh token, so a channel must be
 * reconnected when its token expires (about 60 days).
 *
 * TODO(linkedin-advertising-api): once LinkedIn approves the app's Advertising API request,
 * uncomment the four scopes below (or delete this class and register LinkedinProvider again),
 * run the tests, deploy, and reconnect LinkedIn channels so their tokens carry the new scopes.
 * postizEZ-cloud's preflight warns on every deploy while this marker is here.
 */
class LinkedinBasicProvider extends LinkedinProvider {
  override scopes = [
    'openid',
    'profile',
    'w_member_social',
    // 'r_basicprofile',
    // 'rw_organization_admin',
    // 'w_organization_social',
    // 'r_organization_social',
  ];
}

registerProviders({
  bluesky: () => new BlueskyProvider() as unknown as SocialProvider,
  mastodon: () => new MastodonCustomProvider() as unknown as SocialProvider,
  linkedin: () => new LinkedinBasicProvider() as unknown as SocialProvider,
  threads: () => new ThreadsProvider() as unknown as SocialProvider,
});
// Threads has its own app id and secret (Meta's "Threads" use case), not the Facebook app's.
registerAppKeys({ linkedin: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'], threads: ['THREADS_APP_ID', 'THREADS_APP_SECRET'] });

// Workers cannot reach private networks, so Postiz's DNS-pinning SSRF guard
// (Node-only) is off; the engine checks user-supplied server addresses itself
// (publicHost below).
process.env.DISABLE_SSRF_PROTECTION = 'true';

export const ENGINE_PLATFORMS: Platform[] = ['bluesky', 'mastodon', 'x', 'linkedin', 'facebook', 'instagram', 'threads'];

export function platformOf(value: unknown): Platform {
  if (typeof value !== 'string' || !(ENGINE_PLATFORMS as string[]).includes(value)) {
    // The rejected value is not repeated: it could be anything the caller put there by mistake.
    throw new EngineError('invalid', `unknown platform (have: ${ENGINE_PLATFORMS.join(', ')})`);
  }
  return value as Platform;
}

/** The provider for a platform, once its app keys are set (in the engine, or for this call: `app`). */
export function providerFor(platform: Platform, env: Record<string, unknown>, app?: Readonly<Record<string, string>>) {
  if (!app && !configured(platform, env)) throw new EngineError('not_configured', `${platform} has no app keys in this engine`);
  const p = provider(platform);
  if (platform === 'x') bearerAware(p);
  return p;
}

/**
 * Postiz signs its tweet requests itself (signOAuth1) from the stored token's two halves. For an OAuth 2.0
 * channel ("oauth2:<token>", see xoauth.ts) the same call hands back the bearer header instead.
 */
const bearer = new WeakSet<object>();
function bearerAware(p: any) {
  const proto = Object.getPrototypeOf(p);
  if (bearer.has(proto) || typeof proto?.signOAuth1 !== 'function') return;
  bearer.add(proto);
  const sign = proto.signOAuth1;
  proto.signOAuth1 = function (method: string, url: string, accessToken: string, accessSecret: string) {
    return accessToken === 'oauth2' ? `Bearer ${accessSecret}` : sign.call(this, method, url, accessToken, accessSecret);
  };
}

/**
 * A host name anyone on the internet can reach: no IP literals, ports,
 * credentials or single-label names. Workers can't reach private networks
 * anyway; this keeps typos and internal names out early.
 */
export function publicHost(input: string): string | null {
  const raw = String(input || '').trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/+$/, '');
  if (!raw || raw.length > 253 || /[^a-z0-9.-]/.test(raw)) return null;
  const labels = raw.split('.');
  if (labels.length < 2 || labels.some((l) => !l || l.length > 63 || l.startsWith('-') || l.endsWith('-'))) return null;
  if (/^\d+$/.test(labels[labels.length - 1])) return null; // IPv4 literal
  if (['localhost', 'local', 'internal', 'lan', 'home', 'corp', 'localdomain', 'test', 'invalid', 'example'].includes(labels[labels.length - 1])) return null;
  return raw;
}

/** The provider's view of a channel: Postiz's internal id plus its per-channel extras. */
export function accountOf(ch: ChannelRef): PublishAccount {
  if (!ch || typeof ch !== 'object' || !ch.tokens || typeof ch.tokens.accessToken !== 'string' || typeof ch.externalId !== 'string' || !ch.externalId) {
    throw new EngineError('invalid', 'channel needs platform, externalId and tokens.accessToken');
  }
  const platform = platformOf(ch.platform);
  const extra = ch.tokens.extra || {};
  let internalId = ch.externalId;
  let customInstanceDetails: string | undefined;
  if (platform === 'mastodon') {
    const host = publicHost(extra.instance || '');
    if (!host) throw new EngineError('invalid', 'a Mastodon channel needs tokens.extra.instance (its server, e.g. https://mastodon.social)');
    const at = internalId.lastIndexOf('@');
    if (at > 0) internalId = internalId.slice(0, at);
    customInstanceDetails = JSON.stringify({ instanceUrl: `https://${host}` });
  }
  // Threads: Postiz puts the account id into its request paths; only a numeric id can't change them.
  if (platform === 'threads' && !/^\d{1,32}$/.test(ch.externalId)) throw new EngineError('invalid', 'a Threads channel needs its numeric Threads user id as externalId');
  if (platform === 'bluesky') {
    const service = blueskyService(extra.service);
    if (!service || !extra.identifier || !extra.appPassword) {
      throw new EngineError('invalid', 'a Bluesky channel needs tokens.extra.service, identifier and appPassword');
    }
    // Postiz signs in with these on every post (see upstream/shims/auth-service.ts).
    customInstanceDetails = JSON.stringify({ service, identifier: extra.identifier, password: extra.appPassword });
  }
  return {
    id: `${platform}:${ch.externalId}`,
    platform,
    internalId,
    name: platform,
    token: ch.tokens.accessToken,
    refreshToken: ch.tokens.refreshToken,
    customInstanceDetails,
  };
}

export function blueskyService(value?: string): string | null {
  if (!value) return 'https://bsky.social';
  const host = publicHost(value);
  return host ? `https://${host}` : null;
}

// ── What a call sent ─────────────────────────────────────────────────────────
// Each engine call runs inside `tracked`. Every request it makes through fetch
// is counted, so an error can be told apart: "nothing that could publish was
// sent" (safe to report failed or retry) from "a publishing write went
// through, or may have" (unclear).
//
// A write is "publishing" unless it is clearly a login, a token exchange or a
// media upload (invisible until a later create): unknown writes count as
// publishing, which errs towards `unclear`. Requests through node:https
// (twitter-api-v2, used by Postiz for X media uploads) are not seen; X's
// creates go through fetch and are.

/** `limited`: publishing writes refused for rate limiting (seen here even when a client library wraps the error). */
/** `refusedWrites`: publishing writes the platform answered with another 4xx. */
/** `signal`: the last refusal the call saw (HTTP status, and the provider's structured error code), for reason codes. */
export type Sent = { requests: number; publishWrites: number; okPublishWrites: number; doubtfulWrites: number; refusedWrites: number; limited: number; retryAfterMs?: number; signal?: Signal };
const sent = new AsyncLocalStorage<Sent>();

export const newSent = (): Sent => ({ requests: 0, publishWrites: 0, okPublishWrites: 0, doubtfulWrites: 0, refusedWrites: 0, limited: 0 });
export const diffSent = (now: Sent, before: Sent): Sent => ({
  requests: now.requests - before.requests,
  publishWrites: now.publishWrites - before.publishWrites,
  okPublishWrites: now.okPublishWrites - before.okPublishWrites,
  doubtfulWrites: now.doubtfulWrites - before.doubtfulWrites,
  refusedWrites: now.refusedWrites - before.refusedWrites,
  limited: now.limited - before.limited,
  retryAfterMs: now.retryAfterMs,
  // Only a refusal this step saw: an earlier step's is not this step's reason.
  signal: now.signal !== before.signal ? now.signal : undefined,
});

/** The current call's last refusal, if it saw one. */
export const lastSignal = (): Signal | undefined => sent.getStore()?.signal;
/** How many requests the current call has made (for the log line of a failed call). */
export const requestCount = (): number => sent.getStore()?.requests ?? 0;

export const tracked = <T>(fn: (s: Sent) => Promise<T>) => {
  const s = newSent();
  return sent.run(s, () => fn(s));
};

/**
 * Writes that cannot make anything visible: logins, token exchanges, media
 * uploads, unpublished photos and Instagram containers (invisible until
 * media_publish). Matched on the parsed host and path (and the documented
 * phase/action parameters), never on free text. Anything else counts as
 * publishing.
 */
export function harmlessWrite(method: string, u: URL, body: string): boolean {
  const { hostname: host, pathname: path, searchParams: q } = u;
  // Bluesky (any server): login, image upload; video upload service
  if (/^\/xrpc\/com\.atproto\.(server\.(createSession|refreshSession|getServiceAuth)|repo\.uploadBlob)$/.test(path)) return true;
  if (host === 'video.bsky.app' && path === '/xrpc/app.bsky.video.uploadVideo') return true;
  // Mastodon (any server): token exchange, app registration, media upload
  if (path === '/oauth/token' || path === '/api/v1/apps' || /^\/api\/v[12]\/media$/.test(path)) return true;
  // X: OAuth and media upload
  if (['api.x.com', 'api.twitter.com', 'upload.twitter.com'].includes(host)) {
    if (/^\/oauth\/(request_token|access_token)$/.test(path) || path === '/2/oauth2/token' || /^\/2\/media\/upload(\/initialize|\/[\w-]+\/(append|finalize))?$/.test(path) || path === '/1.1/media/upload.json') return true;
  }
  // LinkedIn: token exchange, upload registration, and the upload URLs it hands out
  if (host === 'www.linkedin.com' && path === '/oauth/v2/accessToken') return true;
  if (host === 'api.linkedin.com' && /^\/rest\/(images|videos|documents)$/.test(path) && ['initializeUpload', 'finalizeUpload'].includes(q.get('action') || '')) return true;
  if (/(^|\.)linkedin\.com$/.test(host) && method === 'PUT' && /^\/(dms-uploads|mediaUpload)\//.test(path)) return true;
  // Meta
  if (host === 'rupload.facebook.com') return true; // video bytes; publishing happens on "finish"
  if (host === 'graph.facebook.com' || host === 'graph.instagram.com') {
    const node = /^\/v[\d.]+\/\d+\/(\w+)$/.exec(path)?.[1];
    if (node === 'media' && !q.get('creation_id')) return true; // Instagram container
    if (node === 'video_stories' && q.get('upload_phase') === 'start') return true;
    if (node === 'video_reels' && new URLSearchParams(body).get('upload_phase') === 'start') return true;
    if (node === 'thumbnails') return true; // a Reel cover
    if (node === 'photos') {
      try {
        if (String(JSON.parse(body).published) === 'false') return true; // an unpublished photo, attached later
      } catch {}
    }
  }
  // Threads: a container (text, media, carousel item or carousel) is invisible until threads_publish
  // (unless it asks to go live at once: auto_publish_text, in the query or a form body).
  if (host === 'graph.threads.net' && /^\/v[\d.]+\/(\d+|me)\/threads$/.test(path)) return !q.has('auto_publish_text') && !/(^|[&"\s])auto_publish_text\b/.test(body);
  return false;
}

/** Thrown instead of sending a publishing write after one got no clear answer. */
export class HeldBack extends Error {
  constructor() {
    super('a publishing request got no clear answer; the engine does not send another in the same call');
    this.name = 'HeldBack';
  }
}
/** A publishing write got a 5xx, a 408 or a redirect: it may have landed. Thrown so Postiz's helper cannot resend it. */
export class Ambiguous extends Error {
  constructor(status: number) {
    super(`the platform answered HTTP ${status} to a publishing request; it may have gone through`);
    this.name = 'Ambiguous';
  }
}
/** A publishing write was refused for rate limiting. Thrown so Postiz's helper does not resend it on its own. */
export class RateLimited extends Error {
  constructor(status: number, public readonly retryAfterMs?: number) {
    super(`the platform refused the request for rate limiting (HTTP ${status})`);
    this.name = 'RateLimited';
  }
}

/** Retry-After as seconds or an HTTP date, capped at a day. */
export function retryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const ms = /^\d+$/.test(v.trim()) ? Number(v) * 1000 : Date.parse(v) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 86400_000) : undefined;
}

const RATE_LIMIT_TEXT = /rate.?limit|too many requests|request limit reached/i;
const innerFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  const s = sent.getStore();
  const method = req.method.toUpperCase();
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const u = new URL(req.url);
  const meta = u.hostname === 'graph.facebook.com' || u.hostname === 'graph.instagram.com' || u.hostname === 'graph.threads.net';
  const publishing = !!s && write && !harmlessWrite(method, u, meta ? await req.clone().text().catch(() => '') : '');
  if (s) s.requests++;
  if (s && publishing) {
    // After any publishing write that did not go through cleanly, Postiz may retry it (its helper retries
    // on some 4xx bodies too) or try a fallback create: neither is sent.
    if (s.doubtfulWrites > 0 || s.refusedWrites > 0 || s.limited > 0) throw new HeldBack();
    s.publishWrites++;
  }
  let res: Response;
  try {
    res = await redirectSafely(req, write);
  } catch (err) {
    if (s && publishing) s.doubtfulWrites++;
    throw err;
  }
  await rememberIssued(u, res);
  // The structured code is read from 4xx answers only (status alone decides 3xx, 408 and 5xx), from the provider it belongs to.
  const code = s && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429 ? await providerCode(u, res) : {};
  if (s && !res.ok) {
    const said = await readJson(res);
    s.signal = { status: res.status, ...code, at: `${u.hostname}${u.pathname}`, words: wordsOf(said.text ?? (said.body === undefined ? '' : JSON.stringify(said.body))) };
  }
  if (s && publishing) {
    if (res.status >= 500 || res.status === 408 || (res.status >= 300 && res.status < 400)) {
      s.doubtfulWrites++;
      throw new Ambiguous(res.status);
    }
    // Graph's rate-limit codes come with HTTP 400: a refusal like a 429.
    const graphLimit = typeof code.code === 'number' && [4, 17, 32, 613].includes(code.code);
    if (res.status === 429 || graphLimit || (res.status >= 400 && RATE_LIMIT_TEXT.test(await res.clone().text().catch(() => '')))) {
      s.limited++;
      s.retryAfterMs = retryAfter(res.headers.get('retry-after'));
      throw new RateLimited(res.status, s.retryAfterMs);
    }
    if (res.status < 300) s.okPublishWrites++;
    else s.refusedWrites++;
  }
  return res;
};

/**
 * At most 64 KB of a copy of an answer, parsed as JSON, within 2 seconds. `ok` false when it is larger,
 * slower, unreadable or not JSON. The provider still gets the whole body (it reads the original).
 */
async function readJson(res: Response, cap = 65_536): Promise<{ ok: boolean; body?: any; text?: string }> {
  if (!res.body) return { ok: true };
  const reader = res.clone().body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const read = async (): Promise<boolean> => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      size += value.byteLength;
      if (size > cap) return false;
      chunks.push(value);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const complete = await Promise.race([read(), new Promise<boolean>((ok) => (timer = setTimeout(() => ok(false), 2_000)))]);
    if (!complete) return { ok: false };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    // Read in full, but not JSON: the text is handed back for the callers that know another format.
    return { ok: false, text };
  }
}

/**
 * Logins, session refreshes and token exchanges hand out new credentials mid-call (Postiz signs in to
 * Bluesky on every post): they are remembered, whatever the media type, so that nothing the call
 * returns carries them. An answer that cannot be read, or a credential that cannot be kept, marks the
 * call: it then returns no platform ids, URLs or profile fields (see clean).
 */
async function rememberIssued(u: URL, res: Response) {
  const last = u.pathname.split('/').pop() || '';
  const graph = u.hostname === 'graph.facebook.com' || u.hostname === 'graph.instagram.com';
  // Token endpoints only (not, say, a media file whose path happens to contain "session"):
  // AT Protocol sessions and service auth, OAuth token exchanges; and Graph's Page listings, which
  // carry each Page's token.
  // Threads refreshes its long-lived token at /refresh_access_token.
  const issuing = /^com\.atproto\.server\.(createSession|refreshSession|getServiceAuth)$/.test(last) || /^(token|access_?token|accessToken|refresh_access_token)$/i.test(last) || /\/oauth\//i.test(u.pathname);
  const pages = graph && last === 'accounts';
  if (!issuing && !pages) return;
  // Page listings run larger than token answers (a picture per Page): up to 1 MB.
  const { ok, body, text } = await readJson(res, pages ? 1_048_576 : 65_536);
  if (!ok) {
    // OAuth 1.0a (X) answers its token endpoints as a form (`oauth_token=…&oauth_token_secret=…`), not JSON.
    // The request token itself is public (it goes into the login address), so only its secret is kept;
    // the access token and its secret are both credentials.
    const form = res.ok && text !== undefined && /^\/oauth\/(request_token|access_token)$/.test(u.pathname) ? new URLSearchParams(text) : undefined;
    const secret = form?.get('oauth_token_secret');
    if (form && secret) {
      remember(last === 'access_token' ? [form.get('oauth_token'), secret] : [secret]);
      return;
    }
    if (res.ok) taint();
    return;
  }
  if (!body || typeof body !== 'object') return;
  remember([body.access_token, body.refresh_token, body.id_token, body.accessJwt, body.refreshJwt, body.token]);
  if (pages && Array.isArray(body.data)) remember(body.data.map((pg: any) => pg?.access_token));
}

/**
 * A provider's structured error code, never its text: Graph's numeric `error.code` and `error_subcode`
 * (Graph hosts and Threads only), or an AT Protocol error name (XRPC paths only).
 */
async function providerCode(u: URL, res: Response): Promise<{ code?: string | number; subcode?: number }> {
  // Threads answers errors in Graph's shape, with Graph's codes.
  const graph = u.hostname === 'graph.facebook.com' || u.hostname === 'graph.instagram.com' || u.hostname === 'graph.threads.net';
  const xrpc = u.pathname.startsWith('/xrpc/');
  if (!graph && !xrpc) return {};
  const { body } = await readJson(res);
  if (!body || typeof body !== 'object') return {};
  if (graph && body.error && typeof body.error === 'object' && Number.isInteger(body.error.code)) {
    return { code: body.error.code, ...(Number.isInteger(body.error.error_subcode) ? { subcode: body.error.error_subcode } : {}) };
  }
  if (xrpc && typeof body.error === 'string' && /^[A-Za-z]{1,64}$/.test(body.error)) return { code: body.error };
  return {};
}

/**
 * Redirects, for every request the engine makes:
 *   - writes never follow one (their body and credentials stay where they were sent);
 *   - reads that carry credentials (Authorization or Cookie header, a token in
 *     the URL) follow only within the same origin;
 *   - other reads (media files on a CDN) follow as usual.
 */
async function redirectSafely(req: Request, write: boolean): Promise<Response> {
  if (req.redirect !== 'follow') return innerFetch(req);
  if (write) return innerFetch(new Request(req, { redirect: 'manual' }));
  const credentialed = (r: Request) =>
    r.headers.has('authorization') || r.headers.has('cookie') || /[?&](access_token|oauth_token|oauth_verifier|token|key|code|client_secret|fb_exchange_token|refresh_token|password)=/i.test(r.url);
  if (!credentialed(req)) return innerFetch(req);
  let current = req;
  for (let hop = 0; hop < 5; hop++) {
    const res = await innerFetch(new Request(current, { redirect: 'manual' }));
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return res;
    const next = new URL(location, current.url);
    if (next.origin !== new URL(current.url).origin) return res; // the caller sees the 3xx as an error
    current = new Request(next, { method: current.method, headers: current.headers, redirect: 'manual' });
  }
  throw new TypeError('too many redirects');
}
