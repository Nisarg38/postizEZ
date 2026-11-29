// Client credentials. Every caller (a server, a laptop, a sandbox) gets its own
// named token, stored hashed in R2 and revocable on its own.
//
//   token:  pez_<id>_<secret>        (shown once, never stored)
//   record: clients/<id>.json        { id, name, role, secretHash, ... }
//
// The first admin token is written straight to R2 by `postizez setup` using
// Cloudflare credentials, so the public Worker has no master password.
// ADMIN_TOKEN (an optional Worker secret) is a fallback for Deploy-button users.

export type Role = 'viewer' | 'scheduler' | 'publisher' | 'admin';
export const ROLES: Role[] = ['viewer', 'scheduler', 'publisher', 'admin'];

/** What each role adds: viewer reads; scheduler queues posts; publisher posts
 *  immediately and deletes live posts; admin issues tokens and connects accounts. */
export type Permission = 'read' | 'write' | 'publish' | 'admin';
const GRANTS: Record<Role, Permission[]> = {
  viewer: ['read'],
  scheduler: ['read', 'write'],
  publisher: ['read', 'write', 'publish'],
  admin: ['read', 'write', 'publish', 'admin'],
};

export type Client = {
  id: string;
  name: string;
  role: Role;
  secretHash: string; // sha256 hex of the secret part
  /** Account ids this client may use; omitted = all */
  accounts?: string[];
  /** Source IPs or IPv4 CIDRs this client may call from; omitted = any */
  allowIps?: string[];
  expiresAt?: string;
  createdAt: string;
  createdBy: string;
};

export type Principal = { name: string; role: Role; accounts?: string[]; expiresAt?: string };

export const can = (p: Principal, perm: Permission) => GRANTS[p.role].includes(perm);
export const mayUseAccount = (p: Principal, accountId: string) => !p.accounts || p.accounts.includes(accountId);

export function assertCan(p: Principal, perm: Permission) {
  if (!can(p, perm)) throw new HttpError(403, `"${p.name}" (${p.role}) may not ${perm}`);
}
export function assertAccount(p: Principal, accountId: string) {
  if (!mayUseAccount(p, accountId)) throw new HttpError(403, `"${p.name}" may not use account ${accountId}`);
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const TOKEN_RE = /^pez_([a-f0-9]{12})_([A-Za-z0-9_-]{20,})$/;

export async function sha256(text: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function equal(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export const COOKIE = 'postizez';

/** The bearer token; the dashboard cookie counts only for dashboard pages (`cookie: true`). */
export function tokenFrom(req: Request, { cookie: allowCookie = false } = {}) {
  const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) return bearer.trim();
  if (!allowCookie) return undefined;
  const cookie = req.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`))?.[1];
  return cookie ? decodeURIComponent(cookie) : undefined;
}

export async function authenticate(token: string | undefined, req: Request, env: Env): Promise<Principal | null> {
  if (!token) return null;
  if (env.ADMIN_TOKEN && equal(token, env.ADMIN_TOKEN)) return { name: 'admin-token', role: 'admin' };

  const m = token.match(TOKEN_RE);
  if (!m) return null;
  const obj = await env.BUCKET.get(`clients/${m[1]}.json`);
  if (!obj) return null;
  const c = (await obj.json()) as Client;
  if (!equal(await sha256(m[2]), c.secretHash)) return null;
  if (c.expiresAt && Date.parse(c.expiresAt) < Date.now()) return null;
  if (c.allowIps?.length) {
    const ip = req.headers.get('cf-connecting-ip') || '';
    if (!c.allowIps.some((rule) => ipMatches(ip, rule))) return null;
  }
  return { name: c.name, role: c.role, accounts: c.accounts, expiresAt: c.expiresAt };
}

function ipMatches(ip: string, rule: string) {
  if (!rule.includes('/')) return ip === rule;
  const [base, bitsText] = rule.split('/');
  const toInt = (v: string) => v.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !/^\d+\.\d+\.\d+\.\d+$/.test(base)) return false;
  const bits = Number(bitsText);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (toInt(ip) & mask) === (toInt(base) & mask);
}

const randomHex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
const randomSecret = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function parseTtl(ttl: string) {
  const m = ttl.match(/^(\d+)\s*(m|h|d)$/);
  if (!m) throw new HttpError(400, `bad ttl "${ttl}" (use e.g. 30m, 2h, 7d)`);
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'];
}

export async function issueClient(
  bucket: R2Bucket,
  by: Principal,
  args: { name: string; role: Role; accounts?: string[]; allowIps?: string[]; ttl?: string }
) {
  if (!args.name || !/^[\w.-]{1,64}$/.test(args.name)) throw new HttpError(400, 'name must be 1-64 letters, digits, ".", "_" or "-"');
  if (!ROLES.includes(args.role)) throw new HttpError(400, `role must be one of ${ROLES.join(', ')}`);
  // A client can't hand out more than it has: same or fewer accounts, and no later expiry.
  if (by.accounts) {
    const outside = (args.accounts?.length ? args.accounts : by.accounts).filter((a) => !by.accounts!.includes(a));
    if (outside.length) throw new HttpError(403, `"${by.name}" may not grant accounts it can't use: ${outside.join(', ')}`);
    if (!args.accounts?.length) args = { ...args, accounts: by.accounts };
  }
  let expiresAt: string | undefined = args.ttl ? new Date(Date.now() + parseTtl(args.ttl)).toISOString() : undefined;
  if (by.expiresAt && (!expiresAt || expiresAt > by.expiresAt)) expiresAt = by.expiresAt;
  const existing = await listClients(bucket);
  if (existing.some((c) => c.name === args.name)) throw new HttpError(409, `a client named "${args.name}" exists; revoke it first`);
  const id = randomHex(6);
  const secret = randomSecret();
  const client: Client = {
    id,
    name: args.name,
    role: args.role,
    secretHash: await sha256(secret),
    ...(args.accounts?.length ? { accounts: args.accounts } : {}),
    ...(args.allowIps?.length ? { allowIps: args.allowIps } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    createdAt: new Date().toISOString(),
    createdBy: by.name,
  };
  await bucket.put(`clients/${id}.json`, JSON.stringify(client, null, 2), { httpMetadata: { contentType: 'application/json' } });
  return { token: `pez_${id}_${secret}`, client: publicClient(client) };
}

export const publicClient = ({ secretHash, ...c }: Client) => ({
  ...c,
  expired: !!c.expiresAt && Date.parse(c.expiresAt) < Date.now(),
});

export async function listClients(bucket: R2Bucket) {
  const out: Client[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: 'clients/', cursor });
    for (const o of page.objects) {
      const got = await bucket.get(o.key);
      if (got) out.push((await got.json()) as Client);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

export async function revokeClient(bucket: R2Bucket, nameOrId: string) {
  const c = (await listClients(bucket)).find((x) => x.id === nameOrId || x.name === nameOrId);
  if (!c) throw new HttpError(404, `no client "${nameOrId}"`);
  await bucket.delete(`clients/${c.id}.json`);
  return { revoked: c.name };
}

/** Delete client records that expired over a day ago (called hourly by the cron). */
export async function pruneExpired(bucket: R2Bucket) {
  for (const c of await listClients(bucket)) {
    if (c.expiresAt && Date.parse(c.expiresAt) < Date.now() - 86_400_000) await bucket.delete(`clients/${c.id}.json`);
  }
}
