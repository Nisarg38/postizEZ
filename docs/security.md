# Security

**The goal:** only clients you've authorised can read or post, each can do only what it needs, and any one of them can be cut off without touching the others.

## Trust model

| Layer | Who controls it | What it protects |
|---|---|---|
| **Cloudflare account** | Whoever holds a Cloudflare API token or login | Everything: code, secrets and the R2 bucket. This is the root of trust |
| **Worker secrets** | Cloudflare account | Platform app keys (`FACEBOOK_APP_SECRET`, …). Readable only by the Worker |
| **R2 bucket** (private) | Cloudflare account | Social account tokens, posts, and client token hashes |
| **Client tokens** | The admin client | Access to `/mcp`, `/api/*` and the dashboard |

- **There's no master password on the public URL.** `postizez setup` writes the first admin token straight into R2 using Cloudflare credentials. From then on, only admin clients can issue tokens.
- `ADMIN_TOKEN` exists only as a fallback for Deploy-button users. Remove it once real tokens exist.
- **Agents never need the Cloudflare API token to post.** Keep that token on one machine (or in CI) for deploys only.

## Client tokens

- **Format:** `pez_<id>_<secret>`. It's shown once when issued.
- **Storage:** R2 stores only the SHA-256 hash of the secret (`clients/<id>.json`), and comparisons are constant-time.
- **Each token carries:**

| Field | Effect |
|---|---|
| `role` | `viewer` < `scheduler` < `publisher` < `admin` (see [clients.md](clients.md)) |
| `accounts` | Restricts the client to these account ids. Other accounts and their posts are invisible to it |
| `allowIps` | Accepts requests only from these IPs or IPv4 CIDRs (Cloudflare's `CF-Connecting-IP`). Use it for static servers |
| `expiresAt` | Set with `--ttl`. Expired tokens are rejected, and pruned a day later |

**A client can't issue more than it has.** A token issued by an account-limited or expiring admin gets the same (or fewer) accounts and no later expiry.

**The dashboard cookie only opens the dashboard.** `/api/*` and `/mcp` take only `Authorization: Bearer`, so a cross-site request can't ride a signed-in browser. Signing in is a `POST`, so the token never lands in a URL or browser history.

**MCP tool lists are filtered by role.** A `scheduler` never even sees `post_now` or `create_client_token`. Tools carry `readOnlyHint` and `destructiveHint` annotations, so harnesses can ask before publishing.

**Every post records `createdBy`** (the client's name). The dashboard shows it.

### Commands

```sh
postizez token create --name ci-nightly --role scheduler --ttl 7d --accounts facebook:1234
postizez token list
postizez token revoke ci-nightly             # takes effect on the next request
```

## Public endpoints

These answer without a token, by design:

| Path | Why it's safe |
|---|---|
| `/health`, `/llms.txt` | Version and usage text only. No data |
| `/media/<random id>` | Platforms must fetch post media by URL. Ids are unguessable, and nothing lists them. Only image and video types can be uploaded, and they're served with `nosniff` and a `sandbox` CSP, so an upload can't run as a page on the Worker's origin |
| `/integrations/social/<platform>` | OAuth callbacks, accepted only with a matching single-use state less than an hour old |
| `/connect/<platform>/page` | The Facebook/Instagram page choice after login, keyed by its own 96-bit random id, single use, for an hour |
| `/mcp/pez_…` | Not public: the token is in the path, for apps that only take a URL. It's checked exactly like a bearer token, and can be revoked the same way |
| `/connect/<platform>?ticket=…` | One-time connect links from `connect_account`: an admin issues them, and they expire after 30 minutes or one use |

## Rotation and incidents

| Situation | Do this |
|---|---|
| A token leaked | `postizez token revoke <name>`, then issue a new one |
| The admin machine is compromised | From any machine with Cloudflare access, delete its `clients/<id>.json` in R2, then re-run `postizez setup` somewhere safe |
| A platform app secret leaked | Regenerate it in the platform console, then `wrangler secret put` the new value |
| You need to cut off a social account | Revoke the app's access in the platform's settings. postizEZ marks that account's posts as failed until it's reconnected |

## Optional hardening

- **IP pinning** for every static client (`--allow-ip`). Sandboxes usually can't be pinned; use a short `--ttl` and `--accounts` instead.
- **A Cloudflare Access service token in front of `/mcp` and `/api/*`** (Zero Trust, free tier). Cloudflare's edge then rejects unknown callers before the Worker runs. Clients send `CF-Access-Client-Id` and `CF-Access-Client-Secret` alongside their bearer token. Leave `/media/*`, `/integrations/*` and `/connect/*` outside the Access policy.
- **A custom domain plus WAF rules** (rate limits, geo or ASN rules) if you serve from your own zone rather than `workers.dev`.
- **Review before publishing:** give agents `scheduler` tokens only, and have a human or a trusted publisher client review the queue.

## Data handling

- Social tokens are stored unencrypted in your private R2 bucket. Anyone with Cloudflare access to the account can read them, the same as with the Worker's secrets.
- Media under `/media/` is public by URL. Don't upload anything you wouldn't post. Unused media is deleted after 30 days (`MEDIA_RETENTION_DAYS`).
- Abandoned logins (OAuth state, page choices holding a user token) and unused connect links are deleted after an hour.
- Dashboard pages send `X-Frame-Options: DENY`, a strict CSP and `Referrer-Policy: no-referrer`.
- `/mcp/<token>` connector URLs put the token in the request path, so it appears in your Worker's request logs (visible only in your Cloudflare account). Prefer the bearer header where the client supports it.

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
