# Contributing

Thanks for considering a contribution! This is a GPL-2.0 fork of `shaobeichen/dsh-pocket`. By contributing you agree that your changes are released under GPL-2.0.

## Before you start

- Search existing issues and pull requests to avoid duplicates.
- Keep each pull request focused: one bug fix or feature at a time.
- For larger changes, open an issue first to align on the approach.
- Do **not** post real PINs, SSH private keys, `.env` contents, server secrets or unredacted logs in issues/PRs. Self-hosted config screenshots must mask hostnames/IPs if they are sensitive.

## Development

```bash
npm ci
npm test                    # unit/integration tests (no real network required)
npm run build:client        # rebuild client/client.js from client/index.jsx
```

- Backend changes live under `lib/`; the built settings-page client is `client/client.js`.
- Source for the settings page is `client/index.jsx` plus `client/pocket-locales.js`. After changing source, run `npm run build:client` and commit the rebuilt bundle together with the source.
- New UI strings must be added to **all three** dictionaries: `zh`, `en` and `ja` (key sets and `{placeholders}` must match; `test/locales.test.js` guards this).
- When changing authentication, host classification or loopback/self-hosted handling, keep existing fail-closed security behavior and add a regression test.
- Self-hosted mode is covered by `test/selfhost.test.js`, `test/selfhost-service.test.js`, `test/selfhost-ui.test.js`, and `test/settings.test.js`.

## Commits and branches

- Use short, descriptive branch names such as `feat/self-hosted-relay` or `fix/handshake-cookie`.
- Conventional Commit prefixes are preferred (`feat:`, `fix:`, `test:`, `docs:`, `chore:`) because the upstream release tooling follows semantic-release.
- Do not force-push or rewrite branches that others may have checked out unless it is your own PR branch.
- Keep the fork's `upstream` remote and sync with `git fetch upstream` / `git merge upstream/main` when appropriate; do not open a PR containing unrelated fork-only README/metadata changes to upstream without explaining them.

## Pull requests

Include:

1. What changed and why.
2. How it was tested (`npm test`, `npm run build:client`, and any manual/browser checks).
3. Screenshots for settings-page UI changes (without secrets).
4. Compatibility notes for existing Quick/Named/CLI/LAN behavior.

Security issues should follow [`SECURITY.md`](SECURITY.md) instead of filing a public issue.
