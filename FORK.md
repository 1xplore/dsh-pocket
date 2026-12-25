# Fork notes

This repository is a public fork of [`shaobeichen/dsh-pocket`](https://github.com/shaobeichen/dsh-pocket), maintained by [1xplore](https://github.com/1xplore).

- **Upstream baseline:** `v2.13.4` / commit `b383710` on `upstream/main` at fork time.
- **License:** GPL-2.0. The original `LICENSE` and copyright notices are kept unchanged.
- **Fork-specific addition:** native **Self-hosted relay** mode (SSH reverse tunnel managed by the plugin) in `lib/selfhost.mjs`, settings/RPC/service wiring, settings-page UI, tests, and `docs/SELF-HOSTED.md`.
- **Upstream features kept:** LAN access, Cloudflare Quick Tunnel, Cloudflare Named Tunnel, CLI behavior and existing authentication/security logic.

The upstream README sponsor section and npm badges are inherited for attribution/history. This fork does not claim upstream sponsors or publish a new npm package under the upstream `dsh-pocket` name. Install this fork from GitHub. See [`docs/SELF-HOSTED.md`](docs/SELF-HOSTED.md) for the added mode.

## Updating this fork

The inherited one-click updater targets the upstream npm package and could replace this fork's self-hosted mode. The fork therefore disables the upstream update check in the settings UI. Update from this repository and restart DSH:

```sh
dsh plugin --profile <web|desktop> add github:1xplore/dsh-pocket-self-hosted -w
```
