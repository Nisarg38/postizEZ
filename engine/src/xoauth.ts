// X's OAuth 1.0a sign-in, done by the engine itself with plain signed requests.
//
// Postiz signs in through twitter-api-v2, which talks to api.x.com, sends the parameters as a form body
// and asks for `x_auth_access_type`. From a Worker, X answered that token exchange with HTTP 500 for
// every real approval. The three calls below are the ones that are known to work: api.twitter.com, every
// OAuth parameter in the Authorization header, nothing else. The tokens they return are the same kind
// Postiz stores ("<token>:<secret>") and publishes with.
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
