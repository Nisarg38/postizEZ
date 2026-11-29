// "Connect account" — Postiz's own OAuth code (generateAuthUrl / authenticate /
// pages / fetchPageInformation), with R2 instead of Postgres.
import { provider } from './index';
import { type Account, getJSON, newId, now, putJSON } from '../storage';

/** One-time connect links from connect_account: valid once, for 30 minutes. */
export async function consumeTicket(bucket: R2Bucket, ticket: string, platform: string) {
  if (!/^[a-f0-9]{24}$/.test(ticket)) return false;
  const t = (await getJSON<{ platform: string; expiresAt: string }>(bucket, `tickets/${ticket}.json`))?.value;
  if (!t) return false;
  await bucket.delete(`tickets/${ticket}.json`);
  return t.platform === platform && Date.parse(t.expiresAt) > Date.now();
}

type Handshake = { platform: string; codeVerifier: string; createdAt: string };
type PagePick = { platform: string; token: string; refreshToken?: string; pages: any[]; createdAt: string };

/** A login has this long to finish; the hourly cleanup deletes what's left. */
const LOGIN_MS = 60 * 60_000;
const fresh = (createdAt?: string) => !!createdAt && Date.now() - Date.parse(createdAt) < LOGIN_MS;

export async function startConnect(bucket: R2Bucket, platform: string) {
  const { url, codeVerifier, state } = await provider(platform).generateAuthUrl();
  await putJSON(bucket, `oauth/${state}.json`, { platform, codeVerifier, createdAt: now() } satisfies Handshake);
  return Response.redirect(url, 302);
}

/** Redirect target registered in each developer app: <origin>/integrations/social/<platform> (Postiz's path). */
export async function finishConnect(bucket: R2Bucket, platform: string, q: URLSearchParams) {
  const state = q.get('state') || q.get('oauth_token') || ''; // X (OAuth 1.0a) uses oauth_token / oauth_verifier
  const code = q.get('code') || q.get('oauth_verifier') || '';
  const hs = state && /^[\w-]{6,200}$/.test(state) ? (await getJSON<Handshake>(bucket, `oauth/${state}.json`))?.value : undefined;
  if (state) await bucket.delete(`oauth/${state}.json`);
  if (!hs || hs.platform !== platform || !fresh(hs.createdAt)) throw new Error('This connect link expired or was already used. Ask for a new one.');
  if (q.get('error')) throw new Error(`${platform} said: ${q.get('error_description') || q.get('error')}`);

  const p = provider(platform);
  const auth = await p.authenticate({ code, codeVerifier: hs.codeVerifier });
  if (typeof auth === 'string') throw new Error(auth);

  if (p.isBetweenSteps) {
    // Facebook/Instagram: the login is a user; the account we post as is a Page.
    // The page choice gets its own long random id: Postiz's OAuth state is only 6 characters.
    const pages = await (p as any).pages(auth.accessToken);
    const pick = newId() + newId();
    await putJSON(bucket, `oauth/pick-${pick}.json`, { platform, token: auth.accessToken, refreshToken: auth.refreshToken, pages, createdAt: now() } satisfies PagePick);
    return { pick: { state: pick, platform, pages: pages as any[] } };
  }
  const account = await save(bucket, {
    platform, internalId: String(auth.id), name: auth.name || auth.username, username: auth.username, picture: auth.picture,
    token: auth.accessToken, refreshToken: auth.refreshToken,
    expiresAt: auth.expiresIn ? new Date(Date.now() + auth.expiresIn * 1000).toISOString() : undefined,
  });
  return { account };
}

export async function pickPage(bucket: R2Bucket, state: string, index: number) {
  if (!/^[a-f0-9]{24}$/.test(state)) throw new Error('This page choice expired. Ask for a new connect link.');
  const pick = (await getJSON<PagePick>(bucket, `oauth/pick-${state}.json`))?.value;
  const page = pick?.pages[index];
  if (!pick || !page || !fresh(pick.createdAt)) throw new Error('This page choice expired. Ask for a new connect link.');
  const info = await provider(pick.platform).fetchPageInformation!(pick.token, { ...page, page: page.id });
  await bucket.delete(`oauth/pick-${state}.json`);
  return save(bucket, {
    platform: pick.platform, internalId: String(info.id), name: info.name, username: info.username,
    picture: info.picture, token: info.access_token, // Page tokens from a long-lived user token don't expire
  });
}

async function save(bucket: R2Bucket, a: Omit<Account, 'id' | 'connectedAt'>) {
  const account: Account = { ...a, id: `${a.platform}:${a.internalId}`, connectedAt: now() };
  await putJSON(bucket, `accounts/${account.id}.json`, account);
  return account;
}
