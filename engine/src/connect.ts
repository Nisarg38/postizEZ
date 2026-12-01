// Connecting a channel, one step per call. Postiz's own login code
// (generateAuthUrl / authenticate / pages / fetchPageInformation, Mastodon's
// app registration, Bluesky's app-password login); the state between steps is
// sealed into `context` instead of being stored.
import { appOf, appScope, withEnv } from './appkeys';
import { X_OAUTH2, xAuthUrl, xAuthUrl2, xAuthenticate, xAuthenticate2, xUsesOAuth2 } from './xoauth';
import { EngineError, clean as cleanResult, contains, withQuiet } from './errors';
import { reasonOf, say } from './reasons';
import { blueskyService, lastSignal, platformOf, providerFor, publicHost } from './platforms';
import { expiry } from './publish';
import { seal, unseal } from './seal';
import type { AppCredentials, ChannelTokens, ConnectedAccount, ConnectResult, ConnectStep, Platform } from './types';

/** A connect has this long between steps. */
const CONNECT_TTL_MS = 30 * 60_000;
const MAX_PAGES = 100;

type Client = { client_id: string; client_secret: string; instanceUrl: string };
type PageOption = { id: string; pageId?: string; label: string; picture?: string };
/** `app`: the per-call app credential the connect started with; inside the sealed (encrypted) context only. */
type Ctx = { app?: AppCredentials } & (
  | { phase: 'bluesky' }
  | { phase: 'instance' }
  | { phase: 'oauth'; state: string; codeVerifier: string; client?: Client }
  | { phase: 'page'; token: string; pages: PageOption[] });

// Postiz never says which variable X's redirect comes from first; the engine only uses FRONTEND_URL.
delete process.env.X_URL;

/**
 * Postiz builds redirect URLs from process.env.FRONTEND_URL, which is global
 * to the isolate. The call's own base is put in its environment scope (see
 * appkeys.ts), so the provider reads that one wherever it reads it. It is also
 * set on the shared environment in the same synchronous turn, as before: each
 * provider reads it before its first await, which keeps this right should the
 * scope be unavailable. No lock: a promise resolved from another request's
 * context hangs in workerd. test/engine.test.mjs runs interleaved connects
 * with different bases to keep this true across Postiz updates.
 */
function withRedirectBase<T>(base: string, fn: () => Promise<T>): Promise<T> {
  process.env.FRONTEND_URL = base;
  return withEnv({ FRONTEND_URL: base }, fn);
}

/** `<base>/integrations/social/<platform>`, https (http only on localhost), no query. Returns <base>. */
export function redirectBase(platform: Platform, redirectUri: unknown): string {
  let u: URL;
  try {
    u = new URL(String(redirectUri));
  } catch {
    throw new EngineError('invalid', 'redirectUri is not a URL');
  }
  // Threads: Postiz sends a non-https base through a third-party redirector (redirectmeto.com), so it must be https.
  const local = platform !== 'threads' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  const suffix = `/integrations/social/${platform}`;
  if ((u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) || u.username || u.password || u.search || u.hash || !u.pathname.endsWith(suffix)) {
    throw new EngineError('invalid', `redirectUri must be https://<your app>${suffix} with no query string`);
  }
  return u.origin + u.pathname.slice(0, -suffix.length);
}

const bind = (platform: string, redirectUri: string) => `${platform}|${redirectUri}`;
const next = async (env: Env, platform: Platform, redirectUri: string, step: ConnectStep, ctx: Ctx): Promise<ConnectResult> => ({
  step,
  context: await seal(env.ENGINE_SECRET, 'connect', bind(platform, redirectUri), ctx, CONNECT_TTL_MS),
});
const sameApp = (a?: AppCredentials, b?: AppCredentials) => (!a && !b) || (!!a && !!b && a.clientId === b.clientId && a.clientSecret === b.clientSecret);
const done = (tokens: ChannelTokens, account: ConnectedAccount): ConnectResult => ({ step: { kind: 'done', tokens, account }, context: '' });

/** A public text field from the platform: a string (of reasonable length), or nothing. */
const str = (v: unknown, max = 1000) => (typeof v === 'string' && v && v.length <= max ? v : undefined);
/** The credentials known at a step, and their parts (Instagram's "<page>___<user>"), to keep out of public fields. */
const credentials = (...values: unknown[]) =>
  values.filter((v): v is string => typeof v === 'string').flatMap((v) => [v, ...v.split('___')]).filter((v) => v.length >= 8);
const bears = (v: string | undefined, known: string[]) => !!v && known.some((k) => contains(v, k));
/**
 * The account to return: string fields only; a picture or username carrying a known credential is
 * left out, and a name or id carrying one fails the connect (fixed text).
 */
function publicAccount(a: { externalId: string; name?: unknown; username?: unknown; picture?: unknown; instance?: string }, known: string[]): ConnectedAccount {
  const username = str(a.username, 200);
  const name = str(a.name, 200) || username || a.externalId;
  if (bears(a.externalId, known) || bears(name, known)) throw new EngineError('platform', 'the platform returned an unexpected account; start the connect again');
  return clean({
    externalId: a.externalId,
    name,
    username: bears(username, known) ? undefined : username,
    picture: bears(str(a.picture), known) ? undefined : str(a.picture),
    instance: a.instance,
  });
}
const clean = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '')) as T;

const pickTitle = (platform: Platform) => (platform === 'instagram' ? 'Choose the Instagram accounts to post as' : 'Choose the Facebook Pages to post as');
const blueskyForm = (error?: string): ConnectStep => ({
  kind: 'form',
  title: 'Connect Bluesky',
  fields: [
    { name: 'handle', label: 'Handle', type: 'text', required: true, help: 'e.g. you.bsky.social' },
    { name: 'appPassword', label: 'App password', type: 'password', required: true, help: 'Bluesky → Settings → Privacy and security → App passwords' },
    { name: 'service', label: 'Server', type: 'url', help: 'Leave empty for bsky.social' },
  ],
  ...(error ? { error } : {}),
});
const instanceForm = (error?: string): ConnectStep => ({
  kind: 'form',
  title: 'Connect Mastodon',
  fields: [{ name: 'instance', label: 'Your server', type: 'text', required: true, help: 'e.g. mastodon.social' }],
  ...(error ? { error } : {}),
});

/** Meta documents response_type=code on the Threads authorize URL; Postiz leaves it out. */
function withResponseType(platform: Platform, url: string): string {
  if (platform !== 'threads') return url;
  const u = new URL(url);
  if (!u.searchParams.has('response_type')) u.searchParams.set('response_type', 'code');
  return u.toString();
}

export async function connectStart(env: Env, platformIn: unknown, redirectUri: string, appIn?: unknown): Promise<ConnectResult> {
  const platform = platformOf(platformIn);
  const base = redirectBase(platform, redirectUri);
  const keys = appScope(platform, appIn);
  const app = appOf(platform, keys);
  const p = providerFor(platform, env as any, keys);
  if (platform === 'bluesky') return next(env, platform, redirectUri, blueskyForm(), { phase: 'bluesky' });
  if (platform === 'mastodon') return next(env, platform, redirectUri, instanceForm(), { phase: 'instance' });
  return withEnv(keys, async () => {
    // X: the engine's own sign-in requests (see xoauth.ts); every other platform: Postiz's provider.
    const { url, codeVerifier, state } = await withRedirectBase(base, () => (platform === 'x' ? (xUsesOAuth2(env) ? xAuthUrl2(env, redirectUri) : xAuthUrl(env, redirectUri)) : p.generateAuthUrl())).catch((err) => {
      throw new EngineError('platform', say.failed(platform, 'login start', lastSignal()), reasonOf(lastSignal(), err));
    });
    return next(env, platform, redirectUri, { kind: 'redirect', url: withResponseType(platform, url) }, { phase: 'oauth', state, codeVerifier, ...(app ? { app } : {}) });
  });
}

/**
 * The next connect step. A connect started with an `app` keeps using it (it is
 * in the sealed context); `appIn`, when given, must be the same credential.
 */
export async function connectStep(env: Env, platformIn: unknown, redirectUri: string, context: string, answerIn: unknown, appIn?: unknown): Promise<ConnectResult> {
  const platform = platformOf(platformIn);
  const base = redirectBase(platform, redirectUri);
  const given = appOf(platform, appScope(platform, appIn));
  const ctx = await unseal<Ctx>(env.ENGINE_SECRET, 'connect', bind(platform, redirectUri), context);
  if (given && !sameApp(given, ctx.app)) throw new EngineError('invalid', 'this connect was started with another app credential (or none); start again');
  const keys = appScope(platform, ctx.app);
  // What the step returns is checked against the sealed app's secret and the Mastodon app's client secret
  // (registered during this connect), even when the request did not carry them.
  const secret = ctx.app?.clientSecret || '';
  const client = (ctx as { client?: Client }).client;
  return cleanResult(await withQuiet([client?.client_secret], () => withEnv(keys, () => stepWith(env, platform, redirectUri, base, providerFor(platform, env as any, keys), ctx, answerIn))), secret, [client?.client_secret]);
}

async function stepWith(env: Env, platform: Platform, redirectUri: string, base: string, p: ReturnType<typeof providerFor>, ctx: Ctx, answerIn: unknown): Promise<ConnectResult> {
  const app = ctx.app ? { app: ctx.app } : {};
  const answer: Record<string, string> = {};
  for (const [k, v] of Object.entries(answerIn && typeof answerIn === 'object' ? answerIn : {})) if (typeof v === 'string') answer[k] = v.slice(0, 4000);

  switch (ctx.phase) {
    case 'bluesky': {
      const handle = (answer.handle || '').trim().replace(/^@/, '');
      const password = (answer.appPassword || '').trim();
      const service = blueskyService(answer.service?.trim());
      if (!handle || !password) return next(env, platform, redirectUri, blueskyForm('Enter your handle and an app password.'), ctx);
      if (!service) return next(env, platform, redirectUri, blueskyForm('The server must be a public host name, e.g. bsky.social.'), ctx);
      const code = Buffer.from(JSON.stringify({ service, identifier: handle, password })).toString('base64');
      const auth = await p.authenticate({ code, codeVerifier: '' }).catch(() => null);
      if (!auth || typeof auth === 'string') {
        // Re-asked with fixed text, from the login's status and AT Protocol error name only.
        const sig = lastSignal();
        const refused = sig?.status === 401 || sig?.code === 'AuthenticationRequired' || sig?.code === 'AuthRequired';
        return next(env, platform, redirectUri, blueskyForm(refused ? 'Bluesky did not accept that handle and app password.' : `${say.failed('Bluesky', 'login', sig)}. Try again.`), ctx);
      }
      return done(
        clean({ accessToken: auth.accessToken, refreshToken: auth.refreshToken, extra: { service, identifier: handle, appPassword: password } }),
        publicAccount({ externalId: String(auth.id), name: auth.name, username: auth.username, picture: auth.picture }, credentials(auth.accessToken, auth.refreshToken, password))
      );
    }

    case 'instance': {
      const host = publicHost((answer.instance || '').replace(/^https?:\/\//i, '').split('/')[0]);
      if (!host) return next(env, platform, redirectUri, instanceForm('Enter your server, e.g. mastodon.social.'), ctx);
      const instanceUrl = `https://${host}`;
      const started = await withRedirectBase(base, async () => {
        const app = await (p as any).externalUrl(instanceUrl);
        if (!app?.client_id || !app?.client_secret) throw new Error('no client');
        const client: Client = { client_id: String(app.client_id), client_secret: String(app.client_secret), instanceUrl };
        process.env.FRONTEND_URL = base; // again (for the shared environment): another connect may have set it while this one awaited
        return { client, auth: await (p as any).generateAuthUrl(undefined, client) };
      }).catch(() => null);
      // A login address carrying the newly registered secret is never handed to the browser.
      const leaks = !!started && started.client.client_secret.length >= 8 && contains(String(started.auth?.url), started.client.client_secret);
      if (!started || leaks) return next(env, platform, redirectUri, instanceForm(`Could not register with ${host}. Check the address.`), ctx);
      return next(env, platform, redirectUri, { kind: 'redirect', url: started.auth.url }, { phase: 'oauth', state: started.auth.state, codeVerifier: started.auth.codeVerifier, client: started.client });
    }

    case 'oauth': {
      if (answer.error || answer.denied) throw new EngineError('platform', `${platform} did not grant access`, 'permission');
      const state = answer.state || answer.oauth_token || ''; // X (OAuth 1.0a) answers with oauth_token / oauth_verifier
      const code = answer.code || answer.oauth_verifier || '';
      if (!code || !state || state !== ctx.state) throw new EngineError('expired', 'This login does not match the one that was started. Start again.');
      const auth: any = await withRedirectBase(base, () => (platform === 'x' ? (String(ctx.codeVerifier).startsWith(X_OAUTH2) ? xAuthenticate2(env, code, String(ctx.codeVerifier), redirectUri) : xAuthenticate(env, code, String(ctx.codeVerifier))) : p.authenticate({ code, codeVerifier: ctx.codeVerifier }, ctx.client)) as Promise<any>).catch((err) => {
        // Fixed text: the failure may come after the token exchange, and the platform's message could echo the new token.
        throw new EngineError('platform', `${say.failed(platform, 'login', lastSignal())}; start the connect again`, reasonOf(lastSignal(), err));
      });
      // Postiz answers some refusals (missing permissions) with a message instead of an error: fixed text here.
      if (typeof auth === 'string') throw new EngineError('platform', `${platform} did not grant the access the engine needs; start the connect again`, 'permission');
      if (p.isBetweenSteps) {
        // Facebook/Instagram: the login is a person; the channel is a Page or an Instagram account.
        // Fixed text: the request carried the user token, and the platform's message could echo it.
        const pages: any[] = await (p as any).pages(auth.accessToken).catch(() => {
          throw new EngineError('platform', `${say.failed(platform, 'page listing', lastSignal())}; start the connect again`, reasonOf(lastSignal()));
        });
        if (!pages.length) throw new EngineError('platform', platform === 'instagram' ? 'No Instagram professional account is linked to a Facebook Page you manage.' : 'No Facebook Page found for this login.');
        // Every public field is kept clear of the user token and of the Page tokens in this listing.
        const known = credentials(auth.accessToken, ...pages.map((pg) => pg?.access_token));
        let options: PageOption[] = pages.slice(0, MAX_PAGES).filter((pg) => pg && (typeof pg.id === 'string' || typeof pg.id === 'number') && !bears(String(pg.id), known)).map((pg) => {
          const label = str(pg.name, 100) || str(pg.username, 100) || String(pg.id);
          const picture = str(pg.picture?.data?.url);
          return clean({
            id: String(pg.id),
            pageId: typeof pg.pageId === 'string' || typeof pg.pageId === 'number' ? String(pg.pageId) : undefined,
            label: bears(label, known) ? String(pg.id) : label,
            picture: bears(picture, known) ? undefined : picture,
          });
        });
        // Keep the sealed context small: drop pictures, then options, until it fits.
        const bytes = (o: unknown) => new TextEncoder().encode(JSON.stringify(o)).length;
        const budget = 36_000 - bytes(auth.accessToken); // the sealed blob is base64 of this plus a little
        if (bytes(options) > budget) options = options.map(({ picture: _, ...o }) => o);
        while (options.length && bytes(options) > budget) options = options.slice(0, Math.floor(options.length * 0.8));
        return next(
          env, platform, redirectUri,
          { kind: 'choose', title: pickTitle(platform), options: options.map(({ pageId: _, ...o }) => o), multiple: true },
          { phase: 'page', token: auth.accessToken, pages: options, ...app }
        );
      }
      const instance = ctx.client ? new URL(ctx.client.instanceUrl).host : undefined;
      const tokens: ChannelTokens = clean({
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken && auth.refreshToken !== 'null' ? auth.refreshToken : undefined,
        expiresAt: expiry(auth.expiresIn),
        extra: ctx.client ? { instance: ctx.client.instanceUrl } : undefined,
      });
      return done(tokens, publicAccount({
        externalId: instance ? `${auth.id}@${instance}` : String(auth.id),
        name: auth.name,
        username: auth.username,
        picture: auth.picture,
        instance,
      }, credentials(auth.accessToken, auth.refreshToken, ctx.client?.client_secret)));
    }

    case 'page': {
      // `multiple`: this context may be answered once per option chosen (each answer is one `choice`
      // and returns that option's `done`), until it expires. Nothing here is used up by an answer.
      const page = ctx.pages.find((pg) => pg.id === answer.choice);
      const options = ctx.pages.map(({ pageId: _, ...o }) => o);
      if (!page) return next(env, platform, redirectUri, { kind: 'choose', title: pickTitle(platform), options, multiple: true, error: 'Pick one of the listed options.' }, ctx);
      // Fixed text: the request carried the user token, and the platform's message could echo it.
      const info = await p.fetchPageInformation!(ctx.token, { ...page, page: page.id } as any).catch(() => {
        throw new EngineError('platform', `${say.failed(platform, 'page selection', lastSignal())}; start the connect again`, reasonOf(lastSignal()));
      });
      // The account returned must be the one chosen (a failed profile read can come back without an id).
      if (!info || (typeof info.id !== 'string' && typeof info.id !== 'number') || String(info.id) !== page.id) throw new EngineError('platform', `${platform} did not return that page; start the connect again`);
      // Instagram's token is Postiz's "<page token>___<user token>"; both parts must be there.
      if (!info?.access_token || String(info.access_token).split('___').some((t) => !t || t === 'undefined')) throw new EngineError('platform', `${platform} gave no token for that page; you may need a full role on it`);
      // Page tokens from a long-lived user token don't expire.
      // Public fields are kept clear of the user token (from the sealed context) and the Page token.
      return done({ accessToken: info.access_token }, publicAccount({ externalId: String(info.id), name: info.name, username: info.username, picture: info.picture }, credentials(ctx.token, info.access_token)));
    }
  }
  throw new EngineError('expired', 'Unknown connect step. Start again.');
}
