# Architecture

```text
 agents ──MCP/HTTP──┐                                    ┌──▶ Facebook · Instagram · X · Reddit
 CLI ──────HTTP─────┼──▶ Worker ──▶ R2 bucket ◀── cron ──┤    (Postiz provider code, unmodified)
 owner ───browser───┘   (auth · operations · connect)
```

- **Stateless.** Every minute, the cron reads `queue/`, publishes what's due, records the outcome and exits. Nothing runs between calls.
- **R2 is the database.** Each record is a JSON file, so any tool that speaks S3 can inspect it.
- **Postiz does the platform work.** postizEZ adds scheduling, storage, access control and the interfaces.

## Repo layout

```text
AGENTS.md                 the short version, for agents
cli/postizez.mjs          CLI: setup, tokens, posts, and the stdio MCP bridge
src/
  index.ts                Worker entry: routes (public / token) and the cron
  auth.ts                 client tokens: roles, account limits, expiry, IP pinning
  operations.ts           every operation (one table → HTTP API + MCP tools)
  mcp.ts                  MCP server (Streamable HTTP, stateless)
  scheduler.ts            the cron: claim → publish → finish pending posts
  storage.ts              R2 layout and helpers
  housekeeping.ts         hourly cleanup
  dashboard.ts            HTML pages
  platforms/
    index.ts              the only file that imports Postiz: provider registry
    connect.ts            OAuth connect flow (Postiz's auth code) and one-time links
    delete.ts             deleting live posts (Postiz has no delete)
    meta-extras.ts        Meta features Postiz lacks: tags, Facebook Reels, editing (see below)
    publish.ts            one publish attempt and one pending check (shared with engine/)
engine/                   the engine Worker: stateless RPC, no storage (docs/engine.md)
  wrangler.jsonc          no bindings, no workers.dev, no preview URLs, no routes
  src/index.ts            the Engine entrypoint; fetch() is a 404
  src/connect.ts          step-based connect with sealed context
  src/publish.ts          publish, continuePublish, refreshToken, error mapping
  src/lookup.ts           checkStatus and fetchMetrics (read-only)
  src/seal.ts             AES-GCM sealed blobs bound to a purpose and channel
  src/appkeys.ts          per-call app credentials: a per-call view of process.env
upstream/                 everything that comes from Postiz
  postiz.lock.json        pinned release (tag + SHA) and provider list
  sync.mjs                copies the pinned files into vendor/, byte for byte
  shims/                  build-time stand-ins for parts that can't run on Workers
  vendor/postiz/          generated: never edit
  typecheck.mjs           strict typecheck of our code (Postiz's files are exempt)
test/                     unit tests and end-to-end tests (npm test)
docs/                     everything else
```

## Storage layout (R2)

| Key | Contents |
|---|---|
| `queue/<publish-time>__<id>.json` | Scheduled posts. Keys sort by time, so the cron stops at the first future post |
| `pending/<updated>__<id>.json` | Accepted by the platform, still processing |
| `done/<rev>__<id>.json` | Published (`result.url`, optional `deletedAt`). `<rev>` counts down with time, so the newest list first |
| `failed/<rev>__<id>.json` | Gave up (`error`) |
| `index/<id>` | The post's current key, for lookups by id |
| `accounts/<platform>:<id>.json` | Connected accounts and their tokens |
| `clients/<id>.json` | Client tokens (hash, role, limits) |
| `tickets/<id>.json` | One-time connect links (cleaned up after an hour) |
| `oauth/<state>.json`, `oauth/pick-<id>.json` | In-flight OAuth handshakes and page choices (cleaned up after an hour) |
| `idem/<hash>.json` | Idempotency keys (cleaned up after 7 days) |
| `media/<id>.<ext>` | Uploaded media, served at `/media/…` (see `MEDIA_RETENTION_DAYS`) |

Edits (`update_post`, `cancel_post`, `retry_post`) take the same conditional-write claim as the cron before they change a post, so an edit and a publish can never both win.

## Scheduler

1. **List.** List `queue/` (time-sorted) and take up to 3 posts that are due (`MAX_POSTS_PER_RUN`).
2. **Claim.** Rewrite each post with `claimedAt` using an R2 conditional write (etag compare-and-swap). If several runs overlap, exactly one wins. A claim older than 15 minutes means a run died mid-publish: the post goes to `failed` and is *not* retried blind, because it may already be live.
3. **Publish.** Call the provider's `postPending` (or `post`). Postiz's provider API returns either a final result or `pending`.
4. **Finish pending posts.** Each run checks `pending/` with `checkPostStatus`, then `finalizePost`. That's the same flow Postiz's own workflow uses, without blocking any run.
5. **Refresh tokens when rejected.** If the platform rejects a token, the provider's `refreshToken()` runs once, the new token is saved, and the call is retried. Postiz throws `RefreshToken` only before anything was published, so this can't duplicate a post. If that fails too, the account is marked `needsReconnect` and `get_status` says so.
6. **Retry only what's safe.** Rate limits are requeued (the platform refused before posting). Anything else fails for a human or agent to check, since it may have gone live.
7. **Housekeeping**, hourly: expired tokens, stale logins, old idempotency keys and unused media (`src/housekeeping.ts`).

## Staying in step with Postiz

- `upstream/postiz.lock.json` pins one Postiz release by tag and commit SHA.
- `npm run sync` copies the listed providers, and every Postiz file they import, into `upstream/vendor/postiz/` byte for byte. It fails if Postiz adds a dependency that isn't installed or shimmed.
- `upstream/shims/` replaces what can't run on Workers:

  | Postiz uses | Replaced with |
  |---|---|
  | `@prisma/client` | Types only |
  | `@temporalio/activity` | A plain `Error` subclass |
  | `sharp` | Pass-through: X images are uploaded as originals |
  | `undici` and the SSRF dispatcher | Workers `fetch` |
  | `AuthService` (engine only) | Identity: the caller keeps Bluesky/Mastodon details encrypted on its side |
  | `yup`, `image-to-pdf` (engine only) | Unused import; LinkedIn PDF carousels fail with a clear error |

- The `upstream` GitHub Action checks daily for a new Postiz release. When one appears, it re-vendors, typechecks and builds, then opens a PR titled `postiz → vX.Y.Z (sha)`.
- Only `src/platforms/index.ts` (and, for Bluesky, Mastodon, LinkedIn and Threads, `engine/src/platforms.ts`) imports Postiz providers. Everything else uses its `SocialProvider` interface, so most releases need no code change.

## Beyond Postiz: `meta-extras.ts`

A few things Meta's API can do that Postiz's providers don't yet. They live in one file that
calls only Meta's public Graph API, never Postiz's internals, so a Postiz update can't break them.
When Postiz adds one upstream, delete its section and the line that calls it.

| Feature | How it works | Delete when Postiz… |
|---|---|---|
| Instagram `location_id`, `user_tags`; Facebook `place` | While one of our posts publishes, `fetchHook` (called by the global `fetch` wrapper in `platforms/index.ts`) adds the post's tag settings to the container or feed request Postiz's code sends | sends these settings itself |
| `is_ai_generated` | Instagram: `fetchHook` adds it to the container. Facebook: sent with a reel's finish step; a labelled reel never falls back to a plain Page video, which can't carry the label. Not yet tested live | sends this setting itself |
| Instagram `poll` | `fetchHook` adds `poll_attachment` to the container. Not yet tested live | sends polls itself |
| `get_insights` | Reads `/{media}/insights` or `/{video}/video_insights`; if Meta refuses one metric, asks one by one and lists the refused ones | returns watch time and reports errors |
| Facebook Reels | A single Facebook video goes through `/video_reels` (start, upload by URL, custom cover from `media[0].thumbnail`, finish) instead of Postiz's `/videos`. If Meta refuses before the finish step, nothing is live, so it falls back to Postiz's path and notes it on the post. `settings.as_reel: false` opts out | publishes Facebook videos as Reels |
| `edit_published` | Facebook only: `POST /{post-id}` with `message` (feed posts) or `description` (videos, reels). Instagram's API cannot edit | can edit published posts |

The scheduler calls `isFacebookReel` / `publishFacebookReel` / `facebookReelStatus` and wraps
Postiz's publish in `whilePublishing`; `validatePost` calls `checkTags`. Tested live on
2026-11-29 without publishing: a draft Reel with its cover, an edit of an unpublished Page post,
and an Instagram container with a people tag.

**Adding a platform**, for example Bluesky:

1. Add it to `providers` in `upstream/postiz.lock.json`.
2. Run `npm run sync`.
3. Register it in `src/platforms/index.ts`, with its app-key names.

## Development

```sh
npm install
cp .dev.vars.example .dev.vars      # set ADMIN_TOKEN=dev for local use
npm run dev                         # http://localhost:8787, local R2
curl "localhost:8787/__scheduled?cron=*+*+*+*+*"     # run the cron once
POSTIZEZ_URL=http://localhost:8787 POSTIZEZ_TOKEN=dev node cli/postizez.mjs status
npm run typecheck && npm run build
npm test                            # unit tests + the Worker in wrangler dev (local R2, no real posts)
```

**Testing against real platforms:** use the staging environment, which is a separate Worker and bucket. Run `npx wrangler r2 bucket create postizez-staging && npx wrangler deploy --env staging`, and connect test Pages or accounts only. Never test on brand accounts.
