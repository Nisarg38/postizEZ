// Hourly cleanup, run by the cron at minute 0. Everything here is leftovers:
// expired tokens, abandoned logins, old idempotency keys and media no queued
// post still needs.
import { pruneExpired } from './auth';
import { type Post, getJSON, listKeys } from './storage';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Delete objects under `prefix` uploaded more than `ageMs` ago, unless `keep` says otherwise. */
async function deleteOlder(bucket: R2Bucket, prefix: string, ageMs: number, keep: (key: string) => boolean = () => false) {
  const cutoff = Date.now() - ageMs;
  let cursor: string | undefined;
  let deleted = 0;
  do {
    const page = await bucket.list({ prefix, cursor });
    const old = page.objects.filter((o) => o.uploaded.getTime() < cutoff && !keep(o.key)).map((o) => o.key);
    for (let i = 0; i < old.length; i += 1000) await bucket.delete(old.slice(i, i + 1000));
    deleted += old.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return deleted;
}

/** Media file names used by posts that haven't published yet (failed ones may be retried). */
async function mediaInUse(bucket: R2Bucket) {
  const used = new Set<string>();
  for (const prefix of ['queue/', 'pending/', 'failed/']) {
    for (const key of await listKeys(bucket, prefix, 10_000)) {
      const post = (await getJSON<Post>(bucket, key))?.value;
      for (const m of [...(post?.media || []), ...(post?.thread || []).flatMap((t) => t.media || [])]) {
        for (const url of [m.url, m.thumbnail]) {
          const file = url?.match(/\/media\/([\w.-]+)$/)?.[1];
          if (file) used.add(`media/${file}`);
        }
      }
    }
  }
  return used;
}

export async function housekeeping(bucket: R2Bucket, env: Env) {
  await pruneExpired(bucket);
  const out: Record<string, number> = {
    oauth: await deleteOlder(bucket, 'oauth/', HOUR),
    tickets: await deleteOlder(bucket, 'tickets/', HOUR),
    idem: await deleteOlder(bucket, 'idem/', 7 * DAY),
  };
  const days = Number(env.MEDIA_RETENTION_DAYS ?? 30);
  if (days > 0) {
    const used = await mediaInUse(bucket);
    out.media = await deleteOlder(bucket, 'media/', days * DAY, (key) => used.has(key));
  }
  return out;
}
