// The engine's platforms: the self-host edition's Postiz providers plus
// Bluesky, Mastodon (any server) and LinkedIn, all vendored unmodified.
import { AsyncLocalStorage } from 'node:async_hooks';
import { BlueskyProvider } from '@gitroom/nestjs-libraries/integrations/social/bluesky.provider';
import { MastodonCustomProvider } from '@gitroom/nestjs-libraries/integrations/social/mastodon.custom.provider';
import { LinkedinProvider } from '@gitroom/nestjs-libraries/integrations/social/linkedin.provider';
import { configured, provider, registerAppKeys, registerProviders, type SocialProvider } from '../../src/platforms';
import type { PublishAccount } from '../../src/platforms/publish';
import { EngineError } from './errors';
import type { ChannelRef, Platform } from './types';

registerProviders({
  bluesky: () => new BlueskyProvider() as unknown as SocialProvider,
  mastodon: () => new MastodonCustomProvider() as unknown as SocialProvider,
  linkedin: () => new LinkedinProvider() as unknown as SocialProvider,
});
registerAppKeys({ linkedin: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'] });

// Workers cannot reach private networks, so Postiz's DNS-pinning SSRF guard
// (Node-only) is off; the engine checks user-supplied server addresses itself
// (publicHost below).
process.env.DISABLE_SSRF_PROTECTION = 'true';

export const ENGINE_PLATFORMS: Platform[] = ['bluesky', 'mastodon', 'x', 'linkedin', 'facebook', 'instagram'];

export function platformOf(value: unknown): Platform {
  if (typeof value !== 'string' || !(ENGINE_PLATFORMS as string[]).includes(value)) {
    throw new EngineError('invalid', `unknown platform "${String(value).slice(0, 40)}" (have: ${ENGINE_PLATFORMS.join(', ')})`);
  }
  return value as Platform;
}

/** The provider for a platform, once its app keys are set. */
export function providerFor(platform: Platform, env: Record<string, unknown>) {
  if (!configured(platform, env)) throw new EngineError('not_configured', `${platform} has no app keys in this engine`);
  return provider(platform);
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

export type Sent = { requests: number; publishWrites: number; okPublishWrites: number; doubtfulWrites: number };
const sent = new AsyncLocalStorage<Sent>();

export const newSent = (): Sent => ({ requests: 0, publishWrites: 0, okPublishWrites: 0, doubtfulWrites: 0 });
export const diffSent = (now: Sent, before: Sent): Sent => ({
  requests: now.requests - before.requests,
  publishWrites: now.publishWrites - before.publishWrites,
  okPublishWrites: now.okPublishWrites - before.okPublishWrites,
  doubtfulWrites: now.doubtfulWrites - before.doubtfulWrites,
});

export const tracked = <T>(fn: (s: Sent) => Promise<T>) => {
  const s = newSent();
  return sent.run(s, () => fn(s));
};

const HARMLESS_WRITE = [
  /\/xrpc\/com\.atproto\.server\.(createSession|refreshSession|getServiceAuth)\b/, // Bluesky login
  /\/xrpc\/com\.atproto\.repo\.uploadBlob\b/, /\/xrpc\/app\.bsky\.video\./, // Bluesky media
  /\/oauth\/|\/oauth2\/|\/oauth\/v2\/accessToken/i, // token exchanges
  /\/api\/v[12]\/media(\/|$|\?)/, // Mastodon media
  /\/api\/v1\/apps$/, // Mastodon app registration
  /upload(?!_phase=finish)/i, // X, LinkedIn and Facebook media uploads (a Facebook video "finish" publishes)
];
export const isPublishingWrite = (method: string, url: string) =>
  !['GET', 'HEAD', 'OPTIONS'].includes(method) && !HARMLESS_WRITE.some((re) => re.test(url));

/** Thrown instead of sending a publishing write after one got no clear answer: Postiz would retry it, which could post twice. */
export class HeldBack extends Error {
  constructor() {
    super('a publishing request got no clear answer; the engine does not send another in the same call');
    this.name = 'HeldBack';
  }
}

const innerFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const s = sent.getStore();
  if (!s) return innerFetch(input, init);
  const req = new Request(input, init);
  const publishing = isPublishingWrite(req.method.toUpperCase(), req.url);
  s.requests++;
  if (publishing) {
    if (s.doubtfulWrites > 0) throw new HeldBack();
    s.publishWrites++;
  }
  try {
    const res = await sameOriginRedirects(req);
    if (publishing) {
      if (res.status >= 500 || res.status === 408) s.doubtfulWrites++;
      else if (res.status < 300) s.okPublishWrites++;
    }
    return res;
  } catch (err) {
    if (publishing) s.doubtfulWrites++;
    throw err;
  }
};

/**
 * Requests that carry credentials follow redirects only within the same
 * origin, so a server cannot bounce an Authorization header (or a token in the
 * URL) to another host.
 */
async function sameOriginRedirects(req: Request): Promise<Response> {
  const credentialed = req.headers.has('authorization') || /[?&](access_token|oauth_token)=/.test(req.url);
  if (!credentialed || req.redirect !== 'follow') return innerFetch(req);
  let current = req;
  for (let hop = 0; hop < 5; hop++) {
    const res = await innerFetch(new Request(current, { redirect: 'manual' }));
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return res;
    const next = new URL(location, current.url);
    if (next.origin !== new URL(current.url).origin) return res; // the provider sees the 3xx as an error
    const keepBody = res.status === 307 || res.status === 308;
    current = new Request(next, { method: keepBody ? current.method : current.method === 'HEAD' ? 'HEAD' : 'GET', headers: current.headers, body: keepBody ? current.body : undefined, redirect: 'manual' });
  }
  throw new TypeError('too many redirects');
}
