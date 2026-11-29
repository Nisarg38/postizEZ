// All state lives in one R2 bucket. Layout (the public contract — v1):
//
//   queue/<at ISO>__<id>.json       scheduled; sorts by publish time, so the cron
//                                   stops at the first future key
//   pending/<updated ISO>__<id>.json  accepted by the platform, still processing
//   done/<rev>__<id>.json           published (result.postId / result.url)
//   failed/<rev>__<id>.json         gave up (error)
//                                   <rev> = REV_BASE - updated ms, so newest lists first
//   index/<id>                      the post's current key (for lookups by id)
//   accounts/<id>.json              connected account + tokens
//   media/<id>.<ext>                uploaded media, served publicly at /media/<file>
//   oauth/<state>.json              OAuth handshake state (deleted after 1 hour)
//   tickets/<id>.json               one-time connect links (deleted after 1 hour)
//   idem/<hash>.json                idempotency keys (deleted after 7 days)
//   clients/<id>.json               client tokens (hashed), see auth.ts

export type PostStatus = 'queue' | 'pending' | 'done' | 'failed';
export const STATUSES: PostStatus[] = ['queue', 'pending', 'done', 'failed'];

export type Media = { url: string; type?: 'image' | 'video'; alt?: string; thumbnail?: string };

export type Post = {
  v: 1;
  id: string;
  account: string; // Account.id
  text: string;
  media?: Media[];
  /** Follow-up posts: an X thread, or comments under the post elsewhere */
  thread?: { text: string; media?: Media[] }[];
  /** Passed through as Postiz's provider settings (e.g. reddit subreddit/title, facebook post_type) */
  settings?: Record<string, unknown>;
  at: string; // ISO time to publish
  status: PostStatus;
  createdAt: string;
  updatedAt: string;
  /** Name of the client (token) that created the post */
  createdBy?: string;
  claimedAt?: string;
  attempts?: number;
  /** Consecutive failed status checks while pending */
  checkErrors?: number;
  pendingData?: unknown;
  result?: { postId: string; url: string };
  error?: string;
  /** Set when the published post was deleted from the platform */
  deletedAt?: string;
  /** Set when the published post's text was edited on the platform */
  editedAt?: string;
};

export type Account = {
  id: string; // `${platform}:${internalId}`
  platform: string;
  internalId: string;
  name: string;
  username?: string;
  picture?: string;
  token: string;
  refreshToken?: string;
  expiresAt?: string;
  connectedAt: string;
  /** Set while a two-step provider (Facebook/Instagram) waits for a page choice */
  needsPage?: boolean;
  /** Set when the platform rejected the token and a refresh did not help */
  needsReconnect?: string;
};

export const now = () => new Date().toISOString();
export const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);

export async function getJSON<T>(b: R2Bucket, key: string) {
  const o = await b.get(key);
  return o ? { value: (await o.json()) as T, etag: o.etag } : null;
}

/** Write; with `etag`, only if the object is unchanged (compare-and-swap). */
export async function putJSON(b: R2Bucket, key: string, value: unknown, etag?: string) {
  const res = await b.put(key, JSON.stringify(value, null, 2), {
    httpMetadata: { contentType: 'application/json' },
    ...(etag ? { onlyIf: { etagMatches: etag } } : {}),
  });
  return res !== null;
}

export async function listKeys(b: R2Bucket, prefix: string, limit = 1000) {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await b.list({ prefix, cursor, limit: Math.min(1000, limit - keys.length) });
    keys.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && keys.length < limit);
  return keys;
}

/** R2 lists keys in ascending order; subtracting from this makes done/ and failed/ list newest first. */
const REV_BASE = 1e14;
const rev = (iso: string) => String(REV_BASE - Date.parse(iso)).padStart(14, '0');

export const postKey = (p: Pick<Post, 'status' | 'at' | 'id' | 'updatedAt'>) => {
  if (p.status === 'queue') return `queue/${new Date(p.at).toISOString()}__${p.id}.json`;
  if (p.status === 'pending') return `pending/${new Date(p.updatedAt).toISOString()}__${p.id}.json`;
  return `${p.status}/${rev(p.updatedAt)}__${p.id}.json`;
};
export const idFromKey = (key: string) => key.split('/').pop()!.replace(/\.json$/, '').split('__').pop()!;

export type Found = { key: string; value: Post; etag: string };

/** Find a post by id: through index/<id>, or by scanning if the index is missing. */
export async function findPost(b: R2Bucket, id: string): Promise<Found | null> {
  if (!/^[a-f0-9]{12}$/.test(id)) return null;
  const pointer = await b.get(`index/${id}`);
  if (pointer) {
    const key = await pointer.text();
    const got = await getJSON<Post>(b, key);
    if (got?.value.id === id) return { key, ...got };
  }
  for (const status of STATUSES) {
    const key = (await listKeys(b, `${status}/`, 10_000)).find((k) => idFromKey(k) === id);
    const got = key && (await getJSON<Post>(b, key));
    if (got) {
      await b.put(`index/${id}`, key);
      return { key, ...got };
    }
  }
  return null;
}

/** Write a post under its key for its status, update the index, and remove the old key. */
export async function movePost(b: R2Bucket, fromKey: string | null, post: Post) {
  post.updatedAt = now();
  const to = postKey(post);
  await putJSON(b, to, post);
  await b.put(`index/${post.id}`, to);
  if (fromKey && to !== fromKey) await b.delete(fromKey);
  return to;
}

export async function deletePost(b: R2Bucket, key: string, id: string) {
  await b.delete([key, `index/${id}`]);
}

/**
 * Take a post for an edit: mark it claimed only if nobody changed it since it
 * was read. The cron skips claimed posts, so the edit cannot race a publish.
 */
export async function lockPost(b: R2Bucket, found: Found) {
  const locked = { ...found.value, claimedAt: now() };
  if (!(await putJSON(b, found.key, locked, found.etag))) return null;
  return locked;
}
