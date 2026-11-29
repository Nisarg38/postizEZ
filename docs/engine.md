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
- **No retries, no re-posts.** Each call makes one attempt. The result says what is safe to do next (see [Publish results](#publish-results)). Postiz's own request helper still retries a request inside a single call when the platform answers 429 or 500, exactly as it does in Postiz and the self-host edition.
- **Quiet logs.** One line per call: `engine <method> <platform> <outcome>`. No tokens, post text or account ids. Vendored code's own `console` output is silenced in the engine.

### Sealed state

`context` (between connect steps) and `pending` (a publish in progress) are AES-256-GCM ciphertexts under a key derived (HKDF-SHA-256) from the `ENGINE_SECRET`, one key per purpose. The purpose and what the blob is bound to are authenticated with it:

| Blob | Bound to | Valid for |
|---|---|---|
| connect `context` | platform and `redirectUri` | 30 minutes |
| `pending` | platform and channel `externalId` | 7 days |

The caller cannot read, forge or alter them, extend their expiry, or use one with another channel, platform, redirect or purpose; any of those fails with `EngineError` code `expired`. Rotating `ENGINE_SECRET` invalidates every outstanding blob (connects in progress restart; pending publishes are then `unclear`, so check them with `checkStatus`).

They are not single-use (the engine stores nothing to remember them). Replaying a connect step is harmless: OAuth codes are single-use at the platform. **Treat a `continuePublish` like a `publish`**: if its answer is lost, the post is `unclear`, not retryable.

## API

The types are in [`engine/src/types.ts`](../engine/src/types.ts); copy them into the calling Worker (types only, no runtime code). Every method takes one request object.

| Method | Does |
|---|---|
| `validate({ platform, post })` | Checks a post against Postiz's rules for that platform: length (X counts links as 23), media count and types, settings. Offline. |
| `publish({ channel, post })` | One publish attempt. Returns a `PublishResult`. |
| `continuePublish({ channel, pending })` | Carries on a `pending` publish. Returns a `PublishResult`. |
| `checkStatus({ channel, externalId?, text?, since? })` | After an `unclear` result: is the post live? By `externalId`, or by matching `text` among the channel's posts since `since` (at most 7 days back). Read-only. |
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
| Instagram | the Page token (does not expire) | Instagram account id |
| Mastodon | access token; `extra.instance` is the server, e.g. `https://mastodon.social` | `<id>@<server>` |
| Bluesky | `extra.service`, `extra.identifier`, `extra.appPassword` (Postiz signs in with the app password on every post) | the account's DID |

The Bluesky app password is a credential: store it encrypted, like the tokens.

### Publish results

| `status` | Meaning | What the caller may do |
|---|---|---|
| `published` | Live. `externalId`, `url`; `warning` if a follow-up step failed (e.g. a cover image) | Store it |
| `pending` | Accepted, still processing (usually video) | `continuePublish` after `retryAfterMs` |
| `retry` | `rate_limit`, or `network` before anything was sent | Try again later |
| `failed` | Not published. `code`: `refresh_token` (refresh, then publish again), `disconnected` (reconnect), `bad_body` (the platform refused the post), `invalid` (bad request or engine config; nothing sent) | Fix, refresh or reconnect |
| `unclear` | May be live: a write got a 5xx or no answer, or the provider said it may already have published | Never re-post blindly; `checkStatus` |

How Postiz's errors map: `RefreshToken` → `failed/refresh_token` (Postiz throws it only before anything is posted); `Disconnect` → `failed/disconnected`; `PublishedWithError` → `published` with `warning`; rate limits → `retry`; `BadBody` → `failed/bad_body`, unless a write in the same call got a 5xx or no answer, which makes it `unclear`. The engine counts the requests each call makes to tell these apart. X's client library uses `node:https`, which that count cannot see, so X errors are judged by their HTTP status: 4xx is `failed`, anything else `unclear`.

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

Mastodon: the engine registers an app on the person's server during the first step; the server name must be a public host name (no IP addresses, ports or internal names).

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

1. `PublishResult` gains `{ status: 'pending'; pending; retryAfterMs }`, and the engine gains `continuePublish`. Postiz's providers publish in two phases (upload, then create once the platform has processed the media); a video can take minutes, longer than one call should wait. Text and image posts still finish within the one `publish` call.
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
