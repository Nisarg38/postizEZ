# The engine Worker

`engine/` is a second, separately deployed Worker: a **stateless RPC Worker for embedding postizEZ's publishing in another Worker**. It exposes Postiz's providers (the same vendored, unmodified files the self-host edition uses) as methods on a `WorkerEntrypoint`, reached through a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/).

It is not the self-host edition. It has no queue, cron, dashboard, MCP server or storage. The Worker that binds to it keeps the posts, schedules, channels and tokens, and decides when to publish and whether to retry. The self-host edition (`src/`, `wrangler.jsonc`) is unchanged and does not need the engine.

| | Self-host edition | Engine |
|---|---|---|
| Reached through | HTTPS, MCP, CLI | A service binding only |
| Storage | R2 (queue, accounts, media) | None |
| Tokens | Stored in R2 | Passed in with every call, never kept |
| Retries, schedule | Its cron | The caller |
| Platforms | Facebook, Instagram, X, Reddit | Facebook, Instagram, Threads, X, LinkedIn, Bluesky, Mastodon |

## Guarantees

- **Stateless.** `engine/wrangler.jsonc` has no R2, KV, D1, Durable Object or Queue bindings, and no cron (`test/engine.test.mjs` fails if one is added). Channel tokens and media URLs arrive with each call. State that has to last between calls (a connect in progress, a publish the platform is still processing) is **sealed** and handed back to the caller.
- **Not public.** `workers_dev: false`, `preview_urls: false`, no routes, and `fetch()` answers 404 to everything. Only a Worker with a service binding to the `Engine` entrypoint can call it.
- **No retries, no re-posts.** Each call makes one attempt. The result says what is safe to do next (see [Publish results](#publish-results)). Postiz's request helper retries a request when the platform answers 429 or 500. In the engine, a publishing request that gets a 5xx, a 408, a redirect or no answer is stopped right there: the call ends `unclear`, and no further publishing request goes out. A 429, or a 4xx that says it is a rate limit, is stopped the same way, and the call ends `retry` (or `pending` if part of the post is already live). After any publishing write that did not go through cleanly, no further publishing write is sent in that call. Postiz also retries some 4xx answers, and some providers try a fallback create; when either is held back, the result is `unclear`. Postiz's retry loop therefore never resends a create. Logins, token exchanges and media uploads keep Postiz's own retries.
- **Quiet logs.** One line per call: `engine <method> <platform> <outcome>`. No tokens, post text or account ids. Vendored code's own `console` output is silenced in the engine.
- **No platform text.** Every `error` and `warning` the engine returns, and every `EngineError` message, is fixed text built from the platform name, the outcome and the HTTP status, never the platform's own words. A `reason` code says why (see [Reasons](#reasons)).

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
| `checkStatus({ channel, externalId? })` | After an `unclear` result: is the post live? Looked up by the post's own `externalId` only. See [Checking a post](#checking-a-post). Read-only. |
| `refreshToken({ channel })` | The platform's token refresh. Returns the new `ChannelTokens`. |
| `connectStart({ platform, redirectUri })` | First step of connecting a channel. |
| `connectStep({ platform, redirectUri, context, answer })` | The next step, given the answer to the previous one. |
| `fetchMetrics({ channel, externalIds })` | Likes and comments per post. |

Every method that uses app keys also takes an optional `app` (see [Per-call app credentials](#per-call-app-credentials)).

A **channel** is `{ platform, externalId, tokens }`, exactly as `connectStep` returned them when it finished (`account.externalId` and `tokens`).

| Platform | `tokens` | `externalId` |
|---|---|---|
| X | `accessToken` is `token:secret` (OAuth 1.0a); no refresh | X user id |
| LinkedIn | access and refresh token, `expiresAt` | LinkedIn member id |
| Facebook | the Page token (does not expire) | Page id |
| Instagram | Postiz's `<page token>___<user token>` pair (does not expire) | Instagram account id |
| Threads | the long-lived token as both `accessToken` and `refreshToken` (Postiz's convention: it refreshes itself), `expiresAt` (about 58 days) | Threads user id |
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

`error` and `warning` are fixed text, for example `"mastodon refused the post (HTTP 422)"` or `"the post is live on facebook, but its cover image was not set"`; `reason` says why (see [Reasons](#reasons)). To show a person why a post failed, map `reason` to your own message.

How Postiz's errors map, in this order:

1. `PublishedWithError` → `published`, with a `warning`.
2. A provider message saying the post "may have already been published" → `unclear`.
3. A publishing request in the failing step went through, or got a 5xx or no answer → `unclear`.
4. `RefreshToken` → `failed/refresh_token`. Postiz throws it only before anything is posted.
5. `Disconnect` → `failed/disconnected`.
6. A rate limit → `retry`.
7. A network error before any publishing request → `retry/network`.
8. `BadBody` → `failed/bad_body`.

A provider that reports the post done without its id (say, a publishing write answered without one) gives `unclear`: the post may be live, but there is no id to return.

A failure after an earlier step already published part of the post (say, the first of two Facebook stories) is `unclear`, never `failed`. If that failure is a rate limit, the result is `pending` instead.

To tell these cases apart, the engine counts each call's requests per provider step. A write counts as *publishing* unless it matches a known harmless endpoint, by parsed host and path (`harmlessWrite` in `engine/src/platforms.ts`). Harmless endpoints are:

- logins and token exchanges
- media uploads and LinkedIn's upload registration
- unpublished Facebook photos
- Instagram containers, which stay invisible until `media_publish`
- Threads containers (text, media, carousel items and carousels), which stay invisible until `threads_publish`, unless the request asks for `auto_publish_text`
- a Facebook Reel's `start` and its cover

Unknown writes count as publishing, which errs towards `unclear`. A publishing write that went through in the first step (for example a Facebook Reel's `finish`) marks the post as partly live, so a later failure is never `retry`. X's media uploads go through `node:https` and are not counted; they don't publish anything, and X's creates go through `fetch` and are counted.

Instagram's `media_publish` error 2207051 ("action is blocked") sometimes comes with a successful publish. When Postiz's own probe can't confirm the post either way, the result is `unclear`.

X articles (`post_type: article`) need `article_status: published`. Postiz creates a draft for anything else, which would not be a published post, so the engine refuses them as `failed/invalid`.

### Checking a post

`missing` tells the caller the post is **not** live, so it may be resent (a caller should still have a person confirm before resending). `live` tells it the post is up. The engine answers either only with proof from the post's own id; everything else is `unknown`, and the caller checks the post by hand.

A post is looked up **only by its `externalId`**. Without one (an `unclear` publish that returned no id), the answer is always `unknown`: a search by text cannot tell a post from another one with the same words (platforms restyle text, links and mentions, and an account may post the same caption twice), so it can prove neither that the post is live nor that it is not. `text` and `since` are accepted for compatibility and not used.

By `externalId`, every answer must come directly (a redirect, even within the server, is `unknown`) with a single JSON media type (a problem document, `application/problem+json`, is an error, and so are repeated `Content-Type` headers and any body shaped like one: a numeric `status`, or a `title` or `detail`), and not carry an error alongside it. For `live` it must be the post itself, not just a matching id: X the tweet's id and text; Mastodon the status's id, content and time, posted by this account; Bluesky a feed-post record with that URI; Facebook the id and creation time; Instagram the id, media type and time; Threads the id, media type and time (an unpublished container has none); LinkedIn the id and author.

| Platform | Endpoint | `missing` only for | Otherwise |
|---|---|---|---|
| Mastodon | `GET /api/v1/statuses/:id` | never: Mastodon answers the same `404` for a deleted status and for one the token may not see (another account's private status), and an id does not say whose status it is | `live` if the status with that id comes back |
| Bluesky | `com.atproto.repo.getRecord` on the account's PDS | never: `RecordNotFound` says the record is not on that server now, not where an unclear write went (an account can move to another PDS between the publish and the check) | `live` if the record with that URI comes back |
| X | `GET /2/tweets/:id` (signed and sent by the engine itself, so status and media type are checked) | a direct `200` whose body is only `errors`: exactly one `resource-not-found` problem (`api.twitter.com` or `api.x.com` URI) whose `resource_id` and `value` are that tweet id (`parameter` `id`), and nothing else (no `data`, no top-level error, title or detail) | `live` if the tweet with that id comes back |
| Facebook, Instagram, Threads, LinkedIn | the post by id | never: their not-found errors also cover posts the token cannot read (Graph code 100: "does not exist, cannot be loaded due to missing permissions") | `live` if the post with that id comes back; on LinkedIn only with `lifecycleState` `PUBLISHED`; on Facebook only if it is published (`is_published` for a Page post; for a video or Reel, `published` and a complete publishing phase, since a Reel has its id from upload) |

Bluesky: the engine resolves the account's DID to its current PDS (`did:plc` through `plc.directory`, `did:web` through its domain) and reads from that server, because the SDK writes to the PDS named in the DID document, which may not be the server the account logs in through. The DID document must pass the SDK's own checks (`isValidDidDoc`, `getPdsEndpoint`) and name exactly one public `https` PDS, else the answer is `unknown`. Bluesky lookups never follow a redirect.

An `unknown` answer's `error` is fixed text: the platform and the HTTP status (`"mastodon lookup failed (HTTP 500)"`), never what the platform said, so nothing the platform echoes (a token, say) comes back.

### Connecting

Each step is a `redirect`, a `form`, a `choose` (pick one, or several when it says `multiple`), or `done` with the tokens and the account:

| Platform | Steps |
|---|---|
| X, LinkedIn, Threads | `redirect` → `done` |
| Bluesky | `form` (handle, app password, optional server) → `done` |
| Mastodon | `form` (server) → `redirect` → `done` |
| Facebook, Instagram | `redirect` → `choose` (the Page or Instagram account) → `done` |

After a `redirect`, the platform sends the browser back to `redirectUri`; pass its query parameters as `answer`. After a `form`, pass the submitted values by field name; after a `choose`, `{ choice: <option id> }`. A bad answer returns the same step with `error` set.

A `choose` with `multiple: true` (Facebook Pages, Instagram accounts) lets the person connect several options from one login: answer its `context` once per option chosen, each time with `{ choice: <option id> }`. Each answer returns that option's own `done`, with its own tokens (a Page token per Page) and account, and the context stays valid for the other options until it expires (30 minutes). The caller decides what to store; to connect all or none, collect every `done` before storing any.

`redirectUri` must be `https://<your app>/integrations/social/<platform>` (Postiz builds each platform's redirect from the part before `/integrations/social/`), with no query string, and must be registered in the platform app. `http://` is accepted only for `localhost`, and never for Threads (Postiz would route a non-https callback through a third-party redirector).

Mastodon: the engine registers an app on the person's server during the first step. The server name must be a public host name (no IP addresses, ports or internal names). Workers cannot reach private networks in any case.

Redirect rules, for every request the engine makes:

- Writes never follow a redirect. On a publishing write, a redirect makes the result `unclear`.
- Reads that carry credentials (an `Authorization` or `Cookie` header, or a token, code or client secret in the URL, as in Meta's token exchanges) follow redirects only within the same origin. A server cannot bounce a token to another host.
- Other reads, such as media files on a CDN, follow redirects as usual.

Postiz reads the redirect base from `process.env.FRONTEND_URL`. The engine puts each connect's base in that call's own environment scope (the same mechanism as [per-call app credentials](#per-call-app-credentials)), and also sets it in the same synchronous turn in which it calls the provider (every provider reads it before its first `await`). Interleaved connects for different callers each get their own base. A test runs interleaved connects to keep this true across Postiz updates.

### Per-call app credentials

By default the platform app keys are the engine's secrets (see [Deploy](#deploy)). A call can use a different developer app instead, for example one app per channel, by passing `app: { clientId, clientSecret }`:

| Platform | `clientId` / `clientSecret` | Used for |
|---|---|---|
| X | API key / API secret | everything (X signs every request with the app, OAuth 1.0a) |
| LinkedIn | client id / client secret | connect, `refreshToken` |
| Facebook, Instagram | Meta app id / app secret | connect (publishing uses the Page token; `app` is accepted and only binds a `pending` blob) |
| Threads | Threads app id / Threads app secret (Meta shows them under the Threads use case, apart from the Facebook app's) | connect, `refreshToken` |
| Bluesky, Mastodon | none | `app` is refused (`invalid`): Bluesky uses an app password, and Mastodon registers an app on each server during connect |

The keys must have the platform's shape, because Postiz puts some of them into URLs unencoded: X `[A-Za-z0-9_-]` (key 8+, secret 16+ characters); LinkedIn client id `[A-Za-z0-9_-]`, secret any printable ASCII (8+); Meta app id (Facebook, Instagram and Threads) digits, secret `[A-Za-z0-9]` (16+). Meta's token exchange carries the secret in its URL, as Meta's API requires, exactly as with the engine's own keys.

`app` is optional on `publish`, `continuePublish`, `checkStatus`, `refreshToken`, `connectStart`, `connectStep` and `fetchMetrics`. Without it (the field left out), behaviour is exactly as before; `app: null` or any malformed value is refused (`invalid`), never treated as "use the engine's keys". With it, the engine's own keys for that platform are not needed.

- **A connect keeps its app.** `connectStart`'s `app` is sealed (encrypted) into `context`, and the later steps use it. `connectStep` may leave `app` out; if it passes one, it must be the same, else `invalid`. A connect started without `app` refuses one later.
- **A pending publish keeps its app.** A `pending` blob is bound to the `clientId` it was published with; `continuePublish` must pass an `app` with that `clientId` (or none, if the publish had none), else `expired`. The secret may differ, so a rotated secret can continue it.
- **Use a channel with the app it was connected with.** Tokens belong to the app that issued them.
- **Isolated per call.** Postiz's providers read app keys from `process.env`, which a Worker isolate shares between the calls it runs at once. The engine never writes a per-call credential there. At load it replaces `process.env` with a read-through view: a key in the current call's `AsyncLocalStorage` scope wins, everything else comes from the real environment. Another in-flight call sees only its own scope, or the engine's secrets. The providers read keys inside the call (each method builds its own client), and `AsyncLocalStorage` follows the call through awaits, timers and `fetch`. Tests interleave calls with different apps. If a runtime does not allow the view, a call with `app` fails with `not_configured` instead of falling back.
- **Never logged or returned.** The log line is unchanged (method, platform, outcome), and no message carries platform text, so none can carry a credential. What a call hands back from the platform (a post's id and URL, account names and pictures at connect, tokens) is checked against every credential the call knows: the call's app secret, the engine's own secrets, the channel's tokens and app password, a Mastodon app's client secret during a connect, and credentials issued during the call (a new session, as Postiz signs in to Bluesky on every post, or a token exchange; read from at most 64 KB of the answer, at most 64 per call). A credential is recognised through any mix of percent-encoding (as UTF-8), double encoding, `+` for space, `\u`/`\x` escapes, escaped backslashes, HTML character references and Unicode compatibility forms. An optional field carrying one is left out; a login address, name or id carrying one fails the call; a published post whose id carries one is reported `unclear`. A token that contains the call's secret, one of the engine's own secrets or (in a Mastodon connect) the app's client secret is refused. If a credential answer cannot be read (too large, malformed), the call returns no platform ids or URLs: a publish answers `unclear`, a connect fails.


### Reasons

When the platform refused or failed, `failed`, `unclear`, a `published` with a `warning`, and an `EngineError` (`platform`, `reconnect`) carry a `reason`; a request the engine refuses itself (`invalid`) does not. The engine assigns it from structured signals only: the exception class a provider throws (`RefreshToken`, `Disconnect`), a provider's own error code (Graph's numeric `error.code`, read from Graph hosts only; an AT Protocol error name such as `RateLimitExceeded`, read from XRPC paths only), and the HTTP status of a refusal in that step. It is never taken from a platform's text; with no structured signal it is `unknown`.

| `reason` | From |
|---|---|
| `auth` | HTTP 401; Graph 190, 102, 463, 467; AT `AuthRequired`, `AuthenticationRequired`, `ExpiredToken`, `InvalidToken`, `AccountDeactivated`; a `RefreshToken` or `Disconnect` |
| `permission` | HTTP 403; Graph 10, 200, 210, 230; a refused or partial grant at connect |
| `not_found` | HTTP 404, 410; AT `RecordNotFound` |
| `duplicate` | HTTP 409; Graph 506 |
| `media_too_large` | HTTP 413; AT `BlobTooLarge` |
| `media_rejected` | HTTP 415; Graph 324, 352 |
| `rate_limited` | HTTP 429; Graph 4, 17, 32, 613; AT `RateLimitExceeded` |
| `policy` | Graph 368; AT `AccountTakedown` |
| `server_error` | HTTP 5xx; Graph 1, 2 |
| `network` | no answer |
| `too_long` | reserved: no platform reports it in a structured way today |
| `unknown` | anything else |

`retry` keeps its own `reason` (`rate_limit` or `network`). Graph's rate-limit codes (4, 17, 32, 613) on a publishing request count as a rate limit, like HTTP 429, so they give `retry`.

### Errors

Methods that return tokens or steps throw when they cannot. Over RPC the caller receives an `Error` with `name` `"EngineError"`, a `code`, and a message starting with `[code]`:

| `code` | Meaning |
|---|---|
| `invalid` | Malformed request (unknown platform, bad redirectUri, missing tokens) |
| `not_configured` | `ENGINE_SECRET` or the platform's app keys are not set (and the call passed no `app`) |
| `not_supported` | The platform has no such API (e.g. LinkedIn metrics) |
| `expired` | A sealed blob is expired, tampered with, or for something else; start again |
| `reconnect` | The platform cannot refresh this channel's tokens: connect it again |
| `platform` | The platform refused or failed. The message is fixed text (the platform, what failed, the HTTP status); `reason` (added) says why |

### Metrics

| Platform | Likes | Comments |
|---|---|---|
| X | `like_count` | `reply_count` |
| Bluesky | `likeCount` | `replyCount` |
| Mastodon | `favourites_count` | `replies_count` |
| Facebook | reactions | comments |
| Instagram | `like_count` | `comments_count` |
| Threads | `likes` insight | `replies` insight (both need `threads_manage_insights`) |
| LinkedIn | not supported (needs a restricted API scope) | |

Posts that cannot be read (deleted, no access) are left out of the result.

### API changes

The first version of this interface could not express everything the providers do. Each addition is marked `(added)` in `types.ts`:

1. `PublishResult` gains `{ status: 'pending'; pending; retryAfterMs }`, and the engine gains `continuePublish`. A `pending` blob must be continued at most once (see [Sealed state](#sealed-state)). Postiz's providers publish in two phases (upload, then create once the platform has processed the media); a video can take minutes, longer than one call should wait. Text and image posts still finish within the one `publish` call.
2. `failed` gains an optional `code`, so the caller can tell "refresh the token and try again" from "reconnect" from "the post was refused".
3. `published` gains an optional `warning` (Postiz's `PublishedWithError`).
4. ~~`StatusResult` `live` gains an optional `externalId`, for a post found by its text.~~ Removed with lookups by text (change 9).
5. `EngineMedia` gains an optional `thumbnail` (video covers).
6. `redirectUri` must end in `/integrations/social/<platform>`.
7. `fetchMetrics` throws `EngineError` `not_supported` for platforms without metrics.
8. `AppCredentials` (`{ clientId, clientSecret }`), and an optional `app?: AppCredentials` on `publish`, `continuePublish`, `checkStatus`, `refreshToken`, `connectStart`, `connectStep` and `fetchMetrics`: a per-call developer app (see [Per-call app credentials](#per-call-app-credentials)).
9. `checkStatus` looks a post up only by its `externalId`. `text` and `since` are still accepted but unused: without an id the answer is always `unknown`. `missing` comes only from X by id; Mastodon, Bluesky, Facebook, Instagram, Threads and LinkedIn by id answer `live` or `unknown`. `live` no longer carries `externalId`.
10. (changed) `error`, `warning` and `EngineError` messages are fixed text, never the platform's words (they used to quote what the platform said). (added) `reason` on `failed`, `unclear`, `published` with a `warning`, and `EngineError` (see [Reasons](#reasons)). A call handed a credential it cannot inspect answers `unclear` instead of `published`.

## Deploy

```bash
npm install
npx wrangler secret put ENGINE_SECRET -c engine/wrangler.jsonc     # openssl rand -hex 32
# the app keys of the platforms you use (same apps as the self-host edition; see browser-playbook.md):
npx wrangler secret put FACEBOOK_APP_ID -c engine/wrangler.jsonc   # and FACEBOOK_APP_SECRET
npx wrangler secret put X_API_KEY -c engine/wrangler.jsonc         # and X_API_SECRET
npx wrangler secret put X_CLIENT_ID -c engine/wrangler.jsonc       # and X_CLIENT_SECRET: X then connects with OAuth 2.0 (needed on Workers: X refuses the OAuth 1.0a token exchange from them)
npx wrangler secret put LINKEDIN_CLIENT_ID -c engine/wrangler.jsonc  # and LINKEDIN_CLIENT_SECRET
npx wrangler secret put THREADS_APP_ID -c engine/wrangler.jsonc    # and THREADS_APP_SECRET (see Threads below)
npm run deploy:engine
```

Bluesky and Mastodon need no app keys. A platform's keys may be left out if every call for it passes its own `app`. In each platform app, register `https://<your app>/integrations/social/<platform>` as the redirect URL, where `<your app>` is the calling Worker's public address.

**LinkedIn scopes (temporary).** The engine asks LinkedIn only for `openid`, `profile` and `w_member_social`, the scopes a new app gets from the "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn" products. LinkedIn refuses the whole sign-in ("Bummer, something went wrong") if any requested scope is missing from the app. Postiz's other four (`r_basicprofile`, `rw_organization_admin`, `w_organization_social`, `r_organization_social`) come only with the Advertising API product, which LinkedIn must approve; they are commented out in `engine/src/platforms.ts` (search `TODO(linkedin-advertising-api)`). Until then a LinkedIn channel has no username, and LinkedIn usually sends no refresh token, so it must be reconnected when its token expires (about 60 days). Once approved: uncomment them, update the test of the same name, deploy, and reconnect LinkedIn channels.

### Threads

Threads is a separate Meta product with its own app id and secret: in the Meta app dashboard, add the **Access the Threads API** use case; its settings show the Threads app id and secret (`THREADS_APP_ID`, `THREADS_APP_SECRET`), which differ from the Facebook app's. There:

- Register `https://<your app>/integrations/social/threads` as a **Redirect Callback URL** (and, if asked, the uninstall and delete callbacks).
- Postiz asks for `threads_basic`, `threads_content_publish`, `threads_manage_replies` and `threads_manage_insights`; add all four to the use case. In development mode only the app's Threads testers can connect (each accepts the invite under Threads → Settings → Account → Website permissions); anyone else needs App Review for each permission.

Postiz's Threads provider sends a file as a video when its URL contains `.mp4` and as an image otherwise, so the engine refuses a video whose URL lacks `.mp4` and an image whose URL has it (`invalid`, before anything is sent). A Threads channel's `externalId` must be its numeric user id (Postiz puts it into request paths). Up to 20 items make a carousel; text is up to 500 characters. Only the first post is published: Threads replies (`thread` in the self-host edition) are not part of the engine's API.

The Threads token lasts 60 days and can be refreshed once it is a day old. Call `refreshToken` before `expiresAt`: an expired token cannot be refreshed, and the channel must reconnect.

Threads is engine-only: the self-host edition would drop a post's `thread` items (Postiz's Threads `postPending` publishes only the first post) and its setup, dashboard and playbook have no Threads steps yet.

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
- Shared code lives in `src/platforms/` (`publish.ts`: one publish attempt; `index.ts`: the provider registry). The engine adds Bluesky, Mastodon, LinkedIn and Threads with `registerProviders`; the self-host edition's platform list does not change. Never edit `upstream/vendor/`.
