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
| `checkStatus({ channel, externalId?, text?, since?, post? })` | After an `unclear` result: is the post live? By `externalId`, or by looking for a plain-text `post` among the channel's posts since `since` (at most 7 days back). See [Checking a post](#checking-a-post). Read-only. |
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

### Checking a post

`missing` tells the caller the post is **not** live, so the caller may post it again. The engine answers `missing` only with proof; everything else is `unknown`, and the caller should check again later or look by hand.

By `externalId`, `missing` comes only from a single-post endpoint's documented not-found answer, received directly (no redirect) with a JSON media type:

| Platform | Endpoint | `missing` only for | Otherwise |
|---|---|---|---|
| Mastodon | `GET /api/v1/statuses/:id` | never: Mastodon answers the same `404` for a deleted status and for one the token may not see (another account's private status), and an id does not say whose status it is. Check by text instead | `live` if the status with that id comes back |
| Bluesky | `com.atproto.repo.getRecord` on the account's PDS | never: `RecordNotFound` says the record is not on that server now, not where an unclear write went (an account can move to another PDS between the publish and the check) | `live` if the record with that URI comes back |
| X | `GET /2/tweets/:id` (signed and sent by the engine itself, so status and media type are checked) | a direct `200` whose body is only `errors`: exactly one `resource-not-found` problem (`api.twitter.com` or `api.x.com` URI) for that tweet id, and nothing else (no `data`, no top-level error, title or detail) | `live` if the tweet with that id comes back |
| Facebook, Instagram, LinkedIn | the post by id | never: their not-found errors also cover posts the token cannot read (Graph code 100: "does not exist, cannot be loaded due to missing permissions") | `live` if the post with that id comes back; on Facebook only if it is published (`is_published` for a Page post; for a video or Reel, `published` and a complete publishing phase, since a Reel has its id from upload) |

By `text` (posts since `since`, at most 7 days back), the answer is `live` or `unknown`, **never `missing`**. What a platform shows is not always the text that was sent (mentions, link text, styling), so finding no match proves nothing. Look for the post by `externalId` whenever there is one.

The engine reads one bounded list (Bluesky: up to 3 pages). The answer is `live` (with the post's `externalId`) only when all of these hold:

- the post is plain text, given as `post` with `since`: no link (links change on the way: X shortens them, Mastodon abbreviates them) and no markup (Postiz and the providers restyle it, e.g. `<strong>` as Unicode bold), and `text`, if given, is the post's own text;
- exactly one eligible post from `since` on (never from before it) matches the text exactly, and no other post since `since` less a minute of clock slack, eligible or not, comes near it (the same letters and digits after Unicode compatibility folding, ignoring case and punctuation, or either text containing the other);
- the list covers everything since `since`, so no second match can be further on: no next page (Mastodon: fewer than 40 posts and no `Link` with `rel="next"`, the header parsed as RFC 8288; Facebook, Instagram: no `paging.next`; X: no `next_token`), or the list, in the API's own order, reaches past the window;
- the answer is a direct `200` with a JSON media type, not an error envelope, and every entry has the fields the engine needs (id, text, an ISO 8601 time);
- it is a standalone text post, and so is the candidate. By text the engine confirms only posts without media, link cards, replies, quotes or polls: a candidate with any of those (Facebook attachments; X `attachments`, `referenced_tweets`, `card_uri`, `article` or `note_tweet`; a Mastodon reply, media, poll, link card, quote, content warning or non-public status; a Bluesky `reply`, `embed` or `facets`) is never taken for it, and a post with media is `unknown` by text. Every platform needs `post` to say so (without it, a caption match could be a text post standing in for a media publish): on X not an article, on Facebook not a story or link post. A Mastodon candidate with a link card or a quote is not plain either. Instagram posts always carry media, so Instagram is never confirmed by text.

Bluesky: the engine resolves the account's DID to its current PDS (`did:plc` through `plc.directory`, `did:web` through its domain) and reads from that server, because the SDK writes to the PDS named in the DID document, which may not be the server the account logs in through. The DID document must pass the SDK's own checks (`isValidDidDoc`, `getPdsEndpoint`) and name exactly one public `https` PDS, else the answer is `unknown`. By text, a record is in the window by its `createdAt`, which the engine set when it published. The repository lists records by key, newest first, and Postiz creates posts without a key, so the PDS gives each a TID of its own clock at write time: once a page reaches a key an hour older than the window, no other match can follow. The PDS's `Date` header must be within 10 minutes of the engine's clock for that, else the answer is `unknown`. Bluesky lookups never follow a redirect. Reposts are not in the account's repository.

An `unknown` answer's `error` is fixed text: the platform and the HTTP status (`"mastodon lookup failed (HTTP 500)"`), never what the platform said, so nothing the platform echoes (a token, say) comes back.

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

Postiz reads the redirect base from `process.env.FRONTEND_URL`. The engine puts each connect's base in that call's own environment scope (the same mechanism as [per-call app credentials](#per-call-app-credentials)), and also sets it in the same synchronous turn in which it calls the provider (every provider reads it before its first `await`). Interleaved connects for different callers each get their own base. A test runs interleaved connects to keep this true across Postiz updates.

### Per-call app credentials

By default the platform app keys are the engine's secrets (see [Deploy](#deploy)). A call can use a different developer app instead, for example one app per channel, by passing `app: { clientId, clientSecret }`:

| Platform | `clientId` / `clientSecret` | Used for |
|---|---|---|
| X | API key / API secret | everything (X signs every request with the app, OAuth 1.0a) |
| LinkedIn | client id / client secret | connect, `refreshToken` |
| Facebook, Instagram | Meta app id / app secret | connect (publishing uses the Page token; `app` is accepted and only binds a `pending` blob) |
| Bluesky, Mastodon | none | `app` is refused (`invalid`): Bluesky uses an app password, and Mastodon registers an app on each server during connect |

The keys must have the platform's shape, because Postiz puts some of them into URLs unencoded: X `[A-Za-z0-9_-]` (key 8+, secret 16+ characters); LinkedIn client id `[A-Za-z0-9_-]`, secret any printable ASCII (8+); Meta app id digits, secret `[A-Za-z0-9]` (16+). Meta's token exchange carries the secret in its URL, as Meta's API requires, exactly as with the engine's own keys.

`app` is optional on `publish`, `continuePublish`, `checkStatus`, `refreshToken`, `connectStart`, `connectStep` and `fetchMetrics`. Without it (the field left out), behaviour is exactly as before; `app: null` or any malformed value is refused (`invalid`), never treated as "use the engine's keys". With it, the engine's own keys for that platform are not needed.

- **A connect keeps its app.** `connectStart`'s `app` is sealed (encrypted) into `context`, and the later steps use it. `connectStep` may leave `app` out; if it passes one, it must be the same, else `invalid`. A connect started without `app` refuses one later.
- **A pending publish keeps its app.** A `pending` blob is bound to the `clientId` it was published with; `continuePublish` must pass an `app` with that `clientId` (or none, if the publish had none), else `expired`. The secret may differ, so a rotated secret can continue it.
- **Use a channel with the app it was connected with.** Tokens belong to the app that issued them.
- **Isolated per call.** Postiz's providers read app keys from `process.env`, which a Worker isolate shares between the calls it runs at once. The engine never writes a per-call credential there. At load it replaces `process.env` with a read-through view: a key in the current call's `AsyncLocalStorage` scope wins, everything else comes from the real environment. Another in-flight call sees only its own scope, or the engine's secrets. The providers read keys inside the call (each method builds its own client), and `AsyncLocalStorage` follows the call through awaits, timers and `fetch`. Tests interleave calls with different apps. If a runtime does not allow the view, a call with `app` fails with `not_configured` instead of falling back.
- **Never logged or returned.** The log line is unchanged (method, platform, outcome). Every message the engine builds during the call has the call's secret (and the engine's own configured secrets, and the channel's tokens and app password, and a Mastodon app's client secret during a connect, when 12 characters or longer) cut out (as written, URL- and form-encoded) before it is shortened. That covers `error`, `warning`, a step's `error` and thrown messages, including when a connect step's app came from the sealed context. The start of a secret left at the end of a message that was cut short elsewhere is removed too. A warning carried in a `pending` blob is redacted before it is sealed. Ids, URLs, statuses and sealed blobs are never rewritten (they are the platform's identifiers, and changing them would break the result). A token that contains the secret, one of the engine's own configured secrets, or (in a Mastodon connect) the app's client secret, is refused (`platform`) rather than returned, and a malformed `app` is refused without repeating it.


### Errors

Methods that return tokens or steps throw when they cannot. Over RPC the caller receives an `Error` with `name` `"EngineError"`, a `code`, and a message starting with `[code]`:

| `code` | Meaning |
|---|---|
| `invalid` | Malformed request (unknown platform, bad redirectUri, missing tokens) |
| `not_configured` | `ENGINE_SECRET` or the platform's app keys are not set (and the call passed no `app`) |
| `not_supported` | The platform has no such API (e.g. LinkedIn metrics) |
| `expired` | A sealed blob is expired, tampered with, or for something else; start again |
| `reconnect` | The platform cannot refresh this channel's tokens: connect it again |
| `platform` | The platform refused or failed (message says what it said; a failed connect login says only that it failed, since the platform's answer may hold a new token) |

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
8. `AppCredentials` (`{ clientId, clientSecret }`), and an optional `app?: AppCredentials` on `publish`, `continuePublish`, `checkStatus`, `refreshToken`, `connectStart`, `connectStep` and `fetchMetrics`: a per-call developer app (see [Per-call app credentials](#per-call-app-credentials)).
9. `checkStatus` gains an optional `post` (the post as given to `publish`), which tells the engine whether the post is a standalone text post it may confirm by text (see [Checking a post](#checking-a-post)); without it, every platform answers `unknown` by text. Also, `missing` now comes only from X by `externalId`: by text, and for Mastodon, Bluesky, Facebook, Instagram and LinkedIn by id, the answer is `live` or `unknown`.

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

Bluesky and Mastodon need no app keys. A platform's keys may be left out if every call for it passes its own `app`. In each platform app, register `https://<your app>/integrations/social/<platform>` as the redirect URL, where `<your app>` is the calling Worker's public address.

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
