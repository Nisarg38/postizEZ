# Reference

The MCP tools, the CLI and the HTTP API share one operation table, `src/operations.ts`. Each operation has an MCP tool name, an HTTP name and a minimum role.

## Operations

| MCP tool | HTTP (`POST /api/…`) | CLI | Role | What it does |
|---|---|---|---|---|
| `get_status` | `status` | `status` | viewer | Setup state, account health, your role and the next steps. **Call it first** |
| `list_accounts` | `accounts` | `accounts` | viewer | Accounts you may use, with their ids (e.g. `facebook:1234`) and `health` |
| `list_posts` | `list` | `list [status]` | viewer | `queue` (soonest first), `pending`, `done`, `failed` or `all` |
| `get_post` | `get` | `get <id>` | viewer | One post, with its live URL or error |
| `search_audio` | `searchAudio` | | viewer | Songs Meta lets apps put on an Instagram reel, with the `id` for `settings.audio` |
| `get_insights` | `insights` | | viewer | A live Facebook or Instagram post's numbers: views, reach, likes, comments, shares, saves; for reels watch time and skip rate |
| `schedule_post` | `schedule` | `schedule …` | scheduler | Queue a post. Omit `at` to publish on the next cron run. Checked against the platform's rules first |
| `update_post` | `update` | `update <id> …` | scheduler | Change a queued post |
| `cancel_post` | `cancel` | `cancel <id>` | scheduler | Delete a queued or failed post |
| `retry_post` | `retry` | `retry <id>` | scheduler | Requeue a failed post |
| `upload_media` | `uploadMedia` | `upload <file>` | scheduler | Store an image or video (jpg, png, gif, webp, mp4, mov, webm; up to 50 MB) and return a public URL |
| `post_now` | `postNow` | `now …` | publisher | Publish immediately and return the live URL |
| `delete_published` | `deletePublished` | `delete <id>` | publisher | Remove a live post (Facebook, X, Reddit; not Instagram) |
| `edit_published` | `editPublished` | | publisher | Change the text of a live Facebook post or reel (Instagram's API can't edit) |
| `connect_account` | `connectLink` | `connect <platform>` | admin | One-time link (30 min) for the owner to connect or reconnect an account |
| `disconnect_account` | `disconnectAccount` | `disconnect <account id>` | admin | Remove an account and its stored tokens |
| `create_client_token` | `createClient` | `token create …` | admin | Issue a client token (shown once). It can't have more accounts or a later expiry than yours |
| `list_client_tokens` | `listClients` | `token list` | admin | List clients (no secrets) |
| `revoke_client_token` | `revokeClient` | `token revoke <name>` | admin | Revoke a client immediately |

## Post fields

| Field | Type | Notes |
|---|---|---|
| `account` | string | From `list_accounts` |
| `text` | string | Plain text, or HTML (converted the same way Postiz does) |
| `at` | ISO 8601 | Interpreted as UTC unless it has an offset |
| `media` | `[{url, type?, alt?, thumbnail?}]` | Public URLs. Use `upload_media` for local files. Instagram needs at least one; Reddit videos need a `thumbnail` image URL |
| `thread` | `[{text, media?}]` | Follow-up posts: an X thread, or comments elsewhere |
| `settings` | object | Passed to Postiz, after the defaults below are filled in |
| `idempotencyKey` | string | Optional. Sending the same key again (say, after a timeout) returns the first post instead of making a second. Kept for 7 days, per client |

Post statuses: `queue` → `pending` (the platform is still processing it) → `done` (with `result.url`) or `failed` (with `error`).

**Checked before queueing.** `schedule_post`, `update_post` and `post_now` run Postiz's own rules for the platform (its settings schema, media rules and length limit) and answer `400` with every problem, so mistakes show up now rather than at publish time.

**Retries.** Rate-limited publishes go back in the queue automatically, up to 3 times, 10 minutes apart and then longer. Other errors fail the post right away, because a timeout or a platform error can arrive *after* the post went live, and retrying blind could post twice. Check the platform, then `retry_post`. While a post is `pending`, failed status checks are retried on the next runs (they're read-only).

**Account health.** `health` is `ok`, or says what to do: a page still needs choosing, or the platform rejected the token and the account needs reconnecting (`connect_account` again).

## Platform settings

| Platform | Example |
|---|---|
| Facebook | `{"post_type": "post"}` (default), or `"story"`. Optional: `"title"` for a video, `"url"` for a link preview card on a text post, `"place"` (the id of a Facebook Page with a location). A single video posts as a **Reel** with `media[0].thumbnail` as its cover; `"as_reel": false` posts it as a plain Page video |
| Instagram | `{"post_type": "post"}` (default), or `"story"`. A single video posts as a Reel. Optional: `"collaborators": [{"label": "username"}]` (up to 3), and for a single video `"is_trial_reel": true` with `"graduation_strategy": "MANUAL"` or `"SS_PERFORMANCE"` (shown to non-followers first), `"location_id"` (the id of a Facebook Page with a location), `"user_tags": [{"username": "…", "x": 0.5, "y": 0.5}]` (x and y from 0 to 1, images only; reels take usernames), and on a reel `"audio": {"id": "…", "audio_volume": 60, "video_volume": 100}` (a song from `search_audio`; volumes 0 to 100). `"poll": ["A", "B"]` (2 to 4 answers of up to 25 characters; the caption is the question). `"is_ai_generated": true` (Meta's AI label; not on stories; on Facebook, reels only) |
| X | `{"who_can_reply_post": "everyone"}` (default), or `following`, `mentionedUsers`, `subscribers`, `verified` |
| Reddit (required) | `{"subreddit": [{"value": {"subreddit": "test", "title": "Hello", "type": "self", "is_flair_required": false}}]}` |

## What the platforms' APIs can't do

Business Suite features that Meta's own APIs don't offer, so no scheduler can: sharing a reel to the story, adding licensed music, editing an Instagram caption after posting, and deleting an Instagram post. Facebook Reels allow 3 to 90 seconds and 30 API posts a day per Page. Video posts carry no Meta closed captions or Meta AI translation; burn captions into the video.

## Limits

| | |
|---|---|
| Publishing | Up to 3 posts start per minute (the `MAX_POSTS_PER_RUN` var); more wait for the next run |
| Free plan | Measured: one publish uses about 7–9 ms of CPU, and a run publishing four posts used 28 ms and completed. Cloudflare's free plan allows 10 ms per run. If runs get cut off (`exceededCpu` in the Worker's logs), set `MAX_POSTS_PER_RUN=1`, or move to Workers Paid ($5/month, 30 s) |
| Free-plan quotas | Idle, the cron uses about 90,000 R2 Class A operations a month (two listings a minute plus hourly cleanup), against 1 million free. Requests: about 1,500 a day, against 100,000 |
| Uploads | 50 MB per file; jpg, png, gif, webp, mp4, mov, webm |
| Uploaded media | Deleted 30 days after upload unless a queued, pending or failed post uses it. Set the `MEDIA_RETENTION_DAYS` var to change it, or `0` to keep it forever |
| Deleting live posts | Facebook, X and Reddit. Instagram's API doesn't allow it |
| Times | ISO 8601; UTC unless the string has an offset |

## CLI

Run `node cli/postizez.mjs` with no arguments for the full usage text.

| | |
|---|---|
| **Configuration** | `POSTIZEZ_URL` and `POSTIZEZ_TOKEN`, otherwise `~/.config/postizez/config.json` |
| **Media** | `--media` accepts URLs or local files (local files are uploaded first) |
| **Machine-readable output** | `--json` for setup and lists, `--env` for `token create` |

## HTTP API

```sh
curl -X POST "$POSTIZEZ_URL/api/schedule" \
  -H "Authorization: Bearer $POSTIZEZ_TOKEN" -H 'content-type: application/json' \
  -d '{"account":"facebook:1234","text":"Hello","at":"2026-12-01T09:00:00Z"}'
```

| Status | Meaning |
|---|---|
| `400` | Bad input |
| `401` | No valid token |
| `403` | The role or account limit doesn't allow it |
| `404` | Not found |
| `409` | Wrong state (e.g. editing a post that was already published, or that's publishing right now) |
| `413` | Upload over 50 MB |
| `415` | Not an image or video type postizEZ serves |

**Raw upload:** `POST /api/uploadMedia?filename=a.jpg` with the file as the body. The extension sets the type.

**Auth:** `/api/*` and `/mcp` take only `Authorization: Bearer`. The dashboard's sign-in cookie works only on dashboard pages.

## MCP

- **Remote:** Streamable HTTP at `/mcp`, with `Authorization: Bearer <token>`. It's stateless and returns JSON responses.
- **Local:** `node cli/postizez.mjs mcp` (stdio), which forwards to the remote endpoint.
- **URL-only clients** (the Claude and ChatGPT apps): `/mcp/<token>` serves the same endpoint with the token in the path. Get one with `postizez connector-url`.
