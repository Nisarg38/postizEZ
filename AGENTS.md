# AGENTS.md

1. **Token:** ask the user for a Cloudflare API token, made at dash.cloudflare.com/profile/api-tokens with the "Edit Cloudflare Workers" template. Have them set it as `CLOUDFLARE_API_TOKEN` (or take it once and export it yourself). Never echo it, log it or commit it.
2. **Deploy:** `npm install && node cli/postizez.mjs setup --json`. It deploys, gives this machine an admin token, and adds the MCP server to local harnesses. It is safe to re-run. If the token reaches several accounts, ask which one and set `CLOUDFLARE_ACCOUNT_ID`. If it stops, its message says what the user must do (e.g. turn on R2 in the dashboard); see docs/setup.md#if-setup-stops.
3. **Platform apps** (once per platform; only the user can log in): walk them through [docs/browser-playbook.md](docs/browser-playbook.md), or drive their browser if you can. Then re-run setup with the keys exported (`FACEBOOK_APP_ID` and so on).
4. **Accounts:** send the user the connect links from setup, or from `node cli/postizez.mjs connect <platform>`. They log in; you check with `get_status`.
5. **Chat apps** (Claude, ChatGPT): `node cli/postizez.mjs connector-url --name claude-app` prints a private URL for Settings → Connectors. Other machines and sandboxes: [docs/clients.md](docs/clients.md).
6. **Using it:** start with `get_status`. Ask before publishing to real accounts. Pass an `idempotencyKey` when you might retry. To update: `node cli/postizez.mjs update`. Developers: read [docs/architecture.md](docs/architecture.md), and never edit `upstream/vendor/`.
