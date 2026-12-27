// The only file that imports Postiz. Everything else talks to the
// SocialProvider interface, so a Postiz release that keeps that interface
// needs no change here — only `npm run sync`.
import 'reflect-metadata';
import pkg from '../../package.json';
import axios from 'axios';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FacebookProvider } from '@gitroom/nestjs-libraries/integrations/social/facebook.provider';
import { InstagramProvider } from '@gitroom/nestjs-libraries/integrations/social/instagram.provider';
import { XProvider } from '@gitroom/nestjs-libraries/integrations/social/x.provider';
import { RedditProvider } from '@gitroom/nestjs-libraries/integrations/social/reddit.provider';
import type { SocialProvider } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import type { Media } from '../storage';
import { checkTags, fetchHook } from './meta-extras';
export type {
  SocialProvider,
  PostDetails,
  PostResponse,
  AuthTokenDetails,
  PendingCheckResponse,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
export {
  RefreshToken,
  BadBody,
  Disconnect,
  PublishedWithError,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';

// Workers have fetch, not Node's http client.
axios.defaults.adapter = 'fetch';

export const SOURCE_URL = 'https://github.com/Nisarg38/postizEZ';

// Reddit (and some other APIs) reject requests without a descriptive
// User-Agent; Postiz relies on Node's default one. Add ours when none is set.
const USER_AGENT = `web:postizEZ:${pkg.version} (self-hosted; +${SOURCE_URL})`;
const baseFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = await fetchHook(new Request(input, init)); // our Meta extras (meta-extras.ts)
  if (!req.headers.has('user-agent')) {
    const headers = new Headers(req.headers);
    headers.set('user-agent', USER_AGENT);
    return baseFetch(new Request(req, { headers }));
  }
  return baseFetch(req);
};

const registry: Record<string, () => SocialProvider> = {
  facebook: () => new FacebookProvider() as unknown as SocialProvider,
  instagram: () => new InstagramProvider() as unknown as SocialProvider,
  x: () => new XProvider() as unknown as SocialProvider,
  reddit: () => new RedditProvider() as unknown as SocialProvider,
};

const cache = new Map<string, SocialProvider>();
/** The self-host edition's platforms. The engine adds more with registerProviders. */
export const PLATFORMS = Object.keys(registry);

/** Make more vendored providers available to provider() and validatePost(). PLATFORMS is unchanged. */
export function registerProviders(more: Record<string, () => SocialProvider>) {
  Object.assign(registry, more);
}

export function provider(platform: string): SocialProvider {
  const make = registry[platform];
  if (!make) throw new Error(`unknown platform "${platform}" (have: ${PLATFORMS.join(', ')})`);
  let p = cache.get(platform);
  if (!p) cache.set(platform, (p = make()));
  return p;
}

// Postiz providers read app credentials from process.env; nodejs_compat
// populates it from Worker vars/secrets. Report which platforms are usable.
const APP_KEYS: Record<string, string[]> = {
  facebook: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
  instagram: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
  x: ['X_API_KEY', 'X_API_SECRET'],
  reddit: ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET'],
};
export function configured(platform: string, env: Record<string, unknown>) {
  return (APP_KEYS[platform] || []).every((k) => !!env[k]);
}
export const appKeys = APP_KEYS;
export const registerAppKeys = (more: Record<string, string[]>) => Object.assign(APP_KEYS, more);

/** Settings Postiz's own UI always sends; filled in when the caller leaves them out. */
const DEFAULT_SETTINGS: Record<string, Record<string, unknown>> = {
  instagram: { post_type: 'post' },
  x: { who_can_reply_post: 'everyone' },
};
export const withDefaults = (platform: string, settings?: Record<string, unknown>) =>
  DEFAULT_SETTINGS[platform] ? { ...DEFAULT_SETTINGS[platform], ...(settings || {}) } : settings;

type Draft = { text: string; media?: Media[]; thread?: { text: string; media?: Media[] }[]; settings?: Record<string, unknown> };

/** X counts every link as 23 characters. */
const length = (platform: string, text: string) =>
  platform === 'x' ? text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)).length : [...text].length;

/**
 * Check a post with Postiz's own rules before it is queued: the provider's
 * settings DTO, its checkValidity() and its maxLength(). Returns the problems,
 * so the caller hears about them now instead of at publish time.
 */
export async function validatePost(platform: string, d: Draft): Promise<string[]> {
  const p = provider(platform);
  const problems: string[] = [];
  if (p.dto) {
    const errors = await validate(plainToInstance(p.dto, d.settings || {}) as object);
    const flat = (es: typeof errors, path = ''): string[] =>
      es.flatMap((e) => [
        ...Object.values(e.constraints || {}).map((m) => `settings${path}.${e.property}: ${m}`),
        ...flat(e.children || [], `${path}.${e.property}`),
      ]);
    problems.push(...flat(errors));
  }
  const media = (m?: Media[]) => (m || []).map((x) => ({ path: x.url, alt: x.alt, thumbnail: x.thumbnail }));
  const valid = await p.checkValidity([media(d.media), ...(d.thread || []).map((t) => media(t.media))], d.settings || {}, []);
  if (valid !== true) problems.push(valid);
  problems.push(...checkTags(platform, d.settings, d.media));
  const max = p.maxLength([], d.settings);
  for (const [i, text] of [d.text, ...(d.thread || []).map((t) => t.text)].entries()) {
    const n = length(platform, text);
    if (n > max) problems.push(`${i ? `thread[${i - 1}]` : 'text'} is ${n} characters; ${platform} allows ${max}`);
  }
  return problems;
}
