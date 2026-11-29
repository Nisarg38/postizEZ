# Clients: servers, laptops and sandboxes

Every program that talks to postizEZ is a **client** with its **own token**. Give each one the narrowest access that works, and revoke it on its own when it's no longer needed.

```text
                    ┌───────────────────────── Cloudflare ─────────────────────────┐
  static server ────┤ admin token, IP-pinned    │                                   │
  (home base)       │                           │   Worker (/mcp, /api) ──▶ R2      │
  laptop ───────────┤ publisher token           │   cron every minute ──▶ platforms │
  sandbox ──────────┤ scheduler token, 2h, 1–2 accounts                             │
                    └───────────────────────────────────────────────────────────────┘
```

| Client | Typical token | How it connects | Where the token lives |
|---|---|---|---|
| **Static server** (runs `setup`, issues other tokens) | `admin`, pinned with `--allow-ip <server IP>` | stdio bridge or HTTP | `~/.config/postizez/config.json` (mode 600) |
| **Your laptop** | `publisher` (or `scheduler`) | stdio bridge | `~/.config/postizez/config.json`, or your password manager → env var |
| **Sandbox** (ephemeral cloud agent, CI job) | `scheduler`, `--ttl 2h`, `--accounts` | HTTP straight to `/mcp`, nothing to install | Environment variables, injected per run |
| **Browser** (looking at the dashboard) | `viewer` | Paste the token on `https://<worker>/` once, then a cookie | Browser cookie (30 days) |

Roles build on each other:

| Role | Can do |
|---|---|
| `viewer` | Read status, accounts and posts |
| `scheduler` | Also queue, edit, cancel and retry posts, and upload media |
| `publisher` | Also `post_now`, and delete live posts |
| `admin` | Also issue and revoke tokens, and connect accounts |

See [security.md](security.md) for the trust model.

## Static server (home base)

Run [setup](setup.md#agent-setup) here once. This machine holds the only long-lived admin token, and it issues every other token.

```sh
node cli/postizez.mjs setup --name home-server --allow-ip "$(curl -s https://ifconfig.me)"
```

## Laptop

On the server, issue the laptop's token:

```sh
node cli/postizez.mjs token create --name laptop --role publisher
```

On the laptop, save it once. Use either a config file:

```sh
mkdir -p ~/.config/postizez && chmod 700 ~/.config/postizez
printf '{"url":"https://<worker>","token":"<token>"}' > ~/.config/postizez/config.json
chmod 600 ~/.config/postizez/config.json
```

or environment variables from your password manager:

```sh
export POSTIZEZ_URL=https://<worker>
export POSTIZEZ_TOKEN="$(op read op://Private/postizez/token)"   # 1Password example
```

Then register it with your harnesses: `node cli/postizez.mjs install-mcp`. Platform app setup and account logins also happen on the laptop, because they need your browser: see [browser-playbook.md](browser-playbook.md).

## Sandbox

A sandbox gets a short-lived, narrow token, injected as environment variables when it starts. Nothing needs installing: it talks to `/mcp` over HTTP.

On the server or orchestrator, for each run:

```sh
node cli/postizez.mjs token create --name "sandbox-$RUN_ID" --role scheduler --ttl 2h \
  --accounts facebook:1234,instagram:5678 --env > sandbox.env     # POSTIZEZ_URL=… POSTIZEZ_TOKEN=…
```

Then inject `sandbox.env` into the sandbox's environment. Inside the sandbox, point its MCP client at:

```json
{ "type": "http", "url": "${POSTIZEZ_URL}/mcp", "headers": { "Authorization": "Bearer ${POSTIZEZ_TOKEN}" } }
```

When the run ends, revoke the token: `node cli/postizez.mjs token revoke "sandbox-$RUN_ID"`. It also expires by itself.

**Why `scheduler`?** A sandbox can queue posts, but can't publish instantly or delete live posts. Queued posts appear on the dashboard and in `list_posts`, so an admin or publisher can review them and `cancel_post` before the scheduled time.

## Chat apps (Claude, ChatGPT)

These apps take only a connector URL, with no custom headers. So the token goes in the URL path:

```sh
node cli/postizez.mjs connector-url --name claude-app --role publisher    # prints https://<worker>/mcp/pez_…
```

| App | Where to paste it |
|---|---|
| Claude | Settings → Connectors → Add custom connector |
| ChatGPT | Add as a custom connector (requires developer mode) |

**Treat the URL like a password.** It's a normal client token, so give it the narrowest role that works (`scheduler` is a good start). Revoke it with `postizez token revoke claude-app`.

## Harness configs

The **stdio bridge** (`node cli/postizez.mjs mcp`) reads the token from env or `~/.config/postizez/config.json`, so harness config files never contain it. `postizez install-mcp` writes these for you.

**Claude Code**

```sh
claude mcp add --scope user postizez -- node /path/to/postizEZ/cli/postizez.mjs mcp
```

To connect over HTTP instead (as sandboxes do):

```sh
claude mcp add --transport http postizez "$POSTIZEZ_URL/mcp" --header "Authorization: Bearer $POSTIZEZ_TOKEN"
```

**Codex**

```sh
codex mcp add postizez -- node /path/to/postizEZ/cli/postizez.mjs mcp
```

**Cursor** (`~/.cursor/mcp.json`)

```json
{ "mcpServers": { "postizez": { "command": "node", "args": ["/path/to/postizEZ/cli/postizez.mjs", "mcp"] } } }
```

**Inside this repo:** the committed `.mcp.json` already points Claude Code at the bridge.

**Claude Desktop, or another stdio-only client:** use the same `command` and `args` as Cursor.
