# Security policy

postizEZ holds access to people's social accounts, so security reports are very welcome.

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately through GitHub: **Security → Report a vulnerability** on this repository ([direct link](https://github.com/Nisarg38/postizEZ/security/advisories/new)).

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get a reply within a few days, and credit in the fix's release notes if you'd like.

## Scope

- **In scope:** this repo's code: the Worker (`src/`), the CLI (`cli/`), the build shims (`upstream/shims/`), and the docs' security advice.
- **Upstream:** bugs inside the vendored Postiz provider code (`upstream/vendor/postiz/`) belong to [Postiz](https://github.com/gitroomhq/postiz-app/security). If one affects postizEZ, tell us too.
- **Out of scope:** someone who already controls your Cloudflare account. That account is the root of trust (see [docs/security.md](docs/security.md)).

## Supported versions

Only the latest release on `main` gets fixes. Update with `node cli/postizez.mjs update` (see [docs/setup.md](docs/setup.md#updating)).
