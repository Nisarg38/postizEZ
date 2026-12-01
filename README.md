# postizEZ

**Let your AI post to Facebook, Instagram, X and Reddit. It runs free on Cloudflare.**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Nisarg38/postizEZ)

![Your AI connects to postizEZ on Cloudflare Workers, which posts to your social accounts](docs/assets/how-it-works.svg)

## Set it up with one prompt

Copy this (use the copy icon at the top right of the box), and paste it into **Claude Code**, **Codex** or **Cursor**:

```text
Set up postizEZ for me: https://github.com/Nisarg38/postizEZ

Clone it and follow its AGENTS.md. Deploy it to my Cloudflare account, connect it
to this app, and help me link my social accounts. Do everything you can yourself,
and only ask me for things you can't do, like a Cloudflare token or logging in.
```

Your AI will ask you for **one thing**: a free Cloudflare API token.

1. Sign up at [cloudflare.com](https://dash.cloudflare.com/sign-up). It's free.
2. Go to [API Tokens](https://dash.cloudflare.com/profile/api-tokens) → **Create Token** → **Edit Cloudflare Workers** template → **Create**.
3. Give the token to your AI.

It deploys postizEZ, adds it to your AI app, and sends you a link to log in to each social account. That's it.

<sub>Used the Deploy button instead? See the [setup guide](docs/setup.md#deploy-button) to finish.</sub>

## Then just ask

- *"Post this photo to Instagram and Facebook tomorrow at 9am."*
- *"What's scheduled this week?"*
- *"Move Friday's post to Monday."*
- *"Did anything fail? Retry it."*

## Use it in the Claude or ChatGPT app

Ask your AI: *"Give me a postizEZ connector URL for the Claude app"* (or ChatGPT). Then paste the URL in:

- **Claude:** Settings → Connectors → Add custom connector
- **ChatGPT:** add it as a custom connector (requires developer mode)

## Platforms

| Platform | Status |
|---|---|
| Facebook Pages | ✅ Posts, stories, deleting posts |
| Instagram (Business or Creator) | ✅ Posts, carousels, Reels, stories. Instagram doesn't allow deleting through its API |
| X | 🧪 Beta: built on Postiz's X support, not yet tested end to end here |
| Reddit | 🧪 Beta: built on Postiz's Reddit support, not yet tested end to end here |

## Building your own app?

[`engine/`](engine) is a separate, stateless Worker that offers the same publishing (plus Threads, LinkedIn, Bluesky and Mastodon) to another Worker over a service binding: no storage, no public address. See [docs/engine.md](docs/engine.md).

## Questions

| | |
|---|---|
| **Is it really free?** | Yes. It fits Cloudflare's free plan, and needs no server or database. Cloudflare asks for a payment method before turning on R2 storage, but the free tier costs $0. |
| **Where's my data?** | In your own Cloudflare account. Nobody else can see it. |
| **Is it safe?** | Each AI app gets its own key, which you can limit or revoke at any time. See [security](docs/security.md). |
| **Why do I need to create apps on Facebook, X and Reddit?** | Each platform requires a free developer app before posting. Your AI walks you through it, once. |
| **How do I update it?** | Ask your AI to *"update postizEZ"*. Your posts and accounts stay put. ([details](docs/setup.md#updating)) |
| **How do I remove it?** | Ask your AI to *"remove postizEZ"*, or follow [these steps](docs/setup.md#removing-postizez). |

---

Built on the platform integrations of [Postiz](https://github.com/gitroomhq/postiz-app), the open-source social media scheduler. postizEZ is an independent project, not affiliated with or endorsed by Postiz. · [Docs for developers](docs/README.md) · [Security](SECURITY.md) · AGPL-3.0
