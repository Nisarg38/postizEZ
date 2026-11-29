# Setup

There are three ways to set up postizEZ. All of them end with the same Worker, R2 bucket and cron.

| Path | Best for |
|---|---|
| [Agent setup](#agent-setup) | **The default.** One command, which an agent can run end to end |
| [Deploy button](#deploy-button) | Setting it up by hand in a browser, without a terminal |
| [Manual](#manual) | When you want to run each step yourself |

## Agent setup

**What it needs**
- A clone of this repo.
- Node 18 or later.
- `CLOUDFLARE_API_TOKEN`: a Cloudflare API token with **Account → Workers Scripts: Edit, Workers R2 Storage: Edit, Account Settings: Read**.
- Optionally, `CLOUDFLARE_ACCOUNT_ID`. It's required if the token can reach more than one account.

```sh
git clone https://github.com/Nisarg38/postizEZ && cd postizEZ
npm install
export CLOUDFLARE_API_TOKEN=…            # from a secret store, never pasted into chat
# optional: platform app keys you already have
export FACEBOOK_APP_ID=… FACEBOOK_APP_SECRET=…
node cli/postizez.mjs setup --json
```

`setup` is **idempotent**, so it's safe to re-run after adding keys or if a step failed. In order, it:

1. Picks the Cloudflare account and creates a `workers.dev` subdomain if the account has none. Pass `--subdomain <name>` to choose it.
2. Creates the R2 bucket `postizez` if it's missing.
3. Deploys the Worker, with its every-minute cron.
4. Saves any `FACEBOOK_*`, `X_*` and `REDDIT_*` keys in your environment as Worker secrets.
5. Waits for the Worker to respond. A brand-new `workers.dev` subdomain can take about 1–3 minutes to get a TLS certificate.
6. Issues this machine an **admin client token**, written straight into R2 with your Cloudflare credentials, and saves it to `~/.config/postizez/config.json` (mode 600). If a working token is already saved, it's reused.
   - Name it with `--name`.
   - Pin it to this machine's IP address with `--allow-ip <ip>`.
7. Registers the MCP server in the harnesses it finds: Claude Code, Codex and Cursor. Choose with `--harness claude|codex|cursor|none`. They use the stdio bridge (`postizez mcp`), so the token never goes into harness config files.
8. Prints the remaining steps, and a one-time **connect link** for each platform that has app keys but no account yet.

**What only a human can do**

| Step | How |
|---|---|
| Create each platform's developer app (once) | A browser agent on the owner's computer follows [browser-playbook.md](browser-playbook.md), and hands over for logins and 2FA |
| Log in to connect each social account | The owner opens the connect link (`postizez connect <platform>` makes a new one) |

After a developer app is created, re-run `setup` with its keys in the environment, or set them with `wrangler secret put`.

**Check that it worked:** `node cli/postizez.mjs status` shows `"ready": true` once at least one account is connected.

## Deploy button

1. Click **Deploy to Cloudflare** in the README. Cloudflare copies the repo into your GitHub account, creates the bucket and deploys.
2. When it asks for secrets, set **`ADMIN_TOKEN`** (`openssl rand -hex 24`) and any platform keys you have.
3. Open `https://postizez.<subdomain>.workers.dev/` and paste the `ADMIN_TOKEN` to see the dashboard.
4. Issue tokens for your agents. Use the `create_client_token` MCP tool with the `ADMIN_TOKEN`, or run this from any machine:

   ```sh
   POSTIZEZ_URL=https://… POSTIZEZ_TOKEN=<ADMIN_TOKEN> node cli/postizez.mjs token create --name laptop --role publisher
   ```

Once your agents have their own tokens, you can remove `ADMIN_TOKEN` (**Worker → Settings → Variables and Secrets**). Then nothing on the public URL has a master password.

## Manual

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create postizez
npx wrangler deploy
npx wrangler secret put FACEBOOK_APP_ID     # and any other platform keys
# The first admin token: either set ADMIN_TOKEN as a secret, or run `postizez setup`,
# which issues a client token without needing a master password.
```

## Updating

Your posts, accounts, tokens and secrets live in Cloudflare, so updating only replaces the code.

- **Set up by an agent (a clone of this repo):** `node cli/postizez.mjs update` pulls the latest postizEZ and redeploys. Or just ask your AI to "update postizEZ".
- **Deployed with the button:** Cloudflare made a copy of the repo in your GitHub account, and Workers Builds redeploys on every push to it. Its `upstream` GitHub Action opens a PR titled `postiz → vX.Y.Z (sha)` when Postiz releases; merging it is the whole update. For the Action to open PRs, turn on **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests** in your copy. To take postizEZ's own changes, pull them into your copy (`git pull https://github.com/Nisarg38/postizEZ main`) and push.
- See [architecture.md](architecture.md#staying-in-step-with-postiz) for how Postiz releases are tracked.

## If setup stops

| Message | What to do |
|---|---|
| R2 storage isn't turned on | Open **R2** in the Cloudflare dashboard and click **Purchase R2 Plan**. The free tier costs $0, but Cloudflare asks for a payment method first. Then re-run setup |
| The token has no R2 access | Edit the token and add **Account → Workers R2 Storage → Edit** |
| Could not create a workers.dev subdomain | Open **Workers & Pages** in the dashboard once (it creates one), or pass `--subdomain <name>` |
| The token can reach several accounts | Set `CLOUDFLARE_ACCOUNT_ID` to the one to use |
| `/health` did not answer | A new workers.dev subdomain can take a few minutes to get a certificate. Re-run setup |

## Removing postizEZ

1. Revoke the app's access in each platform (Facebook: Settings → Business integrations; X: Connected apps; Reddit: Preferences → Apps).
2. `npx wrangler delete` removes the Worker.
3. Delete the `postizez` bucket in the Cloudflare dashboard (**R2 → postizez → Settings → Delete bucket**). It holds your posts, media and account tokens.
4. Remove the MCP server from your AI app (`claude mcp remove postizez --scope user`, `codex mcp remove postizez`, or delete it from `~/.cursor/mcp.json`) and `~/.config/postizez/`.
