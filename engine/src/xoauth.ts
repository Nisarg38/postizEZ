// X's OAuth 1.0a sign-in, done by the engine itself with plain signed requests.
//
// Postiz signs in through twitter-api-v2, which talks to api.x.com, sends the parameters as a form body
// and asks for `x_auth_access_type`. From a Worker, X answered that token exchange with HTTP 500 for
// every real approval. The three calls below are the ones that are known to work: api.twitter.com, every
// OAuth parameter in the Authorization header, nothing else. The tokens they return are the same kind
// Postiz stores ("<token>:<secret>") and publishes with.
import { TwitterApi } from 'twitter-api-v2';
import { scoped } from './appkeys';
import { EngineError } from './errors';

const HOST = 'https://api.twitter.com';
const pct = (v: string) => encodeURIComponent(v).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** X's app keys for this call: its own app (if it passed one), else the engine's. */
const xApp = (env: Env) => {
  const key = scoped('X_API_KEY') || env.X_API_KEY;
  const secret = scoped('X_API_SECRET') || env.X_API_SECRET;
  if (!key || !secret) throw new EngineError('not_configured', 'x has no app keys in this engine');
  return { key, secret };
};

/** One signed request: `oauth` parameters go into the Authorization header, `query` onto the URL; both are signed. */
async function signed(env: Env, method: 'GET' | 'POST', url: string, oauthExtra: Record<string, string>, tokenSecret: string, query: Record<string, string> = {}): Promise<Response> {
  const app = xApp(env);
  const oauth: Record<string, string> = {
    oauth_consumer_key: app.key,
    oauth_nonce: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: '1.0',
    ...oauthExtra,
  };
  const params = [...Object.entries(oauth), ...Object.entries(query)].map(([k, v]) => [pct(k), pct(v)]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const base = [method, pct(url), pct(params.map(([k, v]) => `${k}=${v}`).join('&'))].join('&');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`${pct(app.secret)}&${pct(tokenSecret)}`), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  oauth.oauth_signature = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(base)))));
  const qs = Object.entries(query).map(([k, v]) => `${pct(k)}=${pct(v)}`).join('&');
  // A Worker's fetch sends no User-Agent or Accept on its own. The same genuine approval that X answered with
  // HTTP 500 from a Worker was accepted from a server whose client sends them, so they are sent here too.
  return fetch(qs ? `${url}?${qs}` : url, { method, headers: { 'user-agent': 'postizEZ-engine', accept: '*/*', 'accept-language': '*', authorization: 'OAuth ' + Object.keys(oauth).sort().map((k) => `${pct(k)}="${pct(oauth[k])}"`).join(', ') } });
}

/** The answer's body, when X accepted the request; a refusal throws (the caller reports it with fixed text). */
async function accepted(res: Response): Promise<string> {
  const text = await res.text();
  if (!res.ok) throw new Error(`x answered HTTP ${res.status}`);
  return text;
}

/** Step 1: a request token, and the address where the person approves. Same shape as Postiz's generateAuthUrl. */
export async function xAuthUrl(env: Env, callback: string): Promise<{ url: string; codeVerifier: string; state: string }> {
  const form = new URLSearchParams(await accepted(await signed(env, 'POST', `${HOST}/oauth/request_token`, { oauth_callback: callback }, '')));
  const token = form.get('oauth_token');
  const secret = form.get('oauth_token_secret');
  if (!token || !secret || form.get('oauth_callback_confirmed') !== 'true') throw new Error('x did not issue a request token');
  return { url: `${HOST}/oauth/authenticate?oauth_token=${pct(token)}`, codeVerifier: `${token}:${secret}`, state: token };
}

/** Step 2: the approval is exchanged for the account's tokens, and its profile is read. Same shape as Postiz's authenticate. */
export async function xAuthenticate(env: Env, verifier: string, codeVerifier: string) {
  const [requestToken, requestSecret = ''] = codeVerifier.split(':');
  // X has answered this exchange with HTTP 500 for genuine approvals. A 5xx leaves the approval unused, so
  // it is asked again: after a pause, then once more through X's other host name.
  let res: Response | undefined;
  for (const [host, pause] of [[HOST, 0], [HOST, 1200], ['https://api.x.com', 2500]] as const) {
    if (pause) await new Promise((ok) => setTimeout(ok, pause));
    res = await signed(env, 'POST', `${host}/oauth/access_token`, { oauth_token: requestToken, oauth_verifier: verifier }, requestSecret);
    if (res.status < 500) break;
    await res.body?.cancel().catch(() => {});
  }
  const form = new URLSearchParams(await accepted(res!));
  const token = form.get('oauth_token');
  const secret = form.get('oauth_token_secret');
  if (!token || !secret) throw new Error('x did not issue an access token');
  const me = JSON.parse(await accepted(await signed(env, 'GET', `${HOST}/2/users/me`, { oauth_token: token }, secret, { 'user.fields': 'username,verified,verified_type,profile_image_url,name' })));
  const d = me?.data ?? {};
  return {
    id: String(d.id),
    accessToken: `${token}:${secret}`,
    name: d.name,
    refreshToken: '',
    expiresIn: 999999999,
    picture: d.profile_image_url || '',
    username: d.username,
  };
}

// ── OAuth 2.0 ────────────────────────────────────────────────────────────────
//
// From a Worker, X answers the OAuth 1.0a token exchange above with HTTP 500 for every genuine approval
// (the same approval is accepted from a server outside Cloudflare; a made-up one gets a clean 401 from
// both). X's OAuth 2.0 token endpoint does issue tokens to a Worker. So when the engine has an OAuth 2.0
// client (X_CLIENT_ID / X_CLIENT_SECRET) and the call did not bring its own app, X signs in this way.
//
// The channel's access token is stored as "oauth2:<token>". Postiz builds its X client from the two halves
// of "<token>:<secret>"; the hook at the bottom turns the halves "oauth2" + "<token>" into a bearer client,
// so Postiz's publishing code runs unchanged. These tokens last two hours and come with a refresh token.

export const X_OAUTH2 = 'oauth2:';
const TOKEN_URL = 'https://api.x.com/2/oauth2/token';
const SCOPES = 'tweet.read tweet.write users.read offline.access media.write like.read';
const HEADERS = { 'user-agent': 'postizEZ-engine', accept: 'application/json' };
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Whether this call signs in to X with OAuth 2.0: the engine has a client, and the call uses the engine's app. */
export const xUsesOAuth2 = (env: Env) => !scoped('X_API_KEY') && !!env.X_CLIENT_ID && !!env.X_CLIENT_SECRET;

async function issue(env: Env, form: Record<string, string>): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { ...HEADERS, 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + btoa(`${env.X_CLIENT_ID}:${env.X_CLIENT_SECRET}`) },
    body: new URLSearchParams({ ...form, client_id: String(env.X_CLIENT_ID) }).toString(),
  });
  const j = JSON.parse(await accepted(res));
  // A colon would split wrongly where the token is stored as "oauth2:<token>".
  if (typeof j?.access_token !== 'string' || !j.access_token || j.access_token.includes(':')) throw new Error('x did not issue an access token');
  return { accessToken: X_OAUTH2 + j.access_token, refreshToken: typeof j.refresh_token === 'string' ? j.refresh_token : '', expiresIn: Number(j.expires_in) || 7200 };
}

/** Step 1 (OAuth 2.0, PKCE): the address where the person approves. `codeVerifier` is marked so step 2 knows the flow. */
export async function xAuthUrl2(env: Env, callback: string): Promise<{ url: string; codeVerifier: string; state: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const q = new URLSearchParams({ response_type: 'code', client_id: String(env.X_CLIENT_ID), redirect_uri: callback, scope: SCOPES, state, code_challenge: challenge, code_challenge_method: 'S256' });
  return { url: `https://x.com/i/oauth2/authorize?${q.toString().replace(/\+/g, '%20')}`, codeVerifier: X_OAUTH2 + verifier, state };
}

/** Step 2 (OAuth 2.0): the approval is exchanged for the account's tokens, and its profile is read. */
export async function xAuthenticate2(env: Env, code: string, codeVerifier: string, callback: string) {
  const t = await issue(env, { grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: codeVerifier.slice(X_OAUTH2.length) });
  const res = await fetch(`https://api.x.com/2/users/me?user.fields=username,verified,verified_type,profile_image_url,name`, { headers: { ...HEADERS, authorization: `Bearer ${t.accessToken.slice(X_OAUTH2.length)}` } });
  const d = JSON.parse(await accepted(res))?.data ?? {};
  return { id: String(d.id), ...t, name: d.name, picture: d.profile_image_url || '', username: d.username };
}

/** A new access token (and the refresh token that replaces the one used: X's are single-use). */
export const xRefresh2 = (env: Env, refreshToken: string) => issue(env, { grant_type: 'refresh_token', refresh_token: refreshToken });

// Postiz (and the engine's lookups) build `new TwitterApi({ appKey, appSecret, accessToken, accessSecret })`
// from the stored token's halves. For an OAuth 2.0 channel the halves are "oauth2" and the bearer token.
const maker = Object.getPrototypeOf((new TwitterApi('-') as any)._requestMaker);
const initializeToken = maker.initializeToken;
maker.initializeToken = function (token: any) {
  return initializeToken.call(this, token && typeof token === 'object' && token.accessToken === 'oauth2' && typeof token.accessSecret === 'string' ? token.accessSecret : token);
};
