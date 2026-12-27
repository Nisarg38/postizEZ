// Every operation postizEZ offers, in one table. The HTTP API (/api/<name>),
// the MCP server (/mcp) and the CLI are all generated from it, and each entry
// declares the permission it needs.
import {
  type Permission, type Principal, type Role, HttpError, ROLES,
  assertAccount, assertCan, can, issueClient, listClients, mayUseAccount, publicClient, revokeClient, sha256,
} from './auth';
import { PLATFORMS, appKeys, configured, provider, validatePost, withDefaults } from './platforms';
import { deletePublished } from './platforms/delete';
import { editPublished, insights } from './platforms/meta-extras';
import { errText } from './platforms/publish';
import { publishOne, refreshAccount } from './scheduler';
import {
  type Account, type Found, type Media, type Post, type PostStatus, STATUSES,
  deletePost, findPost, getJSON, listKeys, lockPost, movePost, newId, now, putJSON,
} from './storage';

export type Ctx = { bucket: R2Bucket; env: Env; origin: string; who: Principal; version: string; postiz: string };

type Schema = Record<string, unknown>;
type Operation = {
  perm: Permission;
  /** MCP tool name and description; the HTTP API uses the table key */
  tool: string;
  description: string;
  input?: Schema;
  required?: string[];
  run: (ctx: Ctx, args: any) => Promise<unknown>;
};

/** Media postizEZ accepts and serves: the formats the platforms take. */
export const MEDIA_TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
};
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const media: Schema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      url: { type: 'string' }, type: { enum: ['image', 'video'] }, alt: { type: 'string' },
      thumbnail: { type: 'string', description: 'Image URL for a video thumbnail (Reddit videos need one)' },
    },
    required: ['url'],
  },
  description: 'Public media URLs (use upload_media for local files). Instagram needs at least one.',
};
const postInput: Schema = {
  account: { type: 'string', description: 'Account id from list_accounts, e.g. "facebook:1234"' },
  text: { type: 'string' },
  media,
  thread: {
    type: 'array',
    items: { type: 'object', properties: { text: { type: 'string' }, media }, required: ['text'] },
    description: 'Follow-up posts: an X thread, or comments under the post elsewhere',
  },
  settings: {
    type: 'object',
    description:
      'Platform options, passed to Postiz unchanged. reddit (required): {subreddit:[{value:{subreddit,title,type:"self"|"link"|"media",is_flair_required:false}}]}; facebook: {post_type:"post"|"story", title (video title), url (link preview card, text posts), place:"<Page id of a place>", as_reel:false (a single video normally posts as a Reel with media[0].thumbnail as cover)}; instagram: {post_type:"post"|"story"} (default "post"), collaborators:[{label:"username"}] (up to 3), is_trial_reel:true + graduation_strategy:"MANUAL"|"SS_PERFORMANCE" (single video only), location_id:"<Page id of a place>", user_tags:[{username, x?, y?}] (x,y 0-1 on images), audio:{id (from search_audio), audio_volume?, video_volume?} (a song on a reel; volumes 0-100), poll:["A","B"] (2-4 answers; the caption is the question); facebook reels and instagram: is_ai_generated:true (the AI label); x: {who_can_reply_post:"everyone"|"following"|"mentionedUsers"|"subscribers"|"verified"} (default "everyone")',
  },
  idempotencyKey: {
    type: 'string',
    description: 'Any unique string for this post. Sending the same key again (e.g. after a timeout) returns the first post instead of creating another. Kept 7 days.',
  },
};
const idInput: Schema = { id: { type: 'string', description: 'Post id' } };

type PostInput = {
  account: string; text: string; at?: string; media?: Media[]; thread?: Post['thread'];
  settings?: Record<string, unknown>; idempotencyKey?: string;
};

const publicAccount = ({ token, refreshToken, ...a }: Account) => ({ ...a, health: health(a) });

function health(a: Omit<Account, 'token'>) {
  if (a.needsPage) return 'needs a page chosen: connect it again';
  if (a.needsReconnect) return `reconnect needed: ${a.needsReconnect}`;
  if (a.expiresAt && Date.parse(a.expiresAt) < Date.now() && !a.refreshToken) return 'token expired: reconnect needed';
  return 'ok';
}

async function connectedAccounts(bucket: R2Bucket) {
  const all = await Promise.all((await listKeys(bucket, 'accounts/')).map(async (k) => (await getJSON<Account>(bucket, k))?.value));
  return all.filter((a): a is Account => !!a);
}

async function visiblePost(ctx: Ctx, id: string) {
  const found = await findPost(ctx.bucket, String(id || ''));
  if (!found || !mayUseAccount(ctx.who, found.value.account)) throw new HttpError(404, `no post ${id}`);
  return found;
}

/** Claim a post for an edit, or explain why it can't change right now. */
async function lockForEdit(ctx: Ctx, found: Found) {
  const locked = await lockPost(ctx.bucket, found);
  if (!locked) throw new HttpError(409, `post ${found.value.id} changed while editing (it may be publishing); check get_post and try again`);
  return locked;
}

function parseTime(at: unknown) {
  const d = new Date(String(at));
  if (typeof at !== 'string' || isNaN(d.getTime())) throw new HttpError(400, `bad time "${at}" (use ISO 8601, e.g. 2026-12-01T09:00:00Z)`);
  return d.toISOString();
}

async function checkContent(platform: string, d: Pick<Post, 'text' | 'media' | 'thread' | 'settings'>) {
  if (typeof d.text !== 'string') throw new HttpError(400, 'text must be a string');
  for (const m of [...(d.media || []), ...(d.thread || []).flatMap((t) => t.media || [])]) {
    if (!m || typeof m.url !== 'string' || !/^https?:\/\//.test(m.url)) throw new HttpError(400, `media url must be a public http(s) URL: ${m?.url}`);
  }
  const problems = await validatePost(platform, d);
  if (problems.length) throw new HttpError(400, `${platform} would reject this post: ${problems.join('; ')}`);
}

const idemKey = async (ctx: Ctx, key: string) => `idem/${await sha256(`${ctx.who.name}\n${key}`)}.json`;

async function schedule(ctx: Ctx, args: PostInput): Promise<Post> {
  if (!args.account || typeof args.text !== 'string') throw new HttpError(400, 'account and text are required');
  assertAccount(ctx.who, args.account);
  const account = (await getJSON<Account>(ctx.bucket, `accounts/${args.account}.json`))?.value;
  if (!account) throw new HttpError(404, `account "${args.account}" is not connected`);

  let idem: string | undefined;
  if (args.idempotencyKey) {
    idem = await idemKey(ctx, String(args.idempotencyKey));
    const seen = (await getJSON<{ id: string }>(ctx.bucket, idem))?.value;
    const earlier = seen && (await findPost(ctx.bucket, seen.id));
    if (earlier) return earlier.value;
  }

  const settings = withDefaults(account.platform, args.settings);
  await checkContent(account.platform, { text: args.text, media: args.media, thread: args.thread, settings });
  const post: Post = {
    v: 1, id: newId(), account: args.account, text: args.text, media: args.media, thread: args.thread,
    settings, at: args.at ? parseTime(args.at) : now(), status: 'queue', createdAt: now(), updatedAt: now(), createdBy: ctx.who.name,
  };
  await movePost(ctx.bucket, null, post);
  if (idem) await putJSON(ctx.bucket, idem, { id: post.id, createdAt: now() });
  return post;
}

export const OPERATIONS: Record<string, Operation> = {
  // ── read ──────────────────────────────────────────────────────────────────
  status: {
    perm: 'read', tool: 'get_status',
    description: 'Setup status: which platforms are configured, connected accounts and their health, your role, and the next setup steps. Call this first.',
    async run(ctx) {
      const accounts = (await connectedAccounts(ctx.bucket)).filter((a) => mayUseAccount(ctx.who, a.id));
      const platforms = PLATFORMS.map((p) => ({
        platform: p,
        appConfigured: configured(p, ctx.env as any),
        appSecrets: appKeys[p],
        redirectUrl: `${ctx.origin}/integrations/social/${p}`,
        accounts: accounts.filter((a) => a.platform === p).length,
      }));
      const nextSteps: string[] = [];
      for (const p of platforms) {
        if (!p.appConfigured) nextSteps.push(`${p.platform}: create a developer app (docs/browser-playbook.md) with redirect URL ${p.redirectUrl}, then set Worker secrets ${p.appSecrets.join(', ')}`);
        else if (!p.accounts) nextSteps.push(`${p.platform}: connect an account — an admin calls connect_account {platform:"${p.platform}"} and gives the link to the owner`);
      }
      for (const a of accounts) {
        if (health(a) !== 'ok') nextSteps.push(`${a.name} (${a.id}): ${health(a)} — an admin calls connect_account {platform:"${a.platform}"}`);
      }
      return {
        url: ctx.origin, version: ctx.version, postiz: ctx.postiz, you: ctx.who, platforms,
        accounts: accounts.map((a) => ({ id: a.id, name: a.name, health: health(a) })),
        nextSteps, ready: accounts.some((a) => health(a) === 'ok'),
      };
    },
  },
  accounts: {
    perm: 'read', tool: 'list_accounts', description: 'Connected social accounts you may post to, with their ids and health',
    async run(ctx) {
      return { accounts: (await connectedAccounts(ctx.bucket)).filter((a) => mayUseAccount(ctx.who, a.id)).map(publicAccount) };
    },
  },
  list: {
    perm: 'read', tool: 'list_posts', description: 'Posts by status. queue = scheduled (soonest first); others newest first.',
    input: { status: { enum: ['queue', 'pending', 'done', 'failed', 'all'] }, limit: { type: 'number', description: 'Default 50, max 200' } },
    async run(ctx, args: { status?: PostStatus | 'all'; limit?: number }) {
      if (args.status && args.status !== 'all' && !STATUSES.includes(args.status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}, all`);
      const statuses = !args.status || args.status === 'all' ? STATUSES : [args.status];
      const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));
      const posts: Post[] = [];
      for (const s of statuses) {
        // Keys sort the way we list them (see storage.ts), so stop early.
        let cursor: string | undefined;
        do {
          const page = await ctx.bucket.list({ prefix: `${s}/`, cursor, limit: 200 });
          for (const o of page.objects) {
            if (posts.length >= limit) break;
            const got = await getJSON<Post>(ctx.bucket, o.key); // may have moved since listing
            if (got && mayUseAccount(ctx.who, got.value.account)) posts.push(got.value);
          }
          cursor = page.truncated && posts.length < limit ? page.cursor : undefined;
        } while (cursor);
      }
      return { posts };
    },
  },
  get: {
    perm: 'read', tool: 'get_post', description: 'One post with its status, live URL or error', input: idInput, required: ['id'],
    async run(ctx, args: { id: string }) {
      return (await visiblePost(ctx, args.id)).value;
    },
  },
  searchAudio: {
    perm: 'read', tool: 'search_audio',
    description: 'Find a song or original sound to put on an Instagram reel (settings.audio). Lists only what Meta clears for apps, which can differ from the Instagram app. Without a query: what is trending.',
    input: {
      account: { type: 'string', description: 'Instagram account id from list_accounts' },
      query: { type: 'string', description: 'Title or artist' },
      type: { enum: ['music', 'original_sound'], description: 'Default music' },
    },
    required: ['account'],
    async run(ctx, args: { account: string; query?: string; type?: 'music' | 'original_sound' }) {
      assertAccount(ctx.who, args.account);
      const account = (await getJSON<Account>(ctx.bucket, `accounts/${args.account}.json`))?.value;
      if (!account) throw new HttpError(404, `account "${args.account}" is not connected`);
      if (account.platform !== 'instagram') throw new HttpError(400, 'songs can only be added to Instagram reels');
      if (args.type !== undefined && !['music', 'original_sound'].includes(args.type)) throw new HttpError(400, 'type must be music or original_sound');
      // Postiz's own search; it knows which of its two stored Instagram tokens Meta wants.
      const instagram = provider('instagram') as any;
      try {
        return { audio: await instagram.audioSearch(account.token, { q: args.query ? String(args.query) : undefined, type: args.type }, account.internalId) };
      } catch (err) {
        throw new HttpError(502, `Instagram refused the search: ${errText(err)}`);
      }
    },
  },
  insights: {
    perm: 'read', tool: 'get_insights',
    description: 'How a published Facebook or Instagram post is doing: views, reach, likes, comments, shares, saves, and for reels watch time (ms) and skip rate, by Meta\'s metric names. Numbers can lag by up to 48 hours.',
    input: idInput, required: ['id'],
    async run(ctx, args: { id: string }) {
      const post = (await visiblePost(ctx, args.id)).value;
      if (post.status !== 'done' || !post.result?.postId || post.deletedAt) throw new HttpError(409, `post ${args.id} is not live`);
      const account = (await getJSON<Account>(ctx.bucket, `accounts/${post.account}.json`))?.value;
      if (!account) throw new HttpError(404, `account "${post.account}" is not connected`);
      if (!['facebook', 'instagram'].includes(account.platform)) throw new HttpError(409, `insights are not supported for ${account.platform}`);
      try {
        return { id: post.id, account: post.account, url: post.result.url, publishedAt: post.at, ...(await insights(account, post.result.postId, post)) };
      } catch (err) {
        throw new HttpError(502, errText(err));
      }
    },
  },

  // ── write (queue only) ────────────────────────────────────────────────────
  schedule: {
    perm: 'write', tool: 'schedule_post',
    description: "Schedule a post. Omit `at` to publish on the next cron run (within a minute). It's checked against the platform's rules first.",
    input: { ...postInput, at: { type: 'string', description: 'ISO 8601 time, e.g. 2026-12-01T09:00:00Z' } }, required: ['account', 'text'],
    run: schedule,
  },
  update: {
    perm: 'write', tool: 'update_post', description: 'Change a scheduled post (text, time, media, thread, settings)',
    input: { ...idInput, text: postInput.text, media, thread: postInput.thread, settings: postInput.settings, at: { type: 'string' } }, required: ['id'],
    async run(ctx, args: { id: string } & Partial<PostInput>) {
      const found = await visiblePost(ctx, args.id);
      const post = { ...found.value };
      if (post.status !== 'queue' || post.claimedAt) throw new HttpError(409, `post ${args.id} is ${post.claimedAt ? 'publishing' : post.status}; only scheduled posts can change`);
      if (args.account && args.account !== post.account) throw new HttpError(400, 'cannot move a post to another account; cancel and reschedule');
      for (const k of ['text', 'media', 'thread', 'settings'] as const) if (args[k] !== undefined) (post as any)[k] = args[k];
      if (args.at !== undefined) post.at = parseTime(args.at);
      const account = (await getJSON<Account>(ctx.bucket, `accounts/${post.account}.json`))?.value;
      if (account) {
        post.settings = withDefaults(account.platform, post.settings);
        await checkContent(account.platform, post);
      }
      await lockForEdit(ctx, found);
      delete post.claimedAt;
      await movePost(ctx.bucket, found.key, post);
      return post;
    },
  },
  cancel: {
    perm: 'write', tool: 'cancel_post', description: 'Delete a scheduled or failed post (not yet published)', input: idInput, required: ['id'],
    async run(ctx, args: { id: string }) {
      const found = await visiblePost(ctx, args.id);
      if ((found.value.status !== 'queue' && found.value.status !== 'failed') || found.value.claimedAt) {
        throw new HttpError(409, `post ${args.id} is ${found.value.claimedAt ? 'publishing' : found.value.status}`);
      }
      await lockForEdit(ctx, found);
      await deletePost(ctx.bucket, found.key, found.value.id);
      return { deleted: args.id };
    },
  },
  retry: {
    perm: 'write', tool: 'retry_post', description: 'Requeue a failed post, optionally at a new time',
    input: { ...idInput, at: { type: 'string' } }, required: ['id'],
    async run(ctx, args: { id: string; at?: string }) {
      const found = await visiblePost(ctx, args.id);
      if (found.value.status !== 'failed') throw new HttpError(409, `post ${args.id} is ${found.value.status}, not failed`);
      const post: Post = { ...found.value, status: 'queue', at: args.at ? parseTime(args.at) : now(), attempts: 0 };
      delete post.error;
      delete post.claimedAt;
      delete post.checkErrors;
      await lockForEdit(ctx, found);
      await movePost(ctx.bucket, found.key, post);
      return post;
    },
  },
  uploadMedia: {
    perm: 'write', tool: 'upload_media',
    description: `Upload an image or video (base64; ${Object.keys(MEDIA_TYPES).join(', ')}; up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB) and get a public URL to use in \`media\``,
    input: { filename: { type: 'string', description: 'The extension decides the type, e.g. photo.jpg' }, base64: { type: 'string' } }, required: ['filename', 'base64'],
    async run(ctx, args: { filename: string; base64?: string; body?: ArrayBuffer }) {
      const ext = String(args.filename || '').split('.').pop()!.toLowerCase();
      const type = MEDIA_TYPES[ext];
      if (!type) throw new HttpError(415, `only ${Object.keys(MEDIA_TYPES).join(', ')} files can be uploaded`);
      let bytes: Uint8Array;
      try {
        bytes = args.body ? new Uint8Array(args.body) : Uint8Array.from(atob(args.base64 || ''), (c) => c.charCodeAt(0));
      } catch {
        throw new HttpError(400, 'base64 is not valid base64');
      }
      if (!bytes.length) throw new HttpError(400, 'the file is empty');
      if (bytes.length > MAX_UPLOAD_BYTES) throw new HttpError(413, `the file is over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
      const file = `${newId()}.${ext}`;
      await ctx.bucket.put(`media/${file}`, bytes, { httpMetadata: { contentType: type } });
      return { url: `${ctx.origin}/media/${file}`, type: type.startsWith('video/') ? 'video' : 'image' };
    },
  },

  // ── publish (immediate, visible effects) ─────────────────────────────────
  postNow: {
    perm: 'publish', tool: 'post_now', description: 'Publish immediately and return the live URL', input: postInput, required: ['account', 'text'],
    async run(ctx, args: PostInput) {
      const post = await schedule(ctx, { ...args, at: undefined });
      if (post.status === 'queue') {
        const found = await findPost(ctx.bucket, post.id);
        if (found) await publishOne(ctx.bucket, found.key);
      }
      return (await visiblePost(ctx, post.id)).value;
    },
  },
  deletePublished: {
    perm: 'publish', tool: 'delete_published',
    description: "Remove a published post from the platform (Facebook, X, Reddit). Instagram's API doesn't allow it.",
    input: idInput, required: ['id'],
    async run(ctx, args: { id: string }) {
      const found = await visiblePost(ctx, args.id);
      const post = found.value;
      if (post.status !== 'done' || !post.result?.postId) throw new HttpError(409, `post ${args.id} is not published`);
      if (post.deletedAt) return post;
      let account = (await getJSON<Account>(ctx.bucket, `accounts/${post.account}.json`))?.value;
      if (!account) throw new HttpError(404, `account "${post.account}" is not connected`);
      if (account.expiresAt && Date.parse(account.expiresAt) < Date.now() + 60_000) account = (await refreshAccount(ctx.bucket, account)) || account;
      await deletePublished(account, post.result.postId, ctx.env);
      post.deletedAt = now();
      await putJSON(ctx.bucket, found.key, post);
      return post;
    },
  },

  editPublished: {
    perm: 'publish', tool: 'edit_published',
    description: "Change the text of a published Facebook post or reel. Instagram's API doesn't allow editing.",
    input: { ...idInput, text: { type: 'string', description: 'The new text' } }, required: ['id', 'text'],
    async run(ctx, args: { id: string; text: string }) {
      if (typeof args.text !== 'string' || !args.text.trim()) throw new HttpError(400, 'text is required');
      const found = await visiblePost(ctx, args.id);
      const post = found.value;
      if (post.status !== 'done' || !post.result?.postId || post.deletedAt) throw new HttpError(409, `post ${args.id} is not live`);
      const account = (await getJSON<Account>(ctx.bucket, `accounts/${post.account}.json`))?.value;
      if (!account) throw new HttpError(404, `account "${post.account}" is not connected`);
      if (account.platform !== 'facebook') throw new HttpError(409, account.platform === 'instagram' ? "Instagram's API doesn't allow editing a published post" : `editing is not supported for ${account.platform}`);
      await editPublished(account, post.result.postId, args.text);
      post.text = args.text;
      post.editedAt = now();
      await putJSON(ctx.bucket, found.key, post);
      return post;
    },
  },

  // ── admin ─────────────────────────────────────────────────────────────────
  connectLink: {
    perm: 'admin', tool: 'connect_account',
    description: 'Create a one-time link (valid 30 min) that connects or reconnects a social account. Give it to the account owner to open in their browser; then poll list_accounts.',
    input: { platform: { enum: PLATFORMS } }, required: ['platform'],
    async run(ctx, args: { platform: string }) {
      if (!PLATFORMS.includes(args.platform)) throw new HttpError(400, `platform must be one of ${PLATFORMS.join(', ')}`);
      if (!configured(args.platform, ctx.env as any)) throw new HttpError(409, `${args.platform} has no app keys yet; see get_status`);
      const ticket = newId() + newId();
      const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
      await putJSON(ctx.bucket, `tickets/${ticket}.json`, { platform: args.platform, expiresAt, createdBy: ctx.who.name });
      return { url: `${ctx.origin}/connect/${args.platform}?ticket=${ticket}`, expiresAt };
    },
  },
  disconnectAccount: {
    perm: 'admin', tool: 'disconnect_account',
    description: "Remove a connected account and its stored tokens. Its scheduled posts will fail until it's reconnected. To fully revoke access, also remove the app in the platform's settings.",
    input: { account: { type: 'string', description: 'Account id from list_accounts' } }, required: ['account'],
    async run(ctx, args: { account: string }) {
      assertAccount(ctx.who, args.account);
      const key = `accounts/${args.account}.json`;
      if (!(await getJSON<Account>(ctx.bucket, key))) throw new HttpError(404, `account "${args.account}" is not connected`);
      await ctx.bucket.delete(key);
      return { disconnected: args.account };
    },
  },
  createClient: {
    perm: 'admin', tool: 'create_client_token',
    description: "Issue a token for another client (server, laptop, sandbox). The token is shown once. Use the narrowest role, accounts and ttl that work; it can't exceed yours.",
    input: {
      name: { type: 'string', description: 'Unique, e.g. "laptop-cursor" or "sandbox-run-42"' },
      role: { enum: ROLES, description: 'viewer: read · scheduler: queue posts · publisher: + post now / delete live posts · admin: + tokens and connections' },
      accounts: { type: 'array', items: { type: 'string' }, description: 'Limit to these account ids' },
      allowIps: { type: 'array', items: { type: 'string' }, description: 'Limit to these source IPs or IPv4 CIDRs' },
      ttl: { type: 'string', description: 'Expire after e.g. "2h", "7d"' },
    },
    required: ['name', 'role'],
    async run(ctx, args: { name: string; role: Role; accounts?: string[]; allowIps?: string[]; ttl?: string }) {
      return issueClient(ctx.bucket, ctx.who, args);
    },
  },
  listClients: {
    perm: 'admin', tool: 'list_client_tokens', description: 'Clients that hold tokens (secrets are never shown)',
    async run(ctx) {
      return { clients: (await listClients(ctx.bucket)).map(publicClient) };
    },
  },
  revokeClient: {
    perm: 'admin', tool: 'revoke_client_token', description: 'Revoke a client token immediately', input: { name: { type: 'string', description: 'Client name or id' } }, required: ['name'],
    async run(ctx, args: { name: string }) {
      return revokeClient(ctx.bucket, args.name);
    },
  },
};

/** Run an operation by table key or MCP tool name, enforcing its permission. */
export async function runOperation(ctx: Ctx, name: string, args: unknown) {
  const op = OPERATIONS[name] ?? Object.values(OPERATIONS).find((o) => o.tool === name);
  if (!op) throw new HttpError(404, `unknown operation ${name}`);
  assertCan(ctx.who, op.perm);
  return op.run(ctx, args && typeof args === 'object' ? args : {});
}

export const operationsFor = (who: Principal) => Object.values(OPERATIONS).filter((o) => can(who, o.perm));
