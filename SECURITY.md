# Security policy

This fork adds a self-hosted HTTPS/SSH relay mode. **DSH can execute code on your computer**, so a reachable DSH Pocket endpoint is sensitive and must be protected.

## Reporting a vulnerability

Please report security problems privately using GitHub's **Security → Report a vulnerability / Security advisories** for [1xplore/dsh-pocket-self-hosted](https://github.com/1xplore/dsh-pocket-self-hosted/security/advisories/new), rather than opening a public issue with exploit details or secrets.

Include affected version/branch, impact, minimal reproduction and suggested mitigation. Do not include live PINs, cookies, private keys, complete server configs or other credentials. Upstream-only issues should be reported to [shaobeichen/dsh-pocket](https://github.com/shaobeichen/dsh-pocket/security) following its policy.

## Self-hosted deployment responsibilities

- Terminate TLS on a trusted server and expose only HTTPS (443). Never expose dsh-pocket's local proxy port or the SSH loopback forward port directly to the Internet.
- nginx **must set a fixed public `Host` value (not the client-controlled `$host`)** and reject mismatched Hosts, and **overwrite `CF-Connecting-IP`** with the real client address (the example config in [docs/SELF-HOSTED.md](docs/SELF-HOSTED.md) does both). A reverse proxy that forwards `localhost`/`127.0.0.1` as `Host` can make a relayed loopback connection look like the computer itself; current code also forces public-PIN treatment for any request carrying `X-Forwarded-Proto: https` or `CF-Connecting-IP`, but do not rely on that second layer. An unoverwritten `CF-Connecting-IP` weakens per-IP login rate limiting.
- Use a strong, custom alphanumeric PIN (8–64 chars; longer random is better). Fixed public hostnames are quickly discovered by scanners.
- Use key-based SSH auth with a dedicated/low-privilege key where possible, restrict `authorized_keys`, and keep host-key checking enabled.
- Keep certificates and renewal, nginx, OpenSSH and the server patched. The plugin stores only the key path (not the key) and never uploads it.

See [docs/SELF-HOSTED.md](docs/SELF-HOSTED.md) for the full configuration and verification checklist.
