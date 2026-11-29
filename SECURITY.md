# Security Policy

Hi-Way handles SSH credentials, private keys and host keys, so we take security reports seriously.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Report privately through GitHub: go to the repository's **Security** tab → **Report a vulnerability**.
Include what you found, how to reproduce it, the Hi-Way version, and the impact you expect.

We aim to acknowledge reports within a few days and will keep you updated until a fix is released.
Please give us reasonable time to ship a fix before disclosing publicly.

## Supported versions

Only the latest release receives security fixes while Hi-Way is pre-1.0.

## Security model (summary)

- Saved passwords / key passphrases are encrypted with Windows DPAPI (bound to the Windows user account)
  and stored in `%APPDATA%\Hi-Way\sessions.json`. They are never sent to the UI layer.
- Server host keys are verified against `~/.ssh/known_hosts` (shared with OpenSSH); unknown or changed keys
  require explicit confirmation, and changed keys are flagged prominently.
- Release builds run the UI under a strict Content-Security-Policy and load no remote content.
- `src-tauri/examples/dev_server.rs` is a **development-only** SSH server with a fixed password. It is not part
  of the app or installer; never expose it on a network.
