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
// Each engine call runs inside `tracked`; every request it makes through fetch
// is counted, so an error can be told apart: "nothing was sent that could have
// published" (safe to report failed / retry) or "a write may have landed"
// (unclear). Requests made through node:https (twitter-api-v2, for X) are not
// seen, so X errors are judged by their own status codes instead.

export type Sent = { writes: number; doubtfulWrites: number; requests: number };
const sent = new AsyncLocalStorage<Sent>();

export const tracked = <T>(fn: (s: Sent) => Promise<T>) => {
  const s: Sent = { writes: 0, doubtfulWrites: 0, requests: 0 };
  return sent.run(s, () => fn(s));
};

const innerFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const s = sent.getStore();
  if (!s) return innerFetch(input, init);
  const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  s.requests++;
  if (write) s.writes++;
  try {
    const res = await innerFetch(input, init);
    if (write && (res.status >= 500 || res.status === 408)) s.doubtfulWrites++;
    return res;
  } catch (err) {
    if (write) s.doubtfulWrites++;
    throw err;
  }
};
