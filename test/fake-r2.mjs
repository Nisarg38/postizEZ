// A small in-memory R2Bucket: enough of get/put/delete/list (with etag
// conditions) to unit-test storage.ts and auth.ts without Cloudflare.
export function fakeR2() {
  const objects = new Map();
  let n = 0;
  const obj = (key, o) => ({
    key,
    etag: o.etag,
    httpEtag: `"${o.etag}"`,
    uploaded: o.uploaded,
    httpMetadata: o.httpMetadata,
    text: async () => o.body,
    json: async () => JSON.parse(o.body),
  });
  return {
    objects,
    async get(key) {
      const o = objects.get(key);
      return o ? obj(key, o) : null;
    },
    async put(key, value, opts = {}) {
      const cur = objects.get(key);
      if (opts.onlyIf?.etagMatches && cur?.etag !== opts.onlyIf.etagMatches) return null;
      const o = { body: typeof value === 'string' ? value : new TextDecoder().decode(value), etag: `e${++n}`, uploaded: new Date(), httpMetadata: opts.httpMetadata };
      objects.set(key, o);
      return obj(key, o);
    },
    async delete(keys) {
      for (const k of [].concat(keys)) objects.delete(k);
    },
    async list({ prefix = '', cursor, limit = 1000 } = {}) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = keys.slice(start, start + limit);
      const truncated = start + limit < keys.length;
      return { objects: page.map((k) => obj(k, objects.get(k))), truncated, cursor: truncated ? String(start + limit) : undefined };
    },
  };
}
