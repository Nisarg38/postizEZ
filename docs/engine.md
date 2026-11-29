# The engine Worker

`engine/` is a second, separately deployed Worker: a **stateless RPC Worker for embedding postizEZ's publishing in another Worker**. It exposes Postiz's providers (the same vendored, unmodified files the self-host edition uses) as methods on a `WorkerEntrypoint`, reached through a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/).

It is not the self-host edition. It has no queue, cron, dashboard, MCP server or storage. The Worker that binds to it keeps the posts, schedules, channels and tokens, and decides when to publish and whether to retry. The self-host edition (`src/`, `wrangler.jsonc`) is unchanged and does not need the engine.

| | Self-host edition | Engine |
|---|---|---|
| Reached through | HTTPS, MCP, CLI | A service binding only |
| Storage | R2 (queue, accounts, media) | None |
| Tokens | Stored in R2 | Passed in with every call, never kept |
| Retries, schedule | Its cron | The caller |
| Platforms | Facebook, Instagram, X, Reddit | Facebook, Instagram, X, LinkedIn, Bluesky, Mastodon |

## Guarantees

- **Stateless.** `engine/wrangler.jsonc` has no R2, KV, D1, Durable Object or Queue bindings, and no cron (`test/engine.test.mjs` fails if one is added). Channel tokens and media URLs arrive with each call. State that has to last between calls (a connect in progress, a publish the platform is still processing) is **sealed** and handed back to the caller.
- **Not public.** `workers_dev: false`, `preview_urls: false`, no routes, and `fetch()` answers 404 to everything. Only a Worker with a service binding to the `Engine` entrypoint can call it.
- **No retries, no re-posts.** Each call makes one attempt. The result says what is safe to do next (see [Publish results](#publish-results)). Postiz's request helper retries a request when the platform answers 429 or 500. In the engine, a publishing request that gets a 5xx, a 408, a redirect or no answer is stopped right there: the call ends `unclear`, and no further publishing request goes out. A 429, or a 4xx that says it is a rate limit, is stopped the same way, and the call ends `retry` (or `pending` if part of the post is already live). After any publishing write that did not go through cleanly, no further publishing write is sent in that call. Postiz also retries some 4xx answers, and some providers try a fallback create; when either is held back, the result is `unclear`. Postiz's retry loop therefore never resends a create. Logins, token exchanges and media uploads keep Postiz's own retries.
- **Quiet logs.** One line per call: `engine <method> <platform> <outcome>`. No tokens, post text or account ids. Vendored code's own `console` output is silenced in the engine.

### Sealed state

`context` (between connect steps) and `pending` (a publish in progress) are AES-256-GCM ciphertexts under a key derived (HKDF-SHA-256) from the `ENGINE_SECRET`, one key per purpose. The purpose and what the blob is bound to are authenticated with it:

| Blob | Bound to | Valid for |
|---|---|---|
| connect `context` | platform and `redirectUri` | 30 minutes |
| `pending` | platform, channel `externalId` and its server (Mastodon instance, Bluesky service) | 7 days |

The caller cannot read, forge or alter them, extend their expiry, or use one with another channel, platform, redirect or purpose; any of those fails with `EngineError` code `expired`. Rotating `ENGINE_SECRET` invalidates every outstanding blob (connects in progress restart; pending publishes are then `unclear`, so check them with `checkStatus`).

They are not single-use (the engine stores nothing to remember them). Replaying a connect step is harmless: OAuth codes are single-use at the platform.

**A `pending` blob is single-use by contract, and the caller must enforce it.** `continuePublish` may create the post. Before calling it, record durably that this blob is being continued. Always store the newest blob it returns, and never call it twice with the same blob, even concurrently. If an answer is lost, the post is `unclear`: reconcile it with `checkStatus`, never by replaying the old blob. Postiz's own guards (Bluesky's and Facebook stories' arm → confirm → create handshake, Mastodon's Idempotency-Key, which Mastodon honours for about an hour) protect only a caller that always moves forward with the newest blob.

## API

The types are in [`engine/src/types.ts`](../engine/src/types.ts); copy them into the calling Worker (types only, no runtime code). Every method takes one request object.

| Method | Does |
|---|---|
| `validate({ platform, post })` | Checks a post against Postiz's rules for that platform: length (X counts links as 23), media count and types, settings. Offline. |
| `publish({ channel, post })` | One publish attempt. Returns a `PublishResult`. |
| `continuePublish({ channel, pending })` | Carries on a `pending` publish. Returns a `PublishResult`. |
| `checkStatus({ channel, externalId?, text?, since? })` | After an `unclear` result: is the post live? By `externalId`, or by matching `text` (links ignored) among the channel's latest posts since `since` (at most 7 days back). By text, the answer is `unknown` unless the platform's results reach back past `since`. Within that range, one match is `live`, none is `missing`, and several are `unknown`. Mastodon's `Link: rel="next"` counts as "more posts exist". For Bluesky, the engine asks the account's own server, which sees a new post at once (the public AppView can lag behind it); reposts are not in it. An answer that isn't the expected JSON is `unknown`, never `missing`. Read-only. |
| `refreshToken({ channel })` | The platform's token refresh. Returns the new `ChannelTokens`. |
| `connectStart({ platform, redirectUri })` | First step of connecting a channel. |
| `connectStep({ platform, redirectUri, context, answer })` | The next step, given the answer to the previous one. |
| `fetchMetrics({ channel, externalIds })` | Likes and comments per post. |

A **channel** is `{ platform, externalId, tokens }`, exactly as `connectStep` returned them when it finished (`account.externalId` and `tokens`).

| Platform | `tokens` | `externalId` |
|---|---|---|
| X | `accessToken` is `token:secret` (OAuth 1.0a); no refresh | X user id |
| LinkedIn | access and refresh token, `expiresAt` | LinkedIn member id |
| Facebook | the Page token (does not expire) | Page id |
| Instagram | Postiz's `<page token>___<user token>` pair (does not expire) | Instagram account id |
| Mastodon | access token; `extra.instance` is the server, e.g. `https://mastodon.social` | `<id>@<server>` |
| Bluesky | `extra.service`, `extra.identifier`, `extra.appPassword` (Postiz signs in with the app password on every post) | the account's DID |

The Bluesky app password is a credential: store it encrypted, like the tokens.

### Publish results

| `status` | Meaning | What the caller may do |
|---|---|---|
| `published` | Live. `externalId`, `url`; `warning` if a follow-up step failed (e.g. a cover image) | Store it |
| `pending` | Accepted, still processing (usually video), or part is live and the rest must wait (rate limit) | `continuePublish` after `retryAfterMs`, once, with this blob |
| `retry` | `rate_limit`, or `network` before anything publishing was sent; nothing is live | `publish` again later |
| `failed` | Not published. `code`: `refresh_token` (refresh, then publish again), `disconnected` (reconnect), `bad_body` (the platform refused the post), `invalid` (bad request or engine config; nothing sent) | Fix, refresh or reconnect |
| `unclear` | May be live: a write got a 5xx or no answer, or the provider said it may already have published | Never re-post blindly; `checkStatus` |

How Postiz's errors map, in this order:

1. `PublishedWithError` → `published`, with a `warning`.
2. A provider message saying the post "may have already been published" → `unclear`.
3. A publishing request in the failing step went through, or got a 5xx or no answer → `unclear`.
4. `RefreshToken` → `failed/refresh_token`. Postiz throws it only before anything is posted.
5. `Disconnect` → `failed/disconnected`.
6. A rate limit → `retry`.
7. A network error before any publishing request → `retry/network`.
8. `BadBody` → `failed/bad_body`.

A failure after an earlier step already published part of the post (say, the first of two Facebook stories) is `unclear`, never `failed`. If that failure is a rate limit, the result is `pending` instead.

To tell these cases apart, the engine counts each call's requests per provider step. A write counts as *publishing* unless it matches a known harmless endpoint, by parsed host and path (`harmlessWrite` in `engine/src/platforms.ts`). Harmless endpoints are:

- logins and token exchanges
- media uploads and LinkedIn's upload registration
- unpublished Facebook photos
- Instagram containers, which stay invisible until `media_publish`
- a Facebook Reel's `start` and its cover

Unknown writes count as publishing, which errs towards `unclear`. A publishing write that went through in the first step (for example a Facebook Reel's `finish`) marks the post as partly live, so a later failure is never `retry`. X's media uploads go through `node:https` and are not counted; they don't publish anything, and X's creates go through `fetch` and are counted.

Instagram's `media_publish` error 2207051 ("action is blocked") sometimes comes with a successful publish. When Postiz's own probe can't confirm the post either way, the result is `unclear`.

X articles (`post_type: article`) need `article_status: published`. Postiz creates a draft for anything else, which would not be a published post, so the engine refuses them as `failed/invalid`.

### Connecting

Each step is a `redirect`, a `form`, a `choose` (pick one), or `done` with the tokens and the account:

| Platform | Steps |
|---|---|
| X, LinkedIn | `redirect` → `done` |
| Bluesky | `form` (handle, app password, optional server) → `done` |
| Mastodon | `form` (server) → `redirect` → `done` |
| Facebook, Instagram | `redirect` → `choose` (the Page or Instagram account) → `done` |

After a `redirect`, the platform sends the browser back to `redirectUri`; pass its query parameters as `answer`. After a `form`, pass the submitted values by field name; after a `choose`, `{ choice: <option id> }`. A bad answer returns the same step with `error` set.

`redirectUri` must be `https://<your app>/integrations/social/<platform>` (Postiz builds each platform's redirect from the part before `/integrations/social/`), with no query string, and must be registered in the platform app. `http://` is accepted only for `localhost`.

Mastodon: the engine registers an app on the person's server during the first step. The server name must be a public host name (no IP addresses, ports or internal names). Workers cannot reach private networks in any case.

Redirect rules, for every request the engine makes:

- Writes never follow a redirect. On a publishing write, a redirect makes the result `unclear`.
- Reads that carry credentials (an `Authorization` or `Cookie` header, or a token, code or client secret in the URL, as in Meta's token exchanges) follow redirects only within the same origin. A server cannot bounce a token to another host.
- Other reads, such as media files on a CDN, follow redirects as usual.

Postiz reads the redirect base from `process.env.FRONTEND_URL`. The engine sets it in the same synchronous turn in which it calls the provider. Every provider reads it before its first `await`, so interleaved connects for different callers each get their own base. A test runs interleaved connects to keep this true across Postiz updates.

### Errors

Methods that return tokens or steps throw when they cannot. Over RPC the caller receives an `Error` with `name` `"EngineError"`, a `code`, and a message starting with `[code]`:

| `code` | Meaning |
|---|---|
| `invalid` | Malformed request (unknown platform, bad redirectUri, missing tokens) |
| `not_configured` | `ENGINE_SECRET` or the platform's app keys are not set |
| `not_supported` | The platform has no such API (e.g. LinkedIn metrics) |
| `expired` | A sealed blob is expired, tampered with, or for something else; start again |
| `reconnect` | The platform cannot refresh this channel's tokens: connect it again |
| `platform` | The platform refused or failed (message says what it said) |

### Metrics

| Platform | Likes | Comments |
|---|---|---|
| X | `like_count` | `reply_count` |
| Bluesky | `likeCount` | `replyCount` |
| Mastodon | `favourites_count` | `replies_count` |
| Facebook | reactions | comments |
| Instagram | `like_count` | `comments_count` |
| LinkedIn | not supported (needs a restricted API scope) | |

Posts that cannot be read (deleted, no access) are left out of the result.

### API changes

The first version of this interface could not express everything the providers do. Each addition is marked `(added)` in `types.ts`:

1. `PublishResult` gains `{ status: 'pending'; pending; retryAfterMs }`, and the engine gains `continuePublish`. A `pending` blob must be continued at most once (see [Sealed state](#sealed-state)). Postiz's providers publish in two phases (upload, then create once the platform has processed the media); a video can take minutes, longer than one call should wait. Text and image posts still finish within the one `publish` call.
2. `failed` gains an optional `code`, so the caller can tell "refresh the token and try again" from "reconnect" from "the post was refused".
3. `published` gains an optional `warning` (Postiz's `PublishedWithError`).
4. `StatusResult` `live` gains an optional `externalId`, for a post found by its text.
5. `EngineMedia` gains an optional `thumbnail` (video covers).
6. `redirectUri` must end in `/integrations/social/<platform>`.
7. `fetchMetrics` throws `EngineError` `not_supported` for platforms without metrics.

## Deploy

```bash
npm install
npx wrangler secret put ENGINE_SECRET -c engine/wrangler.jsonc     # openssl rand -hex 32
# the app keys of the platforms you use (same apps as the self-host edition; see browser-playbook.md):
npx wrangler secret put FACEBOOK_APP_ID -c engine/wrangler.jsonc   # and FACEBOOK_APP_SECRET
npx wrangler secret put X_API_KEY -c engine/wrangler.jsonc         # and X_API_SECRET
npx wrangler secret put LINKEDIN_CLIENT_ID -c engine/wrangler.jsonc  # and LINKEDIN_CLIENT_SECRET
npm run deploy:engine
```

Bluesky and Mastodon need no app keys. In each platform app, register `https://<your app>/integrations/social/<platform>` as the redirect URL, where `<your app>` is the calling Worker's public address.

Deploying does not give the engine an address: `wrangler deploy` reports no URL. Keep `workers_dev`, `preview_urls` and the absence of routes as they are.

## Bind it

In the calling Worker's `wrangler.jsonc` (same Cloudflare account):

```jsonc
"services": [
  { "binding": "ENGINE", "service": "postizez-engine", "entrypoint": "Engine" }
]
```

```ts
import type { Engine } from './engine-types'; // a copy of engine/src/types.ts

interface Env { ENGINE: Engine } // RPC stub: every method returns a Promise

const r = await env.ENGINE.publish({ channel, post: { text: 'Hello' } });
if (r.status === 'pending') /* store r.pending, call continuePublish after r.retryAfterMs */;
```

The calling Worker needs a compatibility date of 2026-04-21 or later (or the `enhanced_error_serialization` flag) to receive `EngineError`'s `code`; the `[code]` message prefix works either way.

## Develop

- `npm test` runs `test/engine.test.mjs`: the engine is bundled with esbuild the way wrangler bundles it, and every network call (including X's `node:https` calls) is answered by the test. Nothing reaches a real platform.
- `npm run build:engine` is the dry-run deploy CI runs.
- To try it in `workerd`, run it next to a small caller: `npx wrangler dev -c ../caller/wrangler.jsonc -c engine/wrangler.jsonc`, with `ENGINE_SECRET` in `engine/.dev.vars`.
- Shared code lives in `src/platforms/` (`publish.ts`: one publish attempt; `index.ts`: the provider registry). The engine adds Bluesky, Mastodon and LinkedIn with `registerProviders`; the self-host edition's platform list does not change. Never edit `upstream/vendor/`.
