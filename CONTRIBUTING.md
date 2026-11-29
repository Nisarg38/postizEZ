# Contributing

Thanks for helping. postizEZ stays small on purpose: a thin layer over Postiz's own platform code.

- **Read first:** [docs/architecture.md](docs/architecture.md). Never edit `upstream/vendor/`: it's copied from Postiz byte for byte by `npm run sync`.
- **Setup:** `npm install`, then `npm run typecheck && npm run build && npm test`. The tests run the Worker locally in `wrangler dev`; no Cloudflare account needed.
- **Platform bugs** (a post fails on X, a Reddit setting is wrong) usually live in Postiz's provider code. Check [Postiz](https://github.com/gitroomhq/postiz-app) first; when it's fixed there, the upstream bot brings it here.
- **New platforms:** add them to `upstream/postiz.lock.json`, run `npm run sync`, and register them in `src/platforms/index.ts` (see architecture.md).
- **Testing against real platforms:** use the staging environment and test accounts only, never real brand accounts.
- **Security issues:** report them privately, as [SECURITY.md](SECURITY.md) describes, not in an issue.

By contributing you agree your work is licensed under AGPL-3.0, like the rest of the project.
